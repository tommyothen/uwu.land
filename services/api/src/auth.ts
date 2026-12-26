import { verifyJwt } from "@clerk/backend/jwt";
import { apiKeys, users } from "@uwu/db/schema";
import type { TierKey } from "@uwu/shared";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { MiddlewareHandler } from "hono";
import { insertUserUnlessDeleted } from "./deletion";
import { errorResponse } from "./errors";
import { hashKey } from "./keys";
import type { Env } from "./worker";

const LAST_USED_STAMP_INTERVAL_MS = 60 * 60 * 1000;

type UserTier = Exclude<TierKey, "anon">;

interface WaitUntilContext {
	waitUntil(promise: Promise<unknown>): void;
}

interface JwkWithKid extends JsonWebKey {
	kid?: string;
}

export interface TestJwks {
	keys: JwkWithKid[];
}

export type AuthPrincipal =
	| { kind: "anon" }
	| {
			kind: "key";
			userId: string;
			keyId: string;
			tier: UserTier;
			emailHash: string | null;
			limitedUntil: Date | null;
			suspended: boolean;
	  }
	| {
			kind: "session";
			userId: string;
			tier: UserTier;
			emailHash: string | null;
			limitedUntil: Date | null;
			suspended: boolean;
	  };

export interface AuthOptions {
	clerkIssuer?: string;
	jwks?: TestJwks;
	fetchJwks?: (url: string) => Promise<TestJwks>;
	now?: () => Date;
}

export class AuthError extends Error {
	constructor() {
		super("Unauthorized");
		this.name = "AuthError";
	}
}

export async function resolveAuth(
	request: Request,
	env: Env,
	ctx: WaitUntilContext,
	options: AuthOptions = {}
): Promise<AuthPrincipal> {
	const token = bearerToken(request);
	if (token === null) {
		return { kind: "anon" };
	}

	if (token.startsWith("uwu_")) {
		return resolveApiKey(token, env, ctx, options);
	}

	return resolveClerkSession(token, env, options);
}

export function authMiddleware(
	options: AuthOptions = {}
): MiddlewareHandler<{ Bindings: Env; Variables: { auth: AuthPrincipal } }> {
	return async (c, next) => {
		try {
			c.set(
				"auth",
				await resolveAuth(c.req.raw, c.env, c.executionCtx, options)
			);
			await next();
		} catch (error) {
			if (error instanceof AuthError) {
				return errorResponse(401, "unauthorized", "Unauthorized.");
			}
			throw error;
		}
	};
}

async function resolveApiKey(
	secret: string,
	env: Env,
	ctx: WaitUntilContext,
	options: AuthOptions
): Promise<AuthPrincipal> {
	const db = drizzle(env.DB);
	const hash = await hashKey(secret);
	const [row] = await db
		.select({
			emailHash: users.emailHash,
			keyId: apiKeys.id,
			lastUsedAt: apiKeys.lastUsedAt,
			limitedUntil: users.limitedUntil,
			suspendedAt: users.suspendedAt,
			tier: users.tier,
			userId: users.id
		})
		.from(apiKeys)
		.innerJoin(users, eq(apiKeys.userId, users.id))
		.where(and(eq(apiKeys.keyHash, hash), isNull(apiKeys.revokedAt)))
		.limit(1)
		.all();

	if (row === undefined) {
		throw new AuthError();
	}

	const now = options.now?.() ?? new Date();
	if (shouldStampLastUsed(row.lastUsedAt, now)) {
		ctx.waitUntil(
			db
				.update(apiKeys)
				.set({ lastUsedAt: now })
				// Only the first writer that saw this timestamp should stamp the key.
				.where(
					and(
						eq(apiKeys.id, row.keyId),
						row.lastUsedAt === null
							? isNull(apiKeys.lastUsedAt)
							: eq(apiKeys.lastUsedAt, row.lastUsedAt)
					)
				)
				.run()
		);
	}

	return {
		emailHash: row.emailHash,
		kind: "key",
		keyId: row.keyId,
		limitedUntil: row.limitedUntil,
		suspended: row.suspendedAt !== null,
		tier: row.tier,
		userId: row.userId
	};
}

async function resolveClerkSession(
	token: string,
	env: Env,
	options: AuthOptions
): Promise<AuthPrincipal> {
	const issuer = options.clerkIssuer ?? env.CLERK_ISSUER;
	const key =
		options.jwks === undefined
			? await findRemoteJwk(token, issuer, options)
			: findJwk(token, options.jwks);
	let payload: Awaited<ReturnType<typeof verifyJwt>>;
	try {
		payload = await verifyJwt(token, {
			key,
			headerType: "JWT",
			authorizedParties: authorizedParties(env.CLERK_AUTHORIZED_PARTIES)
		});
	} catch {
		throw new AuthError();
	}

	if (payload.iss !== issuer || typeof payload.sub !== "string") {
		throw new AuthError();
	}

	// An existing users row proves the account is not deleted: deletion removes
	// the row and writes the deleted_users tombstone in a single D1 batch (see
	// applyUserDeletedEvent in clerk-webhook.ts), and every path that inserts
	// into users folds a NOT EXISTS deleted_users guard into the statement. So
	// the steady state here is one read and no writes.
	const userId = payload.sub;
	let user = await selectSessionUser(env.DB, userId);
	if (user === undefined) {
		// Either first sight of this session or an account already deleted. A
		// session JWT can outlive account deletion and must never recreate the
		// user, including when the deletion commits between the select above and
		// this write, so the deleted_users guard lives inside the INSERT itself.
		// The re-select then comes back empty and the session is rejected.
		await insertUserUnlessDeleted(env.DB, userId);
		user = await selectSessionUser(env.DB, userId);
	}

	if (user === undefined) {
		throw new AuthError();
	}

	return {
		emailHash: user.emailHash,
		kind: "session",
		limitedUntil: user.limitedUntil,
		suspended: user.suspendedAt !== null,
		tier: user.tier,
		userId: user.id
	};
}

async function selectSessionUser(db: D1Database, userId: string) {
	const [user] = await drizzle(db)
		.select({
			emailHash: users.emailHash,
			id: users.id,
			limitedUntil: users.limitedUntil,
			suspendedAt: users.suspendedAt,
			tier: users.tier
		})
		.from(users)
		.where(eq(users.id, userId))
		.limit(1)
		.all();
	return user;
}

/**
 * Origins allowed in a session token's `azp` claim, from the comma-separated
 * CLERK_AUTHORIZED_PARTIES var. An empty or absent value returns undefined,
 * which makes Clerk skip the claim entirely — deliberate, because the check is
 * all-or-nothing: once the list is non-empty Clerk rejects any token whose azp
 * is missing, and Clerk omits azp for tokens not minted from a browser origin.
 * Failing open on an unset var keeps a deploy that forgot it from locking every
 * session out. Fill the var in when a second app shares this Clerk instance.
 */
function authorizedParties(configured: string | undefined): string[] | undefined {
	const parties = (configured ?? "")
		.split(",")
		.map((party) => party.trim())
		.filter((party) => party !== "");
	return parties.length === 0 ? undefined : parties;
}

function bearerToken(request: Request): string | null {
	const authorization = request.headers.get("authorization");
	if (authorization === null) {
		return null;
	}

	const match = /^Bearer\s+(.+)$/i.exec(authorization);
	if (match === null || match[1]?.trim() === "") {
		throw new AuthError();
	}
	const token = match[1];
	if (token === undefined) {
		throw new AuthError();
	}
	return token;
}

function shouldStampLastUsed(lastUsedAt: Date | null, now: Date): boolean {
	return (
		lastUsedAt === null ||
		now.getTime() - lastUsedAt.getTime() >= LAST_USED_STAMP_INTERVAL_MS
	);
}

function findJwk(token: string, jwks: TestJwks): JsonWebKey {
	const key = tryFindJwk(token, jwks);
	if (key === null) {
		throw new AuthError();
	}
	return key;
}

function tryFindJwk(token: string, jwks: TestJwks): JsonWebKey | null {
	const header = decodeJwtPart(token.split(".")[0]);
	const kid = typeof header.kid === "string" ? header.kid : null;
	return jwks.keys.find((candidate) => candidate.kid === kid) ?? null;
}

// Cached per isolate. A kid miss refetches so key rotation works, but at most
// once per JWKS_REFETCH_INTERVAL_MS: otherwise a stream of tokens with made-up
// kids would make every request call Clerk, and a Clerk rate limit would then
// break real sign-ins straight after a rotation. A valid new kid seen inside
// the interval is rejected until it passes, which Clerk's practice of
// publishing keys before signing with them makes rare.
const JWKS_REFETCH_INTERVAL_MS = 60 * 1000;
const jwksCache = new Map<string, { jwks: TestJwks; fetchedAt: number }>();

async function findRemoteJwk(
	token: string,
	issuer: string,
	options: AuthOptions
): Promise<JsonWebKey> {
	const url = `${issuer}/.well-known/jwks.json`;
	const now = (options.now?.() ?? new Date()).getTime();
	const cached = jwksCache.get(url);
	if (cached !== undefined) {
		const key = tryFindJwk(token, cached.jwks);
		if (key !== null) {
			return key;
		}
		if (now - cached.fetchedAt < JWKS_REFETCH_INTERVAL_MS) {
			throw new AuthError();
		}
		// Stamp before awaiting so concurrent misses share this one refetch.
		cached.fetchedAt = now;
	}

	const fetchJwks = options.fetchJwks ?? defaultFetchJwks;
	let fresh: TestJwks;
	try {
		fresh = await fetchJwks(url);
	} catch {
		throw new AuthError();
	}
	jwksCache.set(url, { jwks: fresh, fetchedAt: now });
	return findJwk(token, fresh);
}

async function defaultFetchJwks(url: string): Promise<TestJwks> {
	const response = await fetch(url);
	if (!response.ok) {
		throw new AuthError();
	}
	return (await response.json()) as TestJwks;
}

function decodeJwtPart(part: string | undefined): Record<string, unknown> {
	if (part === undefined) {
		throw new AuthError();
	}

	try {
		const normalized = part.replaceAll("-", "+").replaceAll("_", "/");
		const padded = normalized.padEnd(
			normalized.length + ((4 - (normalized.length % 4)) % 4),
			"="
		);
		const parsed: unknown = JSON.parse(atob(padded));
		// `null` and other non-objects are valid JSON but not a JWT header.
		if (typeof parsed !== "object" || parsed === null) {
			throw new AuthError();
		}
		return parsed as Record<string, unknown>;
	} catch {
		throw new AuthError();
	}
}

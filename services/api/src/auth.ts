import { verifyJwt } from "@clerk/backend/jwt";
import { apiKeys, users } from "@uwu/db/schema";
import type { TierKey } from "@uwu/shared";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as z from "zod";
import { insertUserUnlessDeleted } from "./deletion";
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

interface Account {
	userId: string;
	tier: UserTier;
	emailHash: string | null;
	limitedUntil: Date | null;
	suspended: boolean;
}

export type AuthPrincipal =
	| { kind: "anon" }
	| (Account & { kind: "key" })
	| (Account & { kind: "session" });

export interface AuthOptions {
	clerkIssuer?: string;
	jwks?: TestJwks;
	fetchJwks?: (url: string) => Promise<unknown>;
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
				.where(eq(apiKeys.id, row.keyId))
				.run()
		);
	}

	return {
		emailHash: row.emailHash,
		kind: "key",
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

	const token = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim();
	if (!token) {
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
	const header = decodeJwtHeader(token);
	const kid = typeof header.kid === "string" ? header.kid : null;
	return jwks.keys.find((candidate) => candidate.kid === kid) ?? null;
}

// Cached per isolate and refreshed hourly, so a key Clerk withdraws stops
// working. A kid miss refreshes sooner so key rotation works. Once warm, either
// kind of refresh is tried at most once per JWKS_REFETCH_INTERVAL_MS: otherwise
// a stream of tokens with made-up kids would make every request call Clerk, and
// a Clerk rate limit would then break real sign-ins straight after a rotation.
// A valid new kid seen inside the interval is rejected until it passes, which
// Clerk's practice of publishing keys before signing with them makes rare.
const JWKS_REFETCH_INTERVAL_MS = 60 * 1000;
const JWKS_REFRESH_MS = 60 * 60 * 1000;
const jwksCache = new Map<string, { jwks: TestJwks; fetchedAt: number; triedAt: number }>();

const issuerKeys = z.object({
	keys: z.array(z.looseObject({
		kid: z.string().min(1),
		kty: z.literal("RSA"),
		n: z.string().min(1),
		e: z.string().min(1)
	})).min(1)
});

async function findRemoteJwk(
	token: string,
	issuer: string,
	options: AuthOptions
): Promise<JsonWebKey> {
	const url = `${issuer}/.well-known/jwks.json`;
	const now = (options.now?.() ?? new Date()).getTime();
	const cached = jwksCache.get(url);
	const known = cached === undefined ? null : tryFindJwk(token, cached.jwks);
	if (cached !== undefined) {
		if (known !== null && now - cached.fetchedAt < JWKS_REFRESH_MS) {
			return known;
		}
		if (now - cached.triedAt < JWKS_REFETCH_INTERVAL_MS) {
			if (known !== null) return known;
			throw new AuthError();
		}
		// Stamp before awaiting so requests arriving meanwhile use the cache.
		cached.triedAt = now;
	}

	const fetchJwks = options.fetchJwks ?? defaultFetchJwks;
	let jwks: TestJwks;
	try {
		jwks = issuerKeys.parse(await fetchJwks(url));
	} catch {
		// A failed refresh must not sign out a session whose key is known.
		if (known !== null) return known;
		throw new AuthError();
	}
	jwksCache.set(url, { jwks, fetchedAt: now, triedAt: now });
	return findJwk(token, jwks);
}

async function defaultFetchJwks(url: string): Promise<unknown> {
	const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
	if (!response.ok) {
		throw new AuthError();
	}
	return response.json();
}

function decodeJwtHeader(token: string): Record<string, unknown> {
	const [part = ""] = token.split(".", 1);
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

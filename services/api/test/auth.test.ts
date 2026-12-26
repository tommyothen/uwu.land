import {
	createExecutionContext,
	env,
	waitOnExecutionContext
} from "cloudflare:test";
import { apiKeys, deletedUsers, users } from "@uwu/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { authMiddleware, resolveAuth } from "../src/auth";
import { insertUserUnlessDeleted } from "../src/deletion";
import { generateApiKey, hashKey } from "../src/keys";
import type { Env } from "../src/worker";
import { observeD1, resetD1 } from "./helpers/d1";
import { createJwt, testIssuer } from "./helpers/jwt";

type Tier = "free" | "pro";

async function seedUser(
	id = "user_123",
	tier: Tier = "free",
	emailHash: string | null = null,
	limitedUntil: Date | null = null
) {
	const db = drizzle(env.DB);
	await db.insert(users).values({ id, tier, emailHash, limitedUntil }).run();
}

async function seedApiKey({
	id = "key_123",
	userId = "user_123",
	secret = "uwu_testSecret000000000000000000",
	revokedAt = null,
	lastUsedAt = null
}: {
	id?: string;
	userId?: string;
	secret?: string;
	revokedAt?: Date | null;
	lastUsedAt?: Date | null;
} = {}) {
	const db = drizzle(env.DB);
	await db.insert(apiKeys)
		.values({
			id,
			userId,
			name: "Test key",
			keyHash: await hashKey(secret),
			displayPrefix: secret.slice(0, 12),
			revokedAt,
			lastUsedAt
		})
		.run();
	return { id, userId, secret };
}

// Hold the actual bound D1 update until the test chooses to run or drop it.
async function pendingStamp(secret: string, now: Date) {
	let release!: () => void;
	let drop!: () => void;
	const gate = new Promise<void>((resolve, reject) => {
		release = resolve;
		drop = () => reject(new Error("Connection lost"));
	});
	const DB = new Proxy(env.DB, {
		get(target, property) {
			if (property !== "prepare") return Reflect.get(target, property, target);
			return (query: string) => {
				const statement = target.prepare(query);
				if (/^update/i.test(query)) {
					const bind = statement.bind.bind(statement);
					statement.bind = (...params) => {
						const bound = bind(...params);
						const run = bound.run.bind(bound);
						bound.run = async <T>() => {
							await gate;
							return run<T>();
						};
						return bound;
					};
				}
				return statement;
			};
		}
	});
	const work: Promise<unknown>[] = [];
	const auth = await resolveAuth(
		bearer(secret),
		{ ...env, DB },
		{ waitUntil: (promise) => work.push(promise) },
		{ now: () => now }
	);
	expect(auth.kind).toBe("key");
	expect(work).toHaveLength(1);
	return { release, drop, result: work[0] };
}

function withAuthorizedParties(value: string): Env {
	return {
		...(env as Env),
		CLERK_AUTHORIZED_PARTIES: value
	} as unknown as Env;
}

function bearer(secret: string, url = "https://uwu.land/api/v1/me"): Request {
	return new Request(url, {
		headers: { authorization: `Bearer ${secret}` }
	});
}

describe("API key helpers", () => {
	it("generates uwu secrets, SHA-256 hashes, and display prefixes", async () => {
		const key = await generateApiKey();

		expect(key.secret).toMatch(/^uwu_[0-9A-Za-z]{32}$/);
		expect(key.hash).toMatch(/^[0-9a-f]{64}$/);
		expect(key.displayPrefix).toBe(key.secret.slice(0, 12));
		expect(await hashKey(key.secret)).toBe(key.hash);
	});
});

describe("auth middleware", () => {
	beforeEach(async () => {
		await resetD1(env.DB);
	});

	it("resolves absent authorization as anonymous", async () => {
		const ctx = createExecutionContext();

		const auth = await resolveAuth(
			new Request("https://uwu.land/api/v1/links"),
			env as Env,
			ctx
		);

		expect(auth).toEqual({ kind: "anon" });
	});

	it("resolves active API keys and stamps lastUsedAt at most hourly", async () => {
		const limitedUntil = new Date("2026-07-17T10:00:00.000Z");
		await seedUser("user_123", "pro", "email_hash_123", limitedUntil);
		const seeded = await seedApiKey({
			lastUsedAt: new Date("2026-07-10T08:00:00.000Z")
		});
		const ctx = createExecutionContext();
		const now = new Date("2026-07-10T10:00:00.000Z");

		const auth = await resolveAuth(bearer(seeded.secret), env as Env, ctx, {
			now: () => now
		});
		await waitOnExecutionContext(ctx);

		expect(auth).toEqual({
			emailHash: "email_hash_123",
			kind: "key",
			keyId: "key_123",
			limitedUntil,
			suspended: false,
			tier: "pro",
			userId: "user_123"
		});
		const db = drizzle(env.DB);
		const [afterFirstUse] = await db
			.select()
			.from(apiKeys)
			.where(eq(apiKeys.id, "key_123"))
			.all();
		expect(afterFirstUse?.lastUsedAt).toEqual(now);

		const ctx2 = createExecutionContext();
		await resolveAuth(bearer(seeded.secret), env as Env, ctx2, {
			now: () => new Date("2026-07-10T10:30:00.000Z")
		});
		await waitOnExecutionContext(ctx2);

		const [afterSecondUse] = await db
			.select()
			.from(apiKeys)
			.where(eq(apiKeys.id, "key_123"))
			.all();
		expect(afterSecondUse?.lastUsedAt).toEqual(now);
	});

	it.each([null, new Date("2026-07-10T09:00:00Z")])(
		"ignores a delayed stamp after another request updates %s",
		async (lastUsedAt) => {
			await seedUser();
			const { secret } = await seedApiKey({ lastUsedAt });
			const earlier = await pendingStamp(secret, new Date("2026-07-10T10:00:00Z"));
			const now = new Date("2026-07-10T10:00:01Z");
			const later = await pendingStamp(secret, now);

			later.release();
			await expect(later.result).resolves.toMatchObject({ meta: { changes: 1 } });
			earlier.release();
			await expect(earlier.result).resolves.toMatchObject({ meta: { changes: 0 } });
			const [key] = await drizzle(env.DB).select().from(apiKeys);
			expect(key?.lastUsedAt).toEqual(now);
		}
	);

	it("retries a dropped stamp on the next authenticated request", async () => {
		await seedUser();
		const { secret } = await seedApiKey();
		const now = new Date("2026-07-10T10:00:00Z");
		const first = await pendingStamp(secret, now);
		first.drop();
		await expect(first.result).rejects.toThrow();

		const retry = await pendingStamp(secret, now);
		retry.release();
		await expect(retry.result).resolves.toMatchObject({ meta: { changes: 1 } });
		const [key] = await drizzle(env.DB).select().from(apiKeys);
		expect(key?.lastUsedAt).toEqual(now);
	});

	it("rejects revoked and wrong API keys with the error envelope", async () => {
		await seedUser();
		const revoked = await seedApiKey({
			id: "key_revoked",
			secret: "uwu_revoked00000000000000000000",
			revokedAt: new Date("2026-07-10T09:00:00.000Z")
		});
		const app = new Hono<{ Bindings: Env }>();
		app.use("/protected", authMiddleware());
		app.get("/protected", (c) => c.json({ ok: true }));

		const revokedResponse = await app.fetch(
			bearer(revoked.secret, "https://uwu.land/protected"),
			env as Env,
			createExecutionContext()
		);
		const wrongResponse = await app.fetch(
			bearer("uwu_missing00000000000000000000", "https://uwu.land/protected"),
			env as Env,
			createExecutionContext()
		);

		await expect(revokedResponse.json()).resolves.toMatchObject({
			code: "unauthorized",
			status: 401
		});
		expect(revokedResponse.status).toBe(401);
		await expect(wrongResponse.json()).resolves.toMatchObject({
			code: "unauthorized",
			status: 401
		});
		expect(wrongResponse.status).toBe(401);
	});

	it("verifies Clerk session JWTs against an injected JWKS and upserts users", async () => {
		const { jwt, jwks } = await createJwt("user_jwt");
		const ctx = createExecutionContext();

		const auth = await resolveAuth(bearer(jwt), env as Env, ctx, {
			clerkIssuer: testIssuer,
			jwks
		});

		expect(auth).toEqual({
			emailHash: null,
			kind: "session",
			limitedUntil: null,
			suspended: false,
			tier: "free",
			userId: "user_jwt"
		});
		expect(await drizzle(env.DB).select().from(users).all()).toMatchObject([
			{
				id: "user_jwt",
				tier: "free"
			}
		]);
	});

	it("authenticates an existing user without touching users again", async () => {
		const { jwt, jwks } = await createJwt("user_existing_session");
		await seedUser("user_existing_session", "pro");
		const statements: string[] = [];

		const auth = await resolveAuth(
			bearer(jwt),
			observeD1((query) => statements.push(query)),
			createExecutionContext(),
			{ clerkIssuer: testIssuer, jwks }
		);

		expect(auth).toMatchObject({
			kind: "session",
			tier: "pro",
			userId: "user_existing_session"
		});
		expect(statements).toHaveLength(1);
		expect(statements[0]).toMatch(/^select/i);
	});

	it("marks key and session principals of a suspended account", async () => {
		await seedUser("user_123");
		await drizzle(env.DB)
			.update(users)
			.set({ suspendedAt: new Date("2026-11-19T00:00:00.000Z") })
			.where(eq(users.id, "user_123"))
			.run();
		const seeded = await seedApiKey();
		const { jwt, jwks } = await createJwt("user_123");

		const viaKey = await resolveAuth(
			bearer(seeded.secret),
			env as Env,
			createExecutionContext()
		);
		const viaSession = await resolveAuth(
			bearer(jwt),
			env as Env,
			createExecutionContext(),
			{ clerkIssuer: testIssuer, jwks }
		);

		expect(viaKey).toMatchObject({ kind: "key", suspended: true });
		expect(viaSession).toMatchObject({ kind: "session", suspended: true });
	});

	it("rejects a still-valid session JWT for a deleted user without recreating it", async () => {
		const { jwt, jwks } = await createJwt("user_deleted_session");
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_deleted_session", deletedAt: new Date() })
			.run();

		await expect(
			resolveAuth(bearer(jwt), env as Env, createExecutionContext(), {
				clerkIssuer: testIssuer,
				jwks
			})
		).rejects.toThrow("Unauthorized");
		expect(await drizzle(env.DB).select().from(users).all()).toEqual([]);
	});

	it("creates the users row through the guarded session insert", async () => {
		await insertUserUnlessDeleted(env.DB, "user_fresh_session");

		expect(await drizzle(env.DB).select().from(users).all()).toMatchObject([
			{ id: "user_fresh_session", tier: "free" }
		]);
	});

	it("blocks the session insert at statement level when a deletion has committed", async () => {
		// Simulates the TOCTOU the isDeletedUser fast path leaves open: the
		// deletion committed after the check, so only the guard folded into
		// the INSERT itself stands between a stale session and resurrection.
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_raced_session", deletedAt: new Date() })
			.run();

		await insertUserUnlessDeleted(env.DB, "user_raced_session");

		expect(await drizzle(env.DB).select().from(users).all()).toEqual([]);
	});

	it("fetches the issuer JWKS when none is injected", async () => {
		const iss = "https://fetch-once.clerk.test";
		const { jwt, jwks } = await createJwt("user_fetched", iss);
		const fetched: string[] = [];

		const auth = await resolveAuth(
			bearer(jwt),
			env as Env,
			createExecutionContext(),
			{
				clerkIssuer: iss,
				fetchJwks: async (url) => {
					fetched.push(url);
					return jwks;
				}
			}
		);

		expect(auth).toEqual({
			emailHash: null,
			kind: "session",
			limitedUntil: null,
			suspended: false,
			tier: "free",
			userId: "user_fetched"
		});
		expect(fetched).toEqual([`${iss}/.well-known/jwks.json`]);
	});

	it("caches the fetched JWKS across requests", async () => {
		const iss = "https://cache.clerk.test";
		const { jwt, jwks } = await createJwt("user_cached", iss);
		let fetchCount = 0;
		const options = {
			clerkIssuer: iss,
			fetchJwks: async () => {
				fetchCount++;
				return jwks;
			}
		};

		await resolveAuth(bearer(jwt), env as Env, createExecutionContext(), options);
		await resolveAuth(bearer(jwt), env as Env, createExecutionContext(), options);

		expect(fetchCount).toBe(1);
	});

	it("refetches the JWKS for an unknown kid at most once a minute", async () => {
		const iss = "https://rotate.clerk.test";
		const oldKey = await createJwt("user_old", iss, "kid-old");
		const newKey = await createJwt("user_new", iss, "kid-new");
		const unknownKey = await createJwt("user_unknown", iss, "kid-never");
		// The issuer serves the old key first, then rotates to the new key.
		const served = [oldKey.jwks, newKey.jwks, newKey.jwks];
		let fetchCount = 0;
		let now = new Date("2026-07-10T10:00:00.000Z");
		const options = {
			clerkIssuer: iss,
			fetchJwks: async () => {
				const next = served[fetchCount];
				fetchCount++;
				if (next === undefined) {
					throw new Error("unexpected extra fetch");
				}
				return next;
			},
			now: () => now
		};
		const resolve = (jwt: string) =>
			resolveAuth(bearer(jwt), env as Env, createExecutionContext(), options);

		// Primes the cache with the old JWKS.
		await resolve(oldKey.jwt);
		expect(fetchCount).toBe(1);

		// Inside the interval an unknown kid is rejected from the cache alone.
		await expect(resolve(newKey.jwt)).rejects.toThrow("Unauthorized");
		expect(fetchCount).toBe(1);

		// Once the interval passes, the miss refetches and finds the rotated key.
		now = new Date("2026-07-10T10:01:00.000Z");
		expect(await resolve(newKey.jwt)).toMatchObject({
			kind: "session",
			userId: "user_new"
		});
		expect(fetchCount).toBe(2);

		// A flood of made-up kids costs no further fetches until the next minute.
		for (let attempt = 0; attempt < 3; attempt++) {
			await expect(resolve(unknownKey.jwt)).rejects.toThrow("Unauthorized");
		}
		expect(fetchCount).toBe(2);
		now = new Date("2026-07-10T10:02:00.000Z");
		await expect(resolve(unknownKey.jwt)).rejects.toThrow("Unauthorized");
		expect(fetchCount).toBe(3);
	});

	it("accepts a session JWT whose azp is an authorized party", async () => {
		const { jwt, jwks } = await createJwt(
			"user_azp_ok",
			testIssuer,
			"test-key-1",
			"https://app.uwu.land"
		);

		const auth = await resolveAuth(
			bearer(jwt),
			withAuthorizedParties("https://app.uwu.land,http://localhost:3000"),
			createExecutionContext(),
			{ clerkIssuer: testIssuer, jwks }
		);

		expect(auth).toMatchObject({ kind: "session", userId: "user_azp_ok" });
	});

	it("rejects a session JWT minted for a different authorized party", async () => {
		const { jwt, jwks } = await createJwt(
			"user_azp_other_app",
			testIssuer,
			"test-key-1",
			"https://other-app.example"
		);

		await expect(
			resolveAuth(
				bearer(jwt),
				withAuthorizedParties("https://app.uwu.land"),
				createExecutionContext(),
				{ clerkIssuer: testIssuer, jwks }
			)
		).rejects.toThrow("Unauthorized");
		expect(await drizzle(env.DB).select().from(users).all()).toEqual([]);
	});

	it("skips the azp check when CLERK_AUTHORIZED_PARTIES is empty", async () => {
		const { jwt, jwks } = await createJwt("user_azp_off");

		const auth = await resolveAuth(
			bearer(jwt),
			withAuthorizedParties(""),
			createExecutionContext(),
			{ clerkIssuer: testIssuer, jwks }
		);

		expect(auth).toMatchObject({ kind: "session", userId: "user_azp_off" });
	});

	it("rejects invalid Clerk session JWTs with the error envelope", async () => {
		const app = new Hono<{ Bindings: Env }>();
		app.use(
			"/protected",
			authMiddleware({ clerkIssuer: testIssuer, jwks: { keys: [] } })
		);
		app.get("/protected", (c) => c.json({ ok: true }));

		const response = await app.fetch(
			bearer("not-a-jwt", "https://uwu.land/protected"),
			env as Env,
			createExecutionContext()
		);

		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toMatchObject({
			code: "unauthorized",
			status: 401
		});
	});

	it("rejects a JWT whose header is JSON null instead of crashing", async () => {
		const app = new Hono<{ Bindings: Env }>();
		app.use(
			"/protected",
			authMiddleware({ clerkIssuer: testIssuer, jwks: { keys: [] } })
		);
		app.get("/protected", (c) => c.json({ ok: true }));

		const response = await app.fetch(
			bearer(`${btoa("null")}.e30.sig`, "https://uwu.land/protected"),
			env as Env,
			createExecutionContext()
		);

		expect(response.status).toBe(401);
	});
});

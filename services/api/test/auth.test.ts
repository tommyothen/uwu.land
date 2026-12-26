import {
	createExecutionContext,
	env,
	waitOnExecutionContext
} from "cloudflare:test";
import { apiKeys, deletedUsers, users } from "@uwu/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAuth } from "../src/auth";
import { insertUserUnlessDeleted } from "../src/deletion";
import { generateApiKey, hashKey } from "../src/keys";
import { createApp } from "../src/worker";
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

const testSecret = "uwu_testSecret000000000000000000";

async function seedApiKey({ revokedAt, lastUsedAt }: {
	revokedAt?: Date;
	lastUsedAt?: Date;
} = {}) {
	const secret = testSecret;
	await drizzle(env.DB).insert(apiKeys).values({
		id: "key_123",
		userId: "user_123",
		name: "Test key",
		keyHash: await hashKey(secret),
		displayPrefix: secret.slice(0, 12),
		revokedAt,
		lastUsedAt
	}).run();
	return secret;
}

function bearer(secret: string): Request {
	return new Request("https://uwu.land/api/v1/me", {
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

describe("authentication", () => {
	beforeEach(async () => {
		await resetD1(env.DB);
	});

	it("resolves absent authorization as anonymous", async () => {
		const ctx = createExecutionContext();

		const auth = await resolveAuth(
			new Request("https://uwu.land/api/v1/links"),
			env,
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

		const auth = await resolveAuth(bearer(seeded), env, ctx, {
			now: () => now
		});
		await waitOnExecutionContext(ctx);

		expect(auth).toEqual({
			emailHash: "email_hash_123",
			kind: "key",
			limitedUntil,
			suspended: false,
			tier: "pro",
			userId: "user_123"
		});
		const key = drizzle(env.DB).select().from(apiKeys).where(eq(apiKeys.id, "key_123"));
		expect((await key.get())?.lastUsedAt).toEqual(now);

		const ctx2 = createExecutionContext();
		await resolveAuth(bearer(seeded), env, ctx2, {
			now: () => new Date("2026-07-10T10:30:00.000Z")
		});
		await waitOnExecutionContext(ctx2);

		expect((await key.get())?.lastUsedAt).toEqual(now);
	});

	it.each([
		["revoked API key", testSecret],
		["unknown API key", "uwu_missing"],
		["invalid JWT", "not-a-jwt"],
		["null JWT header", `${btoa("null")}.e30.sig`]
	] as const)("returns a 401 envelope from /me for a %s", async (_, token) => {
		await seedUser();
		await seedApiKey({ revokedAt: new Date() });
		const app = createApp({ auth: { clerkIssuer: testIssuer, jwks: { keys: [] } } });
		const response = await app.fetch(bearer(token), env, createExecutionContext());
		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toMatchObject({ code: "unauthorized", status: 401 });
	});

	it("verifies Clerk session JWTs against an injected JWKS and upserts users", async () => {
		const { jwt, jwks } = await createJwt("user_jwt");
		const ctx = createExecutionContext();

		const auth = await resolveAuth(bearer(jwt), env, ctx, {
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
			bearer(seeded),
			env,
			createExecutionContext()
		);
		const viaSession = await resolveAuth(
			bearer(jwt),
			env,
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
			resolveAuth(bearer(jwt), env, createExecutionContext(), {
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
			env,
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

	it("refreshes keys hourly, keeping known ones until a good refresh drops them", async () => {
		const iss = "https://cache.clerk.test";
		const { jwt, jwks } = await createJwt("user_cached", iss, "kid-old");
		const rotated = await createJwt("user_new", iss, "kid-new");
		const fetchJwks = vi.fn()
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(jwks)
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce({ keys: [null] })
			.mockResolvedValueOnce(rotated.jwks);
		let now = Date.now();
		const resolve = () => resolveAuth(bearer(jwt), env, createExecutionContext(), {
			clerkIssuer: iss, fetchJwks, now: () => new Date(now)
		});

		// With nothing cached, a failure does not delay the next attempt.
		await expect(resolve()).rejects.toThrow("Unauthorized");
		await resolve();
		await resolve();
		expect(fetchJwks).toHaveBeenCalledTimes(2);

		// An offline issuer, then a malformed response, each tried once a minute.
		now += 60 * 60_000;
		for (const calls of [3, 4]) {
			await resolve();
			await expect(resolve()).resolves.toMatchObject({ userId: "user_cached" });
			expect(fetchJwks).toHaveBeenCalledTimes(calls);
			now += 60_000;
		}

		await expect(resolve()).rejects.toThrow("Unauthorized");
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
			resolveAuth(bearer(jwt), env, createExecutionContext(), options);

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

	it.each([
		{ parties: "https://app.uwu.land,http://localhost:3000", azp: "https://app.uwu.land", allowed: true },
		{ parties: "https://app.uwu.land", azp: "https://other-app.example", allowed: false },
		{ parties: "", azp: undefined, allowed: true }
	])("checks azp $azp against '$parties'", async ({ parties, azp, allowed }) => {
		const { jwt, jwks } = await createJwt("user_azp", testIssuer, "test-key-1", azp);
		const auth = resolveAuth(bearer(jwt), { ...env, CLERK_AUTHORIZED_PARTIES: parties },
			createExecutionContext(), { clerkIssuer: testIssuer, jwks });
		if (allowed) {
			await expect(auth).resolves.toMatchObject({ kind: "session", userId: "user_azp" });
		} else {
			await expect(auth).rejects.toThrow("Unauthorized");
			expect(await drizzle(env.DB).select().from(users).all()).toEqual([]);
		}
	});
});

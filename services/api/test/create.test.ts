import {
	createExecutionContext,
	env,
	waitOnExecutionContext
} from "cloudflare:test";
import { apiKeys, links, users } from "@uwu/db/schema";
import { TIERS } from "@uwu/shared";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordBannedAttempt } from "../src/abuse";
import { hashKey } from "../src/keys";
import type { Env } from "../src/worker";
import { createWorker } from "../src/worker";
import { observeD1, resetD1 } from "./helpers/d1";
import { clearKv } from "./helpers/kv";
import { type TestFetch, workerFetch } from "./helpers/worker";

/**
 * Object bodies get a Turnstile token so anonymous creates use the homepage
 * quota rather than the keyless one (turnstile.test.ts covers that tier). The
 * test env has no secret, so any token passes.
 */
function createRequest(body: unknown, ip = "203.0.113.10"): Request {
	const withToken =
		typeof body === "object" && body !== null
			? { turnstile_token: "test-token", ...body }
			: body;
	return new Request("https://uwu.land/api/v1/links", {
		cf: {},
		method: "POST",
		headers: {
			"CF-Connecting-IP": ip,
			"content-type": "application/json"
		},
		body: JSON.stringify(withToken)
	});
}

function createAuthedRequest(body: unknown, secret: string): Request {
	const request = createRequest(body);
	request.headers.set("authorization", `Bearer ${secret}`);
	return request;
}

async function seedApiKey(): Promise<string> {
	const secret = "uwu_create000000000000000000000000";
	const db = drizzle(env.DB);
	await db.insert(users).values({ id: "user_create", tier: "free" }).run();
	await db
		.insert(apiKeys)
		.values({
			id: "key_create",
			userId: "user_create",
			name: "Create test",
			keyHash: await hashKey(secret),
			displayPrefix: secret.slice(0, 12)
		})
		.run();
	return secret;
}

async function seedApiKeysForSameAccount(): Promise<{
	first: string;
	second: string;
}> {
	const first = "uwu_quota_first00000000000000000000";
	const second = "uwu_quota_second0000000000000000000";
	const db = drizzle(env.DB);
	await db.insert(users).values({ id: "user_quota", tier: "pro" }).run();
	await db
		.insert(apiKeys)
		.values([
			{
				id: "key_quota_first",
				userId: "user_quota",
				name: "First quota key",
				keyHash: await hashKey(first),
				displayPrefix: first.slice(0, 12)
			},
			{
				id: "key_quota_second",
				userId: "user_quota",
				name: "Second quota key",
				keyHash: await hashKey(second),
				displayPrefix: second.slice(0, 12)
			}
		])
		.run();
	return { first, second };
}

async function seedKeyForUser({
	userId,
	keyId,
	secret,
	emailHash = null,
	limitedUntil = null,
	tier = "pro"
}: {
	userId: string;
	keyId: string;
	secret: string;
	emailHash?: string | null;
	limitedUntil?: Date | null;
	tier?: "free" | "pro";
}): Promise<string> {
	const db = drizzle(env.DB);
	await db.insert(users).values({
		id: userId,
		tier,
		emailHash,
		limitedUntil
	}).run();
	await db.insert(apiKeys).values({
		id: keyId,
		userId,
		name: "Scope test",
		keyHash: await hashKey(secret),
		displayPrefix: secret.slice(0, 12)
	}).run();
	return secret;
}

describe("anonymous link creation", () => {
	beforeEach(async () => {
		await clearKv(env.UWU);
		await clearKv(env.CLICKS);
		await resetD1(env.DB);
		// Durable Object state outlives each test, and most tests here create
		// under example.com, so reset its per-domain anonymous cap.
		await env.ENFORCEMENT.getByName("anon-domain:example.com").clearStoredState();
	});

	it("creates a random slug and the created slug redirects", async () => {
		const response = await workerFetch(
			createRequest({ url: "https://example.com/ok" }),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ slug: string; short_url: string; url: string }>();

		expect(response.status).toBe(201);
		expect(body.url).toBe("https://example.com/ok");
		expect(body.short_url).toBe(`https://uwu.land/${body.slug}`);
		// Publication does not seed the click counter; every reader treats an
		// absent key as zero, and the first click creates it.
		expect(await env.CLICKS.get(body.slug)).toBeNull();

		const redirect = await workerFetch(
			new Request(body.short_url),
			env as Env,
			createExecutionContext()
		);
		expect(redirect.status).toBe(302);
		expect(redirect.headers.get("location")).toBe("https://example.com/ok");
	});

	it.each([{ slug: "custom" }, { external_ref: "campaign" }])(
		"rejects anonymous creates with %o",
		async (fields) => {
			const response = await workerFetch(
				createRequest({ url: "https://example.com/ok", ...fields }),
				env as Env,
				createExecutionContext()
			);
			const body = await response.json<{ code: string; message: string }>();

			expect(response.status).toBe(403);
			expect(body.code).toBe("forbidden");
			expect(body.message).toBe("Custom slugs and external references require an account.");
		}
	);

	it("rejects banned domains", async () => {
		await env.UWU.put("banned:example.com", "1");

		const response = await workerFetch(
			createRequest({ url: "https://sub.example.com/path" }),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(400);
		expect(body.code).toBe("url_banned");
		expect(
			await env.ENFORCEMENT.getByName("abuse:203.0.113.10").isBlocked()
		).toBe(false);
	});

	it("rejects banned campaign paths on any host", async () => {
		const response = await workerFetch(
			createRequest({
				url: "https://abcdef.qwertyu.com/wqamhcsom?r=sCFaNO&t=1792775122"
			}),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(400);
		expect(body.code).toBe("url_banned");
	});

	it("blocks IPs that have been auto-banned from creating links", async () => {
		const ip = "203.0.113.60";
		await Promise.all(
			Array.from({ length: 5 }, () => recordBannedAttempt(env.ENFORCEMENT, ip))
		);
		await env.UWU.put("banned:example.com", "1");

		const response = await workerFetch(
			createRequest({ url: "https://example.com/blocked" }, ip),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(403);
		expect(body.code).toBe("ip_blocked");
	});

	it("does not record normal creates as banned-destination abuse", async () => {
		const ip = "203.0.113.61";

		const response = await workerFetch(
			createRequest({ url: "https://example.com/normal" }, ip),
			env as Env,
			createExecutionContext()
		);

		expect(response.status).toBe(201);
		expect(
			await env.ENFORCEMENT.getByName(`abuse:${ip}`).isBlocked()
		).toBe(false);
	});

	it("blocks an IP after its fifth banned-destination attempt", async () => {
		const ip = "203.0.113.62";

		for (let index = 0; index < 4; index++) {
			await recordBannedAttempt(env.ENFORCEMENT, ip);
		}
		expect(
			await env.ENFORCEMENT.getByName(`abuse:${ip}`).isBlocked()
		).toBe(false);

		await recordBannedAttempt(env.ENFORCEMENT, ip);

		expect(
			await env.ENFORCEMENT.getByName(`abuse:${ip}`).isBlocked()
		).toBe(true);
	});

	it("does not count banned-destination attempts from authenticated callers", async () => {
		const secret = await seedApiKey();
		await env.UWU.put("banned:example.com", "1");
		const ip = "203.0.113.70";

		// Well past the anonymous threshold of 5, all from one shared IP (the
		// Discord-bot case). None of these may accrue an abuse strike.
		for (let index = 0; index < 6; index++) {
			const request = createRequest({ url: "https://example.com/x" }, ip);
			request.headers.set("authorization", `Bearer ${secret}`);
			const response = await workerFetch(
				request,
				env as Env,
				createExecutionContext()
			);
			const body = await response.json<{ code: string }>();
			expect(response.status).toBe(400);
			expect(body.code).toBe("url_banned");
		}

		expect(
			await env.ENFORCEMENT.getByName(`abuse:${ip}`).isBlocked()
		).toBe(false);
	});

	it("counts an authenticated banned-hostname attempt against the create quota", async () => {
		// A dedicated user: the limiter's Durable Object state survives resetD1,
		// so reusing another test's user would inherit its consumed quota.
		const secret = await seedKeyForUser({
			userId: "user_banned_quota",
			keyId: "key_banned_quota",
			secret: "uwu_banned_quota0000000000000000000"
		});
		await env.UWU.put("banned:example.com", "1");
		const quotaFetch = createWorker({ createPerDayLimit: 1 }).fetch as TestFetch;

		const banned = await quotaFetch(
			createAuthedRequest({ url: "https://example.com/banned" }, secret),
			env as Env,
			createExecutionContext()
		);
		const followUp = await quotaFetch(
			createAuthedRequest({ url: "https://not-banned.example/ok" }, secret),
			env as Env,
			createExecutionContext()
		);

		expect(banned.status).toBe(400);
		expect((await banned.json<{ code: string }>()).code).toBe("url_banned");
		expect(followUp.status).toBe(429);
	});

	it("does not consume quota for malformed URLs", async () => {
		const secret = await seedKeyForUser({
			userId: "user_malformed_quota",
			keyId: "key_malformed_quota",
			secret: "uwu_malformed_quota0000000000000000"
		});
		const quotaFetch = createWorker({ createPerDayLimit: 1 }).fetch as TestFetch;

		const malformed = await quotaFetch(
			createAuthedRequest({ url: "https://user:pass@example.com" }, secret),
			env as Env,
			createExecutionContext()
		);
		const followUp = await quotaFetch(
			createAuthedRequest({ url: "https://example.com/fine" }, secret),
			env as Env,
			createExecutionContext()
		);

		expect(malformed.status).toBe(400);
		expect(followUp.status).toBe(201);
	});

	it("does not consume quota for reserved or malformed custom slugs", async () => {
		const secret = await seedKeyForUser({
			userId: "user_slug_quota",
			keyId: "key_slug_quota",
			secret: "uwu_slug_quota000000000000000000000"
		});
		const quotaFetch = createWorker({ createPerDayLimit: 1 }).fetch as TestFetch;

		const reserved = await quotaFetch(
			createAuthedRequest({ url: "https://example.com/a", slug: "api" }, secret),
			env as Env,
			createExecutionContext()
		);
		const malformed = await quotaFetch(
			createAuthedRequest({ url: "https://example.com/b", slug: "no spaces" }, secret),
			env as Env,
			createExecutionContext()
		);
		const followUp = await quotaFetch(
			createAuthedRequest({ url: "https://example.com/c" }, secret),
			env as Env,
			createExecutionContext()
		);

		expect((await reserved.json<{ code: string }>()).code).toBe("slug_reserved");
		expect((await malformed.json<{ code: string }>()).code).toBe("invalid_body");
		expect(followUp.status).toBe(201);
	});

	it("does not report a failed insert as a taken slug", async () => {
		const secret = await seedApiKey();
		// Every query reaches the real database except the links insert, which
		// fails the way an outage would rather than on a constraint.
		const outage: D1Database = Object.assign(Object.create(env.DB), {
			prepare: (query: string) =>
				env.DB.prepare(
					query.startsWith('insert into "links"') ? "SELECT * FROM d1_outage" : query
				)
		});

		const response = await workerFetch(
			createAuthedRequest({ url: "https://example.com/outage", slug: "outage" }, secret),
			{ ...env, DB: outage } as Env,
			createExecutionContext()
		);

		expect(response.status).toBe(500);
	});

	it("does not apply an existing IP block to authenticated callers", async () => {
		const secret = await seedApiKey();
		const ip = "203.0.113.71";
		await Promise.all(
			Array.from({ length: 5 }, () => recordBannedAttempt(env.ENFORCEMENT, ip))
		);
		expect(
			await env.ENFORCEMENT.getByName(`abuse:${ip}`).isBlocked()
		).toBe(true);

		const request = createRequest({ url: "https://not-banned.example/ok" }, ip);
		request.headers.set("authorization", `Bearer ${secret}`);
		const response = await workerFetch(
			request,
			env as Env,
			createExecutionContext()
		);

		expect(response.status).toBe(201);
	});

	it("rejects uwu.land URLs", async () => {
		const response = await workerFetch(
			createRequest({ url: "https://uwu.land/abc" }),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(400);
		expect(body.code).toBe("invalid_body");
	});

	it("rejects uwu.land URLs spelled as a trailing-dot FQDN", async () => {
		const response = await workerFetch(
			createRequest({ url: "https://uwu.land./abc" }),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(400);
		expect(body.code).toBe("invalid_body");
	});

	it("rejects URLs pointing back at the hostname the request arrived on", async () => {
		const host = "uwu-land-api.example-account.workers.dev";
		const request = new Request(`https://${host}/api/v1/links`, {
			method: "POST",
			headers: {
				"CF-Connecting-IP": "203.0.113.87",
				"content-type": "application/json"
			},
			body: JSON.stringify({ url: `https://${host}/abc` })
		});

		const response = await workerFetch(
			request,
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(400);
		expect(body.code).toBe("invalid_body");
	});

	it("bans a trailing-dot FQDN of a banned host and counts the attempt as abuse", async () => {
		const ip = "203.0.113.80";
		await env.UWU.put("banned:example.com", "1");
		for (let index = 0; index < 4; index++) {
			await recordBannedAttempt(env.ENFORCEMENT, ip);
		}

		const response = await workerFetch(
			createRequest({ url: "https://sub.example.com./path" }, ip),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(400);
		expect(body.code).toBe("url_banned");
		expect(await env.ENFORCEMENT.getByName(`abuse:${ip}`).isBlocked()).toBe(
			true
		);
	});

	it("stores the destination with the trailing dot stripped", async () => {
		const ctx = createExecutionContext();
		const response = await workerFetch(
			createRequest({ url: "https://example.com./canonical?q=1" }, "203.0.113.81"),
			env as Env,
			ctx
		);
		const body = await response.json<{ slug: string; url: string }>();
		await waitOnExecutionContext(ctx);
		const [row] = await drizzle(env.DB)
			.select()
			.from(links)
			.where(eq(links.slug, body.slug))
			.all();

		expect(response.status).toBe(201);
		expect(body.url).toBe("https://example.com/canonical?q=1");
		expect(row?.url).toBe("https://example.com/canonical?q=1");
		expect(await env.UWU.get(body.slug)).toBe(
			"https://example.com/canonical?q=1"
		);
	});

	it("rejects a destination whose hostname is nothing but dots", async () => {
		const response = await workerFetch(
			createRequest({ url: "https://./x" }, "203.0.113.82"),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(400);
		expect(body.code).toBe("invalid_body");
	});

	it.each([
		"http://127.0.0.1/",
		"http://10.0.0.1./admin",
		"http://0x7f.1/",
		"http://2130706433/",
		"https://[2001:db8::1]/",
		"https://[::ffff:192.0.2.1]/",
		"http://localhost:8080/",
		"https://intranet/"
	])("rejects the IP-literal or dotless destination %s", async (url) => {
		const secret = await seedApiKey();
		for (const request of [
			createRequest({ url }, "203.0.113.90"),
			createAuthedRequest({ url }, secret)
		]) {
			const response = await workerFetch(
				request,
				env as Env,
				createExecutionContext()
			);
			expect(response.status).toBe(400);
			expect((await response.json<{ code: string }>()).code).toBe("invalid_body");
		}
	});

	it("rejects hosts more than ten labels deep", async () => {
		const deep = await workerFetch(
			createRequest({ url: `https://${"a.".repeat(9)}example.com/` }, "203.0.113.91"),
			env as Env,
			createExecutionContext()
		);
		const limit = await workerFetch(
			createRequest({ url: `https://${"a.".repeat(8)}example.com/` }, "203.0.113.91"),
			env as Env,
			createExecutionContext()
		);

		expect(deep.status).toBe(400);
		expect((await deep.json<{ code: string }>()).code).toBe("invalid_body");
		expect(limit.status).toBe(201);
	});

	it("rejects anonymous links to account-only destinations", async () => {
		for (const url of [
			"https://bit.ly/abc",
			"https://WWW.TinyURL.com./abc",
			"https://user.pages.dev/login"
		]) {
			const response = await workerFetch(
				createRequest({ url }, "203.0.113.92"),
				env as Env,
				createExecutionContext()
			);
			expect(response.status).toBe(403);
			expect((await response.json<{ code: string }>()).code).toBe("forbidden");
		}
	});

	it("only matches account-only destinations as a whole-label suffix", async () => {
		const response = await workerFetch(
			createRequest({ url: "https://pages.dev.evil.com/" }, "203.0.113.93"),
			env as Env,
			createExecutionContext()
		);

		expect(response.status).toBe(201);
	});

	it("lets authenticated callers link to account-only destinations", async () => {
		const secret = await seedApiKey();
		for (const url of ["https://bit.ly/abc", "https://user.pages.dev/"]) {
			const response = await workerFetch(
				createAuthedRequest({ url }, secret),
				env as Env,
				createExecutionContext()
			);
			expect(response.status).toBe(201);
		}
	});

	it("shares the anon daily limit across one IPv6 /64", async () => {
		const ipInSlash64 = (index: number) => `2001:db8:0:7::${(index + 1).toString(16)}`;
		for (let i = 0; i < TIERS.anon.createPerDay; i++) {
			const response = await workerFetch(
				// One domain each, so the per-domain cap stays out of the way.
				createRequest({ url: `https://example-v6-${i}.com/` }, ipInSlash64(i)),
				env as Env,
				createExecutionContext()
			);
			expect(response.status).toBe(201);
		}

		const over = await workerFetch(
			createRequest({ url: "https://example-v6-over.com/" }, "2001:db8:0:7:ffff::1"),
			env as Env,
			createExecutionContext()
		);
		const elsewhere = await workerFetch(
			createRequest({ url: "https://example-v6-elsewhere.com/" }, "2001:db8:0:8::1"),
			env as Env,
			createExecutionContext()
		);

		expect(over.status).toBe(429);
		expect(elsewhere.status).toBe(201);
	});

	it("deduplicates dotted and undotted spellings of one anonymous URL", async () => {
		const first = await workerFetch(
			createRequest({ url: "https://example.com/fqdn" }, "203.0.113.83"),
			env as Env,
			createExecutionContext()
		);
		const second = await workerFetch(
			createRequest({ url: "https://example.com../fqdn" }, "203.0.113.84"),
			env as Env,
			createExecutionContext()
		);

		expect((await first.json<{ slug: string }>()).slug).toBe(
			(await second.json<{ slug: string }>()).slug
		);
	});

	it.each(["populated", "missing"])("defers creation during deletion with %s KV entries", async (state) => {
		const url = "https://example.com/pending-delete";
		const urlHash = await hashKey(url);
		await drizzle(env.DB)
			.insert(links)
			.values({
				slug: "stale",
				url,
				ownerId: null,
				externalRef: null,
				source: "web-anon",
				lifecycleState: "pending_delete",
				urlHash
			})
			.run();

		if (state === "populated") {
			await env.UWU.put(`urlmap:${urlHash}`, "stale");
			await env.UWU.put("stale", url);
		}

		const statements: string[] = [];
		const reads = vi.spyOn(env.UWU, "get");
		const response = await workerFetch(
			createRequest({ url }, "203.0.113.85"),
			observeD1((query) => statements.push(query)),
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		const keys = reads.mock.calls.map(([key]) => key);
		reads.mockRestore();
		expect(keys).toEqual(["banned:example.com"]);
		expect(statements).toHaveLength(1);
		expect(response.status).toBe(503);
		expect(body.code).toBe("publication_pending");
		expect(body).toMatchObject({ message: expect.stringContaining("daily limit") });
	});

	it("does not return a short URL when deletion wins before publication", async () => {
		await env.DB.prepare(`CREATE TRIGGER delete_before_publish AFTER INSERT ON links
			BEGIN DELETE FROM links WHERE slug = NEW.slug; END`).run();
		try {
			const response = await workerFetch(
				createRequest({ url: "https://example.com/withdrawn" }),
				env,
				createExecutionContext()
			);
			expect(response.status).toBe(404);
			await expect(response.json()).resolves.toMatchObject({ code: "not_found" });
		} finally {
			await env.DB.prepare("DROP TRIGGER delete_before_publish").run();
		}
	});

	it("recovers when a generated slug is reserved in D1 but missing from KV", async () => {
		await drizzle(env.DB)
			.insert(links)
			.values({
				slug: "dup",
				url: "https://example.com/reserved",
				ownerId: null,
				externalRef: null,
				source: "web-anon",
				lifecycleState: "pending_publish",
				urlHash: await hashKey("https://example.com/reserved")
			})
			.run();
		const ids = ["dup", "fresh"];
		const collisionFetch = createWorker({
			generateId: () => ids.shift() ?? "spare"
		}).fetch as TestFetch;

		const response = await collisionFetch(
			createRequest({ url: "https://example.com/after-collision" }, "203.0.113.86"),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ slug: string }>();

		expect(response.status).toBe(201);
		expect(body.slug).toBe("fresh");
	});

	it("returns one shared slug for simultaneous creates of the same URL", async () => {
		const responses = await Promise.all([
			workerFetch(
				createRequest({ url: "https://example.com/simultaneous" }, "203.0.113.88"),
				env as Env,
				createExecutionContext()
			),
			workerFetch(
				createRequest({ url: "https://example.com/simultaneous" }, "203.0.113.89"),
				env as Env,
				createExecutionContext()
			)
		]);
		const bodies = await Promise.all(
			responses.map((response) => response.json<{ slug: string }>())
		);

		expect(responses.map(({ status }) => status)).toEqual([201, 201]);
		expect(bodies[0]?.slug).toBe(bodies[1]?.slug);
	});

	it("rejects URLs longer than 2048 characters", async () => {
		const response = await workerFetch(
			createRequest({ url: `https://example.com/${"a".repeat(2029)}` }),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(400);
		expect(body.code).toBe("invalid_body");
	});

	it("rejects URLs containing credentials", async () => {
		const response = await workerFetch(
			createRequest({ url: "https://user:pass@example.com" }),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(400);
		expect(body.code).toBe("invalid_body");
	});

	it("rate limits the create after the anon daily limit from one IP", async () => {
		for (let i = 0; i < TIERS.anon.createPerDay; i++) {
			const response = await workerFetch(
				// One domain each, so the per-domain cap stays out of the way.
				createRequest({ url: `https://example-${i}.com/` }, "203.0.113.31"),
				env as Env,
				createExecutionContext()
			);
			expect(response.status).toBe(201);
		}

		const response = await workerFetch(
			createRequest({ url: "https://example-over.com/" }, "203.0.113.31"),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{
			code: string;
			retry_after: number;
		}>();

		expect(response.status).toBe(429);
		expect(body.code).toBe("rate_limited");
		expect(body.retry_after).toEqual(expect.any(Number));
		expect(body.retry_after).toBeGreaterThanOrEqual(1);
		expect(response.headers.get("Retry-After")).toBe(
			String(body.retry_after)
		);
	});

	it("allows exactly the create maximum under simultaneous requests", async () => {
		let nextId = 0;
		const quotaWorker = createWorker({
			createPerDayLimit: 3,
			generateId: () => `parallel-${nextId++}`
		});
		const quotaFetch = quotaWorker.fetch as TestFetch;
		const responses = await Promise.all(
			Array.from({ length: 10 }, (_, index) =>
				quotaFetch(
					createRequest(
						{ url: `https://example.com/parallel-${index}` },
						"203.0.113.32"
					),
					env as Env,
					createExecutionContext()
				)
			)
		);

		expect(responses.filter((response) => response.status === 201)).toHaveLength(
			3
		);
		expect(responses.filter((response) => response.status === 429)).toHaveLength(
			7
		);
	});

	it("shares an account daily quota across API keys", async () => {
		const keys = await seedApiKeysForSameAccount();
		const quotaWorker = createWorker({ createPerDayLimit: 1 });
		const quotaFetch = quotaWorker.fetch as TestFetch;

		const first = await quotaFetch(
			createAuthedRequest({ url: "https://example.com/quota-first" }, keys.first),
			env as Env,
			createExecutionContext()
		);
		const second = await quotaFetch(
			createAuthedRequest(
				{ url: "https://example.com/quota-second" },
				keys.second
			),
			env as Env,
			createExecutionContext()
		);

		expect(first.status).toBe(201);
		expect(second.status).toBe(429);
	});

	it("shares an identity quota across user ids when email hashes match", async () => {
		const first = await seedKeyForUser({
			userId: "user_identity_first",
			keyId: "key_identity_first",
			secret: "uwu_identity_first00000000000000000",
			emailHash: "shared_identity_hash"
		});
		const second = await seedKeyForUser({
			userId: "user_identity_second",
			keyId: "key_identity_second",
			secret: "uwu_identity_second0000000000000000",
			emailHash: "shared_identity_hash"
		});
		const quotaFetch = createWorker({ createPerDayLimit: 1 }).fetch as TestFetch;

		const firstResponse = await quotaFetch(
			createAuthedRequest({ url: "https://example.com/identity-first" }, first),
			env as Env,
			createExecutionContext()
		);
		const secondResponse = await quotaFetch(
			createAuthedRequest({ url: "https://example.com/identity-second" }, second),
			env as Env,
			createExecutionContext()
		);

		expect(firstResponse.status).toBe(201);
		expect(secondResponse.status).toBe(429);
	});

	it("keeps user-id quotas separate when email hashes are missing", async () => {
		const first = await seedKeyForUser({
			userId: "user_no_identity_first",
			keyId: "key_no_identity_first",
			secret: "uwu_no_identity_first000000000000000"
		});
		const second = await seedKeyForUser({
			userId: "user_no_identity_second",
			keyId: "key_no_identity_second",
			secret: "uwu_no_identity_second00000000000000"
		});
		const quotaFetch = createWorker({ createPerDayLimit: 1 }).fetch as TestFetch;

		const responses = await Promise.all([
			quotaFetch(
				createAuthedRequest({ url: "https://example.com/no-identity-first" }, first),
				env as Env,
				createExecutionContext()
			),
			quotaFetch(
				createAuthedRequest({ url: "https://example.com/no-identity-second" }, second),
				env as Env,
				createExecutionContext()
			)
		]);

		expect(responses.map(({ status }) => status)).toEqual([201, 201]);
	});

	it("enforces and reports the anonymous create limit for a limited user", async () => {
		const secret = await seedKeyForUser({
			userId: "user_limited",
			keyId: "key_limited",
			secret: "uwu_limited000000000000000000000000",
			emailHash: "limited_identity_hash",
			limitedUntil: new Date(Date.now() + 86_400_000)
		});

		for (let index = 0; index < TIERS.anon.createPerDay; index++) {
			const response = await workerFetch(
				createAuthedRequest(
					{ url: `https://example.com/limited-${index}` },
					secret
				),
				env as Env,
				createExecutionContext()
			);
			expect(response.status).toBe(201);
		}

		const overLimit = await workerFetch(
			createAuthedRequest({ url: "https://example.com/limited-over" }, secret),
			env as Env,
			createExecutionContext()
		);
		const usage = await workerFetch(
			new Request("https://uwu.land/api/v1/me", {
				headers: { authorization: `Bearer ${secret}` }
			}),
			env as Env,
			createExecutionContext()
		);
		const usageBody = await usage.json<{
			limits: { createPerDay: number };
		}>();

		expect(overLimit.status).toBe(429);
		expect(usage.status).toBe(200);
		expect(usageBody.limits.createPerDay).toBe(TIERS.anon.createPerDay);
	});

	it("retries generated slug collisions", async () => {
		await env.UWU.put("taken", "https://example.com/taken");
		const ids = ["taken", "fresh"];
		const collisionWorker = createWorker({
			generateId: () => ids.shift() ?? "spare"
		});
		const collisionFetch = collisionWorker.fetch as TestFetch;
		const ctx = createExecutionContext();

		const response = await collisionFetch(
			createRequest({ url: "https://example.com/new" }),
			env as Env,
			ctx
		);
		const body = await response.json<{ slug: string }>();

		expect(response.status).toBe(201);
		expect(body.slug).toBe("fresh");
		await waitOnExecutionContext(ctx);
		expect(await env.UWU.get("fresh")).toBe("https://example.com/new");
	});

	it("deduplicates anonymous creates on normalized URLs", async () => {
		const first = await workerFetch(
			createRequest({ url: "HTTPS://EXAMPLE.com/" }, "203.0.113.40"),
			env as Env,
			createExecutionContext()
		);
		const second = await workerFetch(
			createRequest({ url: "https://example.com" }, "203.0.113.41"),
			env as Env,
			createExecutionContext()
		);

		expect((await first.json<{ slug: string }>()).slug).toBe(
			(await second.json<{ slug: string }>()).slug
		);
	});

	it("records an anonymous create in D1 for abuse visibility", async () => {
		const response = await workerFetch(
			createRequest({ url: "https://example.com/recorded" }, "203.0.113.47"),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ slug: string }>();
		const [row] = await drizzle(env.DB)
			.select()
			.from(links)
			.where(eq(links.slug, body.slug))
			.all();

		expect(row).toMatchObject({
			slug: body.slug,
			url: "https://example.com/recorded",
			ownerId: null,
			externalRef: null,
			source: "web-anon"
		});
	});

	it("does not add a second D1 row for an anonymous dedup hit", async () => {
		await workerFetch(
			createRequest({ url: "https://example.com/only-once" }, "203.0.113.48"),
			env as Env,
			createExecutionContext()
		);
		await workerFetch(
			createRequest({ url: "HTTPS://EXAMPLE.com/only-once#" }, "203.0.113.49"),
			env as Env,
			createExecutionContext()
		);
		const rows = await drizzle(env.DB)
			.select()
			.from(links)
			.where(eq(links.url, "https://example.com/only-once"))
			.all();

		expect(rows).toHaveLength(1);
	});

	it("gives each fragment of one page its own anonymous link", async () => {
		const first = await workerFetch(
			createRequest({ url: "https://example.com/app#/a" }, "203.0.113.50"),
			env as Env,
			createExecutionContext()
		);
		const second = await workerFetch(
			createRequest({ url: "https://example.com/app#/b" }, "203.0.113.51"),
			env as Env,
			createExecutionContext()
		);
		const firstBody = await first.json<{ slug: string }>();
		const secondBody = await second.json<{ slug: string; url: string }>();

		expect(secondBody.slug).not.toBe(firstBody.slug);
		expect(secondBody.url).toBe("https://example.com/app#/b");
		const redirect = await workerFetch(
			new Request(`https://uwu.land/${secondBody.slug}`),
			env as Env,
			createExecutionContext()
		);
		expect(redirect.headers.get("location")).toBe("https://example.com/app#/b");
	});

	it.each(["active", "pending_delete"] as const)("does not reuse a %s legacy link hashed without its fragment", async (lifecycleState) => {
		// Rows hashed before fragments joined the dedupe key share a hash with
		// the fragment-less URL, but redirect to the fragment.
		const legacyHash = await hashKey("https://example.com/legacy");
		await drizzle(env.DB)
			.insert(links)
			.values({
				slug: "legcy",
				url: "https://example.com/legacy#/a",
				ownerId: null,
				externalRef: null,
				source: "web-anon",
				lifecycleState,
				urlHash: legacyHash
			})
			.run();
		await env.UWU.put("legcy", "https://example.com/legacy#/a");
		await env.UWU.put(`urlmap:${legacyHash}`, "legcy");

		const response = await workerFetch(
			createRequest({ url: "https://example.com/legacy" }, "203.0.113.52"),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ slug: string; url: string }>();

		expect(body.slug).not.toBe("legcy");
		expect(body.url).toBe("https://example.com/legacy");
		expect(await env.UWU.get(body.slug)).toBe("https://example.com/legacy");
		expect(await env.UWU.get("legcy")).toBe("https://example.com/legacy#/a");
	});

	it("keeps distinct anonymous URLs separate", async () => {
		const first = await workerFetch(
			createRequest({ url: "https://example.com/one" }, "203.0.113.42"),
			env as Env,
			createExecutionContext()
		);
		const second = await workerFetch(
			createRequest({ url: "https://example.com/two" }, "203.0.113.43"),
			env as Env,
			createExecutionContext()
		);

		expect((await first.json<{ slug: string }>()).slug).not.toBe(
			(await second.json<{ slug: string }>()).slug
		);
	});

	it("points the owner at the reserved slug when publication fails", async () => {
		const secret = await seedApiKey();
		const create = createWorker({ generateId: () => "reserved1" }).fetch as TestFetch;
		await env.DB.prepare(`CREATE TRIGGER fail_activation BEFORE UPDATE OF lifecycle_state ON links
			WHEN NEW.lifecycle_state = 'active' BEGIN SELECT RAISE(ABORT, 'activation failed'); END`).run();
		try {
			const response = await create(
				createAuthedRequest({ url: "https://example.com/reserved" }, secret),
				env,
				createExecutionContext()
			);
			expect(response.status).toBe(503);
			await expect(response.json()).resolves.toMatchObject({
				code: "publication_pending",
				message: expect.stringContaining("GET /api/v1/links/reserved1")
			});
		} finally {
			await env.DB.prepare("DROP TRIGGER fail_activation").run();
		}
	});

	it("still mints a fresh link for an authenticated create", async () => {
		const anonymous = await workerFetch(
			createRequest({ url: "https://example.com/same" }, "203.0.113.44"),
			env as Env,
			createExecutionContext()
		);
		const secret = await seedApiKey();
		const authenticated = await workerFetch(
			createAuthedRequest({ url: "https://example.com/same" }, secret),
			env as Env,
			createExecutionContext()
		);

		expect((await authenticated.json<{ slug: string }>()).slug).not.toBe(
			(await anonymous.json<{ slug: string }>()).slug
		);
	});

	it("republishes the D1-reserved anonymous link when its redirect is missing", async () => {
		const first = await workerFetch(
			createRequest({ url: "https://example.com/stale" }, "203.0.113.45"),
			env as Env,
			createExecutionContext()
		);
		const firstBody = await first.json<{ slug: string }>();
		await env.UWU.delete(firstBody.slug);

		const second = await workerFetch(
			createRequest({ url: "https://example.com/stale" }, "203.0.113.46"),
			env as Env,
			createExecutionContext()
		);
		const secondBody = await second.json<{ slug: string }>();

		expect(secondBody.slug).toBe(firstBody.slug);
		expect(await env.UWU.get(firstBody.slug)).toBe("https://example.com/stale");
		expect(
			await env.UWU.get(`urlmap:${await hashKey("https://example.com/stale")}`)
		).toBe(secondBody.slug);
	});
});

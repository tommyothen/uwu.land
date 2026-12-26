import {
	createExecutionContext,
	env,
	waitOnExecutionContext
} from "cloudflare:test";
import { apiKeys, links, slugTombstones, users } from "@uwu/db/schema";
import type { ListLinksResponse } from "@uwu/shared";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashKey } from "../src/keys";
import { markDomainLinksForDeletion, reconcilePendingLinks } from "../src/link-reconciliation";
import type { Env } from "../src/worker";
import { createWorker } from "../src/worker";
import { observeD1, resetD1 } from "./helpers/d1";
import { createJwt, testIssuer } from "./helpers/jwt";
import { clearKv } from "./helpers/kv";
import { type TestFetch, workerFetch } from "./helpers/worker";

async function seedApiKey({
	userId = "user_owner",
	tier = "free",
	keyId = "key_owner",
	secret = "uwu_owner0000000000000000000000"
}: {
	userId?: string;
	tier?: "free" | "pro";
	keyId?: string;
	secret?: string;
} = {}): Promise<string> {
	const db = drizzle(env.DB);
	await db.insert(users).values({ id: userId, tier }).run();
	await db.insert(apiKeys)
		.values({
			id: keyId,
			userId,
			name: "Test key",
			keyHash: await hashKey(secret),
			displayPrefix: secret.slice(0, 12)
		})
		.run();
	return secret;
}

function jsonRequest(
	path: string,
	body: unknown,
	secret?: string,
	method = "POST"
): Request {
	const headers = new Headers({ "content-type": "application/json" });
	if (secret !== undefined) {
		headers.set("authorization", `Bearer ${secret}`);
	}
	return new Request(`https://uwu.land${path}`, {
		method,
		headers,
		body: JSON.stringify(body)
	});
}

function authedRequest(path: string, secret: string, method = "GET"): Request {
	return new Request(`https://uwu.land${path}`, {
		method,
		headers: { authorization: `Bearer ${secret}` }
	});
}

async function seedLink({
	slug,
	userId = "user_owner",
	url = `https://example.com/${slug}`,
	externalRef = null,
	createdAt,
	clicks = "0",
	source = "api"
}: {
	slug: string;
	userId?: string | null;
	url?: string;
	externalRef?: string | null;
	createdAt: Date;
	clicks?: string;
	source?: "web-anon" | "api" | "dashboard";
}) {
	await drizzle(env.DB)
		.insert(links)
		.values({
			slug,
			url,
			ownerId: userId,
			externalRef,
			source,
			createdAt,
			clicks: Number.parseInt(clicks, 10)
		})
		.run();
	await env.UWU.put(slug, url);
	await env.CLICKS.put(slug, clicks);
}

describe("owned links CRUD", () => {
	beforeEach(async () => {
		await resetD1(env.DB);
		await clearKv(env.UWU);
		await clearKv(env.CLICKS);
	});

	it("creates an owned custom slug with external_ref and writes through to KV", async () => {
		const secret = await seedApiKey({ tier: "pro" });
		const ctx = createExecutionContext();

		const response = await workerFetch(
			jsonRequest(
				"/api/v1/links",
				{
					url: "https://example.com/owned",
					slug: "mine",
					external_ref: "discord:42"
				},
				secret
			),
			env as Env,
			ctx
		);
		await waitOnExecutionContext(ctx);
		const body = await response.json<{
			slug: string;
			short_url: string;
			url: string;
		}>();

		expect(response.status).toBe(201);
		expect(body).toEqual({
			slug: "mine",
			short_url: "https://uwu.land/mine",
			url: "https://example.com/owned"
		});
		expect(await env.UWU.get("mine")).toBe("https://example.com/owned");
		// The click counter key is created by the first click, not by
		// publication, and a never-clicked link still reports zero.
		expect(await env.CLICKS.get("mine")).toBeNull();
		const stats = await workerFetch(
			new Request("https://uwu.land/api/v1/links/mine/stats"),
			env as Env,
			createExecutionContext()
		);
		await expect(stats.json()).resolves.toEqual({ slug: "mine", clicks: 0 });
		expect(await drizzle(env.DB).select().from(links).all()).toMatchObject([
			{
				slug: "mine",
				ownerId: "user_owner",
				externalRef: "discord:42",
				source: "api"
			}
		]);
	});

	it("rejects custom slugs that already exist only in pre-v2 KV", async () => {
		const secret = await seedApiKey();
		await env.UWU.put("legacy", "https://example.com/legacy");

		const response = await workerFetch(
			jsonRequest(
				"/api/v1/links",
				{ url: "https://example.com/new", slug: "legacy" },
				secret
			),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{ code: string }>();

		expect(response.status).toBe(409);
		expect(body.code).toBe("slug_taken");
		expect(await drizzle(env.DB).select().from(links).all()).toHaveLength(0);
	});

	it("lists owned links newest first with external_ref filtering, clicks, and cursors", async () => {
		const secret = await seedApiKey();
		await seedLink({
			slug: "match-old",
			externalRef: "discord:42",
			createdAt: new Date("2026-07-10T09:00:00.000Z"),
			clicks: "3"
		});
		await seedLink({
			slug: "skip-ref",
			externalRef: "discord:99",
			createdAt: new Date("2026-07-10T10:00:00.000Z"),
			clicks: "4"
		});
		await seedLink({
			slug: "match-new",
			externalRef: "discord:42",
			createdAt: new Date("2026-07-10T11:00:00.000Z"),
			clicks: "7"
		});
		for (let i = 0; i < 26; i++) {
			await seedLink({
				slug: `page-${i.toString().padStart(2, "0")}`,
				createdAt: new Date(Date.UTC(2026, 6, 10, 12, i)),
				clicks: String(i)
			});
		}

		const filtered = await workerFetch(
			authedRequest("/api/v1/links?external_ref=discord%3A42", secret),
			env as Env,
			createExecutionContext()
		);
		const filteredBody = await filtered.json<{
			links: Array<{ slug: string; clicks: number; external_ref?: string }>;
		}>();

		expect(filtered.status).toBe(200);
		expect(filteredBody.links).toMatchObject([
			{ slug: "match-new", clicks: 7, external_ref: "discord:42" },
			{ slug: "match-old", clicks: 3, external_ref: "discord:42" }
		]);

		const firstPage = await workerFetch(
			authedRequest("/api/v1/links", secret),
			env as Env,
			createExecutionContext()
		);
		const firstPageBody = await firstPage.json<{
			links: Array<{ slug: string }>;
			cursor?: string;
		}>();
		expect(firstPageBody.links).toHaveLength(25);
		expect(firstPageBody.links[0]?.slug).toBe("page-25");
		expect(firstPageBody.cursor).toEqual(expect.any(String));

		const secondPage = await workerFetch(
			authedRequest(`/api/v1/links?cursor=${firstPageBody.cursor}`, secret),
			env as Env,
			createExecutionContext()
		);
		const secondPageBody = await secondPage.json<{
			links: Array<{ slug: string }>;
			cursor?: string;
		}>();
		expect(secondPageBody.links.map((link) => link.slug)).toContain("match-new");
		expect(secondPageBody.cursor).toBeUndefined();
	});

	it("paginates tied timestamps by slug within an external_ref", async () => {
		const secret = await seedApiKey();
		const createdAt = new Date("2026-07-10T12:00:00Z");
		const path = "/api/v1/links?external_ref=campaign";
		for (let i = 0; i < 26; i++) {
			await seedLink({
				slug: `page-${i.toString().padStart(2, "0")}`,
				externalRef: "campaign",
				createdAt
			});
		}
		await seedLink({ slug: "page-00x", externalRef: "other", createdAt });
		await seedLink({
			slug: "previous",
			externalRef: "campaign",
			createdAt: new Date("2026-07-10T11:59:59Z")
		});

		const first = await workerFetch(
			authedRequest(path, secret),
			env as Env,
			createExecutionContext()
		);
		const { links: firstPage, cursor } = await first.json<ListLinksResponse>();
		expect(firstPage.at(-1)?.slug).toBe("page-01");

		const second = await workerFetch(
			authedRequest(`${path}&cursor=${cursor}`, secret),
			env as Env,
			createExecutionContext()
		);
		const page = await second.json<ListLinksResponse>();
		expect(page.links.map((link) => link.slug)).toEqual(["page-00", "previous"]);
		expect(page.cursor).toBeUndefined();
	});

	it("lists a full page without reading click counters from KV", async () => {
		const secret = await seedApiKey();
		for (let i = 0; i < 25; i++) {
			await seedLink({
				slug: `no-kv-${i.toString().padStart(2, "0")}`,
				createdAt: new Date(Date.UTC(2026, 6, 10, 12, i)),
				clicks: String(i)
			});
		}
		let clickReads = 0;
		const noClickReadsEnv = {
			...env,
			CLICKS: new Proxy(env.CLICKS, {
				get(target, property, receiver) {
					if (property === "get") {
						return () => {
							clickReads++;
							throw new Error("unexpected click KV read");
						};
					}
					return Reflect.get(target, property, receiver);
				}
			})
		} as Env;

		const response = await workerFetch(
			authedRequest("/api/v1/links", secret),
			noClickReadsEnv,
			createExecutionContext()
		);
		const body = await response.json<{
			links: Array<{ slug: string; clicks: number }>;
		}>();

		expect(response.status).toBe(200);
		expect(clickReads).toBe(0);
		expect(body.links).toHaveLength(25);
		expect(body.links[0]).toMatchObject({ slug: "no-kv-24", clicks: 24 });
	});

	it("gets owned link detail and rejects wrong owners", async () => {
		const ownerSecret = await seedApiKey();
		const otherSecret = await seedApiKey({
			userId: "user_other",
			keyId: "key_other",
			secret: "uwu_other0000000000000000000000"
		});
		await seedLink({
			slug: "owned",
			createdAt: new Date("2026-07-10T09:00:00.000Z"),
			clicks: "12"
		});

		const ownResponse = await workerFetch(
			authedRequest("/api/v1/links/owned", ownerSecret),
			env as Env,
			createExecutionContext()
		);
		const ownBody = await ownResponse.json<{ slug: string; clicks: number }>();
		expect(ownResponse.status).toBe(200);
		expect(ownBody).toMatchObject({ slug: "owned", clicks: 12 });

		const wrongOwner = await workerFetch(
			authedRequest("/api/v1/links/owned", otherSecret),
			env as Env,
			createExecutionContext()
		);
		expect(wrongOwner.status).toBe(403);
		await expect(wrongOwner.json()).resolves.toMatchObject({
			code: "forbidden"
		});
	});

	it("hides a deleted link from owner reads while cleanup awaits a retry", async () => {
		const secret = await seedApiKey();
		const path = "/api/v1/links";
		const request = (suffix: string, method = "GET") =>
			workerFetch(authedRequest(path + suffix, secret, method), env, createExecutionContext());
		await seedLink({ slug: "retiring", createdAt: new Date() });
		const failure = vi.spyOn(env.ENFORCEMENT, "getByName").mockImplementationOnce(() => {
			throw new Error("Reconciliation unavailable");
		});
		try {
			expect((await request("/retiring", "DELETE")).status).toBe(204);
		} finally {
			failure.mockRestore();
		}

		expect(await env.DB.prepare("SELECT lifecycle_state FROM links WHERE slug = 'retiring'")
			.first("lifecycle_state")).toBe("pending_delete");
		expect((await request("/retiring")).status).toBe(404);
		await expect((await request("")).json()).resolves.toEqual({ links: [] });
	});

	it("deletes owned links from D1 and KV but rejects anonymous links", async () => {
		const secret = await seedApiKey();
		await seedLink({
			slug: "owned",
			createdAt: new Date("2026-07-10T09:00:00.000Z"),
			clicks: "2"
		});
		await seedLink({
			slug: "anon",
			userId: null,
			source: "web-anon",
			createdAt: new Date("2026-07-10T10:00:00.000Z")
		});

		const anonDelete = await workerFetch(
			authedRequest("/api/v1/links/anon", secret, "DELETE"),
			env as Env,
			createExecutionContext()
		);
		expect(anonDelete.status).toBe(403);

		const ownedDelete = await workerFetch(
			authedRequest("/api/v1/links/owned", secret, "DELETE"),
			env as Env,
			createExecutionContext()
		);
		expect(ownedDelete.status).toBe(204);
		expect(await env.UWU.get("owned")).toBeNull();
		expect(await env.CLICKS.get("owned")).toBeNull();
		expect(
			await drizzle(env.DB).select().from(links).where(eq(links.slug, "owned")).all()
		).toHaveLength(0);
	});

	it("tombstones deleted slugs so nobody, the owner included, can claim them again", async () => {
		const ownerSecret = await seedApiKey();
		const otherSecret = await seedApiKey({
			userId: "user_other",
			keyId: "key_other",
			secret: "uwu_other0000000000000000000000"
		});
		await seedLink({ slug: "Promo", createdAt: new Date("2026-07-10T09:00:00.000Z") });

		const deleted = await workerFetch(
			authedRequest("/api/v1/links/Promo", ownerSecret, "DELETE"),
			env as Env,
			createExecutionContext()
		);
		expect(deleted.status).toBe(204);
		expect(await drizzle(env.DB).select().from(links).all()).toHaveLength(0);
		expect(
			await drizzle(env.DB).select({ slug: slugTombstones.slug }).from(slugTombstones).all()
		).toEqual([{ slug: "Promo" }]);

		for (const secret of [ownerSecret, otherSecret]) {
			const reclaim = await workerFetch(
				jsonRequest("/api/v1/links", { url: "https://example.com/reclaim", slug: "Promo" }, secret),
				env as Env,
				createExecutionContext()
			);
			expect(reclaim.status).toBe(409);
			await expect(reclaim.json()).resolves.toMatchObject({ code: "slug_taken" });
		}
		expect(await drizzle(env.DB).select().from(links).all()).toHaveLength(0);
	});

	it("tombstones slugs that a ban sweep removes", async () => {
		const secret = await seedApiKey();
		await seedLink({ slug: "Banned", url: "https://evil.example/x", createdAt: new Date("2026-07-10T09:00:00.000Z") });

		expect(await markDomainLinksForDeletion(env.DB, ["evil.example"])).toBe(1);
		await reconcilePendingLinks(env as Env);
		expect(await drizzle(env.DB).select().from(links).all()).toHaveLength(0);

		const reclaim = await workerFetch(
			jsonRequest("/api/v1/links", { url: "https://example.com/reclaim", slug: "Banned" }, secret),
			env as Env,
			createExecutionContext()
		);
		expect(reclaim.status).toBe(409);
	});

	it("skips tombstoned slugs when generating random ones", async () => {
		const secret = await seedApiKey();
		await drizzle(env.DB)
			.insert(slugTombstones)
			.values([
				{ slug: "gone1", deletedAt: new Date() },
				{ slug: "gone2", deletedAt: new Date() }
			])
			.run();
		const ids = ["gone1", "fresh1", "gone2", "fresh2"];
		const generatingFetch = createWorker({
			generateId: () => ids.shift() ?? "spare"
		}).fetch as TestFetch;

		const owned = await generatingFetch(
			jsonRequest("/api/v1/links", { url: "https://example.com/owned-random" }, secret),
			env as Env,
			createExecutionContext()
		);
		await expect(owned.json()).resolves.toMatchObject({ slug: "fresh1" });

		// Both generators only check KV, so each create above and below leans on
		// the migration 0010 trigger and its own unique-violation retry.
		const anonymous = await generatingFetch(
			new Request("https://uwu.land/api/v1/links", {
				method: "POST",
				headers: { "CF-Connecting-IP": "203.0.113.70", "content-type": "application/json" },
				body: JSON.stringify({ url: "https://example.com/anon-random" })
			}),
			env as Env,
			createExecutionContext()
		);
		await expect(anonymous.json()).resolves.toMatchObject({ slug: "fresh2" });
	});

	it("treats a slug held only by an unpublished D1 row as taken", async () => {
		const secret = await seedApiKey();
		await drizzle(env.DB)
			.insert(links)
			.values({
				slug: "held",
				url: "https://example.com/held",
				source: "api",
				lifecycleState: "pending_publish"
			})
			.run();
		const ids = ["held", "free1"];
		const generatingFetch = createWorker({
			generateId: () => ids.shift() ?? "spare"
		}).fetch as TestFetch;

		const custom = await generatingFetch(
			jsonRequest("/api/v1/links", { url: "https://example.com/new", slug: "held" }, secret),
			env,
			createExecutionContext()
		);
		expect(custom.status).toBe(409);
		await expect(custom.json()).resolves.toMatchObject({ code: "slug_taken" });

		const random = await generatingFetch(
			jsonRequest("/api/v1/links", { url: "https://example.com/new" }, secret),
			env,
			createExecutionContext()
		);
		expect(random.status).toBe(201);
		await expect(random.json()).resolves.toMatchObject({ slug: "free1" });
	});

	it.each([
		["custom", { url: "https://example.com/down", slug: "down" }],
		["random", { url: "https://example.com/down" }]
	])("answers 500, not 409, when D1 fails a %s slug insert", async (_kind, body) => {
		const secret = await seedApiKey();
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const failingEnv = observeD1((query) => {
			if (/^insert into "links"/i.test(query)) {
				throw new Error("D1_ERROR: storage timed out");
			}
		});

		const response = await workerFetch(
			jsonRequest("/api/v1/links", body, secret),
			failingEnv,
			createExecutionContext()
		);
		logged.mockRestore();

		expect(response.status).toBe(500);
	});

	it("gives a custom slug to exactly one of two concurrent creates", async () => {
		const secret = await seedApiKey();
		const create = (path: string) =>
			workerFetch(
				jsonRequest("/api/v1/links", { url: `https://example.com/${path}`, slug: "race" }, secret),
				env,
				createExecutionContext()
			);

		const responses = await Promise.all([create("first"), create("second")]);

		expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
	});

	it("spends two D1 statements on /me and two on a signed-in create", async () => {
		const { jwt, jwks } = await createJwt("user_owner");
		await drizzle(env.DB).insert(users).values({ id: "user_owner" }).run();
		const sessionFetch = createWorker({ auth: { clerkIssuer: testIssuer, jwks } })
			.fetch as TestFetch;
		const statements: string[] = [];
		const countingEnv = observeD1((query) => statements.push(query));

		const me = await sessionFetch(
			authedRequest("/api/v1/me", jwt),
			countingEnv,
			createExecutionContext()
		);
		expect(me.status).toBe(200);
		expect(statements).toHaveLength(2);

		statements.length = 0;
		// The slug's Durable Object adds two more to publish the link.
		const created = await sessionFetch(
			jsonRequest("/api/v1/links", { url: "https://example.com/counted" }, jwt),
			countingEnv,
			createExecutionContext()
		);
		expect(created.status).toBe(201);
		expect(statements).toHaveLength(2);
	});

	it("returns the authenticated user tier and limits from /me", async () => {
		const secret = await seedApiKey({ tier: "pro" });

		const response = await workerFetch(
			authedRequest("/api/v1/me", secret),
			env as Env,
			createExecutionContext()
		);
		const body = await response.json<{
			user_id: string;
			tier: string;
			limits: { createPerDay: number; apiKeys: number };
		}>();

		expect(response.status).toBe(200);
		expect(body).toMatchObject({
			user_id: "user_owner",
			tier: "pro",
			limits: {
				createPerDay: 10000,
				apiKeys: 10
			}
		});
	});
});

it.each(["banned:evil.com", "urlmap:abc", "ratelimit:abc", "ab", "abcdefghijklmnopq"])(
	"rejects invalid stats slug %s even when its KV key exists",
	async (slug) => {
		await env.UWU.put(slug, "1");
		const ctx = createExecutionContext();
		const response = await workerFetch(
			new Request(`https://uwu.land/api/v1/links/${encodeURIComponent(slug)}/stats`),
			env,
			ctx
		);
		expect(response.status).toBe(404);
		await waitOnExecutionContext(ctx);
	}
);

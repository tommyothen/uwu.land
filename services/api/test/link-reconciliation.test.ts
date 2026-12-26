import { env, runInDurableObject } from "cloudflare:test";
import { links } from "@uwu/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as reconciliation from "../src/link-reconciliation";
import { reconcileLink, reconcileLinkState, reconcilePendingLinks, STUCK_RECONCILE_ATTEMPTS } from "../src/link-reconciliation";
import type { Env } from "../src/worker";
import { resetD1 } from "./helpers/d1";

function barrier() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

function failMutation(namespace: KVNamespace, failure: { at: number; count: number }, beforeFailure: () => Promise<void>): KVNamespace {
	return new Proxy(namespace, {
		get(target, property) {
			if (property === "put" || property === "delete") {
				return async (...args: unknown[]) => {
					failure.count++;
					if (failure.count === failure.at) {
						await beforeFailure();
						throw new Error(`injected KV failure ${failure.at}`);
					}
					return Reflect.apply(Reflect.get(target, property), target, args);
				};
			}
			const value = Reflect.get(target, property);
			return typeof value === "function" ? value.bind(target) : value;
		}
	}) as KVNamespace;
}

async function row(slug: string) {
	const result = await drizzle(env.DB).select().from(links).where(eq(links.slug, slug)).get();
	if (result === undefined) throw new Error(`Missing test link: ${slug}`);
	return result;
}

describe("link reconciliation", () => {
	beforeEach(async () => resetD1(env.DB));

	it("does not publish a stale pending row after deletion", async () => {
		await drizzle(env.DB).insert(links).values({ slug: "stale", url: "https://example.com", source: "web-anon", lifecycleState: "pending_publish" }).run();
		const pending = await row("stale");
		await drizzle(env.DB).update(links).set({ lifecycleState: "pending_delete" }).where(eq(links.slug, pending.slug)).run();
		await reconcileLink(env as Env, pending);
		expect(await env.UWU.get(pending.slug)).toBeNull();
		await reconcileLink(env as Env, pending);
		expect(await env.UWU.get(pending.slug)).toBeNull();
	});

	it("does not clean up KV from a stale deletion snapshot", async () => {
		await drizzle(env.DB).insert(links).values({ slug: "stale-delete", url: "https://example.com", source: "web-anon", lifecycleState: "pending_delete" }).run();
		const pending = await row("stale-delete");
		await drizzle(env.DB).update(links).set({ lifecycleState: "active" }).where(eq(links.slug, pending.slug)).run();
		await env.UWU.put(pending.slug, pending.url);
		await reconcileLink(env as Env, pending);
		expect(await env.UWU.get(pending.slug)).toBe(pending.url);
		expect((await row(pending.slug)).lifecycleState).toBe("active");
	});

	it("keeps deletion reserved until an in-flight publication is cleaned up", async () => {
		await drizzle(env.DB).insert(links).values({ slug: "racing", url: "https://example.com", source: "web-anon", lifecycleState: "pending_publish", urlHash: "racing-hash" }).run();
		const put = env.UWU.put.bind(env.UWU);
		const spy = vi.spyOn(env.UWU, "put").mockImplementationOnce(async (...args) => {
			expect((await row("racing")).lifecycleState).toBe("pending_publish");
			await drizzle(env.DB).update(links).set({ lifecycleState: "pending_delete" }).where(eq(links.slug, "racing")).run();
			await put(...args);
		});
		try {
			await reconcileLinkState(env, "racing");
			expect(await env.UWU.get("racing")).toBeNull();
			expect(await env.UWU.get("urlmap:racing-hash")).toBeNull();
			expect(await drizzle(env.DB).select().from(links).where(eq(links.slug, "racing")).get()).toBeUndefined();
		} finally {
			spy.mockRestore();
		}
	});

	it("reads the replacement row instead of publishing a stale snapshot", async () => {
		await drizzle(env.DB).insert(links).values({ slug: "reused", url: "https://old.example/", source: "web-anon", lifecycleState: "pending_delete" }).run();
		const stale = { ...await row("reused"), lifecycleState: "pending_publish" as const };
		await reconcileLink(env, await row("reused"));
		// Deleting the row tombstones the slug; clear it so the replacement can
		// land, as a slug deleted before migration 0010 still could.
		await env.DB.prepare("DELETE FROM slug_tombstones WHERE slug = 'reused'").run();
		await drizzle(env.DB).insert(links).values({ slug: "reused", url: "https://new.example/", source: "web-anon", lifecycleState: "pending_publish" }).run();
		await reconcileLink(env, stale);
		expect(await env.UWU.get("reused")).toBe("https://new.example/");
	});

	// A ban swept between createLink's check and its insert misses the row, so
	// publication checks again.
	it("deletes a pending row whose destination was banned instead of publishing it", async () => {
		await env.UWU.put("banned:late.example", "1");
		try {
			await drizzle(env.DB).insert(links).values({ slug: "late", url: "https://www.late.example/x", source: "web-anon", lifecycleState: "pending_publish", urlHash: "late-hash" }).run();
			await reconcileLinkState(env, "late");
			expect(await env.UWU.get("late")).toBeNull();
			expect(await env.UWU.get("urlmap:late-hash")).toBeNull();
			expect(await drizzle(env.DB).select().from(links).where(eq(links.slug, "late")).get()).toBeUndefined();
		} finally {
			await env.UWU.delete("banned:late.example");
		}
	});

	it("serialises overlapping reconciliations and continues after a failure", async () => {
		const stub = env.ENFORCEMENT.getByName("link:queue-test");
		await runInDurableObject(stub, async (instance) => {
			const entered = barrier();
			const release = barrier();
			const spy = vi.spyOn(reconciliation, "reconcileLinkState")
				.mockImplementationOnce(async () => {
					entered.resolve();
					await release.promise;
					throw new Error("interrupted publication");
				})
				.mockResolvedValueOnce();
			const first = expect(instance.reconcileLink("queue-test")).rejects.toThrow("interrupted publication");
			await entered.promise;
			const second = instance.reconcileLink("queue-test");
			try {
				await Promise.resolve();
				expect(spy).toHaveBeenCalledTimes(1);
			} finally {
				release.resolve();
				await Promise.all([first, second]);
				spy.mockRestore();
			}
		});
	});

	it("shares one fresh read for deletes queued during publication", async () => {
		const slug = "queue-delete";
		const stub = env.ENFORCEMENT.getByName(`link:${slug}`);
		const db = drizzle(env.DB);
		await db.insert(links).values({ slug, url: "https://example.com", source: "web-anon", lifecycleState: "pending_publish" }).run();
		const published = barrier();
		const release = barrier();
		const read = reconciliation.reconcileLinkState;
		const spy = vi.spyOn(reconciliation, "reconcileLinkState")
			.mockImplementationOnce(async (...args) => {
				const result = await read(...args);
				published.resolve();
				await release.promise;
				return result;
			});
		try {
			const publication = stub.reconcileLink(slug);
			await runInDurableObject(stub, () => published.promise);
			await env.ENFORCEMENT.getByName("link:independent").reconcileLink("independent");
			await db.update(links).set({ lifecycleState: "pending_delete" }).where(eq(links.slug, slug)).run();
			const queued = Array.from({ length: 8 }, () => stub.reconcileLink(slug));
			// RPCs on one stub arrive in order. Release only after the burst is queued.
			await runInDurableObject(stub, () => {
				expect(spy.mock.calls.map(([, key]) => key)).toEqual([slug, "independent"]);
				release.resolve();
			});
			await Promise.all([publication, ...queued]);
			expect(spy.mock.calls.map(([, key]) => key)).toEqual([slug, "independent", slug]);
			expect(await env.UWU.get(slug)).toBeNull();
			expect(await db.select().from(links).where(eq(links.slug, slug)).get()).toBeUndefined();
		} finally {
			await runInDurableObject(stub, () => release.resolve());
			spy.mockRestore();
		}
	});

	it("isolates consecutive dropped writes and rereads for a delete queued during recovery", async () => {
		const slug = "queue-retry";
		await drizzle(env.DB).insert(links).values({ slug, url: "https://example.com", source: "web-anon", lifecycleState: "pending_publish" }).run();
		await runInDurableObject(env.ENFORCEMENT.getByName(`link:${slug}`), async (instance) => {
			const read = reconciliation.reconcileLinkState;
			const recovered = barrier();
			const release = barrier();
			const dropWrite: typeof read = (storage, key) => read({
				...storage,
				UWU: failMutation(storage.UWU, { at: 1, count: 0 }, async () => {})
			}, key);
			const spy = vi.spyOn(reconciliation, "reconcileLinkState")
				.mockImplementationOnce(dropWrite)
				.mockImplementationOnce(dropWrite)
				.mockImplementationOnce(async (...args) => {
					const result = await read(...args);
					recovered.resolve();
					await release.promise;
					return result;
				});
			try {
				const burst = Promise.allSettled(Array.from({ length: 8 }, () => instance.reconcileLink(slug)));
				await recovered.promise;
				expect(await row(slug)).toMatchObject({ lifecycleState: "active", reconcileAttempts: 2 });
				await drizzle(env.DB).update(links).set({ lifecycleState: "pending_delete" }).where(eq(links.slug, slug)).run();
				const deletion = instance.reconcileLink(slug);
				release.resolve();
				const results = await burst;
				await deletion;
				for (const result of results.slice(0, 2)) {
					expect(result).toMatchObject({ status: "rejected", reason: new Error("injected KV failure 1") });
				}
				expect(results.slice(2).every((result) => result.status === "fulfilled")).toBe(true);
				expect(spy).toHaveBeenCalledTimes(4);
				expect(await env.UWU.get(slug)).toBeNull();
			} finally {
				release.resolve();
				spy.mockRestore();
			}
		});
	});

	// Publication makes two KV mutations: the slug and the urlmap entry.
	for (const boundary of [1, 2]) {
		it(`replays publication after KV mutation ${boundary} fails`, async () => {
			await drizzle(env.DB).insert(links).values({ slug: `pub-${boundary}`, url: "https://example.com/pub", ownerId: null, externalRef: null, source: "web-anon", lifecycleState: "pending_publish", urlHash: `hash-${boundary}` }).run();
			const pending = await row(`pub-${boundary}`);
			const failure = { at: boundary, count: 0 };
			const beforeFailure = async () => {
				expect((await row(pending.slug)).lifecycleState).toBe("pending_publish");
			};
			await expect(reconcileLinkState({ DB: env.DB, UWU: failMutation(env.UWU, failure, beforeFailure), CLICKS: failMutation(env.CLICKS, failure, beforeFailure), CLICK_COUNTER: env.CLICK_COUNTER }, pending.slug)).rejects.toThrow("injected KV failure");
			await reconcileLink(env as Env, pending);
			expect((await row(pending.slug)).lifecycleState).toBe("active");
			expect(await env.UWU.get(pending.slug)).toBe(pending.url);
			expect(await env.CLICKS.get(pending.slug)).toBeNull();
			expect(await env.UWU.get(`urlmap:${pending.urlHash}`)).toBe(pending.slug);
		});
	}

	for (const boundary of [1, 2, 3]) {
		it(`replays deletion after KV mutation ${boundary} fails`, async () => {
			const slug = `del-${boundary}`;
			await drizzle(env.DB).insert(links).values({ slug, url: "https://example.com/del", ownerId: null, externalRef: null, source: "web-anon", lifecycleState: "pending_delete", urlHash: `del-hash-${boundary}` }).run();
			await env.UWU.put(slug, "https://example.com/del");
			await env.CLICKS.put(slug, "4");
			await env.CLICK_COUNTER.getByName(slug).increment(slug);
			await env.UWU.put(`urlmap:del-hash-${boundary}`, slug);
			const failure = { at: boundary, count: 0 };
			const beforeFailure = async () => {
				expect((await row(slug)).lifecycleState).toBe("pending_delete");
			};
			await expect(reconcileLinkState({ DB: env.DB, UWU: failMutation(env.UWU, failure, beforeFailure), CLICKS: failMutation(env.CLICKS, failure, beforeFailure), CLICK_COUNTER: env.CLICK_COUNTER }, slug)).rejects.toThrow("injected KV failure");
			expect((await row(slug)).lifecycleState).toBe("pending_delete");
			await reconcileLink(env as Env, await row(slug));
			expect(await drizzle(env.DB).select().from(links).where(eq(links.slug, slug)).get()).toBeUndefined();
			expect(await env.UWU.get(slug)).toBeNull();
			expect(await env.CLICKS.get(slug)).toBeNull();
			await runInDurableObject(env.CLICK_COUNTER.getByName(slug), async (_, state) => {
				expect(state.storage.kv.get("hits")).toBeUndefined();
			});
		});
	}

	it("lets healthy rows past permanently failing ones and flags the stuck rows", async () => {
		// A full batch of rows that have failed for hours, ahead of a fresh publish
		// in the index's natural (pending_delete first) order. Half are one failure
		// short of stuck and half fail for the 12th time in this run.
		await env.DB.prepare(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
			 INSERT INTO links (slug, url, source, lifecycle_state, reconcile_attempts, last_reconcile_at, created_at)
			 SELECT 'stuck-' || i, 'https://example.com/', 'web-anon', 'pending_delete', CASE WHEN i <= 50 THEN ? ELSE ? END, ?, 0 FROM n`
		).bind(STUCK_RECONCILE_ATTEMPTS - 2, STUCK_RECONCILE_ATTEMPTS - 1, Math.floor(Date.now() / 1000)).run();
		await drizzle(env.DB).insert(links).values({ slug: "fresh", url: "https://example.com/fresh", source: "web-anon", lifecycleState: "pending_publish" }).run();
		const attempted: string[] = [];
		const ENFORCEMENT = {
			getByName: () => ({
				reconcileLink: async (slug: string) => {
					attempted.push(slug);
					if (slug.startsWith("stuck-")) throw new Error("permanent failure");
				}
			})
		} as unknown as Env["ENFORCEMENT"];
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await reconcilePendingLinks({ DB: env.DB, ENFORCEMENT });
			expect(attempted).toHaveLength(100);
			expect(attempted).toContain("fresh");
			const warning = JSON.parse(String(warn.mock.calls[0]?.[0]));
			// The fewer-attempt half goes first, leaving room for 49 of the rest.
			expect(warning).toMatchObject({ event: "link_reconciliation_stuck", count: 49 });
		} finally {
			warn.mockRestore();
			error.mockRestore();
		}
	});
});

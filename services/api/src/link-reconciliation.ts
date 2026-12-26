import { links } from "@uwu/db/schema";
import { and, asc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { isBannedHostname, isBannedPath } from "./banned";
import { canonicalHostname } from "./normalize";
import type { Env } from "./worker";

type LinkRow = typeof links.$inferSelect;
type LinkStorage = Pick<Env, "DB" | "UWU" | "CLICKS" | "CLICK_COUNTER">;

type LinkOutcome = "active" | "deleted" | "banned";

export async function reconcileLink(env: Pick<Env, "ENFORCEMENT">, row: Pick<LinkRow, "slug">): Promise<LinkOutcome> {
	return env.ENFORCEMENT.getByName(`link:${row.slug}`).reconcileLink(row.slug);
}

/** Called only inside the slug's Durable Object queue. Read fresh state after queuing. */
export async function reconcileLinkState(env: LinkStorage, slug: string): Promise<LinkOutcome> {
	const db = drizzle(env.DB);
	const row = await db.select({
		slug: links.slug,
		url: links.url,
		urlHash: links.urlHash,
		lifecycleState: links.lifecycleState
	}).from(links).where(eq(links.slug, slug)).get();
	if (row === undefined) return "deleted";
	if (row.lifecycleState === "active") return "active";
	let banned = false;
	try {
		if (row.lifecycleState === "pending_publish") {
			// createLink checks bans before its insert, so a ban written and swept
			// in between would miss this row. Every publication passes through
			// here, so checking again closes that gap. A banned row joins the
			// deletion below instead of being published.
			banned = await isBannedDestination(env.UWU, row.url);
			if (banned) {
				await db.update(links).set({ lifecycleState: "pending_delete" })
					.where(and(eq(links.slug, slug), eq(links.lifecycleState, "pending_publish"))).run();
			} else {
				await env.UWU.put(row.slug, row.url);
				if (row.urlHash !== null) await env.UWU.put(`urlmap:${row.urlHash}`, row.slug);
				const result = await db.update(links)
					.set({ lifecycleState: "active", lastReconcileAt: new Date(), lastReconcileError: null })
					.where(and(eq(links.slug, slug), eq(links.lifecycleState, "pending_publish"))).run();
				if (result.meta.changes !== 0) return "active";
				// A delete may mark the row while publication awaits KV. Finish that
				// deletion before releasing the queue or freeing the slug for reuse.
			}
		}
		await removeLinkKv(env, row);
		await db.delete(links)
			.where(and(eq(links.slug, slug), eq(links.lifecycleState, "pending_delete"))).run();
		return banned ? "banned" : "deleted";
	} catch (error) {
		// Pending state survives both exceptions and termination of the invocation.
		await db.update(links).set({
			reconcileAttempts: sql`${links.reconcileAttempts} + 1`,
			lastReconcileAt: new Date(),
			lastReconcileError: error instanceof Error ? error.message.slice(0, 500) : "Unknown reconciliation error"
		}).where(eq(links.slug, slug)).run();
		throw error;
	}
}

async function isBannedDestination(kv: KVNamespace, url: string): Promise<boolean> {
	if (!URL.canParse(url)) return false;
	const destination = new URL(url);
	return isBannedPath(destination.pathname) || (await isBannedHostname(kv, canonicalHostname(destination.hostname)));
}

async function removeLinkKv(env: Pick<Env, "UWU" | "CLICKS" | "CLICK_COUNTER">, row: Pick<LinkRow, "slug" | "urlHash">): Promise<void> {
	await env.UWU.delete(row.slug);
	// Clear both the legacy and current counters so a reused slug starts at zero.
	await env.CLICKS.delete(row.slug);
	await env.CLICK_COUNTER.getByName(row.slug).reset();
	if (row.urlHash !== null) {
		const key = `urlmap:${row.urlHash}`;
		if ((await env.UWU.get(key)) === row.slug) await env.UWU.delete(key);
	}
}

// From a row's 12th failed attempt onwards, every failure also logs a distinct
// link_reconciliation_stuck warning. At the 5-minute
// cron that is roughly an hour of failures for a row retried every run.
export const STUCK_RECONCILE_ATTEMPTS = 12;

export async function reconcilePendingLinks(env: Pick<Env, "DB" | "ENFORCEMENT">): Promise<void> {
	// Listing the pending states rather than negating "active" keeps the scan on
	// links_lifecycle_idx; SQLite cannot use an index for an inequality here.
	// Fewest attempts first, then least recently tried (never-tried NULLs sort
	// first), so rows that keep failing back off behind healthy ones instead of
	// filling the batch on every run.
	const rows = await drizzle(env.DB).select({ slug: links.slug, reconcileAttempts: links.reconcileAttempts }).from(links)
		.where(inArray(links.lifecycleState, ["pending_publish", "pending_delete"]))
		.orderBy(asc(links.reconcileAttempts), asc(links.lastReconcileAt))
		.limit(100).all();
	const results = await Promise.allSettled(rows.map((row) => reconcileLink(env, row)));
	const failed = rows.filter((_row, index) => results[index]?.status === "rejected");
	if (failed.length === 0) return;
	console.error(JSON.stringify({ event: "link_reconciliation_failed", failures: failed.length, attempted: rows.length }));
	// reconcileAttempts was read before this run's failure incremented it.
	const stuck = failed.filter((row) => row.reconcileAttempts + 1 >= STUCK_RECONCILE_ATTEMPTS);
	if (stuck.length > 0) {
		console.warn(JSON.stringify({ event: "link_reconciliation_stuck", count: stuck.length, slugs: stuck.slice(0, 20).map((row) => row.slug) }));
	}
}

const SWEEP_PAGE_SIZE = 720;
// D1 caps a statement at 100 bound parameters: two per link, two for the states.
const UPDATE_BATCH_SIZE = 45;

/**
 * Hands every live link whose host is one of `domains`, or a subdomain of one,
 * to the reconciler by marking it `pending_delete`. Used when a domain is
 * banned, so links created before the ban stop redirecting on the next cron
 * pass. Returns how many rows were marked.
 */
export async function markDomainLinksForDeletion(db: D1Database, domains: readonly string[]): Promise<number> {
	if (domains.length === 0) return 0;
	const banned = new Set(domains);
	const orm = drizzle(db);
	let marked = 0;
	let cursor = "";
	for (;;) {
		// Only the update checks the state: filtering here too would let SQLite pick
		// the lifecycle index and sort every live link for each page.
		const page = await orm.select({ slug: links.slug, url: links.url }).from(links)
			.where(gt(links.slug, cursor)).orderBy(asc(links.slug)).limit(SWEEP_PAGE_SIZE).all();
		const matches = page.filter(({ url }) => hasBannedHost(url, banned));
		for (let index = 0; index < matches.length; index += UPDATE_BATCH_SIZE) {
			// Matches the URL as well as the slug: a slug freed and reused since the
			// read now points somewhere else, and must not be marked.
			const result = await orm.update(links).set({ lifecycleState: "pending_delete" })
				.where(and(
					inArray(links.lifecycleState, ["active", "pending_publish"]),
					or(...matches.slice(index, index + UPDATE_BATCH_SIZE)
						.map(({ slug, url }) => and(eq(links.slug, slug), eq(links.url, url))))
				)).run();
			marked += result.meta.changes;
		}
		const last = page.at(-1);
		if (last === undefined || page.length < SWEEP_PAGE_SIZE) return marked;
		cursor = last.slug;
	}
}

function hasBannedHost(url: string, banned: ReadonlySet<string>): boolean {
	if (!URL.canParse(url)) return false;
	const labels = canonicalHostname(new URL(url).hostname).split(".");
	return labels.some((_label, index) => banned.has(labels.slice(index).join(".")));
}

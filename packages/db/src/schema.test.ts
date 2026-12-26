import { readdirSync, readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { describe, expect, it } from "vitest";
import { links, pendingLink } from "./schema";

function createSqlite() {
	const sqlite = new Database(":memory:");
	sqlite.pragma("foreign_keys = ON");
	const migrationsDirectory = new URL("../migrations/", import.meta.url);
	for (const migration of readdirSync(migrationsDirectory)
		.filter((file) => file.endsWith(".sql"))
		.sort()) {
		const sql = readFileSync(new URL(migration, migrationsDirectory), "utf8");
		sqlite.exec(sql.replaceAll("--> statement-breakpoint", ""));
	}
	return sqlite;
}

function seedOwnedLinks(sqlite: Database.Database) {
	const insertUser = sqlite.prepare(
		"INSERT INTO users (id, tier, created_at) VALUES (?, 'free', ?)"
	);
	const insertLink = sqlite.prepare(
		"INSERT INTO links (slug, url, owner_id, external_ref, source, created_at) VALUES (?, ?, ?, ?, 'api', ?)"
	);
	sqlite.transaction(() => {
		for (let owner = 0; owner < 4; owner += 1) {
			const ownerId = `owner_${owner}`;
			insertUser.run(ownerId, 1_700_000_000 + owner);
			for (let link = 0; link < 250; link += 1) {
				insertLink.run(
					`slug_${owner}_${link.toString().padStart(4, "0")}`,
					`https://example.com/${owner}/${link}`,
					ownerId,
					`ref_${link % 5}`,
					1_700_000_000 + Math.floor(link / 3)
				);
			}
		}
	})();
	sqlite.exec("ANALYZE");
}

function expectIndexPlan(
	sqlite: Database.Database,
	query: string,
	params: unknown[],
	indexName: string
) {
	const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as Array<{
		detail: string;
	}>;
	const details = plan.map(({ detail }) => detail);

	expect(details).toEqual(
		expect.arrayContaining([
			expect.stringContaining(`SEARCH links USING INDEX ${indexName}`)
		])
	);
	expect(details.join("\n")).not.toContain("USE TEMP B-TREE");
}

const insertApiKey = (id: string, userId: string, hash: string) =>
	`INSERT INTO api_keys (id, user_id, name, key_hash, display_prefix, created_at) VALUES ('${id}', '${userId}', 'Bot', '${hash}', 'uwu_', 1)`;
const insertLink = (slug: string, ownerId: string) =>
	`INSERT INTO links (slug, url, owner_id, source, created_at) VALUES ('${slug}', 'https://example.com', '${ownerId}', 'api', 1)`;
const insertCustomer = (userId: string, customerId: string) =>
	`INSERT INTO stripe_customers (user_id, customer_id, created_at) VALUES ('${userId}', '${customerId}', 1)`;
const insertSubscription = (eventId: string) =>
	`INSERT INTO stripe_subscriptions (id, customer_id, price_id, user_id, status, event_timestamp, event_id) VALUES ('sub_1', 'cus_1', 'price_1', 'user_1', 'active', 1, '${eventId}')`;
const insertLifetimePurchase = (eventId: string) =>
	`INSERT INTO stripe_lifetime_purchases (id, payment_intent_id, customer_id, price_id, user_id, status, event_timestamp, event_id) VALUES ('cs_1', 'pi_1', 'cus_1', 'price_1', 'user_1', 'paid', 1, '${eventId}')`;
const insertDeletedUser = (userId: string) =>
	`INSERT INTO deleted_users (user_id, deleted_at) VALUES ('${userId}', 1)`;

describe("schema", () => {
	it("reads pending links in retry order without sorting the backlog", () => {
		const sqlite = createSqlite();
		const query = drizzle(sqlite).select().from(links).where(pendingLink)
			.orderBy(links.reconcileAttempts, links.lastReconcileAt).limit(100).toSQL();
		const plan = sqlite.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${query.sql}`)
			.all(...query.params)
			.map(({ detail }) => detail)
			.join("\n");
		expect(plan).toContain("USING INDEX links_pending_retry_idx");
		expect(plan).not.toContain("USE TEMP B-TREE");
		sqlite.close();
	});

	it("checks both Stripe event references by index during retention", () => {
		const sqlite = createSqlite();
		sqlite.exec(`
			INSERT INTO stripe_webhook_events (id, event_timestamp, processed_at)
			VALUES ('subscription', 1, 1), ('purchase', 1, 1), ('expired', 1, 1), ('cutoff', 1, 2);
			${insertSubscription("subscription")};
			${insertLifetimePurchase("purchase")};
		`);

		const purge = `DELETE FROM stripe_webhook_events WHERE processed_at < ?
			AND NOT EXISTS (SELECT 1 FROM stripe_subscriptions WHERE event_id = stripe_webhook_events.id)
			AND NOT EXISTS (SELECT 1 FROM stripe_lifetime_purchases WHERE event_id = stripe_webhook_events.id)`;
		const plan = sqlite.prepare<[number], { detail: string }>(`EXPLAIN QUERY PLAN ${purge}`)
			.all(2)
			.map(({ detail }) => detail)
			.join("\n");
		for (const table of ["stripe_subscriptions", "stripe_lifetime_purchases"]) {
			expect(plan).toContain(`SEARCH ${table} USING COVERING INDEX ${table}_event_idx (event_id=?)`);
			expect(plan).not.toContain(`SCAN ${table}`);
		}

		expect(sqlite.prepare(`${purge} RETURNING id`).all(2)).toEqual([{ id: "expired" }]);
		expect(sqlite.pragma("foreign_key_check")).toEqual([]);
	});

	it("counts and lists active API keys by account without sorting", () => {
		const sqlite = createSqlite();
		const active = "FROM api_keys WHERE user_id = ? AND revoked_at IS NULL";
		const count = `SELECT count(*) ${active}`;
		const list = `SELECT id, name, display_prefix, created_at, last_used_at
			${active} ORDER BY created_at DESC`;
		const plan = (query: string) =>
			sqlite.prepare<[string], { detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
				.all("user_1")
				.map(({ detail }) => detail)
				.join("\n");

		const lookup = "api_keys_user_revoked_created_idx (user_id=? AND revoked_at=?)";
		expect(plan(count)).toContain(`SEARCH api_keys USING COVERING INDEX ${lookup}`);
		const listPlan = plan(list);
		expect(listPlan).toContain(`SEARCH api_keys USING INDEX ${lookup}`);
		expect(listPlan).not.toContain("USE TEMP B-TREE");
	});

	it("uses ordered owner indexes for list pagination plans", () => {
		const sqlite = createSqlite();
		seedOwnedLinks(sqlite);
		const cursorCreatedAt = 1_700_000_060;
		const cursorSlug = "slug_1_0180";

		expectIndexPlan(
			sqlite,
			"SELECT * FROM links WHERE owner_id = ? ORDER BY created_at DESC, slug DESC LIMIT 26",
			["owner_1"],
			"links_owner_created_slug_idx"
		);
		expectIndexPlan(
			sqlite,
			"SELECT * FROM links WHERE owner_id = ? AND (created_at < ? OR (created_at = ? AND slug < ?)) ORDER BY created_at DESC, slug DESC LIMIT 26",
			["owner_1", cursorCreatedAt, cursorCreatedAt, cursorSlug],
			"links_owner_created_slug_idx"
		);
		expectIndexPlan(
			sqlite,
			"SELECT * FROM links WHERE owner_id = ? AND external_ref = ? ORDER BY created_at DESC, slug DESC LIMIT 26",
			["owner_1", "ref_1"],
			"links_owner_external_ref_created_slug_idx"
		);
		expectIndexPlan(
			sqlite,
			"SELECT * FROM links WHERE owner_id = ? AND external_ref = ? AND (created_at < ? OR (created_at = ? AND slug < ?)) ORDER BY created_at DESC, slug DESC LIMIT 26",
			["owner_1", "ref_1", cursorCreatedAt, cursorCreatedAt, cursorSlug],
			"links_owner_external_ref_created_slug_idx"
		);
	});

	it.each([
		["a reused API key hash", insertApiKey("key_2", "user_1", "hash_1"), "UNIQUE"],
		["an API key for an unknown user", insertApiKey("key_2", "user_missing", "hash_2"), "FOREIGN KEY"],
		["a reused slug", insertLink("taken", "user_1"), "UNIQUE"],
		["a link for an unknown user", insertLink("fresh", "user_missing"), "FOREIGN KEY"],
		["a second user on one Stripe customer", insertCustomer("user_2", "cus_1"), "UNIQUE"],
		["a subscription from an unrecorded webhook event", insertSubscription("evt_missing"), "FOREIGN KEY"],
		["a lifetime purchase from an unrecorded webhook event", insertLifetimePurchase("evt_missing"), "FOREIGN KEY"],
		["a second deletion marker for one user", insertDeletedUser("user_gone"), "UNIQUE"]
	])("refuses %s", (_case, insert, constraint) => {
		const sqlite = createSqlite();
		for (const seed of [
			"INSERT INTO users (id, created_at) VALUES ('user_1', 1), ('user_2', 1)",
			insertApiKey("key_1", "user_1", "hash_1"),
			insertLink("taken", "user_1"),
			insertCustomer("user_1", "cus_1"),
			insertDeletedUser("user_gone")
		]) {
			sqlite.exec(seed);
		}

		expect(() => sqlite.exec(insert)).toThrow(`${constraint} constraint failed`);
	});
});

it("applies lifetime migrations through the Drizzle journal", () => {
	const sqlite = new Database(":memory:");
	try {
		migrate(drizzle(sqlite), {
			migrationsFolder: new URL("../migrations/", import.meta.url).pathname
		});
		expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stripe_lifetime_purchases'").get()).toBeDefined();
		expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'stripe_lifetime_purchases_payment_intent_idx'").get()).toBeDefined();
	} finally {
		sqlite.close();
	}
});

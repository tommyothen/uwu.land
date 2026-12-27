import { applyD1Migrations, env } from "cloudflare:test";
import type { Env } from "../../src/worker";

type MigrationEnv = typeof env & {
	TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};

export async function resetD1(db: D1Database): Promise<void> {
	await applyD1Migrations(
		db,
		(env as MigrationEnv).TEST_MIGRATIONS
	);
	await db.batch([
		db.prepare("DELETE FROM api_keys"),
		db.prepare("DELETE FROM links"),
		db.prepare("DELETE FROM slug_tombstones"),
		db.prepare("DELETE FROM stripe_subscriptions"),
		db.prepare("DELETE FROM stripe_lifetime_purchases"),
		db.prepare("DELETE FROM stripe_customers"),
		db.prepare("DELETE FROM stripe_customer_owners"),
		db.prepare("DELETE FROM stripe_pending_cancellations"),
		db.prepare("DELETE FROM stripe_webhook_events"),
		db.prepare("DELETE FROM clerk_webhook_events"),
		db.prepare("DELETE FROM account_tombstones"),
		db.prepare("DELETE FROM deleted_users"),
		db.prepare("DELETE FROM click_materialization_state"),
		db.prepare("DELETE FROM users")
	]);
}

/**
 * The test env with a hook on every SQL statement the Worker prepares: record
 * it to count statements, or throw to stand in for a D1 failure. The Durable
 * Objects hold their own binding, so their statements are not seen.
 */
export function observeD1(onPrepare: (query: string) => void): Env {
	const DB = new Proxy(env.DB, {
		get(target, property) {
			if (property === "prepare") {
				return (query: string) => {
					onPrepare(query);
					return target.prepare(query);
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		}
	});
	return { ...env, DB };
}

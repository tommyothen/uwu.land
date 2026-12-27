import { verifyWebhook, type WebhookEvent } from "@clerk/backend/webhooks";
import type { Context } from "hono";
import { configuredPriceIds } from "./billing-shared";
import { emailIdentityHash } from "./identity";
import { hashKey } from "./keys";
import { declaredBodyTooLarge, isRecord } from "./request-utils";
import { CANCELLABLE_SUBSCRIPTIONS, cancelStripeSubscription } from "./stripe-cancel";
import { claimCustomer } from "./stripe-owner";
import type { Env } from "./worker";

const RELEVANT_EVENT_TYPES = new Set([
	"user.created",
	"user.updated",
	"user.deleted"
]);

export const ACCOUNT_TOMBSTONE_WINDOW_SECONDS = 30 * 86_400;
const SEVEN_DAYS_SECONDS = 7 * 86_400;

interface UserUpsertEvent {
	type: "user.created" | "user.updated";
	eventId: string;
	eventTimestamp: number;
	userId: string;
	email: string | null;
}

interface UserDeletedEvent {
	type: "user.deleted";
	eventId: string;
	eventTimestamp: number;
	userId: string;
}

export interface ClerkWebhookOptions {
	stripeFetch?: typeof fetch;
}

export async function clerkWebhook(
	c: Context<{ Bindings: Env }>,
	options: ClerkWebhookOptions = {}
): Promise<Response> {
	if (declaredBodyTooLarge(c.req.header("content-length"))) {
		return c.text("Webhook payload too large.", 413);
	}
	let verified: WebhookEvent;
	try {
		verified = await verifyWebhook(c.req.raw, {
			signingSecret: c.env.CLERK_WEBHOOK_SIGNING_SECRET
		});
	} catch {
		return c.text("Invalid webhook signature.", 400);
	}

	if (!RELEVANT_EVENT_TYPES.has(verified.type)) {
		return new Response(null, { status: 200 });
	}

	const { timestamp } = verified;
	const eventId = c.req.header("svix-id") ?? null;
	const replay = eventId === null ? null : await c.env.DB.prepare(
		"SELECT cleanup_pending FROM clerk_webhook_events WHERE id = ?"
	).bind(eventId).first<{ cleanup_pending: number }>();
	if (replay !== null && !replay.cleanup_pending) {
		return new Response(null, { status: 200 });
	}

	const event = parseUserEvent(verified, eventId, timestamp);
	if (event === null) {
		return c.text("Invalid user webhook payload.", 400);
	}
	if (event.type !== "user.deleted") {
		if (replay !== null) return c.text("Invalid user webhook payload.", 400);
		await applyUserUpsertEvent(c.env.DB, event);
		return new Response(null, { status: 200 });
	}
	if (replay === null && !await applyUserDeletedEvent(c.env, event)) {
		return c.text("Concurrent deletion. Retry to confirm cleanup.", 503);
	}
	if (!await cancelPendingSubscriptions(c.env, options.stripeFetch ?? fetch, event.eventId)) {
		return c.text("Unable to cancel Stripe subscriptions.", 500);
	}
	await finishDeletion(c.env, event);
	return new Response(null, { status: 200 });
}

export async function purgeExpiredAccountTombstones(
	db: D1Database,
	now = Date.now()
): Promise<void> {
	const cutoffSeconds =
		Math.floor(now / 1000) - ACCOUNT_TOMBSTONE_WINDOW_SECONDS;
	await db
		.prepare("DELETE FROM account_tombstones WHERE deleted_at < ?")
		.bind(cutoffSeconds)
		.run();
}

function parseUserEvent(
	{ type, data }: { type: string; data: unknown },
	eventId: string | null,
	eventTimestamp: unknown
): UserUpsertEvent | UserDeletedEvent | null {
	if (
		eventId === null ||
		typeof eventTimestamp !== "number" ||
		!Number.isSafeInteger(eventTimestamp) ||
		!isRecord(data) ||
		typeof data.id !== "string" ||
		data.id.length === 0
	) {
		return null;
	}

	const event = { eventId, eventTimestamp, userId: data.id };
	if (type === "user.deleted") {
		return data.deleted === true ? { ...event, type } : null;
	}
	if (
		(type !== "user.created" && type !== "user.updated") ||
		!Array.isArray(data.email_addresses)
	) {
		return null;
	}

	const emails = data.email_addresses.filter(
		(value): value is { id: string; email_address: string } =>
			isRecord(value) &&
			typeof value.id === "string" &&
			typeof value.email_address === "string"
	);
	const primary = emails.find((email) => email.id === data.primary_email_address_id) ?? emails[0];
	return { ...event, type, email: primary?.email_address ?? null };
}

async function applyUserUpsertEvent(
	db: D1Database,
	event: UserUpsertEvent
): Promise<void> {
	const nowMs = Date.now();
	const nowSeconds = Math.floor(nowMs / 1000);
	const emailHash =
		event.email === null ? null : await emailIdentityHash(event.email);

	// Record even late deliveries. Both user writes must honour a deletion
	// that committed between the replay check and this batch.
	const statements = [
		db
			.prepare(
				"INSERT INTO clerk_webhook_events (id, event_timestamp, processed_at) VALUES (?, ?, ?)"
			)
			.bind(event.eventId, event.eventTimestamp, nowMs),
		db
			.prepare(
				// Signed timestamps order identity changes. On a tie keep the first
				// accepted email. An empty update carries no identity information.
				`INSERT INTO users (id, tier, created_at, email_hash, email_event_timestamp)
				 SELECT ?, 'free', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM deleted_users WHERE user_id = ?)
				 ON CONFLICT(id) DO UPDATE SET
					email_hash = excluded.email_hash, email_event_timestamp = excluded.email_event_timestamp
				 WHERE excluded.email_hash IS NOT NULL AND
					(users.email_event_timestamp IS NULL OR excluded.email_event_timestamp > users.email_event_timestamp)`
			)
			.bind(event.userId, nowSeconds, emailHash, emailHash === null ? null : event.eventTimestamp, event.userId)
	];
	if (event.type === "user.created" && emailHash !== null) {
		statements.push(
			db
				.prepare(
					`UPDATE users SET limited_until = ?
					WHERE id = ?
						AND NOT EXISTS (SELECT 1 FROM deleted_users WHERE user_id = ?)
						AND EXISTS (
							SELECT 1 FROM account_tombstones
							WHERE email_hash = ? AND deleted_at >= ?
							LIMIT 1 OFFSET 1
						)`
				)
				.bind(
					nowSeconds + SEVEN_DAYS_SECONDS,
					event.userId,
					event.userId,
					emailHash,
					nowSeconds - ACCOUNT_TOMBSTONE_WINDOW_SECONDS
				)
		);
	}
	await commitEvent(db, event.eventId, statements);
}

// Fixed, public domain separator rather than a worker secret. Clerk user ids
// are long random strings, so a key would add no resistance to guessing, and
// keeping it public lets `pnpm purge:owner <userId>` recompute the hash offline
// with no secret to hold or rotate. Mirrored in scripts/purge-owner.mjs; the
// tests pin the same vector on both sides.
const DELETED_OWNER_HASH_PREFIX = "uwu.land:deleted-owner:v1:";

// One-way reference stored on a deleted account's links in place of owner_id,
// so they stay live but can still be grouped (abuse:top --by owner) and purged.
export async function deletedOwnerHash(userId: string): Promise<string> {
	return hashKey(`${DELETED_OWNER_HASH_PREFIX}${userId}`);
}

// A concurrent delivery can pass the replay read before the first batch
// commits. A duplicate primary key must roll back the entire losing batch.
async function commitEvent(db: D1Database, eventId: string, statements: D1PreparedStatement[]): Promise<boolean> {
	try {
		await db.batch(statements);
		return true;
	} catch (error) {
		const committed = await db.prepare("SELECT 1 FROM clerk_webhook_events WHERE id = ?")
			.bind(eventId).first();
		if (committed === null) {
			throw error;
		}
		return false;
	}
}

async function applyUserDeletedEvent(
	env: Env,
	event: UserDeletedEvent
): Promise<boolean> {
	const db = env.DB;
	// Older rows predate customer claims. New writers always claim first.
	const customers = await db.prepare(
		`SELECT customer_id FROM stripe_customers WHERE user_id = ?1
		 UNION SELECT customer_id FROM stripe_subscriptions WHERE user_id = ?1
		 UNION SELECT customer_id FROM stripe_lifetime_purchases WHERE user_id = ?1`
	).bind(event.userId).all<{ customer_id: string }>();
	for (const { customer_id } of customers.results) {
		await claimCustomer(db, customer_id, event.userId);
	}
	const nowMs = Date.now();
	const nowSeconds = Math.floor(nowMs / 1000);
	const statements = [
		db
			.prepare(
				"INSERT INTO clerk_webhook_events (id, event_timestamp, processed_at, cleanup_pending) VALUES (?, ?, ?, 1)"
			)
			.bind(event.eventId, event.eventTimestamp, nowMs),
		db.prepare(
			"INSERT INTO account_tombstones (event_id, email_hash, deleted_at) SELECT ?, email_hash, ? FROM users WHERE id = ? AND email_hash IS NOT NULL"
		).bind(event.eventId, nowSeconds, event.userId),
		// Links stay live but lose the raw owner. The hash keeps them groupable
		// and purgeable without retaining the user id or anything identifying.
		db
			.prepare(
				"UPDATE links SET deleted_owner_hash = ?, owner_id = NULL, external_ref = NULL WHERE owner_id = ?"
			)
			.bind(await deletedOwnerHash(event.userId), event.userId),
		db.prepare("DELETE FROM api_keys WHERE user_id = ?").bind(event.userId),
		// Capture the final list in the erasure transaction. A later subscription
		// will see the deletion marker in its own write and cancel itself.
		db.prepare(
			`INSERT INTO stripe_pending_cancellations (event_id, subscription_id)
			 SELECT ?, id FROM (${CANCELLABLE_SUBSCRIPTIONS})`
		).bind(event.eventId, event.userId, ...configuredPriceIds(env)),
		db.prepare("UPDATE stripe_customer_owners SET user_id = NULL WHERE user_id = ?").bind(event.userId),
		db
			.prepare("DELETE FROM stripe_subscriptions WHERE user_id = ?")
			.bind(event.userId),
		db
			.prepare("DELETE FROM stripe_lifetime_purchases WHERE user_id = ?")
			.bind(event.userId),
		db
			.prepare("DELETE FROM stripe_customers WHERE user_id = ?")
			.bind(event.userId),
		db.prepare("DELETE FROM users WHERE id = ?").bind(event.userId),
		db
			.prepare(
				"INSERT INTO deleted_users (user_id, deleted_at) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING"
			)
			.bind(event.userId, nowSeconds)
	];
	return commitEvent(db, event.eventId, statements);
}

// The account is already gone. Recover the identity from the same batch
// that removed it, and acknowledge cleanup only after both objects succeed.
async function finishDeletion(env: Env, event: UserDeletedEvent): Promise<void> {
	const tombstone = await env.DB.prepare(
		"SELECT email_hash, processed_at FROM account_tombstones JOIN clerk_webhook_events ON event_id = id WHERE event_id = ?"
	).bind(event.eventId).first<{ email_hash: string; processed_at: number }>();
	// A new account may already be using this email by the time Clerk retries.
	// Keep any window charged since the original deletion.
	if (tombstone !== null) {
		await env.ENFORCEMENT.getByName(`identity:${tombstone.email_hash}`)
			.clearStoredState(tombstone.processed_at);
	}
	await env.ENFORCEMENT.getByName(`user:${event.userId}`).clearStoredState();
	await env.DB.prepare("UPDATE clerk_webhook_events SET cleanup_pending = 0 WHERE id = ?")
		.bind(event.eventId).run();
}

async function cancelPendingSubscriptions(
	env: Env,
	stripeFetch: typeof fetch,
	eventId: string
): Promise<boolean> {
	const secret = env.STRIPE_SECRET_KEY;
	const { results } = await env.DB.prepare(
		"SELECT subscription_id FROM stripe_pending_cancellations WHERE event_id = ?"
	).bind(eventId).all<{ subscription_id: string }>();
	for (const { subscription_id } of results) {
		if (!secret) {
			console.error("Cannot cancel subscriptions for deleted user without a Stripe key.");
			return false;
		}
		if (await cancelStripeSubscription(stripeFetch, secret, subscription_id) === "failed") {
			return false;
		}
		await env.DB.prepare("DELETE FROM stripe_pending_cancellations WHERE subscription_id = ?")
			.bind(subscription_id).run();
	}
	return true;
}

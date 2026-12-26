import { verifyWebhook } from "@clerk/backend/webhooks";
import type { Context } from "hono";
import { TERMINAL_STATUS_SQL } from "./billing-shared";
import { isDeletedUser } from "./deletion";
import { emailIdentityHash } from "./identity";
import { hashKey } from "./keys";
import { CREATE_WINDOW_SECONDS } from "./rate-limit";
import { isRecord, readJson } from "./request-utils";
import { cancelStripeSubscription } from "./stripe-cancel";
import type { Env } from "./worker";

const RELEVANT_EVENT_TYPES = new Set([
	"user.created",
	"user.updated",
	"user.deleted"
]);

export const ACCOUNT_TOMBSTONE_WINDOW_SECONDS = 30 * 86_400;
const SEVEN_DAYS_SECONDS = 7 * 86_400;
// Real Clerk events run to a few kilobytes, so a megabyte is orders of
// magnitude of headroom. Verification has to buffer the body — twice, since
// the raw JSON is re-read alongside it — which is unavoidable; this only stops
// us doing that on the word of an unauthenticated caller.
const MAX_WEBHOOK_BODY_BYTES = 1_048_576;

export interface UserUpsertEvent {
	type: "user.created" | "user.updated";
	eventId: string;
	eventTimestamp: number;
	userId: string;
	email: string | null;
}

interface UserDeletedEvent {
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
	const rawRequest = c.req.raw.clone();
	let verified: { type: string; data: unknown };
	let rawEvent: unknown;
	try {
		verified = await verifyWebhook(c.req.raw, {
			signingSecret: c.env.CLERK_WEBHOOK_SIGNING_SECRET
		});
		rawEvent = await readJson(rawRequest);
	} catch {
		return c.text("Invalid webhook signature.", 400);
	}

	if (!RELEVANT_EVENT_TYPES.has(verified.type)) {
		return new Response(null, { status: 200 });
	}

	const timestamp = isRecord(rawEvent) ? rawEvent.timestamp : null;
	const eventId = c.req.header("svix-id") ?? null;
	if (eventId !== null) {
		const replay = await c.env.DB.prepare(
			"SELECT cleanup_pending FROM clerk_webhook_events WHERE id = ?"
		)
			.bind(eventId)
			.first<{ cleanup_pending: number }>();
		if (replay !== null) {
			if (replay.cleanup_pending) {
				const event = parseUserDeletedEvent(verified, eventId, timestamp);
				if (event === null) {
					return c.text("Invalid user webhook payload.", 400);
				}
				await finishDeletion(c.env, event);
			}
			return new Response(null, { status: 200 });
		}
	}
	if (verified.type === "user.created" || verified.type === "user.updated") {
		const event = parseUserUpsertEvent(verified, eventId, timestamp);
		if (event === null) {
			return c.text("Invalid user webhook payload.", 400);
		}
		await applyUserUpsertEvent(c.env.DB, event);
		return new Response(null, { status: 200 });
	}
	const event = parseUserDeletedEvent(verified, eventId, timestamp);
	if (event === null) {
		return c.text("Invalid user webhook payload.", 400);
	}
	if (
		!(await cancelUserSubscriptions(
			c.env.DB,
			options.stripeFetch ?? fetch,
			c.env.STRIPE_SECRET_KEY,
			event.userId
		))
	) {
		return c.text("Unable to cancel Stripe subscriptions.", 500);
	}
	if (await applyUserDeletedEvent(c.env.DB, event)) {
		await finishDeletion(c.env, event);
	} else {
		return c.text("Concurrent deletion. Retry to confirm cleanup.", 503);
	}
	return new Response(null, { status: 200 });
}

// Fails OPEN on a missing or unparseable header: an intermediary that strips
// or mangles Content-Length must never cost us a real event, and Cloudflare
// already caps request size, so this is a cheap pre-filter rather than a
// load-bearing control. Deliberately duplicated in stripe-webhook.ts — the two
// webhooks share no module and neither should depend on the other for this.
function declaredBodyTooLarge(header: string | undefined): boolean {
	if (header === undefined) {
		return false;
	}
	const declared = Number(header);
	return Number.isFinite(declared) && declared > MAX_WEBHOOK_BODY_BYTES;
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

function parseUserUpsertEvent(
	event: { type: string; data: unknown },
	eventId: string | null,
	eventTimestamp: unknown
): UserUpsertEvent | null {
	if (
		!isRecord(event.data) ||
		eventId === null ||
		typeof eventTimestamp !== "number" ||
		!Number.isSafeInteger(eventTimestamp) ||
		typeof event.data.id !== "string" ||
		event.data.id.length === 0 ||
		!Array.isArray(event.data.email_addresses) ||
		(event.type !== "user.created" && event.type !== "user.updated")
	) {
		return null;
	}

	const emails = event.data.email_addresses.filter(
		(value): value is Record<string, unknown> =>
			isRecord(value) &&
			typeof value.id === "string" &&
			typeof value.email_address === "string"
	);
	const primaryId = event.data.primary_email_address_id;
	const primary =
		emails.find((email) => email.id === primaryId) ?? emails[0];

	return {
		type: event.type,
		eventId,
		eventTimestamp,
		userId: event.data.id,
		email:
			primary !== undefined && typeof primary.email_address === "string"
				? primary.email_address
				: null
	};
}

function parseUserDeletedEvent(
	event: { type: string; data: unknown },
	eventId: string | null,
	eventTimestamp: unknown
): UserDeletedEvent | null {
	if (
		event.type !== "user.deleted" ||
		!isRecord(event.data) ||
		eventId === null ||
		typeof eventTimestamp !== "number" ||
		!Number.isSafeInteger(eventTimestamp) ||
		typeof event.data.id !== "string" ||
		event.data.id.length === 0 ||
		event.data.deleted !== true
	) {
		return null;
	}

	return {
		eventId,
		eventTimestamp,
		userId: event.data.id
	};
}

async function applyUserUpsertEvent(
	db: D1Database,
	event: UserUpsertEvent
): Promise<void> {
	const nowMs = Date.now();
	const nowSeconds = Math.floor(nowMs / 1000);
	if (await isDeletedUser(db, event.userId)) {
		// A late or retried upsert must not resurrect a deleted account. Still
		// record the event so redelivery stays idempotent.
		await db
			.prepare(
				"INSERT INTO clerk_webhook_events (id, event_timestamp, processed_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING"
			)
			.bind(event.eventId, event.eventTimestamp, nowMs)
			.run();
		return;
	}
	const emailHash =
		event.email === null ? null : await emailIdentityHash(event.email);
	let shouldLimit = false;
	if (event.type === "user.created" && emailHash !== null) {
		const tombstones = await db
			.prepare(
				"SELECT COUNT(*) AS count FROM account_tombstones WHERE email_hash = ? AND deleted_at >= ?"
			)
			.bind(emailHash, nowSeconds - ACCOUNT_TOMBSTONE_WINDOW_SECONDS)
			.first<{ count: number }>();
		shouldLimit = (tombstones?.count ?? 0) >= 2;
	}

	await applyUserUpsertWrites(db, event, emailHash, shouldLimit, nowMs);
}

// The write half of a user upsert. A deletion can commit between the
// isDeletedUser fast path above and this batch, so every statement folds the
// deleted_users guard into itself: the write is atomic against that race and
// cannot resurrect a deleted account. Exported so the race test can run it
// with the deletion already committed.
export async function applyUserUpsertWrites(
	db: D1Database,
	event: UserUpsertEvent,
	emailHash: string | null,
	shouldLimit: boolean,
	nowMs: number
): Promise<void> {
	const nowSeconds = Math.floor(nowMs / 1000);
	const statements = [
		db
			.prepare(
				"INSERT INTO clerk_webhook_events (id, event_timestamp, processed_at) VALUES (?, ?, ?)"
			)
			.bind(event.eventId, event.eventTimestamp, nowMs),
		db
			.prepare(
				"INSERT INTO users (id, tier, created_at, email_hash) SELECT ?, 'free', ?, ? WHERE NOT EXISTS (SELECT 1 FROM deleted_users WHERE user_id = ?) ON CONFLICT(id) DO UPDATE SET email_hash = coalesce(excluded.email_hash, users.email_hash)"
			)
			.bind(event.userId, nowSeconds, emailHash, event.userId)
	];
	if (shouldLimit) {
		statements.push(
			db
				.prepare(
					"UPDATE users SET limited_until = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM deleted_users WHERE user_id = ?)"
				)
				.bind(nowSeconds + SEVEN_DAYS_SECONDS, event.userId, event.userId)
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
	db: D1Database,
	event: UserDeletedEvent
): Promise<boolean> {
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
	// Only clear a daily window that started before the original deletion.
	if (tombstone !== null) {
		await env.ENFORCEMENT.getByName(`identity:${tombstone.email_hash}`)
			.clearStoredState(tombstone.processed_at + CREATE_WINDOW_SECONDS * 1000);
	}
	await env.ENFORCEMENT.getByName(`user:${event.userId}`).clearStoredState();
	await env.DB.prepare("UPDATE clerk_webhook_events SET cleanup_pending = 0 WHERE id = ?")
		.bind(event.eventId).run();
}

async function cancelUserSubscriptions(
	db: D1Database,
	stripeFetch: typeof fetch,
	secret: string | undefined,
	userId: string
): Promise<boolean> {
	// Everything except terminal statuses, so an unknown future status is
	// still cancelled: a paused/unpaid/incomplete subscription must not
	// outlive the account either, and it counts toward the unset-secret
	// fail-safe below.
	const subscriptions = await db
		.prepare(
			`SELECT id FROM stripe_subscriptions WHERE user_id = ? AND status NOT IN (${TERMINAL_STATUS_SQL})`
		)
		.bind(userId)
		.all<{ id: string }>();
	if (secret === undefined || secret.length === 0) {
		if (subscriptions.results.length === 0) {
			return true;
		}
		console.error(
			"STRIPE_SECRET_KEY is unset; cannot cancel subscriptions for deleted user."
		);
		return false;
	}

	for (const subscription of subscriptions.results) {
		const result = await cancelStripeSubscription(
			stripeFetch,
			secret,
			subscription.id
		);
		if (result === "failed") {
			return false;
		}
	}
	return true;
}

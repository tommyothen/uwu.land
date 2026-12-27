import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
	id: text("id").primaryKey(),
	tier: text("tier", { enum: ["free", "pro"] }).notNull().default("free"),
	createdAt: integer("created_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
	emailHash: text("email_hash"),
	emailEventTimestamp: integer("email_event_timestamp"),
	limitedUntil: integer("limited_until", { mode: "timestamp" }),
	// Set by hand with `pnpm suspend`. A suspended account keeps signing in and
	// managing its links, but every create is refused. Separate from
	// limited_until, which throttles to the anonymous quota rather than refusing.
	suspendedAt: integer("suspended_at", { mode: "timestamp" })
});

export const accountTombstones = sqliteTable(
	"account_tombstones",
	{
		eventId: text("event_id").primaryKey(),
		emailHash: text("email_hash").notNull(),
		deletedAt: integer("deleted_at", { mode: "timestamp" }).notNull()
	},
	(t) => [
		index("account_tombstones_email_idx").on(t.emailHash, t.deletedAt)
	]
);

// Permanent record of deleted Clerk user ids. Late webhook deliveries and
// still-valid session JWTs must never recreate a deleted account, and a
// surviving non-entitling Stripe subscription can emit events long after the
// 30-day tombstone window, so rows here are never purged. Stores opaque Clerk
// ids only, no email.
export const deletedUsers = sqliteTable("deleted_users", {
	userId: text("user_id").primaryKey(),
	deletedAt: integer("deleted_at", { mode: "timestamp" }).notNull()
});

// Every slug ever deleted. Old QR codes and printed links keep sending
// traffic to a slug after its owner deletes it, so nobody (the original
// owner included) may claim it again. Written by an AFTER DELETE trigger on
// links (migration 0010), which also adds a trigger that refuses any links
// insert for a tombstoned slug. Rows are never purged.
export const slugTombstones = sqliteTable("slug_tombstones", {
	slug: text("slug").primaryKey(),
	deletedAt: integer("deleted_at", { mode: "timestamp" }).notNull()
});

// Replay records for processed webhook ids, here and in stripe_webhook_events.
// processed_at is epoch milliseconds (the handlers write Date.now()), and the
// daily cron prunes rows older than 30 days (see webhook-retention.ts).
export const clerkWebhookEvents = sqliteTable("clerk_webhook_events", {
	cleanupPending: integer("cleanup_pending", { mode: "boolean" }).notNull().default(false),
	id: text("id").primaryKey(),
	eventTimestamp: integer("event_timestamp").notNull(),
	processedAt: integer("processed_at", { mode: "timestamp_ms" })
		.notNull()
		.$defaultFn(() => new Date())
});

export const stripeWebhookEvents = sqliteTable("stripe_webhook_events", {
	id: text("id").primaryKey(),
	eventTimestamp: integer("event_timestamp").notNull(),
	processedAt: integer("processed_at", { mode: "timestamp_ms" })
		.notNull()
		.$defaultFn(() => new Date())
});

export const stripeCustomers = sqliteTable(
	"stripe_customers",
	{
		userId: text("user_id").primaryKey(),
		customerId: text("customer_id").notNull(),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date())
	},
	(t) => [uniqueIndex("stripe_customers_customer_unique").on(t.customerId)]
);

// A customer can be secondary to the one used for the portal. Keep only
// its digest after erasure so late billing events still have a destination.
export const stripeCustomerOwners = sqliteTable(
	"stripe_customer_owners",
	{
		customerHash: text("customer_hash").primaryKey(),
		userId: text("user_id")
	},
	(t) => [index("stripe_customer_owners_user_idx").on(t.userId)]
);

export const stripePendingCancellations = sqliteTable(
	"stripe_pending_cancellations",
	{
		subscriptionId: text("subscription_id").primaryKey(),
		eventId: text("event_id").notNull()
	},
	(t) => [index("stripe_pending_cancellations_event_idx").on(t.eventId)]
);

export const stripeSubscriptions = sqliteTable(
	"stripe_subscriptions",
	{
		id: text("id").primaryKey(),
		customerId: text("customer_id").notNull(),
		priceId: text("price_id").notNull(),
		userId: text("user_id").notNull(),
		status: text("status", {
			enum: [
				"active",
				"trialing",
				"past_due",
				"canceled",
				"unpaid",
				"incomplete",
				"incomplete_expired",
				"paused"
			]
		}).notNull(),
		eventTimestamp: integer("event_timestamp").notNull(),
		eventId: text("event_id")
			.notNull()
			.references(() => stripeWebhookEvents.id)
	},
	(t) => [
		index("stripe_subscriptions_user_idx").on(t.userId),
		index("stripe_subscriptions_customer_idx").on(t.customerId)
	]
);

// One-time Lifetime First-Class purchases, written only by the Stripe
// webhook on checkout.session.completed (or its async_payment_succeeded twin).
// A paid row entitles `pro` on its own, independent of any subscription.
// status flips to `refunded` when charge.refunded reports the payment intent
// FULLY refunded, so issuing a full refund in Stripe is what revokes
// First-Class. A partial refund deliberately leaves the purchase entitled;
// see the refunds policy note in the root README.
// It flips to `disputed` when charge.dispute.closed reports a lost dispute,
// since a chargeback takes the money back without a refund.
export const stripeLifetimePurchases = sqliteTable(
	"stripe_lifetime_purchases",
	{
		id: text("id").primaryKey(), // Checkout Session id (cs_...)
		paymentIntentId: text("payment_intent_id").notNull(),
		customerId: text("customer_id").notNull(),
		priceId: text("price_id").notNull(),
		userId: text("user_id").notNull(),
		status: text("status", { enum: ["paid", "refunded", "disputed"] }).notNull(),
		eventTimestamp: integer("event_timestamp").notNull(),
		eventId: text("event_id")
			.notNull()
			.references(() => stripeWebhookEvents.id)
	},
	(t) => [
		index("stripe_lifetime_purchases_customer_idx").on(t.customerId),
		index("stripe_lifetime_purchases_user_idx").on(t.userId),
		index("stripe_lifetime_purchases_payment_intent_idx").on(t.paymentIntentId)
	]
);

export const apiKeys = sqliteTable(
	"api_keys",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id),
		name: text("name").notNull(),
		keyHash: text("key_hash").notNull().unique(),
		displayPrefix: text("display_prefix").notNull(),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
		revokedAt: integer("revoked_at", { mode: "timestamp" })
	},
	(t) => [
		index("api_keys_user_revoked_created_idx").on(
			t.userId,
			t.revokedAt,
			t.createdAt
		)
	]
);

export const links = sqliteTable(
	"links",
	{
		slug: text("slug").primaryKey(),
		url: text("url").notNull(),
		ownerId: text("owner_id").references(() => users.id),
		externalRef: text("external_ref"),
		// Written in the same batch that nulls owner_id when the owning account
		// is deleted (see deletedOwnerHash in clerk-webhook.ts). A one-way hash
		// of the Clerk user id, never the id or an email, so a deleted account's
		// links stay live yet can still be grouped and purged together.
		deletedOwnerHash: text("deleted_owner_hash"),
		source: text("source", {
			enum: ["web-anon", "api", "dashboard"]
		}).notNull(),
		lifecycleState: text("lifecycle_state", {
			enum: ["pending_publish", "active", "pending_delete"]
		}).notNull().default("active"),
		urlHash: text("url_hash"),
		reconcileAttempts: integer("reconcile_attempts").notNull().default(0),
		lastReconcileAt: integer("last_reconcile_at", { mode: "timestamp" }),
		lastReconcileError: text("last_reconcile_error"),
		clicks: integer("clicks").notNull().default(0),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date())
	},
	(t) => [
		index("links_owner_idx").on(t.ownerId, t.externalRef),
		index("links_deleted_owner_hash_idx").on(t.deletedOwnerHash),
		index("links_lifecycle_idx").on(t.lifecycleState, t.createdAt),
		uniqueIndex("links_url_hash_unique").on(t.urlHash),
		index("links_owner_created_slug_idx").on(
			t.ownerId,
			t.createdAt,
			t.slug
		),
		index("links_owner_external_ref_created_slug_idx").on(
			t.ownerId,
			t.externalRef,
			t.createdAt,
			t.slug
		)
	]
);

export const clickMaterializationState = sqliteTable("click_materialization_state", {
	id: integer("id").primaryKey(),
	cursor: text("cursor"),
	updatedAt: integer("updated_at", { mode: "timestamp" }).notNull()
});

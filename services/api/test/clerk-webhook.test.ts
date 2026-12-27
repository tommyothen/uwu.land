import { createExecutionContext, env } from "cloudflare:test";
import {
	accountTombstones,
	apiKeys,
	clerkWebhookEvents,
	deletedUsers,
	links,
	stripeCustomers,
	stripeLifetimePurchases,
	stripeSubscriptions,
	stripeWebhookEvents,
	users
} from "@uwu/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deletedOwnerHash } from "../src/clerk-webhook";
import { emailIdentityHash } from "../src/identity";
import { hashKey } from "../src/keys";
import { sweepDeletedUserSubscriptions } from "../src/stripe-sweep";
import type { Env } from "../src/worker";
import { createApp } from "../src/worker";
import { resetD1 } from "./helpers/d1";

const WEBHOOK_SECRET = "whsec_dGVzdC1jbGVyay13ZWJob29rLXNlY3JldA==";
const WEBHOOK_URL = "https://uwu.land/webhooks/clerk";
// deletedOwnerHash("user_deleted"). scripts/maintenance.node-tests.mjs pins
// the same value for purge-owner.mjs so the two implementations cannot drift.
const DELETED_OWNER_HASH_VECTOR =
	"bdf7a361d35f261bb56ef3885c415230222a127440310357e72d057cb4367e0a";

interface ClerkPayload {
	type: string;
	timestamp?: number;
	data: {
		id?: string;
		deleted?: boolean;
		email_addresses?: Array<{ id: string; email_address: string }>;
		primary_email_address_id?: string;
	};
}

const testEnv: Env = {
	...env,
	STRIPE_SECRET_KEY: "sk_test_clerk_delete",
	CLERK_WEBHOOK_SIGNING_SECRET: WEBHOOK_SECRET
};

beforeEach(async () => {
	await resetD1(env.DB);
});

describe("Clerk user webhook", () => {
	it("refuses an oversized declared body before verification", async () => {
		const request = await signedRequest(
			userUpsertPayload("user.created", "user_oversized", [], "")
		);
		request.headers.set("content-length", String(4 * 1024 * 1024));

		const response = await createApp().fetch(
			request,
			testEnv,
			createExecutionContext()
		);

		expect(response.status).toBe(413);
		expect(await findUser("user_oversized")).toBeUndefined();
	});

	it("accepts a delivery that declares no content length", async () => {
		// Fail open: a proxy that drops or mangles the header must not cost us a
		// real Clerk event.
		const request = await signedRequest(
			userUpsertPayload("user.created", "user_no_length", [], "")
		);
		request.headers.delete("content-length");

		const response = await createApp().fetch(
			request,
			testEnv,
			createExecutionContext()
		);

		expect(response.status).toBe(200);
		expect(await findUser("user_no_length")).toBeDefined();
	});

	it("stores the signed event timestamp independently of the delivery time", async () => {
		const response = await sendWebhook(
			userUpsertPayload("user.updated", "user_timestamp", [], "")
		);

		expect(response.status).toBe(200);
		const events = await drizzle(env.DB)
			.select({ timestamp: clerkWebhookEvents.eventTimestamp })
			.from(clerkWebhookEvents);
		expect(events).toEqual([{ timestamp: 100 }]);
	});

	it.each([undefined, 1.5])("rejects a signed update with timestamp %s", async (timestamp) => {
		const response = await sendWebhook({
			type: "user.updated",
			timestamp,
			data: { id: "user_invalid", email_addresses: [] }
		});

		expect(response.status).toBe(400);
		expect(await findUser("user_invalid")).toBeUndefined();
	});

	it.each(["user.created", "user.updated", "user.deleted"])(
		"rejects %s without its required event data",
		async (type) => {
			const response = await sendWebhook({ type, timestamp: 100, data: { id: "user_incomplete" } });
			expect(response.status).toBe(400);
			expect(await drizzle(env.DB).select().from(clerkWebhookEvents).all()).toEqual([]);
		}
	);

	it("stores the normalized primary email identity on user creation", async () => {
		await sendWebhook(userUpsertPayload("user.created", "user_identity", [
			{ id: "email_secondary", email_address: "other@example.com" },
			{ id: "email_primary", email_address: "Foo+bar@GMAIL.com" }
		], "email_primary"));

		expect((await findUser("user_identity"))?.emailHash).toBe(
			await emailIdentityHash("f.o.o@gmail.com")
		);
	});

	it("keeps the newest email on late and tied deliveries but still checks creation abuse", async () => {
		const user = "user_reordered";
		const deliver = (type: "user.created" | "user.updated", timestamp: number, email: string) =>
			sendWebhook({
				...userUpsertPayload(type, user, [{ id: "main", email_address: email }], "main"),
				timestamp
			});
		await seedRecentTombstones("old@example.com", Date.now());
		await deliver("user.updated", 200, "current@example.com");
		await deliver("user.created", 100, "old@example.com");
		const current = await emailIdentityHash("current@example.com");
		expect((await findUser(user))?.emailHash).toBe(current);
		expect((await findUser(user))?.limitedUntil).toBeInstanceOf(Date);
		await deliver("user.updated", 200, "tied@example.com");
		expect((await findUser(user))?.emailHash).toBe(current);
		await deliver("user.updated", 201, "next@example.com");
		expect((await findUser(user))?.emailHash).toBe(await emailIdentityHash("next@example.com"));
	});

	it("keeps the stored email identity when an update carries no email", async () => {
		await sendWebhook(userUpsertPayload("user.created", "user_identity", [
			{ id: "email_primary", email_address: "keep@example.com" }
		], "email_primary"));

		await sendWebhook(
			userUpsertPayload("user.updated", "user_identity", [], "email_primary"),
			{ id: "msg_no_email_update" }
		);

		expect((await findUser("user_identity"))?.emailHash).toBe(
			await emailIdentityHash("keep@example.com")
		);
	});

	it("derives the deleted owner hash from the user id without storing it", async () => {
		const hash = await deletedOwnerHash("user_deleted");

		expect(hash).toBe(DELETED_OWNER_HASH_VECTOR);
		expect(hash).not.toBe(await hashKey("user_deleted"));
	});

	it("erases account data, anonymizes links, and keeps one tombstone on redelivery", async () => {
		const emailHash = await emailIdentityHash("deleted@example.com");
		const db = drizzle(env.DB);
		await seedSubscription("user_deleted", "sub_user_deleted", "active", emailHash);
		for (const id of ["active_one", "active_two", "already_revoked"]) {
			await db.insert(apiKeys).values({
				id: `key_${id}`,
				userId: "user_deleted",
				name: id,
				keyHash: await hashKey(`uwu_deleted_${id}`),
				displayPrefix: "uwu_deleted_",
				revokedAt: id === "already_revoked" ? new Date() : null
			}).run();
		}
		await db
			.insert(links)
			.values({
				slug: "owned-deleted",
				url: "https://example.com/still-works",
				ownerId: "user_deleted",
				externalRef: "customer-visible-ref",
				source: "api"
			})
			.run();
		await db
			.insert(stripeLifetimePurchases)
			.values({
				id: "cs_user_deleted",
				paymentIntentId: "pi_user_deleted",
				customerId: "cus_user_deleted",
				priceId: "price_any_lifetime",
				userId: "user_deleted",
				status: "paid",
				eventTimestamp: 100,
				eventId: "evt_sub_user_deleted"
			})
			.run();
		await env.ENFORCEMENT.getByName("user:user_deleted").limitFixedWindow(
			1,
			60
		);
		await env.ENFORCEMENT.getByName(
			`identity:${emailHash}`
		).limitFixedWindow(1, 60, Date.now() - 1000);
		const payload = userDeletedPayload("user_deleted");
		const stripeFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ status: "canceled" })
		);

		const options = { id: "msg_user_deleted", stripeFetch };
		expect((await sendWebhook(payload, options)).status).toBe(200);
		expect((await sendWebhook(payload, options)).status).toBe(200);

		expect(stripeFetch).toHaveBeenCalledTimes(1);
		const [url, init] = stripeFetch.mock.calls[0] ?? [];
		expect(url).toBe(
			"https://api.stripe.com/v1/subscriptions/sub_user_deleted"
		);
		expect(init?.method).toBe("DELETE");
		expect(new Headers(init?.headers).get("authorization")).toBe(
			"Bearer sk_test_clerk_delete"
		);
		expect(await db.select().from(apiKeys).all()).toEqual([]);
		expect(await db.select().from(stripeCustomers).all()).toEqual([]);
		expect(await db.select().from(stripeSubscriptions).all()).toEqual([]);
		expect(
			await db.select().from(stripeLifetimePurchases).all()
		).toEqual([]);
		expect(await db.select().from(links).all()).toMatchObject([
			{
				slug: "owned-deleted",
				url: "https://example.com/still-works",
				ownerId: null,
				externalRef: null,
				deletedOwnerHash: DELETED_OWNER_HASH_VECTOR
			}
		]);
		expect(await db.select().from(accountTombstones).all()).toMatchObject([
			{ eventId: "msg_user_deleted", emailHash }
		]);
		expect(await db.select().from(deletedUsers).all()).toMatchObject([
			{ userId: "user_deleted" }
		]);
		expect(await findUser("user_deleted")).toBeUndefined();
		expect(
			await env.ENFORCEMENT.getByName("user:user_deleted").fixedWindowUsage()
		).toBeNull();
		expect(
			await env.ENFORCEMENT.getByName(
				`identity:${emailHash}`
			).fixedWindowUsage()
		).toBeNull();
	});

	it("sweeps only a deleted account's portal subscription after erasure", async () => {
		await drizzle(env.DB).insert(stripeCustomers).values({ userId: "user_portal", customerId: "cus_portal" }).run();
		const stripeFetch = vi.fn<typeof fetch>(async () => Response.json({
			data: ["cus_portal", "cus_unknown"].map(customer => ({
				id: `sub_${customer}`, customer, status: "active",
				items: { data: [{ price: { id: env.STRIPE_PRICE_ID_MONTHLY } }] }
			}))
		}));
		expect((await sendWebhook(userDeletedPayload("user_portal"), { stripeFetch })).status).toBe(200);
		await sweepDeletedUserSubscriptions(testEnv, stripeFetch);
		expect(stripeFetch.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => url))
			.toEqual(["https://api.stripe.com/v1/subscriptions/sub_cus_portal"]);
	});

	it.each(["active", "canceled", "incomplete_expired"])("recovers pending cancellation after an older Worker acknowledges deletion (%s)", async (status) => {
		await seedSubscription("user_pending", "sub_pending");
		const stripeFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }));
		expect((await sendWebhook(userDeletedPayload("user_pending"), {
			id: "msg_pending", stripeFetch
		})).status).toBe(500);
		await env.DB.prepare("UPDATE clerk_webhook_events SET cleanup_pending = 0").run();

		// The subscription need not appear in the default list.
		const pending = env.DB.prepare("SELECT subscription_id FROM stripe_pending_cancellations");
		stripeFetch.mockImplementation(async url => String(url).includes("?")
			? Response.json({ data: [] })
			: new Response(null, { status: 503 }));
		await sweepDeletedUserSubscriptions(testEnv, stripeFetch);
		expect(await pending.first("subscription_id")).toBe("sub_pending");

		stripeFetch.mockClear().mockImplementation(async (url, init) => {
			if (String(url).includes("?")) return Response.json({ data: [] });
			if (init?.method === "DELETE") return Response.json({ status: "canceled" });
			return Response.json({
				id: "sub_pending", customer: "cus_user_pending", status,
				items: { data: [{ price: { id: env.STRIPE_PRICE_ID_YEARLY } }] }
			});
		});
		await sweepDeletedUserSubscriptions(testEnv, stripeFetch);
		expect(await pending.first()).toBeNull();
		expect(stripeFetch.mock.calls.filter(([, init]) => init?.method === "DELETE"))
			.toHaveLength(status === "active" ? 1 : 0);
	});

	it("catches a subscription committed just before erasure and retries a failed cancellation", async () => {
		await seedSubscription("user_late", "sub_first");
		const stripeFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}));
		const batch = env.DB.batch.bind(env.DB);
		const spy = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
			await env.DB.prepare(`INSERT INTO stripe_subscriptions
				SELECT 'sub_late', customer_id, price_id, user_id, status, event_timestamp, event_id
				FROM stripe_subscriptions WHERE id = 'sub_first'`).run();
			return batch(statements);
		});
		try {
			const options = { id: "msg_late", stripeFetch };
			const deletion = userDeletedPayload("user_late");
			stripeFetch.mockImplementationOnce(async () => Response.json({}))
				.mockImplementationOnce(async () => new Response(null, { status: 503 }));
			expect((await sendWebhook(deletion, options)).status).toBe(500);
			expect((await sendWebhook(deletion, options)).status).toBe(200);
			expect(stripeFetch.mock.calls.map(([url]) => String(url).split("/").pop()))
				.toEqual(["sub_first", "sub_late", "sub_late"]);
			expect(await drizzle(env.DB).select().from(stripeSubscriptions).all()).toEqual([]);
		} finally {
			spy.mockRestore();
		}
	});

	it("leaves other Stripe products alone on deletion", async () => {
		await seedSubscription("user_other", "sub_other");
		await env.DB.prepare("UPDATE stripe_subscriptions SET price_id = 'price_other'").run();
		const stripeFetch = vi.fn<typeof fetch>();
		const response = await sendWebhook(userDeletedPayload("user_other"), { stripeFetch });
		expect(response.status).toBe(200);
		expect(stripeFetch).not.toHaveBeenCalled();
	});

	it("returns 500 when Stripe subscription cancellation fails", async () => {
		await seedSubscription("user_cancel_failure", "sub_cancel_failure");
		const stripeFetch = vi.fn<typeof fetch>(async () =>
			Response.json(
				{ error: { type: "api_error", code: "api_error" } },
				{ status: 500 }
			)
		);
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

		const response = await sendWebhook(
			userDeletedPayload("user_cancel_failure"),
			{ stripeFetch }
		);

		expect(response.status).toBe(500);
		expect(consoleError).toHaveBeenCalled();
		consoleError.mockRestore();
	});

	it("treats Stripe resource_missing as an idempotent cancellation", async () => {
		await seedSubscription("user_already_canceled", "sub_already_canceled");
		const stripeFetch = vi.fn<typeof fetch>(async () =>
			Response.json(
				{ error: { type: "invalid_request_error", code: "resource_missing" } },
				{ status: 404 }
			)
		);

		const response = await sendWebhook(
			userDeletedPayload("user_already_canceled"),
			{ stripeFetch }
		);

		expect(response.status).toBe(200);
	});

	it.each(["active", "paused"] as const)("keeps an outstanding cancellation when the key is missing (%s)", async (status) => {
		await seedSubscription("user_no_secret", "sub_no_secret", status);
		const stripeFetch = vi.fn<typeof fetch>();
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

		const deletion = userDeletedPayload("user_no_secret");
		const id = "msg_missing_key";
		const response = await sendWebhook(deletion, {
			id, stripeFetch,
			envOverride: { STRIPE_SECRET_KEY: undefined }
		});

		expect(response.status).toBe(500);
		expect(stripeFetch).not.toHaveBeenCalled();
		expect(consoleError).toHaveBeenCalled();
		consoleError.mockRestore();
		expect(await findUser("user_no_secret")).toBeUndefined();
		stripeFetch.mockResolvedValueOnce(Response.json({}));
		expect((await sendWebhook(deletion, { id, stripeFetch })).status).toBe(200);
		expect(stripeFetch).toHaveBeenCalledOnce();
	});

	it("deletes a user with nothing to cancel even when the secret is unset", async () => {
		await drizzle(env.DB).insert(users).values({ id: "user_no_subs" }).run();
		const stripeFetch = vi.fn<typeof fetch>();

		const response = await sendWebhook(userDeletedPayload("user_no_subs"), {
			stripeFetch,
			envOverride: { STRIPE_SECRET_KEY: undefined }
		});

		expect(response.status).toBe(200);
		expect(stripeFetch).not.toHaveBeenCalled();
		expect(await findUser("user_no_subs")).toBeUndefined();
	});

	it("does not resurrect a deleted user on a late user.created redelivery", async () => {
		await drizzle(env.DB)
			.insert(users)
			.values({ id: "user_late_upsert" })
			.run();
		await sendWebhook(userDeletedPayload("user_late_upsert"), {
			id: "msg_late_upsert_delete"
		});

		const response = await sendWebhook(
			userUpsertPayload("user.created", "user_late_upsert", [
				{ id: "email_late", email_address: "late@example.com" }
			], "email_late"),
			{ id: "msg_late_upsert_create" }
		);

		expect(response.status).toBe(200);
		expect(await findUser("user_late_upsert")).toBeUndefined();
		// The skipped upsert must still be marked processed.
		const recordedEvents = await drizzle(env.DB)
			.select({ id: clerkWebhookEvents.id })
			.from(clerkWebhookEvents)
			.where(eq(clerkWebhookEvents.id, "msg_late_upsert_create"))
			.all();
		expect(recordedEvents).toEqual([{ id: "msg_late_upsert_create" }]);
	});

	it("does not resurrect a user deleted between replay detection and the upsert batch", async () => {
		const batch = env.DB.batch.bind(env.DB);
		const spy = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
			await drizzle(env.DB)
				.insert(deletedUsers)
				.values({ userId: "user_raced_upsert", deletedAt: new Date() })
				.run();
			return batch(statements);
		});

		try {
			const response = await sendWebhook(
				userUpsertPayload("user.created", "user_raced_upsert", [
					{ id: "email_raced", email_address: "raced@example.com" }
				], "email_raced"),
				{ id: "msg_raced_upsert" }
			);
			expect(response.status).toBe(200);
		} finally {
			spy.mockRestore();
		}

		expect(await findUser("user_raced_upsert")).toBeUndefined();
		// The event is still recorded so redelivery stays idempotent.
		expect(
			await drizzle(env.DB)
				.select({ id: clerkWebhookEvents.id })
				.from(clerkWebhookEvents)
				.where(eq(clerkWebhookEvents.id, "msg_raced_upsert"))
				.all()
		).toEqual([{ id: "msg_raced_upsert" }]);
	});

	it("rolls back a duplicate batch that passed the replay check", async () => {
		const id = "msg_concurrent";
		const userId = "user_concurrent";
		const batch = env.DB.batch.bind(env.DB);
		const spy = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
			// The first delivery committed, then a newer email update arrived.
			const db = drizzle(env.DB);
			await db.insert(clerkWebhookEvents).values({ id, eventTimestamp: 100 }).run();
			await db.insert(users).values({ id: userId, emailHash: "newer" }).run();
			return batch(statements);
		});
		try {
			const payload = userUpsertPayload("user.updated", userId, [
				{ id: "primary", email_address: "old@example.com" }
			], "primary");
			expect((await sendWebhook(payload, { id })).status).toBe(200);
			expect((await findUser(userId))?.emailHash).toBe("newer");
		} finally {
			spy.mockRestore();
		}
	});

	it.each(["identity", "user"])("preserves later usage when %s cleanup fails", async (failedKey) => {
		const userId = `user_retry_cleanup_${failedKey}`;
		const emailHash = await emailIdentityHash(`retry-${failedKey}@example.com`);
		await drizzle(env.DB).insert(users).values({ id: userId, emailHash }).run();
		const identity = env.ENFORCEMENT.getByName(`identity:${emailHash}`);
		await identity.limitFixedWindow(2, 60, Date.now() - 1000);
		const payload = userDeletedPayload(userId);
		const id = "msg_retry_cleanup";
		const broken = new Proxy(env.ENFORCEMENT, {
			get(target, property) {
				if (property === "getByName") {
					return (key: string) => {
						if (key.startsWith(`${failedKey}:`)) throw new Error("limiter unavailable");
						return target.getByName(key);
					};
				}
				return Reflect.get(target, property, target);
			}
		});
		const failed = await sendWebhook(payload, { id, envOverride: { ENFORCEMENT: broken } });
		expect(failed.status).toBe(500);
		expect(await findUser(userId)).toBeUndefined();
		const previous = failedKey === "identity" ? 1 : 0;
		expect((await identity.fixedWindowUsage())?.count ?? 0).toBe(previous);
		expect((await identity.limitFixedWindow(2, 60)).allowed).toBe(true);
		expect((await sendWebhook(payload, { id })).status).toBe(200);
		expect((await identity.fixedWindowUsage())?.count).toBe(previous + 1);
		expect((await sendWebhook(payload, { id })).status).toBe(200);
		expect((await identity.fixedWindowUsage())?.count).toBe(previous + 1);
	});

	it("ignores an exact user.created redelivery instead of re-extending limited_until", async () => {
		const email = "replayed@example.com";
		const now = Date.now();
		await seedRecentTombstones(email, now);
		const payload = userUpsertPayload("user.created", "user_replayed", [
			{ id: "email_replayed", email_address: email }
		], "email_replayed");

		await sendWebhook(payload, { id: "msg_replayed_created" });
		expect((await findUser("user_replayed"))?.limitedUntil).not.toBeNull();
		// Move the stored value so any re-mutation by the replay would show.
		const sentinel = new Date(1_700_000_000_000);
		await drizzle(env.DB)
			.update(users)
			.set({ limitedUntil: sentinel })
			.where(eq(users.id, "user_replayed"))
			.run();

		const response = await sendWebhook(payload, { id: "msg_replayed_created" });

		expect(response.status).toBe(200);
		expect((await findUser("user_replayed"))?.limitedUntil).toEqual(sentinel);
	});

	it("cancels paused and unpaid subscriptions when a user is deleted", async () => {
		await seedSubscription("user_paused_delete", "sub_paused_delete", "paused");
		await seedSubscription("user_unpaid_delete", "sub_unpaid_delete", "unpaid");
		const stripeFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ status: "canceled" })
		);

		const pausedResponse = await sendWebhook(
			userDeletedPayload("user_paused_delete"),
			{ stripeFetch }
		);
		const unpaidResponse = await sendWebhook(
			userDeletedPayload("user_unpaid_delete"),
			{ stripeFetch }
		);

		expect(pausedResponse.status).toBe(200);
		expect(unpaidResponse.status).toBe(200);
		expect(stripeFetch).toHaveBeenCalledTimes(2);
		expect(stripeFetch.mock.calls.map(([url]) => String(url))).toEqual([
			"https://api.stripe.com/v1/subscriptions/sub_paused_delete",
			"https://api.stripe.com/v1/subscriptions/sub_unpaid_delete"
		]);
	});

	it("limits a recreated identity after two recent tombstones", async () => {
		const email = "repeat@example.com";
		const now = Date.now();
		await seedRecentTombstones(email, now);

		await sendWebhook(userUpsertPayload("user.created", "user_repeat", [
			{ id: "email_repeat", email_address: email }
		], "email_repeat"));

		const limitedUntil = (await findUser("user_repeat"))?.limitedUntil;
		expect(limitedUntil).not.toBeNull();
		expect(limitedUntil?.getTime()).toBeGreaterThanOrEqual(
			now + 7 * 86_400_000 - 1_000
		);
	});

	it("does not limit a recreation with only one tombstone in the last 30 days", async () => {
		const email = "old-delete@example.com";
		const emailHash = await emailIdentityHash(email);
		await drizzle(env.DB)
			.insert(accountTombstones)
			.values([
				{ eventId: "delete_recent", emailHash, deletedAt: new Date() },
				{ eventId: "delete_old", emailHash, deletedAt: new Date(Date.now() - 31 * 86_400_000) }
			])
			.run();

		await sendWebhook(userUpsertPayload("user.created", "user_old_delete", [
			{ id: "email_old", email_address: email }
		], "email_old"));

		expect((await findUser("user_old_delete"))?.limitedUntil).toBeNull();
	});
});

function userUpsertPayload(
	type: "user.created" | "user.updated",
	userId: string,
	emailAddresses: Array<{ id: string; email_address: string }>,
	primaryEmailAddressId: string
): ClerkPayload {
	return {
		type,
		timestamp: 100,
		data: {
			id: userId,
			email_addresses: emailAddresses,
			primary_email_address_id: primaryEmailAddressId
		}
	};
}

function userDeletedPayload(userId: string): ClerkPayload {
	return {
		type: "user.deleted",
		timestamp: 100,
		data: { id: userId, deleted: true }
	};
}

async function sendWebhook(
	payload: ClerkPayload,
	options: {
		id?: string;
		stripeFetch?: typeof fetch;
		envOverride?: Partial<Env>;
	} = {}
): Promise<Response> {
	const app = createApp({ stripeFetch: options.stripeFetch });
	return app.fetch(
		await signedRequest(payload, options),
		{ ...testEnv, ...options.envOverride },
		createExecutionContext()
	);
}

async function signedRequest(
	payload: ClerkPayload,
	options: { id?: string } = {}
): Promise<Request> {
	const body = JSON.stringify(payload);
	const id = options.id ?? `msg_${crypto.randomUUID()}`;
	const timestamp = Math.floor(Date.now() / 1000);
	const signature = await signSvix(`${id}.${timestamp}.${body}`);

	return new Request(WEBHOOK_URL, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"svix-id": id,
			"svix-timestamp": timestamp.toString(),
			"svix-signature": `v1,${signature}`
		},
		body
	});
}

async function signSvix(value: string): Promise<string> {
	const secret = decodeBase64(WEBHOOK_SECRET.slice("whsec_".length));
	const key = await crypto.subtle.importKey(
		"raw",
		secret,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"]
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		new TextEncoder().encode(value)
	);
	return encodeBase64(new Uint8Array(signature));
}

function decodeBase64(value: string): Uint8Array {
	return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
	return btoa(String.fromCharCode(...value));
}

async function findUser(id: string) {
	const [user] = await drizzle(env.DB)
		.select()
		.from(users)
		.where(eq(users.id, id))
		.limit(1)
		.all();
	return user;
}

async function seedRecentTombstones(email: string, now: number) {
	const emailHash = await emailIdentityHash(email);
	await drizzle(env.DB).insert(accountTombstones).values([
		{ eventId: "delete_recent_one", emailHash, deletedAt: new Date(now - 1_000) },
		{ eventId: "delete_recent_two", emailHash, deletedAt: new Date(now - 2_000) }
	]).run();
}

async function seedSubscription(
	userId: string,
	subscriptionId: string,
	status: "active" | "paused" | "unpaid" = "active",
	emailHash: string | null = null
) {
	const db = drizzle(env.DB);
	await db.insert(users).values({ id: userId, tier: "pro", emailHash }).run();
	await db.insert(stripeWebhookEvents)
		.values({ id: `evt_${subscriptionId}`, eventTimestamp: 100 })
		.run();
	await db.insert(stripeCustomers)
		.values({ userId, customerId: `cus_${userId}` })
		.run();
	await db.insert(stripeSubscriptions)
		.values({
			id: subscriptionId,
			customerId: `cus_${userId}`,
			priceId: env.STRIPE_PRICE_ID_YEARLY,
			userId,
			status,
			eventTimestamp: 100,
			eventId: `evt_${subscriptionId}`
		})
		.run();
}

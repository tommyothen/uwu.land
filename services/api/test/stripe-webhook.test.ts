import { createExecutionContext, env } from "cloudflare:test";
import {
	deletedUsers,
	stripeCustomers,
	stripeLifetimePurchases,
	stripeSubscriptions,
	stripeWebhookEvents,
	users
} from "@uwu/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/worker";
import { createApp } from "../src/worker";
import { resetD1 } from "./helpers/d1";

const WEBHOOK_SECRET = "whsec_stripe_test_secret";
const WEBHOOK_URL = "https://uwu.land/webhooks/stripe";
const app = createApp({
	stripeFetch: stripeFetchWithoutReversals((url) => {
		throw new Error(`Unexpected Stripe request to ${url}`);
	})
});
const testEnv = {
	...env,
	STRIPE_SECRET_KEY: "sk_test_stripe_backstop",
	STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET
} as Env;

interface StripePayload {
	id: string;
	type: string;
	created: number;
	data: {
		object: {
			id: string;
			customer: string;
			status: string;
			metadata: Record<string, string>;
			items: { data: Array<{ price: { id: string } }> };
		};
	};
}

interface SessionPayload {
	id: string;
	type: string;
	created: number;
	data: {
		object: {
			id: string;
			customer: string;
			mode: string;
			payment_status: string;
			payment_intent?: string;
			metadata: Record<string, string>;
		};
	};
}

interface ChargePayload {
	id: string;
	type: string;
	created: number;
	data: {
		object: {
			id: string;
			payment_intent?: string;
			amount: number;
			amount_refunded: number;
			refunded?: boolean;
		};
	};
}

interface DisputePayload {
	id: string;
	type: string;
	created: number;
	data: {
		object: {
			id: string;
			status: string;
			charge: string;
			payment_intent?: string;
		};
	};
}

type WebhookPayload =
	| StripePayload
	| SessionPayload
	| ChargePayload
	| DisputePayload;

beforeEach(async () => {
	await resetD1(env.DB);
});

describe("Stripe subscription webhook", () => {
	it("prefers the customer mapping when subscription metadata conflicts", async () => {
		await drizzle(env.DB).insert(users).values([{ id: "user_actual" }, { id: "user_wrong" }]).run();
		await drizzle(env.DB).insert(stripeCustomers).values({ userId: "user_actual", customerId: "cus_conflict" }).run();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const response = await sendWebhook(payload("customer.subscription.created", "active", {
				userId: "user_wrong", customerId: "cus_conflict", subscriptionId: "sub_conflict"
			}));
			expect(response.status).toBe(200);
			expect((await findSubscription("sub_conflict"))?.userId).toBe("user_actual");
			expect(await findTier("user_actual")).toBe("pro");
			expect(await findTier("user_wrong")).toBe("free");
			expect(warn).toHaveBeenCalledOnce();
		} finally {
			warn.mockRestore();
		}
	});

	it("accepts a valid signature, including when another v1 is present", async () => {
		const request = await signedRequest(
			payload("customer.subscription.created", "active"),
			{ extraV1: "0".repeat(64) }
		);

		const response = await app.fetch(request, testEnv, createExecutionContext());

		expect(response.status).toBe(200);
		expect(response.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("rejects a bad signature", async () => {
		const request = await signedRequest(
			payload("customer.subscription.created", "active")
		);
		request.headers.set(
			"Stripe-Signature",
			`t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`
		);

		const response = await app.fetch(request, testEnv, createExecutionContext());

		expect(response.status).toBe(400);
		expect(await drizzle(env.DB).select().from(stripeWebhookEvents).all()).toEqual([]);
	});

	it("rejects an empty webhook secret without throwing", async () => {
		const request = await signedRequest(
			payload("customer.subscription.created", "active")
		);
		const response = await app.fetch(
			request,
			{ ...testEnv, STRIPE_WEBHOOK_SECRET: "" },
			createExecutionContext()
		);

		expect(response.status).toBe(400);
	});

	it("refuses an oversized declared body before reading or verifying it", async () => {
		const request = await signedRequest(
			payload("customer.subscription.created", "active", {
				eventId: "evt_oversized",
				userId: "user_oversized",
				subscriptionId: "sub_oversized"
			})
		);
		request.headers.set("content-length", String(4 * 1024 * 1024));

		const response = await app.fetch(request, testEnv, createExecutionContext());

		expect(response.status).toBe(413);
		expect(await findWebhookEvent("evt_oversized")).toBeUndefined();
		expect(await findTier("user_oversized")).toBeUndefined();
	});

	it("accepts a delivery that declares no content length", async () => {
		// Fail open: a proxy that drops or mangles the header must not cost us a
		// real Stripe event.
		const request = await signedRequest(
			payload("customer.subscription.created", "active", {
				userId: "user_no_length",
				subscriptionId: "sub_no_length"
			})
		);
		request.headers.delete("content-length");

		const response = await app.fetch(request, testEnv, createExecutionContext());

		expect(response.status).toBe(200);
		expect(await findTier("user_no_length")).toBe("pro");
	});

	it("accepts a delivery whose content length is unparseable", async () => {
		const request = await signedRequest(
			payload("customer.subscription.created", "active", {
				userId: "user_bad_length",
				subscriptionId: "sub_bad_length"
			})
		);
		request.headers.set("content-length", "not-a-number");

		const response = await app.fetch(request, testEnv, createExecutionContext());

		expect(response.status).toBe(200);
		expect(await findTier("user_bad_length")).toBe("pro");
	});

	it("rejects a stale signature timestamp", async () => {
		const response = await sendWebhook(
			payload("customer.subscription.created", "active"),
			{ signatureTimestamp: Math.floor(Date.now() / 1000) - 301 }
		);

		expect(response.status).toBe(400);
	});

	it("sets the user to pro for an active configured-price subscription", async () => {
		await drizzle(env.DB).insert(users).values({ id: "user_paid" }).run();

		const response = await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_paid",
				subscriptionId: "sub_paid"
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_paid")).toBe("pro");
		expect(
			await drizzle(env.DB).select().from(stripeSubscriptions).all()
		).toMatchObject([
			{
				id: "sub_paid",
				customerId: "cus_test",
				priceId: env.STRIPE_PRICE_ID_MONTHLY,
				userId: "user_paid",
				status: "active"
			}
		]);
	});

	it("keeps the user free for an entitling status on another price", async () => {
		const response = await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_other_price",
				priceId: "price_not_first_class"
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_other_price")).toBe("free");
	});

	it("records an unknown status and fails entitlement closed", async () => {
		const response = await sendWebhook(
			payload("customer.subscription.updated", "future_status", {
				userId: "user_future_status",
				subscriptionId: "sub_future_status"
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_future_status")).toBe("free");
		const subscription = await findSubscription("sub_future_status");
		expect(subscription?.status).toBe("future_status");
	});

	it("accepts paused events and treats paused as non-entitling", async () => {
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_paused",
				subscriptionId: "sub_paused",
				eventTimestamp: 100
			})
		);
		const response = await sendWebhook(
			payload("customer.subscription.paused", "paused", {
				userId: "user_paused",
				subscriptionId: "sub_paused",
				eventTimestamp: 200
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_paused")).toBe("free");
		expect((await findSubscription("sub_paused"))?.status).toBe("paused");
	});

	const events = {
		creation: ["customer.subscription.created", "incomplete"],
		activation: ["customer.subscription.updated", "active"],
		deletion: ["customer.subscription.deleted", "canceled"]
	} as const;

	it.each([
		["activation", "deletion", "canceled", "free"],
		["deletion", "activation", "canceled", "free"],
		["creation", "activation", "active", "pro"],
		["activation", "creation", "active", "pro"]
	] as const)("resolves same-second %s then %s to %s", async (first, second, status, tier) => {
		for (const event of [first, second]) {
			const [type, state] = events[event];
			const response = await sendWebhook(payload(type, state, {
				userId: "user_tie",
				subscriptionId: "sub_tie",
				eventTimestamp: 200
			}));
			expect(response.status).toBe(200);
		}

		expect((await findSubscription("sub_tie"))?.status).toBe(status);
		expect(await findTier("user_tie")).toBe(tier);
	});

	it("keeps a same-second recovery when the older unpaid event arrives late", async () => {
		const options = {
			userId: "user_tie_recovery",
			subscriptionId: "sub_tie_recovery"
		};
		await sendWebhook(
			payload("customer.subscription.updated", "unpaid", {
				...options,
				eventTimestamp: 100
			})
		);
		await sendWebhook(
			payload("customer.subscription.updated", "active", {
				...options,
				eventTimestamp: 200
			})
		);
		await sendWebhook(
			payload("customer.subscription.updated", "unpaid", {
				...options,
				eventTimestamp: 200
			})
		);

		expect((await findSubscription("sub_tie_recovery"))?.status).toBe("active");
		expect(await findTier("user_tie_recovery")).toBe("pro");
	});

	it("ignores an out-of-order older event", async () => {
		await sendWebhook(
			payload("customer.subscription.updated", "active", {
				userId: "user_ordered",
				subscriptionId: "sub_ordered",
				eventTimestamp: 200
			})
		);
		await sendWebhook(
			payload("customer.subscription.deleted", "canceled", {
				userId: "user_ordered",
				subscriptionId: "sub_ordered",
				eventTimestamp: 100
			})
		);

		expect(await findTier("user_ordered")).toBe("pro");
		expect((await findSubscription("sub_ordered"))?.status).toBe("active");
	});

	it("short-circuits a replay before applying changed state", async () => {
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				eventId: "evt_replay",
				userId: "user_replay",
				subscriptionId: "sub_replay",
				eventTimestamp: 100
			})
		);
		const response = await sendWebhook(
			payload("customer.subscription.deleted", "canceled", {
				eventId: "evt_replay",
				userId: "user_replay",
				subscriptionId: "sub_replay",
				eventTimestamp: 200
			})
		);

		expect(response.status).toBe(200);
		expect((await findSubscription("sub_replay"))?.status).toBe("active");
		expect(await findTier("user_replay")).toBe("pro");
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toHaveLength(1);
	});

	it("uses the tracked owner for a metadata-less cancellation", async () => {
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_tracked",
				subscriptionId: "sub_tracked",
				eventTimestamp: 100
			})
		);
		const event = payload("customer.subscription.deleted", "canceled", {
			userId: "unused",
			subscriptionId: "sub_tracked",
			eventTimestamp: 200
		});
		delete event.data.object.metadata.userId;

		const response = await sendWebhook(event);

		expect(response.status).toBe(200);
		expect(await findTier("user_tracked")).toBe("free");
	});

	it("acknowledges a metadata-less unknown subscription without mutation", async () => {
		const event = payload("customer.subscription.created", "active");
		delete event.data.object.metadata.userId;
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});

		const response = await sendWebhook(event);

		expect(response.status).toBe(200);
		expect(await drizzle(env.DB).select().from(stripeWebhookEvents).all()).toEqual([]);
		expect(await drizzle(env.DB).select().from(stripeSubscriptions).all()).toEqual([]);
		// A paid subscription we cannot attribute to anyone is money taken for
		// nothing; a silent 200 is exactly what hid the customer-fallback gap.
		expect(consoleError).toHaveBeenCalled();
		consoleError.mockRestore();
	});

	it("stays quiet for an unattributable cancellation", async () => {
		const event = payload("customer.subscription.deleted", "canceled");
		delete event.data.object.metadata.userId;
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});

		const response = await sendWebhook(event);

		expect(response.status).toBe(200);
		// Nothing was ever entitled, so nothing is owed. Only live subscription
		// events are worth waking someone up for.
		expect(consoleError).not.toHaveBeenCalled();
		consoleError.mockRestore();
	});

	it("entitles a known customer whose subscription carries no metadata", async () => {
		// The Billing Portal, the Stripe dashboard and the API all create
		// subscriptions without our `subscription_data[metadata][userId]`, and a
		// re-subscribe after a cancellation has no surviving subscription row
		// either. The customer mapping is the only link back to the buyer.
		await drizzle(env.DB).insert(users).values({ id: "user_portal" }).run();
		await drizzle(env.DB)
			.insert(stripeCustomers)
			.values({ userId: "user_portal", customerId: "cus_portal" })
			.run();
		const event = payload("customer.subscription.created", "active", {
			subscriptionId: "sub_portal",
			customerId: "cus_portal"
		});
		delete event.data.object.metadata.userId;

		const response = await sendWebhook(event);

		expect(response.status).toBe(200);
		expect(await findTier("user_portal")).toBe("pro");
		expect((await findSubscription("sub_portal"))?.userId).toBe("user_portal");
	});

	it("keeps a second customer's tracked subscription when metadata names a deleted user", async () => {
		for (const customerId of ["cus_first", "cus_second"]) {
			await sendWebhook(payload("customer.subscription.created", "active", {
				customerId, subscriptionId: `sub_${customerId}`
			}));
		}
		await drizzle(env.DB).insert(deletedUsers).values({
			userId: "user_gone", deletedAt: new Date()
		}).run();
		const stripeFetch = vi.fn<typeof fetch>();
		const response = await sendInjectedWebhook(
			payload("customer.subscription.updated", "past_due", {
				subscriptionId: "sub_cus_second", customerId: "cus_second",
				userId: "user_gone", eventTimestamp: 200
			}),
			{ stripeFetch }
		);
		expect(response.status).toBe(200);
		expect(stripeFetch).not.toHaveBeenCalled();
		expect(await findSubscription("sub_cus_second")).toMatchObject({
			userId: "user_test", status: "past_due"
		});
	});

	it("repairs a conflicting subscription from its customer mapping", async () => {
		await drizzle(env.DB).insert(users).values({ id: "user_first" }).run();
		await drizzle(env.DB).insert(users).values({ id: "user_second" }).run();
		await drizzle(env.DB)
			.insert(stripeCustomers)
			.values({ userId: "user_first", customerId: "cus_shared" })
			.run();
		await drizzle(env.DB).insert(stripeWebhookEvents).values({ id: "evt_seed", eventTimestamp: 100 }).run();
		await drizzle(env.DB).insert(stripeSubscriptions).values({
			id: "sub_shared", userId: "user_second", customerId: "cus_shared",
			status: "active", priceId: "price_test", eventTimestamp: 100, eventId: "evt_seed"
		}).run();
		const event = payload("customer.subscription.updated", "past_due", {
			subscriptionId: "sub_shared",
			customerId: "cus_shared",
			eventTimestamp: 200
		});
		delete event.data.object.metadata.userId;

		const response = await sendWebhook(event);

		expect(response.status).toBe(200);
		expect((await findSubscription("sub_shared"))?.userId).toBe("user_first");
	});

	it("cancels a deleted user's metadata-less subscription via the customer mapping", async () => {
		// Only reachable through the race: deletion erases stripe_customers, so
		// the mapping had to be read before the deletion committed. Before the
		// customer fallback existed this 200'd silently and left a live
		// subscription billing an account that no longer exists.
		await drizzle(env.DB)
			.insert(stripeCustomers)
			.values({ userId: "user_erased", customerId: "cus_erased" })
			.run();
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_erased", deletedAt: new Date() })
			.run();
		const stripeFetch = vi.fn<typeof fetch>(async () => Response.json({}));
		const event = payload("customer.subscription.created", "active", {
			eventId: "evt_erased_customer",
			subscriptionId: "sub_erased_customer",
			customerId: "cus_erased"
		});
		delete event.data.object.metadata.userId;

		const response = await sendInjectedWebhook(event, { stripeFetch });

		expect(response.status).toBe(200);
		expect(String(stripeFetch.mock.calls[0]?.[0])).toContain(
			"/v1/subscriptions/sub_erased_customer"
		);
		expect(await findSubscription("sub_erased_customer")).toBeUndefined();
	});

	it("does not transfer subscription ownership through conflicting metadata", async () => {
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_old_owner",
				subscriptionId: "sub_transferred",
				eventTimestamp: 100
			})
		);
		await sendWebhook(
			payload("customer.subscription.updated", "active", {
				userId: "user_new_owner",
				subscriptionId: "sub_transferred",
				eventTimestamp: 200
			})
		);

		expect(await findTier("user_old_owner")).toBe("pro");
		expect(await findTier("user_new_owner")).toBeUndefined();
		expect((await findSubscription("sub_transferred"))?.userId).toBe(
			"user_old_owner"
		);
	});

	it("does not resurrect a deleted user from a late subscription event", async () => {
		// Account deletion cancels the Stripe subscription, which makes Stripe
		// emit customer.subscription.deleted back at us after the local rows are
		// gone. That echo must not recreate the account.
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_erased", deletedAt: new Date() })
			.run();

		const response = await sendWebhook(
			payload("customer.subscription.deleted", "canceled", {
				eventId: "evt_deleted_echo",
				userId: "user_erased",
				subscriptionId: "sub_erased",
				eventTimestamp: 200
			})
		);

		expect(response.status).toBe(200);
		expect(await drizzle(env.DB).select().from(users).all()).toEqual([]);
		expect(await drizzle(env.DB).select().from(stripeCustomers).all()).toEqual([]);
		expect(
			await drizzle(env.DB).select().from(stripeSubscriptions).all()
		).toEqual([]);
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toMatchObject([{ id: "evt_deleted_echo" }]);
	});

	it("retries a portal cancellation after deletion wins the subscription write", async () => {
		await drizzle(env.DB).insert(stripeCustomers).values({ userId: "user_portal", customerId: "cus_portal" }).run();
		const event = payload("customer.subscription.created", "active", {
			customerId: "cus_portal", subscriptionId: "sub_portal"
		});
		delete event.data.object.metadata.userId;
		const stripeFetch = vi.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(Response.json({}));
		const batch = env.DB.batch.bind(env.DB);
		const spy = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
			await batch([
				env.DB.prepare("DELETE FROM stripe_customers"),
				env.DB.prepare("INSERT INTO deleted_users VALUES ('user_portal', 1)")
			]);
			return batch(statements);
		});
		try {
			expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(500);
			expect(await findWebhookEvent(event.id)).toBeUndefined();
			expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(200);
			expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(200);
			expect(stripeFetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
				["https://api.stripe.com/v1/subscriptions/sub_portal", "DELETE"],
				["https://api.stripe.com/v1/subscriptions/sub_portal", "DELETE"]
			]);
			expect(await findSubscription("sub_portal")).toBeUndefined();
		} finally {
			spy.mockRestore();
		}
	});

	it("cancels the subscription in Stripe when a deleted user's checkout completes late", async () => {
		// A Checkout session finished after the account deletion creates a live
		// subscription we hold no rows for. The backstop must cancel it in
		// Stripe so it cannot keep billing.
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_erased", deletedAt: new Date() })
			.run();
		const stripeFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ status: "canceled" })
		);

		const response = await sendInjectedWebhook(
			payload("customer.subscription.created", "active", {
				eventId: "evt_backstop_cancel",
				userId: "user_erased",
				subscriptionId: "sub_backstop"
			}),
			{ stripeFetch }
		);

		expect(response.status).toBe(200);
		expect(stripeFetch).toHaveBeenCalledTimes(1);
		const [url, init] = stripeFetch.mock.calls[0] ?? [];
		expect(url).toBe("https://api.stripe.com/v1/subscriptions/sub_backstop");
		expect(init?.method).toBe("DELETE");
		expect(new Headers(init?.headers).get("authorization")).toBe(
			"Bearer sk_test_stripe_backstop"
		);
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toMatchObject([{ id: "evt_backstop_cancel" }]);
		expect(await drizzle(env.DB).select().from(users).all()).toEqual([]);
		expect(
			await drizzle(env.DB).select().from(stripeSubscriptions).all()
		).toEqual([]);
	});

	it("ignores another product after account deletion", async () => {
		await drizzle(env.DB).insert(deletedUsers).values({ userId: "user_test", deletedAt: new Date() }).run();
		const stripeFetch = vi.fn<typeof fetch>();
		const response = await sendInjectedWebhook(
			payload("customer.subscription.created", "active", { priceId: "price_other" }),
			{ stripeFetch }
		);
		expect(response.status).toBe(200);
		expect(stripeFetch).not.toHaveBeenCalled();
	});

	it("returns 500 without recording the event when the backstop cancel fails", async () => {
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_erased", deletedAt: new Date() })
			.run();
		const failingFetch = vi.fn<typeof fetch>(async () =>
			Response.json(
				{ error: { type: "api_error", code: "api_error" } },
				{ status: 500 }
			)
		);
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		const event = payload("customer.subscription.created", "active", {
			eventId: "evt_backstop_retry",
			userId: "user_erased",
			subscriptionId: "sub_backstop_retry"
		});

		const failed = await sendInjectedWebhook(event, {
			stripeFetch: failingFetch
		});

		expect(failed.status).toBe(500);
		expect(consoleError).toHaveBeenCalled();
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toEqual([]);

		// The event was not recorded, so Stripe's retry passes the replay check
		// and re-attempts the cancel.
		const succeedingFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ status: "canceled" })
		);
		const retried = await sendInjectedWebhook(event, {
			stripeFetch: succeedingFetch
		});

		expect(retried.status).toBe(200);
		expect(succeedingFetch).toHaveBeenCalledTimes(1);
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toMatchObject([{ id: "evt_backstop_retry" }]);
		consoleError.mockRestore();
	});

	it("does not attempt a cancel for a deleted user's cancellation echo", async () => {
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_erased", deletedAt: new Date() })
			.run();
		const stripeFetch = vi.fn<typeof fetch>();

		const response = await sendInjectedWebhook(
			payload("customer.subscription.deleted", "canceled", {
				eventId: "evt_echo_no_cancel",
				userId: "user_erased",
				subscriptionId: "sub_echo_no_cancel"
			}),
			{ stripeFetch }
		);

		expect(response.status).toBe(200);
		expect(stripeFetch).not.toHaveBeenCalled();
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toMatchObject([{ id: "evt_echo_no_cancel" }]);
	});

	it("keeps cancellation retryable when the backstop has no secret", async () => {
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_erased", deletedAt: new Date() })
			.run();
		const stripeFetch = vi.fn<typeof fetch>();
		const response = await sendInjectedWebhook(
			payload("customer.subscription.created", "active", {
				eventId: "evt_backstop_no_secret",
				userId: "user_erased",
				subscriptionId: "sub_backstop_no_secret"
			}),
			{ stripeFetch, envOverride: { STRIPE_SECRET_KEY: undefined } }
		);

		expect(response.status).toBe(500);
		expect(stripeFetch).not.toHaveBeenCalled();
		expect(await findWebhookEvent("evt_backstop_no_secret")).toBeUndefined();
	});

	it("still applies subscription events for live users alongside a deleted one", async () => {
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_erased", deletedAt: new Date() })
			.run();

		const response = await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_alive",
				subscriptionId: "sub_alive"
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_alive")).toBe("pro");
	});

	it("acknowledges an unknown event type without querying D1", async ({ onTestFinished }) => {
		const prepare = vi.spyOn(testEnv.DB, "prepare");
		onTestFinished(() => prepare.mockRestore());

		const response = await sendWebhook(
			payload("invoice.payment_succeeded", "active")
		);

		expect(response.status).toBe(200);
		expect(prepare).not.toHaveBeenCalled();
	});
});

describe("Stripe lifetime checkout webhook", () => {
	it("entitles a completed launch-price lifetime session", async () => {
		const response = await sendWebhook(
			sessionPayload({
				eventId: "evt_life_launch",
				metadataUserId: "user_life",
				sessionId: "cs_life",
				paymentIntent: "pi_test"
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_life")).toBe("pro");
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toMatchObject([
			{
				id: "cs_life",
				paymentIntentId: "pi_test",
				customerId: "cus_test",
				priceId: env.STRIPE_PRICE_ID_LIFETIME_LAUNCH,
				userId: "user_life",
				status: "paid",
				eventId: "evt_life_launch"
			}
		]);
		expect(
			await drizzle(env.DB).select().from(stripeCustomers).all()
		).toMatchObject([{ userId: "user_life", customerId: "cus_test" }]);
	});

	it("entitles a completed regular-price lifetime session", async () => {
		const response = await sendWebhook(
			sessionPayload({
				metadataUserId: "user_regular",
				sessionId: "cs_regular",
				priceId: env.STRIPE_PRICE_ID_LIFETIME
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_regular")).toBe("pro");
		expect(
			(await drizzle(env.DB).select().from(stripeLifetimePurchases).all())[0]
				?.priceId
		).toBe(env.STRIPE_PRICE_ID_LIFETIME);
	});

	it("prefers the customer mapping when lifetime session metadata conflicts", async () => {
		await drizzle(env.DB).insert(users).values([{ id: "user_actual" }, { id: "user_wrong" }]).run();
		await drizzle(env.DB).insert(stripeCustomers).values({ userId: "user_actual", customerId: "cus_conflict" }).run();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const response = await sendWebhook(
				sessionPayload({
					metadataUserId: "user_wrong",
					customer: "cus_conflict",
					sessionId: "cs_conflict"
				})
			);
			expect(response.status).toBe(200);
			expect(await findTier("user_actual")).toBe("pro");
			expect(await findTier("user_wrong")).toBe("free");
			expect(warn).toHaveBeenCalledOnce();
		} finally {
			warn.mockRestore();
		}
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toMatchObject([{ id: "cs_conflict", userId: "user_actual" }]);
	});

	it.each(["lifetime", "subscription", "refund"])("settles a raced %s owner before changing Stripe", async (kind) => {
		const db = drizzle(env.DB);
		if (kind === "refund") {
			await db.insert(deletedUsers).values({ userId: "user_wrong", deletedAt: new Date() }).run();
		} else {
			await sendWebhook(payload("customer.subscription.created", "active", {
				userId: "user_wrong", customerId: "cus_other"
			}));
		}
		// Commit the mapping after any standalone reads, just before the
		// reservation executes. Only an atomic lookup sees the new owner.
		const commitMapping = vi.fn(() => db.insert(stripeCustomers)
			.values({ userId: "user_actual", customerId: "cus_race" }).run());
		const staleDb: D1Database = Object.assign(Object.create(env.DB), {
			prepare(query: string) {
				const statement = env.DB.prepare(query);
				if (!/INSERT\s+INTO\s+stripe_customer_owners/i.test(query)) return statement;
				return {
					bind(...values: unknown[]) {
						const bound = statement.bind(...values);
						return {
							async first() {
								await commitMapping();
								return bound.first();
							}
						};
					}
				};
			}
		});
		const event = kind === "subscription"
			? payload("customer.subscription.created", "active", {
				userId: "user_wrong", customerId: "cus_race", subscriptionId: "sub_race"
			})
			: sessionPayload({ metadataUserId: "user_wrong", customer: "cus_race" });
		const mutations = vi.fn(() => Response.json({}));
		const stripeFetch = stripeFetchWithoutReversals(mutations);
		const first = await sendInjectedWebhook(event, { stripeFetch, envOverride: { DB: staleDb } });
		expect(commitMapping).toHaveBeenCalledOnce();
		expect(first.status).toBe(200);
		expect(await findWebhookEvent(event.id)).toBeDefined();
		expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(200);
		expect(mutations).not.toHaveBeenCalled();
		expect(await findTier("user_actual")).toBe("pro");
		const row = kind === "subscription" ? await findSubscription("sub_race")
			: (await db.select().from(stripeLifetimePurchases).all())[0];
		expect(row?.userId).toBe("user_actual");
	});

	it.each(["user_two", null])("leaves an ambiguous secondary customer retryable with claim %s", async (metadataUserId) => {
		const db = drizzle(env.DB);
		await db.insert(stripeWebhookEvents).values({ id: "evt_history", eventTimestamp: 10 }).run();
		for (const userId of ["user_one", "user_two"]) {
			await db.insert(stripeSubscriptions).values({
				id: `sub_${userId}`, customerId: "cus_legacy", userId,
				priceId: env.STRIPE_PRICE_ID_MONTHLY, status: "active",
				eventTimestamp: 10, eventId: "evt_history"
			}).run();
		}
		const event = sessionPayload({ customer: "cus_legacy", metadataUserId });
		const stripeFetch = stripeFetchWithoutReversals(() => Response.json({}));
		expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(500);
		expect(stripeFetch).not.toHaveBeenCalled();
		expect(await findWebhookEvent(event.id)).toBeUndefined();
		await db.insert(stripeCustomers).values({ userId: "user_two", customerId: "cus_legacy" }).run();
		expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(200);
		expect(subscriptionCall(stripeFetch)[0]).toContain("/sub_user_two");
	});

	it("keeps the secondary customer with its owner across a failed upgrade and conflicting delivery", async () => {
		await sendWebhook(payload("customer.subscription.created", "active"));
		const event = sessionPayload({ customer: "cus_secondary", metadataUserId: "user_test" });
		const failure = stripeFetchWithoutReversals(() => new Response(null, { status: 503 }));
		expect((await sendInjectedWebhook(event, { stripeFetch: failure })).status).toBe(500);
		expect(await findWebhookEvent(event.id)).toBeUndefined();
		await sendWebhook(payload("customer.subscription.created", "active", {
			userId: "user_wrong", customerId: "cus_secondary", subscriptionId: "sub_secondary"
		}));
		expect((await findSubscription("sub_secondary"))?.userId).toBe("user_test");
		const stripeFetch = stripeFetchWithoutReversals(() => Response.json({}));
		expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(200);
		expect(await findTier("user_wrong")).toBeUndefined();
		expect(await drizzle(env.DB).select().from(stripeLifetimePurchases).all())
			.toMatchObject([{ userId: "user_test", customerId: "cus_secondary" }]);
	});

	it("short-circuits a replayed lifetime event", async () => {
		const first = sessionPayload({
			eventId: "evt_life_replay",
			metadataUserId: "user_replay_life",
			sessionId: "cs_replay_life"
		});

		expect((await sendWebhook(first)).status).toBe(200);

		// A different session avoids the purchase conflict guard. Only the
		// event ID should prevent a second purchase from being processed.
		const stripeFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [] }));
		const response = await sendInjectedWebhook(sessionPayload({
			eventId: first.id,
			metadataUserId: "user_replay_life",
			sessionId: "cs_other",
			paymentIntent: "pi_other"
		}), { stripeFetch });

		expect(response.status).toBe(200);
		expect(stripeFetch).not.toHaveBeenCalled();
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toMatchObject([{ id: "cs_replay_life" }]);
	});

	it("writes one row for a repeated session under a new event id", async () => {
		await sendWebhook(
			sessionPayload({
				eventId: "evt_life_a",
				metadataUserId: "user_dup",
				sessionId: "cs_dup"
			})
		);
		await sendWebhook(payload("customer.subscription.created", "active", { userId: "user_dup" }));
		const stripeFetch = vi.fn<typeof fetch>();
		const response = await sendInjectedWebhook(
			sessionPayload({
				eventId: "evt_life_b",
				metadataUserId: "user_dup",
				sessionId: "cs_dup"
			}), { stripeFetch }
		);
		expect(stripeFetch).not.toHaveBeenCalled();

		expect(response.status).toBe(200);
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toHaveLength(1);
	});

	it("acknowledges a subscription-mode checkout without a lifetime row", async () => {
		const response = await sendWebhook(
			sessionPayload({
				eventId: "evt_sub_mode",
				metadataUserId: "user_sub_mode",
				mode: "subscription"
			})
		);

		expect(response.status).toBe(200);
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toEqual([]);
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toMatchObject([{ id: "evt_sub_mode" }]);
	});

	it("ignores an unpaid lifetime session", async () => {
		const response = await sendWebhook(
			sessionPayload({
				metadataUserId: "user_unpaid",
				paymentStatus: "unpaid"
			})
		);

		expect(response.status).toBe(200);
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toEqual([]);
	});

	it("ignores a session on an unrecognised price", async () => {
		const response = await sendWebhook(
			sessionPayload({
				metadataUserId: "user_bad_price",
				priceId: "price_not_lifetime"
			})
		);

		expect(response.status).toBe(200);
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toEqual([]);
	});

	it("acknowledges an unattributable lifetime session without a row", async () => {
		const response = await sendWebhook(
			sessionPayload({
				eventId: "evt_orphan",
				metadataUserId: null,
				customer: "cus_unknown"
			})
		);

		expect(response.status).toBe(200);
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toEqual([]);
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toMatchObject([{ id: "evt_orphan" }]);
	});

	it("rejects a lifetime session missing its payment intent", async () => {
		const response = await sendWebhook(
			sessionPayload({
				metadataUserId: "user_no_pi",
				paymentIntent: null
			})
		);

		expect(response.status).toBe(400);
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toEqual([]);
	});

	it("ends a live subscription at period end when a lifetime upgrade completes", async () => {
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_upgrade",
				subscriptionId: "sub_upgrade"
			})
		);
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_upgrade",
				subscriptionId: "sub_other",
				priceId: "price_other"
			})
		);
		const stripeFetch = stripeFetchWithoutReversals(() =>
			Response.json({ status: "canceled" })
		);
		const upgradeApp = createApp({ stripeFetch });

		const response = await upgradeApp.fetch(
			await signedRequest(
				sessionPayload({
					eventId: "evt_upgrade",
					metadataUserId: "user_upgrade",
					sessionId: "cs_upgrade"
				})
			),
			testEnv,
			createExecutionContext()
		);

		expect(response.status).toBe(200);
		expect(stripeFetch.mock.calls.filter(([url]) => String(url).includes("/subscriptions/"))).toHaveLength(1);
		const [url, init] = subscriptionCall(stripeFetch);
		expect(url).toBe("https://api.stripe.com/v1/subscriptions/sub_upgrade");
		// Not a DELETE: the buyer keeps the days they already paid for, and the
		// lifetime row entitles pro either way.
		expect(init?.method).toBe("POST");
		expect(String(init?.body)).toBe("cancel_at_period_end=true");
		expect(await findTier("user_upgrade")).toBe("pro");
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toHaveLength(1);
	});

	it("fails closed without recording when an upgrade cancel fails", async () => {
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_upgrade_fail",
				subscriptionId: "sub_upgrade_fail"
			})
		);
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		const failingFetch = vi.fn<typeof fetch>(async () =>
			Response.json(
				{ error: { type: "api_error", code: "api_error" } },
				{ status: 500 }
			)
		);
		const event = sessionPayload({
			eventId: "evt_upgrade_fail",
			metadataUserId: "user_upgrade_fail",
			sessionId: "cs_upgrade_fail"
		});

		const failed = await createApp({ stripeFetch: failingFetch }).fetch(
			await signedRequest(event),
			testEnv,
			createExecutionContext()
		);

		expect(failed.status).toBe(500);
		expect(await findWebhookEvent("evt_upgrade_fail")).toBeUndefined();
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toEqual([]);

		const succeedingFetch = stripeFetchWithoutReversals(() =>
			Response.json({ status: "canceled" })
		);
		const retried = await createApp({ stripeFetch: succeedingFetch }).fetch(
			await signedRequest(event),
			testEnv,
			createExecutionContext()
		);

		expect(retried.status).toBe(200);
		expect(subscriptionCall(succeedingFetch)[0]).toBe(
			"https://api.stripe.com/v1/subscriptions/sub_upgrade_fail"
		);
		expect(await findWebhookEvent("evt_upgrade_fail")).toBeDefined();
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toHaveLength(1);
		consoleError.mockRestore();
	});

	// A delayed-notification payment method (bank debit or transfer) completes
	// the session while still unpaid; this is the event that says the money
	// arrived. Without it, such a payment could never entitle anyone.
	it("entitles a lifetime purchase that clears asynchronously", async () => {
		const unpaid = sessionPayload({
			eventId: "evt_async_pending",
			metadataUserId: "user_async",
			sessionId: "cs_async",
			paymentStatus: "unpaid"
		});
		await sendWebhook(unpaid);
		// The unpaid session writes nothing at all — no user, no purchase.
		expect(await findTier("user_async")).toBeUndefined();
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toEqual([]);

		const cleared = sessionPayload({
			eventId: "evt_async_cleared",
			metadataUserId: "user_async",
			sessionId: "cs_async"
		});
		cleared.type = "checkout.session.async_payment_succeeded";
		const response = await sendWebhook(cleared);

		expect(response.status).toBe(200);
		expect(await findTier("user_async")).toBe("pro");
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toMatchObject([{ id: "cs_async", status: "paid" }]);
	});

	it("keeps a partially refunded charge paid before checkout arrives", async () => {
		const event = sessionPayload();
		const stripeFetch = vi.fn<typeof fetch>(async (input) =>
			String(input).includes("/payment_intents/")
				? Response.json({ latest_charge: { refunded: false, amount: 5900, amount_refunded: 500 } })
				: Response.json({ data: [] })
		);
		expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(200);
		expect(stripeFetch).toHaveBeenCalledWith(
			"https://api.stripe.com/v1/payment_intents/pi_test?expand[]=latest_charge",
			expect.anything()
		);
		expect(await findTier("user_life")).toBe("pro");
	});

	it("records a lost dispute known only to Stripe", async () => {
		const stripeFetch = vi.fn<typeof fetch>(async (input) =>
			String(input).includes("/disputes?")
				? Response.json({ data: [{ status: "lost" }] })
				: Response.json({ latest_charge: { refunded: false } })
		);
		expect((await sendInjectedWebhook(sessionPayload(), { stripeFetch })).status).toBe(200);
		expect(await findTier("user_life")).toBe("free");
		expect(await drizzle(env.DB).select().from(stripeLifetimePurchases).all())
			.toMatchObject([{ status: "disputed" }]);
	});

	it.each(["refunded", "disputed"] as const)(
		"records a purchase as %s when the reversal lands during a stale Stripe lookup",
		async (status) => {
			await sendWebhook(
				payload("customer.subscription.created", "active", {
					userId: "user_life",
					subscriptionId: "sub_keep"
				})
			);
			const stripeFetch = vi.fn<typeof fetch>(async (input) => {
				if (String(input).includes("/disputes?")) {
					return Response.json({ data: [] });
				}
				if (String(input).includes("/subscriptions/")) {
					return Response.json({ cancel_at_period_end: true });
				}
				const reversal = status === "refunded"
					? await sendWebhook(chargePayload({ paymentIntent: "pi_test" }))
					: await sendInjectedWebhook(disputePayload(), {
							stripeFetch: async () => Response.json({ invoice: null })
						});
				expect(reversal.status).toBe(200);
				return Response.json({ latest_charge: { refunded: false } });
			});
			const session = sessionPayload();
			expect((await sendInjectedWebhook(session, { stripeFetch })).status).toBe(200);
			expect(stripeFetch.mock.calls.some(([url]) => String(url).includes("/subscriptions/"))).toBe(false);
			expect(await findTier("user_life")).toBe("pro");
			const events = await drizzle(env.DB).select().from(stripeWebhookEvents).all();
			expect(events.some(({ id }) => id.includes("pi_test"))).toBe(false);
			expect(await drizzle(env.DB).select().from(stripeLifetimePurchases).all())
				.toMatchObject([{ status }]);
		}
	);

	it("retries compensation when deletion wins during checkout and the refund fails", async () => {
		const event = sessionPayload({ eventId: "evt_delete_race" });
		const refund = vi.fn<(url: string, body: string) => Promise<Response>>()
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(Response.json({ error: { code: "charge_already_refunded" } }, { status: 400 }));
		const stripeFetch = vi.fn<typeof fetch>(async (input, init) => {
			if (init?.method === "POST") {
				return refund(String(input), String(init.body));
			}
			if (String(input).includes("/disputes?")) {
				return Response.json({ data: [] });
			}
			await drizzle(env.DB).insert(deletedUsers).values({
				userId: "user_life", deletedAt: new Date()
			}).run();
			return Response.json({ latest_charge: { refunded: false } });
		});

		expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(500);
		expect(await findWebhookEvent(event.id)).toBeUndefined();
		expect(await findTier("user_life")).toBeUndefined();
		expect(await drizzle(env.DB).select().from(stripeLifetimePurchases).all()).toEqual([]);
		expect(await drizzle(env.DB).select().from(stripeCustomers).all()).toEqual([]);
		expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(200);
		expect(await findWebhookEvent(event.id)).toBeDefined();
		expect((await sendInjectedWebhook(event, { stripeFetch })).status).toBe(200);
		expect(refund.mock.calls).toEqual([
			["https://api.stripe.com/v1/refunds", "payment_intent=pi_test"],
			["https://api.stripe.com/v1/refunds", "payment_intent=pi_test"]
		]);
	});

	it("never entitles a purchase Stripe already refunded", async () => {
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_raced",
				subscriptionId: "sub_raced"
			})
		);
		const stripeFetch = vi.fn<typeof fetch>(async (input) => {
			if (String(input).includes("/payment_intents/")) {
				return Response.json({
					latest_charge: { amount: 5900, amount_refunded: 5900 }
				});
			}
			return Response.json({ status: "canceled" });
		});
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});

		const response = await createApp({ stripeFetch }).fetch(
			await signedRequest(
				sessionPayload({
					eventId: "evt_raced",
					metadataUserId: "user_raced",
					sessionId: "cs_raced",
					paymentIntent: "pi_raced"
				})
			),
			testEnv,
			createExecutionContext()
		);

		expect(response.status).toBe(200);
		// Recorded for the audit trail, but refunded rows do not entitle.
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toMatchObject([{ id: "cs_raced", status: "refunded" }]);
		// Still pro: their subscription is untouched, which is the point — a
		// refunded purchase must not cancel the plan they still have.
		expect(await findTier("user_raced")).toBe("pro");
		expect(subscriptionCall(stripeFetch)[0]).toBe("undefined");
		expect((await findSubscription("sub_raced"))?.status).toBe("active");
		consoleError.mockRestore();
	});

	it("entitles when the refund lookup itself fails", async () => {
		const stripeFetch = vi.fn<typeof fetch>(async (input) =>
			String(input).includes("/payment_intents/")
				? new Response("nope", { status: 503 })
				: Response.json({ data: [] })
		);
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});

		const response = await createApp({ stripeFetch }).fetch(
			await signedRequest(
				sessionPayload({
					eventId: "evt_lookup_fail",
					metadataUserId: "user_lookup_fail",
					sessionId: "cs_lookup_fail",
					paymentIntent: "pi_lookup_fail"
				})
			),
			testEnv,
			createExecutionContext()
		);

		expect(stripeFetch).toHaveBeenCalledWith(
			"https://api.stripe.com/v1/payment_intents/pi_lookup_fail?expand[]=latest_charge",
			expect.anything()
		);
		expect(response.status).toBe(200);
		expect(await findTier("user_lookup_fail")).toBe("pro");
		consoleError.mockRestore();
	});

	// Stripe refuses cancel_at_period_end on an already-terminal subscription
	// and gives no stable error code, so the code stops trying to be clever and
	// cancels immediately instead of 500-looping while the buyer waits.
	it("falls back to an immediate cancel when scheduling one is rejected", async () => {
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_fallback",
				subscriptionId: "sub_fallback"
			})
		);
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		const stripeFetch = stripeFetchWithoutReversals((_url, init) => {
			if (init?.method === "POST") {
				return Response.json(
					{
						error: {
							type: "invalid_request_error",
							message:
								"You cannot update a subscription that is `canceled` or `incomplete_expired`."
						}
					},
					{ status: 400 }
				);
			}
			return Response.json({ status: "canceled" });
		});

		const response = await createApp({ stripeFetch }).fetch(
			await signedRequest(
				sessionPayload({
					eventId: "evt_fallback",
					metadataUserId: "user_fallback",
					sessionId: "cs_fallback"
				})
			),
			testEnv,
			createExecutionContext()
		);

		expect(response.status).toBe(200);
		const methods = stripeFetch.mock.calls
			.filter((c) => String(c[0]).includes("/v1/subscriptions/"))
			.map((c) => (c[1] as RequestInit | undefined)?.method);
		expect(methods).toEqual(["POST", "DELETE"]);
		expect(await findTier("user_fallback")).toBe("pro");
		consoleError.mockRestore();
	});

	// Reachable once promotion codes are exposed on lifetime: a 100%-off code
	// leaves nothing to charge, so Stripe creates no payment intent and the
	// purchase cannot be recorded. Retrying will not change that, so the event
	// is acknowledged with a loud log rather than looped on forever.
	it("acknowledges a fully discounted lifetime session without entitling", async () => {
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		const event = sessionPayload({
			eventId: "evt_free",
			metadataUserId: "user_free",
			sessionId: "cs_free",
			paymentIntent: null
		});
		(event.data.object as { amount_total?: number }).amount_total = 0;

		const response = await sendWebhook(event);

		expect(response.status).toBe(200);
		expect(await findTier("user_free")).toBeUndefined();
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toEqual([]);
		// Recorded, so Stripe stops redelivering something we cannot honour.
		expect(await findWebhookEvent("evt_free")).toBeDefined();
		expect(consoleError).toHaveBeenCalled();
		consoleError.mockRestore();
	});

	it("refunds and records but never entitles a deleted user's purchase", async () => {
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_gone", deletedAt: new Date() })
			.run();
		const stripeFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ id: "re_test", status: "succeeded" })
		);

		const response = await createApp({ stripeFetch }).fetch(
			await signedRequest(
				sessionPayload({
					eventId: "evt_gone",
					metadataUserId: "user_gone",
					sessionId: "cs_gone",
					paymentIntent: "pi_test"
				})
			),
			testEnv,
			createExecutionContext()
		);

		expect(response.status).toBe(200);
		expect(stripeFetch).toHaveBeenCalledTimes(1);
		const [url, init] = stripeFetch.mock.calls[0] ?? [];
		expect(url).toBe("https://api.stripe.com/v1/refunds");
		expect(init?.method).toBe("POST");
		expect(new Headers(init?.headers).get("authorization")).toBe(
			"Bearer sk_test_stripe_backstop"
		);
		expect(String(init?.body)).toBe("payment_intent=pi_test");
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toMatchObject([{ id: "evt_gone" }]);
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toEqual([]);
		expect(await drizzle(env.DB).select().from(users).all()).toEqual([]);
	});

	it("returns 500 without recording when a deleted user's refund fails", async () => {
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_gone_retry", deletedAt: new Date() })
			.run();
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		const failingFetch = vi.fn<typeof fetch>(async () =>
			Response.json(
				{ error: { type: "api_error", code: "api_error" } },
				{ status: 500 }
			)
		);
		const event = sessionPayload({
			eventId: "evt_gone_retry",
			metadataUserId: "user_gone_retry",
			sessionId: "cs_gone_retry",
			paymentIntent: "pi_retry"
		});

		const failed = await createApp({ stripeFetch: failingFetch }).fetch(
			await signedRequest(event),
			testEnv,
			createExecutionContext()
		);

		expect(failed.status).toBe(500);
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toEqual([]);

		const succeedingFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ id: "re_test", status: "succeeded" })
		);
		const retried = await createApp({ stripeFetch: succeedingFetch }).fetch(
			await signedRequest(event),
			testEnv,
			createExecutionContext()
		);

		expect(retried.status).toBe(200);
		expect(succeedingFetch).toHaveBeenCalledTimes(1);
		expect(
			await drizzle(env.DB).select().from(stripeWebhookEvents).all()
		).toMatchObject([{ id: "evt_gone_retry" }]);
		consoleError.mockRestore();
	});

	it("leaves the event retryable when a deleted user's refund has no secret", async () => {
		await drizzle(env.DB)
			.insert(deletedUsers)
			.values({ userId: "user_gone_nokey", deletedAt: new Date() })
			.run();
		const stripeFetch = vi.fn<typeof fetch>();
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});

		const response = await createApp({ stripeFetch }).fetch(
			await signedRequest(
				sessionPayload({
					eventId: "evt_gone_nokey",
					metadataUserId: "user_gone_nokey",
					sessionId: "cs_gone_nokey"
				})
			),
			{ ...testEnv, STRIPE_SECRET_KEY: undefined },
			createExecutionContext()
		);

		expect(response.status).toBe(500);
		expect(stripeFetch).not.toHaveBeenCalled();
		expect(consoleError).toHaveBeenCalled();
		expect(await findWebhookEvent("evt_gone_nokey")).toBeUndefined();
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toEqual([]);
		expect(await drizzle(env.DB).select().from(users).all()).toEqual([]);
		consoleError.mockRestore();
	});

	it("entitles the upgrade but logs when live subs cannot be cancelled", async () => {
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_upgrade_nokey",
				subscriptionId: "sub_upgrade_nokey"
			})
		);
		const stripeFetch = vi.fn<typeof fetch>();
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});

		const response = await createApp({ stripeFetch }).fetch(
			await signedRequest(
				sessionPayload({
					eventId: "evt_upgrade_nokey",
					metadataUserId: "user_upgrade_nokey",
					sessionId: "cs_upgrade_nokey"
				})
			),
			{ ...testEnv, STRIPE_SECRET_KEY: undefined },
			createExecutionContext()
		);

		expect(response.status).toBe(200);
		expect(stripeFetch).not.toHaveBeenCalled();
		expect(consoleError).toHaveBeenCalled();
		expect(await findTier("user_upgrade_nokey")).toBe("pro");
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toHaveLength(1);
		consoleError.mockRestore();
	});

	it("keeps a lifetime holder pro when their subscription is deleted", async () => {
		await sendWebhook(
			sessionPayload({
				eventId: "evt_both_life",
				metadataUserId: "user_both",
				sessionId: "cs_both",
				paymentIntent: "pi_both"
			})
		);
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_both",
				subscriptionId: "sub_both",
				eventTimestamp: 100
			})
		);

		const response = await sendWebhook(
			payload("customer.subscription.deleted", "canceled", {
				userId: "user_both",
				subscriptionId: "sub_both",
				eventTimestamp: 200
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_both")).toBe("pro");
	});
});

describe("Stripe dispute webhook", () => {
	it("revokes a lifetime purchase when its dispute is lost", async () => {
		await sendWebhook(
			sessionPayload({
				eventId: "evt_dispute_setup",
				metadataUserId: "user_dispute",
				sessionId: "cs_dispute",
				paymentIntent: "pi_dispute"
			})
		);
		expect(await findTier("user_dispute")).toBe("pro");

		const response = await sendWebhook(
			disputePayload({ eventId: "evt_dispute_lost", paymentIntent: "pi_dispute" })
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_dispute")).toBe("free");
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toMatchObject([
			{ id: "cs_dispute", status: "disputed", eventId: "evt_dispute_lost" }
		]);
	});

	it("leaves the purchase standing when the dispute is won", async () => {
		await sendWebhook(
			sessionPayload({
				eventId: "evt_dispute_won_setup",
				metadataUserId: "user_dispute_won",
				sessionId: "cs_dispute_won",
				paymentIntent: "pi_dispute_won"
			})
		);

		const response = await sendWebhook(
			disputePayload({ status: "won", paymentIntent: "pi_dispute_won" })
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_dispute_won")).toBe("pro");
	});

	it("cancels only the subscription whose invoice dispute is lost", async () => {
		for (const subscriptionId of ["sub_dispute_old", "sub_dispute_new"]) {
			await sendWebhook(
				payload("customer.subscription.created", "active", {
					userId: "user_sub_dispute",
					customerId: "cus_sub_dispute",
					subscriptionId
				})
			);
		}
		const stripeFetch = vi.fn<typeof fetch>(async (input) =>
			String(input).includes("/v1/charges/ch_sub_dispute")
				? Response.json({
						id: "ch_sub_dispute",
						invoice: { id: "in_old", subscription: "sub_dispute_old" }
					})
				: Response.json({ status: "canceled" })
		);

		const response = await sendInjectedWebhook(
			disputePayload({ chargeId: "ch_sub_dispute", paymentIntent: "pi_invoice" }),
			{ stripeFetch }
		);

		expect(response.status).toBe(200);
		const cancelled = stripeFetch.mock.calls
			.map(([url]) => String(url))
			.filter((url) => url.includes("/v1/subscriptions/"));
		expect(cancelled).toEqual([
			"https://api.stripe.com/v1/subscriptions/sub_dispute_old"
		]);
		expect(subscriptionCall(stripeFetch)[1]?.method).toBe("DELETE");
	});

	it("leaves a subscription it never recorded alone", async () => {
		const stripeFetch = vi.fn<typeof fetch>(async () =>
			Response.json({
				id: "ch_other_product",
				invoice: { id: "in_other", subscription: "sub_other_product" }
			})
		);

		const response = await sendInjectedWebhook(
			disputePayload({ chargeId: "ch_other_product" }),
			{ stripeFetch }
		);

		expect(response.status).toBe(200);
		expect(stripeFetch).toHaveBeenCalledTimes(1);
		expect(subscriptionCall(stripeFetch)[0]).toBe("undefined");
	});

	it("leaves a recorded subscription on another product's price alone", async () => {
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_other_price",
				subscriptionId: "sub_other_price",
				priceId: "price_other_product"
			})
		);
		const stripeFetch = vi.fn<typeof fetch>(async () =>
			Response.json({
				id: "ch_other_price",
				invoice: { id: "in_other_price", subscription: "sub_other_price" }
			})
		);

		const response = await sendInjectedWebhook(
			disputePayload({ chargeId: "ch_other_price" }),
			{ stripeFetch }
		);

		expect(response.status).toBe(200);
		expect(subscriptionCall(stripeFetch)[0]).toBe("undefined");
	});

	it("leaves a lost dispute to retry when the Stripe key is missing", async () => {
		const stripeFetch = vi.fn<typeof fetch>();
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		try {
			const response = await sendInjectedWebhook(
				disputePayload({ eventId: "evt_dispute_no_key" }),
				{ stripeFetch, envOverride: { STRIPE_SECRET_KEY: undefined } }
			);

			expect(response.status).toBe(500);
			expect(stripeFetch).not.toHaveBeenCalled();
			expect(
				await drizzle(env.DB)
					.select()
					.from(stripeWebhookEvents)
					.where(eq(stripeWebhookEvents.id, "evt_dispute_no_key"))
					.all()
			).toEqual([]);
		} finally {
			consoleError.mockRestore();
		}
	});

	it("records a lifetime purchase as disputed when the dispute arrived first", async () => {
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		try {
			const disputeFetch = vi.fn<typeof fetch>(async () =>
				Response.json({ id: "ch_early", invoice: null })
			);
			const dispute = await sendInjectedWebhook(
				disputePayload({ chargeId: "ch_early", paymentIntent: "pi_early" }),
				{ stripeFetch: disputeFetch }
			);
			expect(dispute.status).toBe(200);

			const sessionFetch = vi.fn<typeof fetch>();
			const session = await sendInjectedWebhook(
				sessionPayload({
					metadataUserId: "user_dispute_early",
					sessionId: "cs_dispute_early",
					paymentIntent: "pi_early"
				}),
				{ stripeFetch: sessionFetch }
			);

			expect(sessionFetch).not.toHaveBeenCalled();
			expect(session.status).toBe(200);
			expect(await findTier("user_dispute_early")).toBe("free");
			expect(
				await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
			).toMatchObject([{ id: "cs_dispute_early", status: "disputed" }]);
		} finally {
			consoleError.mockRestore();
		}
	});

	it("does not treat a redelivered disputed purchase as paid", async () => {
		await sendWebhook(
			sessionPayload({
				eventId: "evt_disputed_replay_setup",
				metadataUserId: "user_disputed_replay",
				sessionId: "cs_disputed_replay",
				paymentIntent: "pi_disputed_replay"
			})
		);
		await sendWebhook(
			disputePayload({ paymentIntent: "pi_disputed_replay" })
		);
		await sendWebhook(
			payload("customer.subscription.created", "active", {
				userId: "user_disputed_replay",
				subscriptionId: "sub_disputed_replay"
			})
		);
		const stripeFetch = vi.fn<typeof fetch>(async () => Response.json({}));

		const response = await sendInjectedWebhook(
			sessionPayload({
				eventId: "evt_disputed_replay_again",
				metadataUserId: "user_disputed_replay",
				sessionId: "cs_disputed_replay",
				paymentIntent: "pi_disputed_replay"
			}),
			{ stripeFetch }
		);

		expect(response.status).toBe(200);
		expect(stripeFetch).not.toHaveBeenCalled();
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toMatchObject([{ id: "cs_disputed_replay", status: "disputed" }]);
	});

	it("leaves a lost dispute to retry when Stripe cannot be asked", async () => {
		const stripeFetch = vi.fn<typeof fetch>(
			async () => new Response(null, { status: 503 })
		);
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		try {
			const response = await sendInjectedWebhook(
				disputePayload({ eventId: "evt_dispute_retry" }),
				{ stripeFetch }
			);

			expect(response.status).toBe(500);
			expect(
				await drizzle(env.DB)
					.select()
					.from(stripeWebhookEvents)
					.where(eq(stripeWebhookEvents.id, "evt_dispute_retry"))
					.all()
			).toEqual([]);
		} finally {
			consoleError.mockRestore();
		}
	});
});

describe("Stripe refund webhook", () => {
	// Every case starts from a real entitling purchase so the revocation is
	// observable as a tier change, not just a column edit.
	beforeEach(async () => {
		await sendWebhook(
			sessionPayload({
				eventId: "evt_refund_setup",
				metadataUserId: "user_refund",
				sessionId: "cs_refund",
				paymentIntent: "pi_refund"
			})
		);
	});

	it("revokes a fully refunded lifetime purchase", async () => {
		expect(await findTier("user_refund")).toBe("pro");

		const response = await sendWebhook(
			chargePayload({ eventId: "evt_refunded", paymentIntent: "pi_refund" })
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_refund")).toBe("free");
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toMatchObject([
			{ id: "cs_refund", status: "refunded", eventId: "evt_refunded" }
		]);
	});

	it("keeps a double-charged buyer pro when one of the two payments is refunded", async () => {
		// Two checkout sessions created in parallel can both be paid: the
		// already-lifetime check in billing-routes.ts runs at session creation,
		// not at completion. The agreed resolution is a manual refund of the
		// duplicate, which is only acceptable if revoking one row leaves the
		// survivor entitling. Characterisation test — it passes today and is
		// here so a change to tierRecomputeStatement cannot quietly turn a
		// duplicate-charge refund into an entitlement loss.
		await sendWebhook(
			sessionPayload({
				eventId: "evt_refund_duplicate",
				metadataUserId: "user_refund",
				sessionId: "cs_refund_duplicate",
				paymentIntent: "pi_refund_duplicate"
			})
		);
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toHaveLength(2);

		const response = await sendWebhook(
			chargePayload({
				eventId: "evt_duplicate_refunded",
				paymentIntent: "pi_refund_duplicate"
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_refund")).toBe("pro");
		expect(
			await drizzle(env.DB).select().from(stripeLifetimePurchases).all()
		).toMatchObject([
			{ id: "cs_refund", status: "paid" },
			{ id: "cs_refund_duplicate", status: "refunded" }
		]);
	});

	it("keeps the purchase entitled on a partial refund", async () => {
		const response = await sendWebhook(
			chargePayload({
				eventId: "evt_partial",
				paymentIntent: "pi_refund",
				refunded: false,
				amountRefunded: 900
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_refund")).toBe("pro");
		expect(
			(await drizzle(env.DB).select().from(stripeLifetimePurchases).all())[0]
				?.status
		).toBe("paid");
		expect(await findWebhookEvent("evt_partial")).toBeDefined();
	});

	it("treats a full refund reported only by amount as full", async () => {
		const response = await sendWebhook(
			chargePayload({
				eventId: "evt_amount_only",
				paymentIntent: "pi_refund",
				refunded: null,
				amountRefunded: 5900
			})
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_refund")).toBe("free");
	});

	it("acknowledges a refund for a charge we hold no purchase for", async () => {
		const response = await sendWebhook(
			chargePayload({ eventId: "evt_other_refund", paymentIntent: "pi_other" })
		);

		expect(response.status).toBe(200);
		expect(await findTier("user_refund")).toBe("pro");
		expect(await findWebhookEvent("evt_other_refund")).toBeDefined();
	});

	it("stays revoked when the same refund is redelivered", async () => {
		const event = chargePayload({
			eventId: "evt_refund_replay",
			paymentIntent: "pi_refund"
		});
		await sendWebhook(event);

		const replay = await sendWebhook(event);

		expect(replay.status).toBe(200);
		expect(await findTier("user_refund")).toBe("free");
		expect(
			(await drizzle(env.DB).select().from(stripeLifetimePurchases).all())[0]
				?.status
		).toBe("refunded");
	});

	it("rejects a refund payload without a charge id", async () => {
		const event = chargePayload({ eventId: "evt_bad_charge" });
		event.data.object.id = "";

		const response = await sendWebhook(event);

		expect(response.status).toBe(400);
		expect(await findWebhookEvent("evt_bad_charge")).toBeUndefined();
		expect(await findTier("user_refund")).toBe("pro");
	});
});

function payload(
	type: string,
	status: string,
	options: {
		eventId?: string;
		eventTimestamp?: number;
		subscriptionId?: string;
		userId?: string;
		priceId?: string;
		customerId?: string;
	} = {}
): StripePayload {
	const userId = options.userId ?? "user_test";
	return {
		id: options.eventId ?? `evt_${crypto.randomUUID()}`,
		type,
		created: options.eventTimestamp ?? 100,
		data: {
			object: {
				id: options.subscriptionId ?? `sub_${userId}`,
				customer: options.customerId ?? "cus_test",
				status,
				metadata: { userId },
				items: {
					data: [
						{
							price: {
								id: options.priceId ?? env.STRIPE_PRICE_ID_MONTHLY
							}
						}
					]
				}
			}
		}
	};
}

// Pass null to omit the payment intent or user metadata.
function sessionPayload(
	options: {
		eventId?: string;
		eventTimestamp?: number;
		sessionId?: string;
		customer?: string;
		mode?: string;
		paymentStatus?: string;
		paymentIntent?: string | null;
		metadataUserId?: string | null;
		priceId?: string;
	} = {}
): SessionPayload {
	const metadata: Record<string, string> = {
		priceId: options.priceId ?? env.STRIPE_PRICE_ID_LIFETIME_LAUNCH
	};
	if (options.metadataUserId !== null) {
		metadata.userId = options.metadataUserId ?? "user_life";
	}
	const object: SessionPayload["data"]["object"] = {
		id: options.sessionId ?? "cs_test",
		customer: options.customer ?? "cus_test",
		mode: options.mode ?? "payment",
		payment_status: options.paymentStatus ?? "paid",
		metadata
	};
	if (options.paymentIntent !== null) {
		object.payment_intent = options.paymentIntent ?? "pi_test";
	}
	return {
		id: options.eventId ?? `evt_${crypto.randomUUID()}`,
		type: "checkout.session.completed",
		created: options.eventTimestamp ?? 100,
		data: { object }
	};
}

// Builds a charge.dispute.closed envelope, lost unless told otherwise.
function disputePayload(
	options: {
		eventId?: string;
		status?: string;
		chargeId?: string;
		paymentIntent?: string;
	} = {}
): DisputePayload {
	return {
		id: options.eventId ?? `evt_${crypto.randomUUID()}`,
		type: "charge.dispute.closed",
		created: 400,
		data: {
			object: {
				id: "dp_test",
				status: options.status ?? "lost",
				charge: options.chargeId ?? "ch_test",
				payment_intent: options.paymentIntent ?? "pi_test"
			}
		}
	};
}

// Builds a charge.refunded envelope. The lifetime launch price is 5900 cents,
// so amount defaults to that and a full refund is amount_refunded === amount.
// `null` on `refunded` omits Stripe's own flag, leaving only the amounts.
function chargePayload(
	options: {
		eventId?: string;
		eventTimestamp?: number;
		chargeId?: string;
		paymentIntent?: string | null;
		amount?: number;
		amountRefunded?: number;
		refunded?: boolean | null;
	} = {}
): ChargePayload {
	const amount = options.amount ?? 5900;
	const object: ChargePayload["data"]["object"] = {
		id: options.chargeId ?? "ch_test",
		amount,
		amount_refunded: options.amountRefunded ?? amount
	};
	if (options.paymentIntent !== null) {
		object.payment_intent = options.paymentIntent ?? "pi_test";
	}
	if (options.refunded !== null) {
		object.refunded = options.refunded ?? true;
	}
	return {
		id: options.eventId ?? `evt_${crypto.randomUUID()}`,
		type: "charge.refunded",
		created: options.eventTimestamp ?? 300,
		data: { object }
	};
}

// A normal lifetime purchase has neither a refund nor a lost dispute.
function stripeFetchWithoutReversals(
	rest: (url: string, init?: RequestInit) => Response
): ReturnType<typeof vi.fn<typeof fetch>> {
	return vi.fn<typeof fetch>(async (input, init) => {
		const url = String(input);
		if (url.includes("/payment_intents/")) {
			return Response.json({ latest_charge: { refunded: false } });
		}
		if (url.includes("/disputes?")) {
			return Response.json({ object: "list", data: [] });
		}
		return rest(url, init as RequestInit | undefined);
	});
}

// Picks the subscription call out of a mock that now sees more than one URL.
function subscriptionCall(
	mock: ReturnType<typeof vi.fn<typeof fetch>>
): [string, RequestInit | undefined] {
	const call = mock.mock.calls.find((c) =>
		String(c[0]).includes("/v1/subscriptions/")
	);
	return [String(call?.[0]), call?.[1] as RequestInit | undefined];
}

async function sendWebhook(
	payloadValue: WebhookPayload,
	options: { signatureTimestamp?: number; extraV1?: string } = {}
): Promise<Response> {
	return app.fetch(
		await signedRequest(payloadValue, options),
		testEnv,
		createExecutionContext()
	);
}

async function sendInjectedWebhook(
	payloadValue: WebhookPayload,
	options: {
		stripeFetch: typeof fetch;
		envOverride?: Partial<Env>;
	}
): Promise<Response> {
	return createApp({ stripeFetch: options.stripeFetch }).fetch(
		await signedRequest(payloadValue),
		{ ...testEnv, ...options.envOverride },
		createExecutionContext()
	);
}

async function signedRequest(
	payloadValue: WebhookPayload,
	options: { signatureTimestamp?: number; extraV1?: string } = {}
): Promise<Request> {
	const body = JSON.stringify(payloadValue);
	const timestamp =
		options.signatureTimestamp ?? Math.floor(Date.now() / 1000);
	const signature = await sign(`${timestamp}.${body}`);
	const extra = options.extraV1 === undefined ? "" : `,v1=${options.extraV1}`;
	return new Request(WEBHOOK_URL, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"Stripe-Signature": `t=${timestamp}${extra},v1=${signature}`
		},
		body
	});
}

async function sign(value: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(WEBHOOK_SECRET),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"]
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		new TextEncoder().encode(value)
	);
	return Array.from(new Uint8Array(signature), (byte) =>
		byte.toString(16).padStart(2, "0")
	).join("");
}

async function findTier(userId: string): Promise<"free" | "pro" | undefined> {
	const [user] = await drizzle(env.DB)
		.select({ tier: users.tier })
		.from(users)
		.where(eq(users.id, userId))
		.limit(1)
		.all();
	return user?.tier;
}

async function findWebhookEvent(id: string) {
	const [event] = await drizzle(env.DB)
		.select()
		.from(stripeWebhookEvents)
		.where(eq(stripeWebhookEvents.id, id))
		.limit(1)
		.all();
	return event;
}

async function findSubscription(id: string) {
	const [subscription] = await drizzle(env.DB)
		.select()
		.from(stripeSubscriptions)
		.where(eq(stripeSubscriptions.id, id))
		.limit(1)
		.all();
	return subscription;
}

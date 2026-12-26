import type {
	BillingCheckoutRequest,
	BillingCheckoutResponse,
	BillingPortalResponse
} from "@uwu/shared";
import { LAUNCH_OFFER } from "@uwu/shared";
import type { Context } from "hono";
import * as z from "zod";
import type { AuthOptions } from "./auth";
import {
	configuredLifetimePriceIds,
	configuredPriceIds,
	ENTITLING_STATUS_SQL
} from "./billing-shared";
import { isDeletedUser } from "./deletion";
import { errorResponse } from "./errors";
import { DurableObjectFixedWindow } from "./rate-limit";
import { isRecord, readJson, requireSession } from "./request-utils";
import type { Env } from "./worker";

const ACCOUNT_URL = "https://app.uwu.land/dashboard/account";
const STRIPE_API = "https://api.stripe.com/v1";
const checkoutSchema = z.object({
	cadence: z.enum(["monthly", "lifetime"])
}).strict() satisfies z.ZodType<BillingCheckoutRequest>;

export interface BillingRouteOptions {
	auth?: AuthOptions;
	stripeFetch?: typeof fetch;
	/** Test seam; production always follows the shared constant. */
	launchOffer?: boolean;
}

export async function createBillingCheckout(
	c: Context<{ Bindings: Env }>,
	options: BillingRouteOptions = {}
): Promise<Response> {
	const auth = await requireSession(
		c,
		options,
		"API keys cannot manage billing."
	);
	if (auth instanceof Response) {
		return auth;
	}

	const rateLimit = await new DurableObjectFixedWindow(
		c.env.ENFORCEMENT,
		5,
		60
	).limit(`billing:checkout:user:${auth.userId}`);
	if (!rateLimit.allowed) {
		return errorResponse(
			429,
			"rate_limited",
			"Rate limit exceeded.",
			rateLimit.retryAfterSeconds
		);
	}

	// A session resolved just before account deletion committed must not be
	// able to start a payable checkout. The atomic backstop is the guarded
	// insert in findOrCreateCustomer; this is the cheap early-out.
	if (await isDeletedUser(c.env.DB, auth.userId)) {
		return errorResponse(403, "account_deleted", "This account has been closed.");
	}

	const body = await readJson(c.req.raw);
	const parsed = checkoutSchema.safeParse(body);
	if (!parsed.success) {
		return errorResponse(400, "invalid_body", "Invalid request body.");
	}

	const launchOffer = options.launchOffer ?? LAUNCH_OFFER;
	const [monthlyPriceId, yearlyPriceId] = configuredPriceIds(c.env);
	const [lifetimePriceId, lifetimeLaunchPriceId] =
		configuredLifetimePriceIds(c.env);

	// Both checks below run at session CREATION, so they cannot close the
	// double-charge race: two checkouts started in parallel each see no
	// purchase and each get a session, and a session left open can be completed
	// long after a later one succeeded. Two paid lifetime rows is the outcome
	// that costs money.
	//
	// Deliberately not fixed here. Listing and expiring the user's open
	// sessions would put an extra Stripe round trip — and a new failure mode —
	// on the hot path of every upgrade, to close a race that needs two
	// concurrent checkouts by the same person. Duplicates are resolved by
	// refunding the extra payment from the Stripe dashboard: charge.refunded
	// flips only the matching row, and the tier recompute still finds the
	// survivor, so the buyer keeps First-Class. See the duplicate-lifetime
	// section of the refunds runbook for the detection query.
	//
	// The subscription case is covered separately by Stripe's "limit customers
	// to one subscription" setting, which has to stay enabled.

	// A paid lifetime purchase is terminal: nothing further to buy.
	const lifetime = await c.env.DB.prepare(
		"SELECT 1 FROM stripe_lifetime_purchases WHERE user_id = ? AND status = 'paid' AND price_id IN (?, ?) LIMIT 1"
	)
		.bind(auth.userId, lifetimePriceId, lifetimeLaunchPriceId)
		.first();
	if (lifetime !== null) {
		return errorResponse(
			409,
			"already_subscribed",
			"This account is already First-Class."
		);
	}
	// An active subscriber may still buy lifetime (the upgrade path); only a
	// second subscription is blocked.
	if (parsed.data.cadence === "monthly") {
		const subscription = await c.env.DB.prepare(
			`SELECT 1 FROM stripe_subscriptions WHERE user_id = ? AND status IN (${ENTITLING_STATUS_SQL}) AND price_id IN (?, ?) LIMIT 1`
		)
			.bind(auth.userId, monthlyPriceId, yearlyPriceId)
			.first();
		if (subscription !== null) {
			return errorResponse(
				409,
				"already_subscribed",
				"This account is already First-Class."
			);
		}
	}

	const secret = c.env.STRIPE_SECRET_KEY;
	if (secret === undefined || secret.length === 0) {
		return stripeUnavailable();
	}
	const stripeFetch = options.stripeFetch ?? fetch;
	const customerId = await findOrCreateCustomer(
		c.env.DB,
		stripeFetch,
		secret,
		auth.userId
	);
	if (customerId === null) {
		return stripeUnavailable();
	}

	let params: URLSearchParams;
	if (parsed.data.cadence === "monthly") {
		params = new URLSearchParams({
			mode: "subscription",
			customer: customerId,
			"line_items[0][price]": monthlyPriceId,
			"line_items[0][quantity]": "1",
			client_reference_id: auth.userId,
			"subscription_data[metadata][userId]": auth.userId,
			"automatic_tax[enabled]": "true",
			// Required alongside automatic_tax whenever a saved Customer is
			// passed: Stripe rejects the session with
			// customer_tax_location_invalid unless the Customer already has an
			// address or Checkout is allowed to save the one it collects. Our
			// Customers are created bare, so this is not optional.
			"customer_update[address]": "auto",
			success_url: `${ACCOUNT_URL}?upgraded=1`,
			cancel_url: ACCOUNT_URL
		});
		if (launchOffer) {
			// duration:forever coupon — launch subscribers renew at the
			// discounted price for as long as they stay subscribed. Checkout
			// allows one discount per session, so a server-attached coupon and a
			// customer-entered code are mutually exclusive: the launch offer wins
			// while it runs.
			params.set("discounts[0][coupon]", c.env.STRIPE_LAUNCH_COUPON_ID);
		} else {
			params.set("allow_promotion_codes", "true");
		}
	} else {
		const priceId = launchOffer ? lifetimeLaunchPriceId : lifetimePriceId;
		params = new URLSearchParams({
			mode: "payment",
			customer: customerId,
			"line_items[0][price]": priceId,
			"line_items[0][quantity]": "1",
			client_reference_id: auth.userId,
			// The completed-session webhook has no line items; the price
			// travels in metadata so the webhook can validate and record it.
			"metadata[userId]": auth.userId,
			"metadata[priceId]": priceId,
			"payment_intent_data[metadata][userId]": auth.userId,
			"automatic_tax[enabled]": "true",
			// Required alongside automatic_tax whenever a saved Customer is
			// passed: Stripe rejects the session with
			// customer_tax_location_invalid unless the Customer already has an
			// address or Checkout is allowed to save the one it collects. Our
			// Customers are created bare, so this is not optional.
			"customer_update[address]": "auto",
			// The lifetime branch never attaches a discount of its own — the
			// launch offer is a separate Price — so it is free to accept
			// promotion codes for one-off promos and giveaways. Restrict each
			// code in Stripe (max_redemptions, expires_at, a single customer)
			// rather than here.
			allow_promotion_codes: "true",
			success_url: `${ACCOUNT_URL}?upgraded=1&plan=lifetime`,
			cancel_url: ACCOUNT_URL
		});
	}
	const url = await createStripeSession(
		stripeFetch,
		`${STRIPE_API}/checkout/sessions`,
		secret,
		params
	);
	if (url === null) {
		return stripeUnavailable();
	}

	return Response.json({ url } satisfies BillingCheckoutResponse);
}

export async function createBillingPortal(
	c: Context<{ Bindings: Env }>,
	options: BillingRouteOptions = {}
): Promise<Response> {
	const auth = await requireSession(
		c,
		options,
		"API keys cannot manage billing."
	);
	if (auth instanceof Response) {
		return auth;
	}

	const rateLimit = await new DurableObjectFixedWindow(
		c.env.ENFORCEMENT,
		5,
		60
	).limit(`billing:portal:user:${auth.userId}`);
	if (!rateLimit.allowed) {
		return errorResponse(
			429,
			"rate_limited",
			"Rate limit exceeded.",
			rateLimit.retryAfterSeconds
		);
	}

	const customer = await c.env.DB.prepare(
		"SELECT customer_id FROM stripe_customers WHERE user_id = ?"
	)
		.bind(auth.userId)
		.first<{ customer_id: string }>();
	if (customer === null) {
		return errorResponse(404, "not_found", "Subscription not found.");
	}

	const secret = c.env.STRIPE_SECRET_KEY;
	if (secret === undefined || secret.length === 0) {
		return stripeUnavailable();
	}
	const url = await createStripeSession(
		options.stripeFetch ?? fetch,
		`${STRIPE_API}/billing_portal/sessions`,
		secret,
		new URLSearchParams({
			customer: customer.customer_id,
			return_url: ACCOUNT_URL
		})
	);
	if (url === null) {
		return stripeUnavailable();
	}

	return Response.json({ url } satisfies BillingPortalResponse);
}

// Exported so the deletion race test can run it with a deletion committing
// mid-flight (inside the injected stripeFetch).
export async function findOrCreateCustomer(
	db: D1Database,
	stripeFetch: typeof fetch,
	secret: string,
	userId: string
): Promise<string | null> {
	const existing = await db
		.prepare("SELECT customer_id FROM stripe_customers WHERE user_id = ?")
		.bind(userId)
		.first<{ customer_id: string }>();
	if (existing !== null) {
		return existing.customer_id;
	}

	const customerId = await createStripeCustomer(
		stripeFetch,
		secret,
		userId
	);
	if (customerId === null) {
		return null;
	}
	// The deleted_users guard is folded into the insert so it is atomic
	// against a deletion committing while the Stripe call above was in
	// flight. When blocked, the re-select below finds nothing and checkout
	// aborts without handing back a session. Accepted residual: a checkout
	// session ISSUED before deletion can still be completed on Stripe's side;
	// the stripe webhook blackholes subscription events for deleted users (no
	// service is granted) and cancelUserSubscriptions covers tracked
	// subscriptions, so we do not try to expire Stripe sessions here.
	await db
		.prepare(
			"INSERT INTO stripe_customers (user_id, customer_id, created_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM deleted_users WHERE user_id = ?) ON CONFLICT (user_id) DO NOTHING"
		)
		.bind(userId, customerId, Math.floor(Date.now() / 1000), userId)
		.run();
	const stored = await db
		.prepare("SELECT customer_id FROM stripe_customers WHERE user_id = ?")
		.bind(userId)
		.first<{ customer_id: string }>();
	return stored?.customer_id ?? null;
}

async function createStripeCustomer(
	stripeFetch: typeof fetch,
	secret: string,
	userId: string
): Promise<string | null> {
	const url = `${STRIPE_API}/customers`;
	let response: Response;
	try {
		response = await stripeFetch(url, {
			method: "POST",
			headers: stripeHeaders(secret),
			body: new URLSearchParams({ "metadata[userId]": userId })
		});
	} catch {
		return null;
	}
	if (!response.ok) {
		await logStripeFailure(url, response);
		return null;
	}

	try {
		const payload: unknown = await response.json();
		return isRecord(payload) &&
			typeof payload.id === "string" &&
			payload.id.length > 0
			? payload.id
			: null;
	} catch {
		return null;
	}
}

async function createStripeSession(
	stripeFetch: typeof fetch,
	url: string,
	secret: string,
	body: URLSearchParams
): Promise<string | null> {
	let response: Response;
	try {
		response = await stripeFetch(url, {
			method: "POST",
			headers: stripeHeaders(secret),
			body
		});
	} catch {
		return null;
	}
	if (!response.ok) {
		await logStripeFailure(url, response);
		return null;
	}

	try {
		const payload: unknown = await response.json();
		return isRecord(payload) &&
			typeof payload.url === "string" &&
			payload.url.length > 0
			? payload.url
			: null;
	} catch {
		return null;
	}
}

function stripeHeaders(secret: string): HeadersInit {
	return {
		authorization: `Bearer ${secret}`,
		"content-type": "application/x-www-form-urlencoded"
	};
}

async function logStripeFailure(url: string, response: Response): Promise<void> {
	let type: string | undefined;
	let code: string | undefined;
	try {
		const payload: unknown = await response.json();
		if (isRecord(payload) && isRecord(payload.error)) {
			type =
				typeof payload.error.type === "string"
					? payload.error.type
					: undefined;
			code =
				typeof payload.error.code === "string"
					? payload.error.code
					: undefined;
		}
	} catch {
		// The status and endpoint are still useful when Stripe sends non-JSON.
	}
	console.error("Stripe request failed.", {
		endpoint: new URL(url).pathname,
		status: response.status,
		type,
		code
	});
}

function stripeUnavailable(): Response {
	return errorResponse(
		502,
		"billing_unavailable",
		"Billing is temporarily unavailable."
	);
}

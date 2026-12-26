import { configuredPriceIds, TERMINAL_STATUSES } from "./billing-shared";
import { isRecord } from "./request-utils";
import { cancelStripeSubscription } from "./stripe-cancel";
import type { Env } from "./worker";

const PAGE_SIZE = 100;
// Safety cap so a runaway subscription count cannot pin the scheduled
// handler; at 100 per page this covers 5,000 live subscriptions per sweep.
const MAX_PAGES = 50;
// Statuses that can never bill again. The default subscriptions list already
// excludes canceled, but incomplete_expired can still appear and cancelling
// it is a Stripe error, so both are filtered here.
const terminalStatuses = new Set<string>(TERMINAL_STATUSES);

export interface SubscriptionSweepResult {
	scanned: number;
	orphaned: number;
	cancelled: number;
	failed: number;
	skipped: number;
}

interface SweepCandidate {
	subscriptionId: string;
	customerId: string;
	userId: string;
}

// Reconciliation sweep for any Stripe subscription that outlives our records,
// most notably the race the stripe webhook cannot close: subscription.created
// reads isDeletedUser=false, its guarded insert is then blocked by a
// concurrently-committing deletion, and the resulting live subscription is
// seen by neither the deletion-time cancel (no local row yet) nor the webhook
// backstop (the user read as not deleted). Deletion erases the local
// customer/subscription rows, so the sweep reconciles from Stripe's side: it
// lists every not-yet-canceled subscription, resolves each metadata.userId
// (set at checkout) against deleted_users, and cancels the orphans. Listing
// scales with live subscriptions rather than the never-purged deleted_users
// table and is read-after-write consistent, unlike the Search API. Re-running
// is safe: cancelStripeSubscription treats already-canceled as "ok".
export async function sweepDeletedUserSubscriptions(
	env: Env,
	stripeFetch: typeof fetch = fetch
): Promise<SubscriptionSweepResult> {
	const result: SubscriptionSweepResult = {
		scanned: 0,
		orphaned: 0,
		cancelled: 0,
		failed: 0,
		skipped: 0
	};
	const secret = env.STRIPE_SECRET_KEY;
	if (secret === undefined || secret.length === 0) {
		console.error("subscription sweep skipped: STRIPE_SECRET_KEY unset");
		return result;
	}

	const prices = configuredPriceIds(env);
	let startingAfter: string | null = null;
	for (let page = 0; page < MAX_PAGES; page++) {
		const listed = await listSubscriptionsPage(
			stripeFetch,
			secret,
			startingAfter
		);
		if (listed === null) {
			return result;
		}

		const candidates: SweepCandidate[] = [];
		let lastId: string | null = null;
		for (const entry of listed.entries) {
			if (
				!isRecord(entry) ||
				typeof entry.id !== "string" ||
				entry.id.length === 0
			) {
				continue;
			}
			lastId = entry.id;
			result.scanned++;
			if (
				typeof entry.status === "string" &&
				terminalStatuses.has(entry.status)
			) {
				continue;
			}
			const metadata = isRecord(entry.metadata) ? entry.metadata : null;
			const userId = metadata?.userId;
			const items = isRecord(entry.items) ? entry.items : null;
			const item = items && Array.isArray(items.data) ? items.data[0] : null;
			const price = isRecord(item) && isRecord(item.price) ? item.price.id : null;
			if (
				typeof userId !== "string" || !userId ||
				typeof entry.customer !== "string" || !entry.customer ||
				typeof price !== "string" || !price || !prices.includes(price)
			) {
				result.skipped++;
				continue;
			}
			candidates.push({ subscriptionId: entry.id, customerId: entry.customer, userId });
		}

		for (const subscriptionId of await orphanIds(env.DB, candidates)) {
			result.orphaned++;
			const outcome = await cancelStripeSubscription(
				stripeFetch,
				secret,
				subscriptionId
			);
			if (outcome === "ok") {
				result.cancelled++;
			} else {
				result.failed++;
			}
		}

		if (!listed.hasMore || lastId === null) {
			if (result.orphaned > 0) {
				console.log("subscription sweep cancelled orphans", result);
			}
			return result;
		}
		startingAfter = lastId;
	}

	// The next daily run resumes from the top, so truncation only delays
	// orphans past the cap; log it loudly because it means the cap is stale.
	console.error("subscription sweep stopped at the page cap", {
		maxPages: MAX_PAGES,
		...result
	});
	return result;
}

interface SubscriptionsPage {
	entries: unknown[];
	hasMore: boolean;
}

async function listSubscriptionsPage(
	stripeFetch: typeof fetch,
	secret: string,
	startingAfter: string | null
): Promise<SubscriptionsPage | null> {
	const cursor =
		startingAfter === null
			? ""
			: `&starting_after=${encodeURIComponent(startingAfter)}`;
	const url = `https://api.stripe.com/v1/subscriptions?limit=${PAGE_SIZE}${cursor}`;
	let payload: unknown;
	try {
		const response = await stripeFetch(url, {
			headers: { authorization: `Bearer ${secret}` }
		});
		if (!response.ok) {
			console.error("subscription sweep list failed", {
				status: response.status
			});
			return null;
		}
		payload = await response.json();
	} catch {
		console.error("subscription sweep list failed", { status: null });
		return null;
	}
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		console.error("subscription sweep list returned an invalid payload");
		return null;
	}
	return { entries: payload.data, hasMore: payload.has_more === true };
}

// Keep the whole page in one bind parameter. Deletion erases local rows,
// so use checkout metadata only when no surviving owner contradicts it.
async function orphanIds(db: D1Database, candidates: SweepCandidate[]) {
	if (candidates.length === 0) {
		return [];
	}
	const { results } = await db
		.prepare(
			`SELECT value ->> '$.subscriptionId' AS id FROM json_each(?)
			 JOIN deleted_users d ON d.user_id = value ->> '$.userId'
			 LEFT JOIN stripe_customers c ON c.customer_id = value ->> '$.customerId'
			 LEFT JOIN stripe_subscriptions s ON s.id = value ->> '$.subscriptionId'
			 WHERE COALESCE(c.user_id, s.user_id, d.user_id) = d.user_id`
		)
		.bind(JSON.stringify(candidates))
		.all<{ id: string }>();
	return results.map((row) => row.id);
}

import { configuredPriceIds, TERMINAL_STATUSES } from "./billing-shared";
import { hashKey } from "./keys";
import { isRecord } from "./request-utils";
import { cancelStripeSubscription } from "./stripe-cancel";
import { claimCustomer } from "./stripe-owner";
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
	customerHash: string;
	userId?: string;
}

// After webhook retries run out, the erased customer digest can still
// identify portal subscriptions. Older deletions only have checkout metadata.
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
	// Deletion receipts can be acknowledged by an older Worker. Check the
	// queue independently, including subscriptions absent from Stripe's list.
	const queued = await env.DB.prepare(
		"SELECT subscription_id FROM stripe_pending_cancellations ORDER BY random() LIMIT ?"
	).bind(PAGE_SIZE).all<{ subscription_id: string }>();
	const pending = new Set(queued.results.map(row => row.subscription_id));
	const unlisted = new Set(pending);
	let startingAfter: string | null = null;
	for (let page = 0; page < MAX_PAGES; page++) {
		const listed: SubscriptionsPage = await listSubscriptionsPage(stripeFetch, secret, startingAfter)
			?? { entries: [], hasMore: false };
		if (unlisted.size) {
			for (const entry of listed.entries) {
				if (isRecord(entry) && typeof entry.id === "string") unlisted.delete(entry.id);
			}
		}
		if (!listed.hasMore || page === MAX_PAGES - 1) {
			for (const id of unlisted) {
				try {
					const response = await stripeFetch(
						`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(id)}`,
						{ headers: { authorization: `Bearer ${secret}` } }
					);
					const entry: unknown = await response.json();
					if (
						!response.ok || !isRecord(entry) || entry.id !== id ||
						typeof entry.status !== "string" || !entry.status
					) {
						throw new Error("Unable to confirm subscription status.");
					}
					listed.entries.push(entry);
				} catch (error) {
					console.error("Pending cancellation lookup failed.", { id, error });
					result.failed++;
				}
			}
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
				if (pending.has(entry.id)) {
					await env.DB.prepare("DELETE FROM stripe_pending_cancellations WHERE subscription_id = ?")
						.bind(entry.id).run();
				}
				continue;
			}
			const metadata = isRecord(entry.metadata) ? entry.metadata : null;
			const userId = metadata?.userId;
			const items = isRecord(entry.items) ? entry.items : null;
			const item = items && Array.isArray(items.data) ? items.data[0] : null;
			const price = isRecord(item) && isRecord(item.price) ? item.price.id : null;
			if (
				typeof entry.customer !== "string" || !entry.customer ||
				typeof price !== "string" || !price || !prices.includes(price)
			) {
				result.skipped++;
				continue;
			}
			candidates.push({
				subscriptionId: entry.id,
				customerId: entry.customer,
				customerHash: await hashKey(entry.customer),
				userId: typeof userId === "string" && userId ? userId : undefined
			});
		}

		const possible = await possibleOrphans(env.DB, candidates);
		for (const candidate of candidates) {
			const { subscriptionId, customerId, userId } = candidate;
			if (!possible.has(subscriptionId)) {
				if (!userId) result.skipped++;
				continue;
			}
			try {
				if (await claimCustomer(env.DB, customerId, userId) !== null) continue;
			} catch (error) {
				console.error("Unable to settle subscription ownership.", { subscriptionId, error });
				result.failed++;
				continue;
			}
			result.orphaned++;
			const outcome = await cancelStripeSubscription(
				stripeFetch,
				secret,
				subscriptionId
			);
			if (outcome === "ok") {
				await env.DB.prepare("DELETE FROM stripe_pending_cancellations WHERE subscription_id = ?")
					.bind(subscriptionId).run();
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

// One query per page, reserving individual ownership checks for possible deletions.
async function possibleOrphans(db: D1Database, candidates: SweepCandidate[]) {
	if (!candidates.length) return new Set<string>();
	const { results } = await db.prepare(
		`SELECT j.value ->> '$.subscriptionId' AS id FROM json_each(?) j
		 LEFT JOIN deleted_users d ON d.user_id = j.value ->> '$.userId'
		 LEFT JOIN stripe_customer_owners o ON o.customer_hash = j.value ->> '$.customerHash'
		 WHERE d.user_id IS NOT NULL OR (o.customer_hash IS NOT NULL AND o.user_id IS NULL)`
	).bind(JSON.stringify(candidates)).all<{ id: string }>();
	return new Set(results.map(row => row.id));
}

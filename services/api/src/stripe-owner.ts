import { hashKey } from "./keys";

// The portal has one customer per user, but a second customer can also pay.
// Reserve each customer exactly once, before any Stripe mutation. Read old
// mappings and purchases inside the insert so a stale claimant cannot win.
// Null is a permanent deletion marker. Undefined means no evidence of ownership.
export async function claimCustomer(
	db: D1Database,
	customerId: string,
	claim?: string
): Promise<string | null | undefined> {
	const hash = await hashKey(customerId);
	const inserted = await db.prepare(
		`INSERT INTO stripe_customer_owners (customer_hash, user_id)
		 SELECT ?1, CASE WHEN d.user_id IS NULL THEN owner END
		 FROM (SELECT COALESCE(
			(SELECT user_id FROM stripe_customers WHERE customer_id = ?2),
			(SELECT user_id FROM stripe_subscriptions WHERE customer_id = ?2),
			(SELECT user_id FROM stripe_lifetime_purchases WHERE customer_id = ?2),
			?3
		 ) AS owner)
		 LEFT JOIN deleted_users d ON d.user_id = owner
		 WHERE owner IS NOT NULL
		 ON CONFLICT DO NOTHING RETURNING user_id`
	).bind(hash, customerId, claim ?? null).first<{ user_id: string | null }>();
	const row = inserted ?? await db.prepare(
		`SELECT CASE WHEN d.user_id IS NULL THEN o.user_id END AS user_id
		 FROM stripe_customer_owners o LEFT JOIN deleted_users d USING (user_id)
		 WHERE customer_hash = ?`
	).bind(hash).first<{ user_id: string | null }>();
	return row?.user_id;
}

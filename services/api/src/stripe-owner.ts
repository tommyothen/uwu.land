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
		 FROM (
			SELECT COALESCE(
				(SELECT user_id FROM stripe_customers WHERE customer_id = ?2),
				CASE WHEN count(*) <= 1 THEN COALESCE(min(user_id), ?3) END
			) AS owner FROM (
				SELECT user_id FROM stripe_subscriptions WHERE customer_id = ?2
				UNION SELECT user_id FROM stripe_lifetime_purchases WHERE customer_id = ?2
			)
		 )
		 LEFT JOIN deleted_users d ON d.user_id = owner
		 WHERE owner IS NOT NULL
		 ON CONFLICT DO NOTHING RETURNING user_id`
	).bind(hash, customerId, claim ?? null).first<{ user_id: string | null }>();
	const row = inserted ?? await db.prepare(
		`SELECT CASE WHEN d.user_id IS NULL THEN o.user_id END AS user_id
		 FROM stripe_customer_owners o LEFT JOIN deleted_users d USING (user_id)
		 WHERE customer_hash = ?`
	).bind(hash).first<{ user_id: string | null }>();
	// With no primary mapping, contradictory historical rows require repair.
	// Never choose the first row or allow metadata to break the tie.
	if (!row && (claim || await db.prepare(
		`SELECT 1 FROM stripe_subscriptions WHERE customer_id = ?1
		 UNION ALL SELECT 1 FROM stripe_lifetime_purchases WHERE customer_id = ?1 LIMIT 1`
	).bind(customerId).first())) {
		throw new Error("Ambiguous Stripe customer ownership.");
	}
	return row?.user_id;
}

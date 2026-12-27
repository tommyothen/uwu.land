import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { d1Rows } from "./wrangler.mjs";

// Answers a GDPR subject access request for one email address: looks the
// person up in Clerk, pulls every row we hold in D1, optionally pulls billing
// detail from Stripe, and writes a single JSON file ready to send back.
// Always runs against production (--remote); a DSAR against dev data would be
// meaningless. Verify the requester controls the email before running this.

const TOMBSTONE_RETENTION_DAYS = 30;

// Wording that ships to the requester inside the export. Keep it in plain
// English and consistent with the privacy policy at apps/web/app/routes/privacy.tsx.
export const CONTEXT = {
	what_this_is:
		"Everything uwu.land holds about you, exported on the date above. The identity section comes from Clerk, our sign-in provider. The database section comes from our own records.",
	api_key_secrets:
		"API key secrets are stored only as one-way hashes. We cannot include them because we do not have them.",
	rate_limit_state:
		"Abuse and rate-limit counters expire on their own within about 24 hours, so there is no lasting record to export.",
	click_analytics:
		"Each click event holds three fields: the link slug, the visitor's country, and the hostname of the referring site. They contain no IP address and no user agent, and they are not tied to your account.",
	server_logs:
		"Cloudflare keeps short-lived operational logs so we can diagnose faults. These can include IP addresses, roll off within a few days, and cannot be searched by person.",
	billing_customer_hashes:
		"The customer hashes in the billing section are one-way hashes of the Stripe customer IDs linked to your account. We use them to match payments to you.",
	billing_after_closure:
		"We permanently keep a one-way hash of your Stripe customer ID without your account ID so we can recognise later payments and stop further billing. We keep the subscription ID alongside the deletion event ID until we confirm the subscription has ended. We cannot look up these records by email.",
	account_closure:
		"If an account is closed, we keep a permanent internal record of the closed account's identifier so the account cannot be recreated or reopened. It holds no email address and cannot be looked up from an email address, so it does not appear in this export.",
	policy: "https://app.uwu.land/privacy",
	contact: "hello@uwu.land"
};

export const DELETION_RECORD_COPY =
	"A one-way hash of your email address, kept for 30 days after account deletion so a closed account cannot be reopened to reset free-tier limits. It is deleted automatically after that.";

export const NO_DATA_COPY =
	"We hold no account and no data for this email address.";

// Mirrors normalizeEmail in src/identity.ts; keep the two in sync. The
// node-tests pin the same vectors so drift fails CI.
export function normalizeEmail(email) {
	const normalized = email.trim().toLowerCase();
	const at = normalized.lastIndexOf("@");
	const domain = at === -1 ? "" : normalized.slice(at + 1);
	let local = at === -1 ? normalized : normalized.slice(0, at);

	const plus = local.indexOf("+");
	if (plus !== -1) {
		local = local.slice(0, plus);
	}
	if (domain === "gmail.com" || domain === "googlemail.com") {
		local = local.replaceAll(".", "");
	}

	return at === -1 ? local : `${local}@${domain}`;
}

// Mirrors emailIdentityHash in src/identity.ts (unsalted SHA-256 hex).
export function emailIdentityHash(email) {
	return createHash("sha256").update(normalizeEmail(email), "utf8").digest("hex");
}

// Guards before embedding identifiers in SQL: wrangler's CLI has no bound
// parameters, so anything interpolated must match a strict shape first.
export function isClerkUserId(value) {
	return typeof value === "string" && /^user_[A-Za-z0-9]+$/.test(value);
}

export function isStripeCustomerId(value) {
	return typeof value === "string" && /^cus_[A-Za-z0-9]+$/.test(value);
}

// D1 timestamps are stored as integer seconds since the epoch (drizzle's
// mode: "timestamp"; every webhook writer binds whole seconds). Null stays
// null.
export function formatTimestamp(value) {
	if (value === null || value === undefined) return null;
	const date = new Date(Number(value) * 1000);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function tombstonePurgeDate(deletedAtSeconds) {
	return formatTimestamp(
		Number(deletedAtSeconds) + TOMBSTONE_RETENTION_DAYS * 86_400
	);
}

function parseArgs(args) {
	const allowIncomplete = args.includes("--allow-incomplete");
	const rest = args.filter((arg) => arg !== "--allow-incomplete");
	if (rest.length === 1 && rest[0].includes("@")) {
		return { email: rest[0], allowIncomplete };
	}
	console.error(
		"Usage: dsar.mjs <email> [--allow-incomplete]\nExports everything uwu.land holds for that address as a JSON file (a GDPR subject access request).\nWithout --allow-incomplete the script refuses to write an export it knows is missing data."
	);
	process.exit(1);
}

function requireClerkKey() {
	const key = process.env.CLERK_SECRET_KEY;
	if (typeof key === "string" && key !== "") {
		return key;
	}
	console.error(
		"CLERK_SECRET_KEY is not set. Copy the secret key from the Clerk dashboard, then run:\n  CLERK_SECRET_KEY=sk_live_... pnpm dsar <email>"
	);
	process.exit(1);
}

async function findClerkUser(email, clerkKey) {
	const response = await fetch(
		`https://api.clerk.com/v1/users?email_address=${encodeURIComponent(email)}`,
		{ headers: { Authorization: `Bearer ${clerkKey}` } }
	);
	if (!response.ok) {
		console.error(`Clerk lookup failed with status ${response.status}.`);
		process.exit(1);
	}
	return selectClerkUser(await response.json(), email);
}

export function selectClerkUser(users, email) {
	if (!Array.isArray(users)) throw new Error("Invalid Clerk user list.");
	if (users.length === 0) return null;
	if (users.length > 1) {
		throw new Error("Multiple Clerk users found. Resolve the account manually.");
	}
	const [user] = users;
	// The abuse-prevention hash merges aliases and cannot establish ownership.
	if (!isClerkUserId(user?.id) || !Array.isArray(user.email_addresses) ||
		!user.email_addresses.some((address) =>
			address?.verification?.status === "verified" &&
			typeof address.email_address === "string" &&
			address.email_address.toLowerCase() === email.toLowerCase()
		)) {
		throw new Error("Invalid or mismatched Clerk user.");
	}
	return user;
}

async function fetchStripe(path, stripeKey) {
	const response = await fetch(`https://api.stripe.com/v1/${path}`, {
		headers: { Authorization: `Bearer ${stripeKey}` }
	});
	if (!response.ok) {
		console.error(`Stripe request for ${path} failed with status ${response.status}.`);
		process.exit(1);
	}
	return response.json();
}

export async function fetchAllStripeInvoices(
	customerId,
	stripeKey,
	fetchPage = fetchStripe
) {
	const invoices = [];
	const seen = new Set();
	let startingAfter = null;
	for (;;) {
		const cursor =
			startingAfter === null
				? ""
				: `&starting_after=${encodeURIComponent(startingAfter)}`;
		const page = await fetchPage(
			`invoices?customer=${customerId}&limit=100${cursor}`,
			stripeKey
		);
		if (!Array.isArray(page?.data) || typeof page.has_more !== "boolean" ||
			(page.has_more && page.data.length === 0)) {
			throw new Error("Invalid Stripe invoice page.");
		}
		for (const invoice of page.data) {
			if (typeof invoice?.id !== "string" || !invoice.id.trim() ||
				invoice.customer !== customerId || seen.has(invoice.id)) {
				throw new Error("Invalid or repeated Stripe invoice.");
			}
			seen.add(invoice.id);
			invoices.push(invoice);
		}
		if (!page.has_more) return invoices;
		startingAfter = page.data.at(-1).id;
	}
}

export function billingIncompleteReasons(customerId, stripeKey) {
	if (customerId === null) {
		return [];
	}
	if (typeof stripeKey !== "string" || stripeKey === "") {
		return [
			"Stripe customer and invoice records were not fetched because STRIPE_SECRET_KEY is not set. Export them from the Stripe dashboard or set the key and run again."
		];
	}
	if (!isStripeCustomerId(customerId)) {
		return [
			`Stripe customer and invoice records were not fetched because the stored customer id looks wrong: ${customerId}. Export them from the Stripe dashboard.`
		];
	}
	return [];
}

// Reads the subject's lifetime purchases and serialises them for export.
// Mirrors the subscriptions fields (id, price_id, status) and adds the
// purchase time, formatting event_timestamp (Stripe's event `created`, in
// seconds) the same way every other timestamp in this export is handled.
// fetchRows is injectable so the node-tests can exercise the WHERE clause.
export function fetchLifetimePurchases(userId, fetchRows = d1Rows) {
	const rows = fetchRows(
		`SELECT id, price_id, status, event_timestamp FROM stripe_lifetime_purchases WHERE user_id = '${userId}'`
	);
	return rows.map((row) => ({
		id: row.id,
		price_id: row.price_id,
		status: row.status,
		purchased_at: formatTimestamp(row.event_timestamp)
	}));
}

// Every Stripe customer linked to an open account, including ones missing from
// stripe_customers. Only the hash is stored, so only the hash can be exported.
export function fetchCustomerHashes(userId, fetchRows = d1Rows) {
	return fetchRows(
		`SELECT customer_hash FROM stripe_customer_owners WHERE user_id = '${userId}' ORDER BY customer_hash`
	).map((row) => row.customer_hash);
}

async function buildBilling(userId) {
	const customers = d1Rows(
		`SELECT customer_id, created_at FROM stripe_customers WHERE user_id = '${userId}'`
	);
	const subscriptions = d1Rows(
		`SELECT id, price_id, status FROM stripe_subscriptions WHERE user_id = '${userId}'`
	);
	const lifetimePurchases = fetchLifetimePurchases(userId);
	const billing = {
		customer_id: customers[0]?.customer_id ?? null,
		customer_since: formatTimestamp(customers[0]?.created_at),
		customer_hashes: fetchCustomerHashes(userId),
		subscriptions,
		lifetime_purchases: lifetimePurchases
	};

	const stripeKey = process.env.STRIPE_SECRET_KEY;
	const customerId = billing.customer_id;
	const incompleteReasons = billingIncompleteReasons(customerId, stripeKey);
	if (customerId === null || incompleteReasons.length > 0) {
		return { billing, incompleteReasons };
	}
	console.error("Fetching billing data from Stripe…");
	const customer = await fetchStripe(`customers/${customerId}`, stripeKey);
	if (customer?.id !== customerId) throw new Error("Invalid Stripe customer.");
	billing.stripe_customer = customer;
	billing.stripe_invoices = await fetchAllStripeInvoices(customerId, stripeKey);
	return { billing, incompleteReasons: [] };
}

async function buildAccountExport(email, clerkUser) {
	const userId = clerkUser.id;
	console.error("Reading the database…");
	const accountRows = d1Rows(
		`SELECT id, tier, created_at, email_hash, limited_until FROM users WHERE id = '${userId}'`
	);
	const keyRows = d1Rows(
		`SELECT id, name, display_prefix, created_at, last_used_at, revoked_at FROM api_keys WHERE user_id = '${userId}' ORDER BY created_at`
	);
	const linkRows = d1Rows(
		`SELECT slug, url, external_ref, source, clicks, created_at FROM links WHERE owner_id = '${userId}' ORDER BY created_at`
	);

	const account = accountRows[0] ?? null;
	const { billing, incompleteReasons } = await buildBilling(userId);
	return {
		generated_at: new Date().toISOString(),
		requested_for: email,
		export_complete: incompleteReasons.length === 0,
		...(incompleteReasons.length > 0
			? { incomplete_reasons: incompleteReasons }
			: {}),
		identity: clerkUser,
		database: {
			account:
				account === null
					? null
					: {
							id: account.id,
							tier: account.tier,
							created_at: formatTimestamp(account.created_at),
							email_hash: account.email_hash,
							limited_until: formatTimestamp(account.limited_until)
						},
			api_keys: keyRows.map((row) => ({
				id: row.id,
				name: row.name,
				display_prefix: row.display_prefix,
				created_at: formatTimestamp(row.created_at),
				last_used_at: formatTimestamp(row.last_used_at),
				revoked_at: formatTimestamp(row.revoked_at)
			})),
			links: linkRows.map((row) => ({
				slug: row.slug,
				short_url: `https://uwu.land/${row.slug}`,
				url: row.url,
				external_ref: row.external_ref,
				source: row.source,
				clicks: row.clicks,
				created_at: formatTimestamp(row.created_at)
			})),
			billing
		},
		context: CONTEXT
	};
}

function buildNoAccountExport(email) {
	console.error("No Clerk account found. Checking for a deletion record…");
	const hash = emailIdentityHash(email);
	const tombstones = d1Rows(
		`SELECT deleted_at FROM account_tombstones WHERE email_hash = '${hash}' ORDER BY deleted_at DESC`
	);
	const newest = tombstones[0] ?? null;
	return {
		generated_at: new Date().toISOString(),
		requested_for: email,
		export_complete: true,
		identity: null,
		database: null,
		deletion_record:
			newest === null
				? null
				: {
						what: DELETION_RECORD_COPY,
						deleted_at: formatTimestamp(newest.deleted_at),
						purged_by: tombstonePurgeDate(newest.deleted_at)
					},
		note: newest === null ? NO_DATA_COPY : undefined,
		context: CONTEXT
	};
}

async function main() {
	const { email, allowIncomplete } = parseArgs(process.argv.slice(2));
	const clerkKey = requireClerkKey();

	console.error("Looking up the account in Clerk…");
	const clerkUser = await findClerkUser(email, clerkKey);
	const record =
		clerkUser === null
			? buildNoAccountExport(email)
			: await buildAccountExport(email, clerkUser);

	// An export that says "everything we hold" must actually be everything.
	// Refuse to write a knowingly incomplete file unless explicitly overridden;
	// the override still stamps export_complete: false into the record.
	if (record.export_complete !== true && !allowIncomplete) {
		console.error("INCOMPLETE: this export is missing data, so it was not written.");
		for (const reason of record.incomplete_reasons) {
			console.error(`  - ${reason}`);
		}
		console.error(
			"Fetch the missing pieces and run again, or pass --allow-incomplete to write it anyway."
		);
		process.exit(1);
	}

	// Full date+time stamp (colons stripped) so re-runs get distinct names, and
	// exclusive create with owner-only permissions: the export holds personal
	// data and must never silently overwrite an earlier one.
	const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "");
	const name = `dsar-${clerkUser?.id ?? "no-account"}-${stamp}.json`;
	const outPath = join(process.env.INIT_CWD ?? process.cwd(), name);
	try {
		writeFileSync(outPath, `${JSON.stringify(record, null, "\t")}\n`, {
			mode: 0o600,
			flag: "wx"
		});
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			console.error(
				`Refusing to overwrite ${outPath}. Move or delete it, then run again.`
			);
			process.exit(1);
		}
		throw error;
	}

	if (record.export_complete !== true) {
		console.error(
			"INCOMPLETE: the file is stamped export_complete: false. Fetch the missing pieces before sending it."
		);
		for (const reason of record.incomplete_reasons) {
			console.error(`  - ${reason}`);
		}
	}
	console.error(
		"This file holds personal data. Send it to the requester, then delete your copy."
	);
	console.log(outPath);
}

const invokedDirectly =
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
	await main();
}

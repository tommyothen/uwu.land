import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { d1Rows } from "./wrangler.mjs";

// Verify control of the requested address before running this against production.
export const CONTEXT = {
	what_this_is:
		"This export shows the records we could retrieve for your request. If export_complete is false, incomplete_reasons explains what is missing. The identity section comes from Clerk, our sign-in provider. The database section comes from our own records.",
	api_key_secrets:
		"API key secrets are stored only as one-way hashes. We cannot include them because we do not have them.",
	rate_limit_state:
		"Abuse and rate-limit counters expire on their own within about 24 hours, so there is no lasting record to export.",
	click_analytics:
		"Each click event holds three fields: the link slug, the visitor's country, and the hostname of the referring site. They contain no IP address and no user agent, and they are not tied to your account.",
	server_logs:
		"Cloudflare keeps short-lived operational logs so we can diagnose faults. These can include IP addresses, roll off within a few days, and cannot be searched by person.",
	account_closure:
		"If an account is closed, we keep a permanent internal record of the closed account's identifier so the account cannot be recreated or reopened. It holds no email address and cannot be looked up from an email address, so it does not appear in this export.",
	policy: "https://uwu.land/privacy",
	contact: "hello@uwu.land"
};

export const DELETION_REVIEW =
	"Deletion history needs manual verification because different addresses can share the same email hash. No deletion details are included.";

export const NO_DATA_COPY =
	"We found no current account or matching deletion record for this email address.";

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

// Wrangler has no bound parameters. Validate identifiers before interpolation.
export function isClerkUserId(value) {
	return typeof value === "string" && /^user_[A-Za-z0-9]+$/.test(value);
}

export function isStripeCustomerId(value) {
	return typeof value === "string" && /^cus_[A-Za-z0-9]+$/.test(value);
}

// D1 timestamp columns use Unix seconds.
export function formatTimestamp(value) {
	if (value === null || value === undefined) return null;
	const date = new Date(Number(value) * 1000);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// Older API keys were created with Date.now() in milliseconds.
function keyCreatedAt(seconds) {
	return formatTimestamp(seconds >= 1_000_000_000_000 ? seconds / 1000 : seconds);
}

function parseArgs(args) {
	const allowIncomplete = args.includes("--allow-incomplete");
	const rest = args.filter((arg) => arg !== "--allow-incomplete");
	if (rest.length === 1 && rest[0].includes("@")) {
		return { email: rest[0], allowIncomplete };
	}
	console.error(
		"Usage: dsar.mjs <email> [--allow-incomplete]\nExports records for that address as a JSON file (a GDPR subject access request).\nWithout --allow-incomplete the script refuses to write an export it knows is missing data."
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

// Reversals overwrite the Stripe event time. Exclude internal payment references.
function fetchLifetimePurchases(userId) {
	const rows = d1Rows(
		`SELECT id, price_id, status, event_timestamp FROM stripe_lifetime_purchases WHERE user_id = '${userId}'`
	);
	return rows.map((row) => ({
		id: row.id,
		price_id: row.price_id,
		status: row.status,
		latest_event_at: formatTimestamp(row.event_timestamp)
	}));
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

async function buildAccountExport(clerkUser) {
	const userId = clerkUser.id;
	console.error("Reading the database…");
	const accountRows = d1Rows(
		`SELECT id, tier, created_at, email_hash, limited_until, suspended_at FROM users WHERE id = '${userId}'`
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
		incompleteReasons,
		database: {
			account:
				account === null
					? null
					: {
							id: account.id,
							tier: account.tier,
							created_at: formatTimestamp(account.created_at),
							email_hash: account.email_hash,
							limited_until: formatTimestamp(account.limited_until),
							suspended_at: formatTimestamp(account.suspended_at)
						},
			api_keys: keyRows.map((row) => ({
				id: row.id,
				name: row.name,
				display_prefix: row.display_prefix,
				created_at: keyCreatedAt(row.created_at),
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
		}
	};
}

function deletionReviewReasons(email) {
	// A normalised hash cannot prove ownership, even for a single match.
	const hash = emailIdentityHash(email);
	const matches = d1Rows(
		`SELECT 1 FROM account_tombstones WHERE email_hash = '${hash}' LIMIT 1`
	);
	return matches.length ? [DELETION_REVIEW] : [];
}

async function main() {
	const { email, allowIncomplete } = parseArgs(process.argv.slice(2));
	const clerkKey = requireClerkKey();

	console.error("Looking up the account in Clerk…");
	const clerkUser = await findClerkUser(email, clerkKey);
	const { database, incompleteReasons } = clerkUser === null
		? { database: null, incompleteReasons: [] }
		: await buildAccountExport(clerkUser);
	incompleteReasons.push(...deletionReviewReasons(email));
	const record = {
		generated_at: new Date().toISOString(),
		requested_for: email,
		export_complete: incompleteReasons.length === 0,
		incomplete_reasons: incompleteReasons.length ? incompleteReasons : undefined,
		identity: clerkUser,
		database,
		note: !clerkUser && !incompleteReasons.length ? NO_DATA_COPY : undefined,
		context: CONTEXT
	};

	if (record.export_complete !== true && !allowIncomplete) {
		console.error("INCOMPLETE: this export is missing data, so it was not written.");
		for (const reason of record.incomplete_reasons) {
			console.error(`  - ${reason}`);
		}
		console.error(
			"Resolve the missing records manually or pass --allow-incomplete to write a partial file."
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
			"INCOMPLETE: the file is stamped export_complete: false. Do not send it. Resolve the missing records manually."
		);
		for (const reason of record.incomplete_reasons) {
			console.error(`  - ${reason}`);
		}
	} else {
		console.error("Send the reviewed export to the verified requester.");
	}
	console.error("This file holds personal data. Delete your copy when finished.");
	console.log(outPath);
}

const invokedDirectly =
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
	await main();
}

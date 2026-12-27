import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	billingIncompleteReasons,
	CONTEXT,
	DELETION_RECORD_COPY,
	emailIdentityHash,
	fetchAllStripeInvoices,
	fetchCustomerHashes,
	fetchLifetimePurchases,
	formatTimestamp,
	isClerkUserId,
	isStripeCustomerId,
	NO_DATA_COPY,
	normalizeEmail,
	selectClerkUser,
	tombstonePurgeDate
} from "./dsar.mjs";

const scriptPath = fileURLToPath(new URL("./dsar.mjs", import.meta.url));

test("dsar.mjs rejects invalid usage before running Wrangler", () => {
	for (const args of [
		[],
		["not-an-email"],
		["a@b.com", "extra"],
		["--allow-incomplete"]
	]) {
		const result = spawnSync(process.execPath, [scriptPath, ...args], {
			encoding: "utf8",
			env: { UWU_WRANGLER_ENTRY: "disabled.mjs" }
		});
		assert.equal(result.status, 1);
		assert.match(result.stderr, /Usage:/);
	}
});

test("dsar.mjs requires a Clerk key even for incomplete exports", () => {
	for (const flags of [[], ["--allow-incomplete"]]) {
		const result = spawnSync(process.execPath, [scriptPath, "a@b.com", ...flags], {
			encoding: "utf8",
			env: { UWU_WRANGLER_ENTRY: "disabled.mjs" }
		});
		assert.equal(result.status, 1);
		assert.match(result.stderr, /CLERK_SECRET_KEY is not set/);
	}
});

test("only an empty Clerk list means no account", () => {
	const email = "a@example.com";
	const user = { id: "user_1", email_addresses: [{ email_address: email, verification: { status: "verified" } }] };
	assert.equal(selectClerkUser([], email), null);
	assert.equal(selectClerkUser([user], email), user);
	for (const response of [null, {}, [null], [{}], [user, user], [{ id: user.id }]]) {
		assert.throws(() => selectClerkUser(response, email), /Clerk/);
	}
	assert.throws(() => selectClerkUser([user], "a+tag@example.com"), /mismatched/);
	for (const verification of [undefined, { status: "unverified" }]) {
		const secondary = { email_address: "other@example.com", verification };
		const account = { ...user, email_addresses: [...user.email_addresses, secondary] };
		assert.throws(() => selectClerkUser([account], secondary.email_address), /mismatched/);
	}
});

// These vectors mirror src/identity.ts. If normalization changes there,
// this test must fail until dsar.mjs is updated to match.
test("normalizeEmail matches the identity.ts rules", () => {
	assert.equal(normalizeEmail("  User@Example.COM "), "user@example.com");
	assert.equal(normalizeEmail("foo+tag@example.com"), "foo@example.com");
	assert.equal(normalizeEmail("f.o.o+x@gmail.com"), "foo@gmail.com");
	assert.equal(normalizeEmail("f.o.o@googlemail.com"), "foo@googlemail.com");
	assert.equal(normalizeEmail("dots.kept@example.com"), "dots.kept@example.com");
	assert.equal(normalizeEmail("no-at-sign"), "no-at-sign");
});

test("emailIdentityHash hashes the normalized form", () => {
	const expected = createHash("sha256")
		.update("user@example.com", "utf8")
		.digest("hex");
	assert.equal(emailIdentityHash("  USER+anything@Example.com "), expected);
});

test("identifier guards accept real shapes and reject SQL smuggling", () => {
	assert.equal(isClerkUserId("user_2abcDEF123"), true);
	assert.equal(isClerkUserId("user_2abc'; DROP TABLE users;--"), false);
	assert.equal(isClerkUserId("usr_2abc"), false);
	assert.equal(isStripeCustomerId("cus_ABC123"), true);
	assert.equal(isStripeCustomerId("cus_ABC 123"), false);
});

test("formatTimestamp converts D1 second values and passes null through", () => {
	assert.equal(formatTimestamp(1784073600), "2026-07-15T00:00:00.000Z");
	assert.equal(formatTimestamp(null), null);
	assert.equal(formatTimestamp(undefined), null);
	assert.equal(formatTimestamp("not-a-number"), null);
});

test("tombstonePurgeDate adds the 30-day retention window in seconds", () => {
	assert.equal(tombstonePurgeDate(1784073600), "2026-08-14T00:00:00.000Z");
});

test("Stripe pagination keeps invoice order and credentials", async () => {
	const invoices = ["in_1", "in_2", "in_3"].map((id) => ({ id, customer: "cus_1" }));
	const paths = [];
	const result = await fetchAllStripeInvoices("cus_1", "sk_test", (path, key) => {
		assert.equal(key, "sk_test");
		paths.push(path);
		return paths.length === 1
			? { data: invoices.slice(0, 2), has_more: true }
			: { data: invoices.slice(2), has_more: false };
	});
	assert.deepEqual(result, invoices);
	assert.deepEqual(paths, [
		"invoices?customer=cus_1&limit=100",
		"invoices?customer=cus_1&limit=100&starting_after=in_2"
	]);
});

test("Stripe rejects malformed pages, foreign invoices and cursor cycles", async () => {
	const invoice = { id: "in_1", customer: "cus_1" };
	for (const page of [
		null, { has_more: false }, { data: [] }, { data: [], has_more: 1 },
		{ data: [], has_more: true }, { data: [null], has_more: false },
		{ data: [{ customer: "cus_1" }], has_more: true },
		{ data: [{ ...invoice, customer: "cus_2" }], has_more: false }
	]) {
		await assert.rejects(fetchAllStripeInvoices("cus_1", "sk_test", () => page), /Invalid/);
	}
	const ids = ["in_1", "in_2", "in_1"];
	await assert.rejects(fetchAllStripeInvoices("cus_1", "sk_test", () => ({
		data: [{ ...invoice, id: ids.shift() }], has_more: ids.length > 0
	})), /repeated/);
});

test("fetchLifetimePurchases returns only the subject's rows, timestamps formatted", () => {
	// A two-user store; the fake fetcher honours the WHERE user_id the query
	// builds, so a wrong clause would surface the wrong owner's purchase.
	const store = [
		{
			id: "li_subject",
			price_id: "price_lifetime",
			status: "paid",
			user_id: "user_subject",
			event_timestamp: 1784073600
		},
		{
			id: "li_other",
			price_id: "price_lifetime",
			status: "paid",
			user_id: "user_other",
			event_timestamp: 1700000000
		}
	];
	const fetchRows = (sql) => {
		const match = sql.match(/WHERE user_id = '([^']+)'/);
		assert.notEqual(match, null, `no user_id filter in: ${sql}`);
		return store.filter((row) => row.user_id === match[1]);
	};

	const purchases = fetchLifetimePurchases("user_subject", fetchRows);

	assert.deepEqual(purchases, [
		{
			id: "li_subject",
			price_id: "price_lifetime",
			status: "paid",
			purchased_at: "2026-07-15T00:00:00.000Z"
		}
	]);
});

test("fetchCustomerHashes returns every customer linked to the subject alone", () => {
	const store = [
		{ customer_hash: "hash_main", user_id: "user_subject" },
		{ customer_hash: "hash_other", user_id: "user_other" },
		{ customer_hash: "hash_second", user_id: "user_subject" },
		{ customer_hash: "hash_closed", user_id: null }
	];
	const fetchRows = (sql) => {
		const match = sql.match(/WHERE user_id = '([^']+)'/);
		assert.notEqual(match, null, `no user_id filter in: ${sql}`);
		return store.filter((row) => row.user_id === match[1]);
	};

	assert.deepEqual(fetchCustomerHashes("user_subject", fetchRows), ["hash_main", "hash_second"]);
});

test("billingIncompleteReasons flags exactly the unfetchable Stripe cases", () => {
	assert.deepEqual(billingIncompleteReasons(null, undefined), []);
	assert.deepEqual(billingIncompleteReasons(null, "sk_test_x"), []);
	assert.deepEqual(billingIncompleteReasons("cus_ABC123", "sk_test_x"), []);

	for (const key of [undefined, ""]) {
		const reasons = billingIncompleteReasons("cus_ABC123", key);
		assert.equal(reasons.length, 1);
		assert.match(reasons[0], /STRIPE_SECRET_KEY is not set/);
	}

	const badId = billingIncompleteReasons("cus_bad id", "sk_test_x");
	assert.equal(badId.length, 1);
	assert.match(badId[0], /customer id looks wrong/);
});

// The context block ships to the person who asked for their data. Keep it
// free of the em/en dashes and placeholder text the humanizer pass removes.
test("requester-facing copy stays plain", () => {
	assert.equal(CONTEXT.policy, "https://app.uwu.land/privacy");
	const copy = [
		...Object.values(CONTEXT),
		DELETION_RECORD_COPY,
		NO_DATA_COPY,
		...billingIncompleteReasons("cus_ABC123", undefined),
		...billingIncompleteReasons("cus_bad id", "sk_test_x")
	];
	for (const line of copy) {
		assert.doesNotMatch(line, /[—–]/, `em/en dash in: ${line}`);
		assert.doesNotMatch(line, /TODO|placeholder|lorem/i, `draft text in: ${line}`);
	}
});

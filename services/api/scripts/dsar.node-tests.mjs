import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	billingIncompleteReasons,
	CONTEXT,
	DELETION_REVIEW,
	emailIdentityHash,
	fetchAllStripeInvoices,
	formatTimestamp,
	isClerkUserId,
	isStripeCustomerId,
	NO_DATA_COPY,
	normalizeEmail,
	selectClerkUser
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
			encoding: "utf8"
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
	const copy = [
		...Object.values(CONTEXT),
		DELETION_REVIEW,
		NO_DATA_COPY,
		...billingIncompleteReasons("cus_ABC123", undefined),
		...billingIncompleteReasons("cus_bad id", "sk_test_x")
	];
	for (const line of copy) {
		assert.doesNotMatch(line, /[—–]/, `em/en dash in: ${line}`);
		assert.doesNotMatch(line, /TODO|placeholder|lorem/i, `draft text in: ${line}`);
	}
});

test("DSAR exports only the subject's records and withholds ambiguous deletion history", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "dsar-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const db = new DatabaseSync(join(dir, "test.db"));
	t.after(() => db.close());
	const migrations = new URL("../../../packages/db/migrations/", import.meta.url);
	for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
		db.exec(readFileSync(new URL(file, migrations), "utf8"));
	}
	db.exec(`
		INSERT INTO users (id, created_at, suspended_at) VALUES ('user_1', 1, 1784073600), ('user_2', 2, NULL);
		INSERT INTO api_keys (id, user_id, name, key_hash, display_prefix, created_at)
			VALUES ('k1', 'user_1', 'Bot', 'private', 'uwu_', 1784073600123);
		INSERT INTO stripe_customers VALUES ('user_1', 'cus_1', 1);
		INSERT INTO stripe_webhook_events VALUES ('evt_1', 1784073600, 1784073600);
		INSERT INTO stripe_lifetime_purchases VALUES
			('cs_1', 'pi_1', 'cus_1', 'price_1', 'user_1', 'refunded', 1784073600, 'evt_1'),
			('cs_2', 'pi_2', 'cus_2', 'price_2', 'user_2', 'paid', 1, 'evt_1');
	`);
	writeFileSync(join(dir, "wrangler.mjs"), `
		import { DatabaseSync } from "node:sqlite";
		const db = new DatabaseSync("test.db", { readOnly: true });
		console.log(JSON.stringify([{ results: db.prepare(process.argv.at(-1)).all() }]));
	`);
	writeFileSync(join(dir, "providers.mjs"), `
		globalThis.fetch = async (url) => {
			const email = new URL(url).searchParams.get("email_address");
			if (email) return Response.json(email === "a@example.com"
				? [{ id: "user_1", email_addresses: [{ email_address: email, verification: { status: "verified" } }] }] : []);
			if (url.endsWith("/customers/cus_2")) return Response.json({ id: "cus_other" });
			if (url.endsWith("/customers/cus_1")) return Response.json({ id: "cus_1" });
			if (url.includes("/invoices?customer=cus_1&")) {
				return Response.json({ data: [{ id: "in_1", customer: "cus_1" }], has_more: false });
			}
			throw new Error("Unexpected provider request");
		};
	`);
	const run = (...args) => spawnSync(process.execPath, ["--import", "./providers.mjs", scriptPath, ...args], {
		cwd: dir, encoding: "utf8",
		env: { UWU_WRANGLER_ENTRY: "wrangler.mjs", CLERK_SECRET_KEY: "stub", STRIPE_SECRET_KEY: "stub" }
	});
	const readExport = (result) => {
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(readFileSync(result.stdout.trim(), "utf8"));
	};
	const email = "a@example.com";
	const record = readExport(run(email));
	assert.equal(record.export_complete, true);
	assert.equal(record.database.account.suspended_at, "2026-07-15T00:00:00.000Z");
	assert.equal(record.database.api_keys[0].created_at, "2026-07-15T00:00:00.123Z");
	assert.equal(record.database.api_keys[0].key_hash, undefined);
	assert.equal(record.database.billing.stripe_invoices[0].id, "in_1");
	assert.deepEqual(record.database.billing.lifetime_purchases, [{
		id: "cs_1", price_id: "price_1", status: "refunded", latest_event_at: "2026-07-15T00:00:00.000Z"
	}]);

	db.exec("UPDATE stripe_customers SET customer_id = 'cus_2'");
	const mismatch = run(email);
	assert.equal(mismatch.status, 1);
	assert.match(mismatch.stderr, /Invalid Stripe customer/);
	assert.equal(mismatch.stdout, "");
	db.exec("UPDATE stripe_customers SET customer_id = 'cus_1'");

	db.prepare("INSERT INTO account_tombstones (event_id, email_hash, deleted_at) VALUES (?, ?, ?), (?, ?, ?)")
		.run("first", emailIdentityHash(email), 1, "second", emailIdentityHash(email), 2);
	const refused = run(email);
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /manual verification/);
	assert.equal(refused.stdout, "");
	const partial = run("a+other@example.com", "--allow-incomplete");
	const result = readExport(partial);
	assert.equal(result.export_complete, false);
	assert.deepEqual(result.incomplete_reasons, [DELETION_REVIEW]);
	assert.equal(result.deletion_record, undefined);
	assert.equal(result.note, undefined);
	assert.doesNotMatch(partial.stderr, /Send the reviewed export/);
});

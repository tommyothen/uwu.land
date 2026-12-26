import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deletedOwnerHash, ownerCondition } from "./purge-owner.mjs";
import { captureWrangler } from "./wrangler.mjs";

const scriptsDirectory = fileURLToPath(new URL("./", import.meta.url));

for (const [script, args] of [
	["banned.mjs", []],
	["abuse-top.mjs", ["--days", "0"]],
	["abuse-top.mjs", ["--by", "email"]],
	["abuse-top.mjs", ["--days"]],
	["purge-domain.mjs", []],
	["purge-owner.mjs", []],
	["purge-owner.mjs", ["user_x'; DROP TABLE links; --"]],
	["purge-owner.mjs", ["user_a", "user_b"]],
	["suspend.mjs", ["suspend"]],
	["suspend.mjs", ["suspend", "not-a-clerk-id"]],
	["suspend.mjs", ["delete", "user_abc"]],
	["seed-feed.mjs", []],
	["seed-feed.mjs", ["not-a-feed"]],
	["seed-feed.mjs", ["urlhaus", "--file"]],
	["seed-feed.mjs", ["urlhaus", "--force"]]
]) {
	test(`${script} rejects invalid usage before running Wrangler`, () => {
		const result = spawnSync(process.execPath, [scriptsDirectory + script, ...args], {
			encoding: "utf8"
		});

		assert.equal(result.status, 1);
		assert.match(result.stderr, /Usage:/);
	});
}

// Pinned in test/clerk-webhook.test.ts too, so the worker and this script
// always agree on which links a user id owned before deletion.
test("purge-owner.mjs hashes user ids the same way the Clerk webhook does", () => {
	assert.equal(
		deletedOwnerHash("user_deleted"),
		"bdf7a361d35f261bb56ef3885c415230222a127440310357e72d057cb4367e0a"
	);
});

test("purge-owner.mjs matches a user id's live and deleted links, a hash only its deleted ones", () => {
	const hash = deletedOwnerHash("user_abc");
	assert.equal(
		ownerCondition("user_abc"),
		`(owner_id = 'user_abc' OR deleted_owner_hash = '${hash}')`
	);
	assert.equal(ownerCondition(hash), `deleted_owner_hash = '${hash}'`);
	assert.equal(ownerCondition(hash.toUpperCase()), null);
});

// co.ke and *.ck are on the Public Suffix List but were never in a hand-written
// list; github.io and pages.dev are private suffixes, refused all the same.
for (const suffix of ["com", "co.uk", "co.ke", "anything.ck", "github.io", "pages.dev", "https://evil.example/path"]) {
	test(`banned.mjs refuses to ban "${suffix}" before running Wrangler`, () => {
		const result = spawnSync(
			process.execPath,
			[`${scriptsDirectory}banned.mjs`, "ban", suffix],
			{ encoding: "utf8" }
		);

		assert.equal(result.status, 1);
		assert.match(result.stderr, /Refusing to ban/);
	});
}

// Hands `use` a runner that swaps Wrangler for a stub, as the real command would
// hit production. `body` is the stub's code and sees Wrangler's arguments as
// `args`, with `command` holding them joined by spaces.
function withStub(body, use) {
	const directory = mkdtempSync(join(tmpdir(), "uwu-maintenance-stub-"));
	try {
		const entry = join(directory, "wrangler.mjs");
		writeFileSync(
			entry,
			`import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const command = args.join(" ");
${body}`
		);
		const run = (script, args) =>
			spawnSync(process.execPath, [scriptsDirectory + script, ...args], {
				encoding: "utf8",
				env: { ...process.env, UWU_WRANGLER_ENTRY: entry }
			});
		return use(run, directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

// Answers every `--json` D1 call with `payload` and echoes any other command,
// so stdout shows each write the script would have made.
function runWithD1Payload(script, args, payload) {
	return withStub(
		`console.log(args.includes("--json") ? ${JSON.stringify(JSON.stringify(payload))} : command);`,
		(run) => run(script, args)
	);
}

function runWithStub(script, args, rows = []) {
	return runWithD1Payload(script, args, [{ results: rows }]);
}

// Every other test stubs Wrangler, so this one proves the real entry resolves.
test("wrangler.mjs finds and runs the installed Wrangler", () => {
	assert.match(captureWrangler(["--version"]), /\d+\.\d+\.\d+/);
});

// dsar.mjs and the sweeps read through the same helper, where a malformed
// response passing for "no rows" would report that nothing is held.
test("a missing D1 result set fails while an empty one succeeds", () => {
	for (const payload of [[], [{}], [{ results: null }]]) {
		const missing = runWithD1Payload("purge-domain.mjs", ["evil.example"], payload);
		assert.equal(missing.status, 1);
		assert.match(missing.stderr, /no D1 result set/);
		assert.doesNotMatch(missing.stdout, /No links found/);
	}

	const empty = runWithD1Payload("purge-domain.mjs", ["evil.example"], [{ results: [] }]);
	assert.equal(empty.status, 0, empty.stderr);
	assert.match(empty.stdout, /No links found/);
});

test("a missing D1 change count fails while a zero count succeeds", () => {
	for (const payload of [[], [{}], [{ results: [], meta: {} }]]) {
		const missing = runWithD1Payload("purge-owner.mjs", ["user_abc", "--yes"], payload);
		assert.equal(missing.status, 1);
		assert.match(missing.stderr, /no D1 change count/);
		assert.doesNotMatch(missing.stdout, /No live links found/);
	}

	const zero = runWithD1Payload("purge-owner.mjs", ["user_abc", "--yes"], [{ results: [], meta: { changes: 0 } }]);
	assert.equal(zero.status, 0, zero.stderr);
	assert.match(zero.stdout, /No live links found/);
});

// Node stops a captured child at 1 MiB of output unless told otherwise. Every
// script reads D1 through wrangler.mjs, so this covers dsar.mjs as well.
test("abuse-top.mjs reads a D1 result larger than 1 MiB", () => {
	const rows = Array.from({ length: 20_000 }, (_, index) => ({
		url: `https://busy.example/${"x".repeat(60)}/${index}`,
		source: "web-anon",
		createdAt: 1_760_000_000
	}));
	assert.ok(JSON.stringify(rows).length > 2 * 1024 * 1024);

	const result = runWithStub("abuse-top.mjs", [], rows);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /busy\.example.*20000/);
});

test("abuse-top.mjs counts recent links across all stored states in both reports", () => {
	withStub(
		`import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(":memory:");
db.exec(\`
	CREATE TABLE users (id TEXT PRIMARY KEY, suspended_at INTEGER);
	CREATE TABLE links (lifecycle_state TEXT NOT NULL, created_at INTEGER, owner_id TEXT,
		deleted_owner_hash TEXT, url TEXT DEFAULT 'https://shop.example/', source TEXT DEFAULT 'api');
	CREATE INDEX links_lifecycle_idx ON links(lifecycle_state, created_at);
	INSERT INTO users VALUES ('user_a', NULL), ('user_b', 1);
	INSERT INTO links (lifecycle_state, created_at, owner_id, deleted_owner_hash) VALUES
		('active', unixepoch(), 'user_a', NULL),
		('pending_publish', unixepoch(), 'user_b', NULL),
		('pending_delete', unixepoch(), NULL, 'old_hash'),
		('future', unixepoch(), 'user_a', NULL),
		('future', unixepoch(), NULL, NULL),
		('active', unixepoch() - 2 * 86400, 'user_a', NULL);
\`);
console.log(JSON.stringify([{ results: db.prepare(args.at(-1)).all() }]));`,
		(run) => {
			const domains = run("abuse-top.mjs", ["--days", "1"]);
			assert.equal(domains.status, 0, domains.stderr);
			assert.match(domains.stdout, /shop\.example.*\b5\b/);

			const owners = run("abuse-top.mjs", ["--days", "1", "--by", "owner"]);
			assert.equal(owners.status, 0, owners.stderr);
			assert.match(owners.stdout, /user_a.*active.*\b2\b/);
			assert.match(owners.stdout, /user_b.*suspended.*\b1\b/);
			assert.match(owners.stdout, /old_hash.*deleted.*\b1\b/);
			assert.doesNotMatch(owners.stdout, /\bnull\b/);
		}
	);
});

test("abuse-top.mjs trims long paths only for simple HTTP destinations", () => {
	withStub(
		`import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE links (url TEXT, source TEXT, created_at INTEGER, lifecycle_state TEXT)");
const insert = db.prepare("INSERT INTO links VALUES (?, 'web-anon', unixepoch(), 'active')");
const simple = ["https://shop1.example.org/", "http://shop1.example.org/"];
const legacy = ["https://bad host/", "https:///real.example/", "https://user@other.example/",
	"https://[::1]:8080/", "https://example.123/", "ftp://other.example/"];
const path = "x".repeat(1900);
for (const url of [...simple, ...legacy]) insert.run(url + path);
const results = db.prepare(args.at(-1)).all();
assert.deepEqual(results.map(row => row.url).sort(), [...simple, ...legacy.map(url => url + path)].sort());
console.log(JSON.stringify([{ results }]));`,
		(run) => {
			const result = run("abuse-top.mjs", []);
			assert.equal(result.status, 0, result.stderr);
			assert.match(result.stdout, /shop1\.example\.org.*\b2\b.*\b2\b/);
			assert.match(result.stdout, /real\.example/);
			assert.match(result.stderr, /Skipping malformed stored URL: https:\/\/bad host\/x{1900}/);
		}
	);
});

// wrangler 4 returns plain strings from `kv bulk get`; reading `.value` off
// them made every ban look unset, so --manual and --auto both listed nothing.
test("banned.mjs list sorts bans by value from plain bulk get output", () => {
	withStub(
		`if (command.includes("key list")) {
	console.log('[{"name":"banned:manual.example"},{"name":"banned:feed.example"},{"name":"banned:malware.example"}]');
} else if (command.includes("bulk get")) {
	console.log('{"banned:manual.example":"1","banned:feed.example":"auto","banned:malware.example":"urlhaus"}');
}`,
		(run) => {
			const manual = run("banned.mjs", ["list", "--manual"]);
			assert.equal(manual.status, 0, manual.stderr);
			assert.deepEqual(JSON.parse(manual.stdout), [{ name: "banned:manual.example", value: "1" }]);
			const auto = run("banned.mjs", ["list", "--auto"]);
			// Every feed's bans count as auto, each value naming its feed.
			assert.deepEqual(JSON.parse(auto.stdout), [
				{ name: "banned:feed.example", value: "auto" },
				{ name: "banned:malware.example", value: "urlhaus" }
			]);
		}
	);
});

// isBannedHostname only ever looks up lowercase punycode keys, so any other
// spelling would write a key that can never match.
test("banned.mjs writes the hostname the worker sees", () => {
	const lowered = runWithStub("banned.mjs", ["ban", "EVIL.Example.com"]);
	assert.equal(lowered.status, 0);
	assert.match(lowered.stdout, /banned:evil\.example\.com /);

	const unicode = runWithStub("banned.mjs", ["ban", "пример.рф"]);
	assert.equal(unicode.status, 0);
	assert.match(unicode.stdout, /banned:xn--e1afmkfd\.xn--p1ai /);
});

test("banned.mjs bans a single site under a public suffix", () => {
	for (const domain of ["customer.co.ke", "someone.github.io"]) {
		const result = runWithStub("banned.mjs", ["ban", domain]);
		assert.equal(result.status, 0);
		assert.match(result.stdout, new RegExp(`banned:${domain.replaceAll(".", "\\.")} `));
	}
});

test("banned.mjs unban deletes the key ban wrote and the raw legacy key", () => {
	const result = runWithStub("banned.mjs", ["unban", "Bücher.de"]);
	assert.equal(result.status, 0);
	assert.match(result.stdout, /key delete --binding UWU banned:xn--bcher-kva\.de /);
	assert.match(result.stdout, /key delete --binding UWU banned:Bücher\.de /);

	// Legacy keys skip the public suffix guard, and one spelling deletes once.
	const suffix = runWithStub("banned.mjs", ["unban", "co.ke"]);
	assert.equal(suffix.status, 0);
	assert.equal(suffix.stdout.match(/key delete/g)?.length, 1);
});

test("seed-feed.mjs bulk-writes only new, guarded domains, then sweeps them", () => {
	withStub(
		`if (command.includes("key list")) console.log('[{"name":"banned:old.example"}]');
else if (command.includes("bulk put")) console.log("bulk put " + readFileSync(args[3], "utf8"));
else if (args.includes("--json")) console.log('[{"results":[{"slug":"hit","url":"https://www.new.example/x"}]}]');
else console.log(command);`,
		(run, directory) => {
			const feed = join(directory, "feed.txt");
			writeFileSync(feed, "# header\n1.92.136.152\nold.example\nnew.example\nsites.google.com\ngithub.io\n");

			const dryRun = run("seed-feed.mjs", ["urlhaus", "--file", feed]);
			assert.equal(dryRun.status, 0, dryRun.stderr);
			assert.match(dryRun.stdout, /Would ban new\.example/);
			assert.doesNotMatch(dryRun.stdout, /bulk put|UPDATE links/);

			const confirmed = run("seed-feed.mjs", ["urlhaus", "--file", feed, "--yes"]);
			assert.equal(confirmed.status, 0, confirmed.stderr);
			const written = confirmed.stdout.split("\n").find((line) => line.startsWith("bulk put "));
			// The existing key keeps its value; guarded entries never reach KV.
			assert.deepEqual(JSON.parse(written?.slice("bulk put ".length) ?? "null"), [
				{ key: "banned:new.example", value: "urlhaus" }
			]);
			assert.match(confirmed.stderr, /sites\.google\.com, github\.io/);
			assert.match(confirmed.stdout, /UPDATE links .*slug = 'hit'/);
		}
	);
});

// A sweep that failed after the bulk put left the keys behind; the re-run
// finds nothing new to write but must still sweep every accepted domain.
test("seed-feed.mjs re-run sweeps domains whose keys already exist", () => {
	withStub(
		`if (command.includes("key list")) console.log('[{"name":"banned:new.example"}]');
else if (args.includes("--json")) console.log('[{"results":[{"slug":"hit","url":"https://new.example/x"}]}]');
else console.log(command);`,
		(run, directory) => {
			const feed = join(directory, "feed.txt");
			writeFileSync(feed, "new.example\n");
			const rerun = run("seed-feed.mjs", ["urlhaus", "--file", feed, "--yes"]);
			assert.equal(rerun.status, 0, rerun.stderr);
			assert.doesNotMatch(rerun.stdout, /bulk put/);
			assert.match(rerun.stdout, /UPDATE links .*slug = 'hit'/);
		}
	);
});

const domainRows = [
	{ slug: "apex", url: "https://evil.example/a" },
	{ slug: "sub", url: "https://www.evil.example/b" },
	{ slug: "lookalike", url: "https://evil.example.org/c" },
	{ slug: "mention", url: "https://safe.example/?next=evil.example" }
];

test("banned.mjs hands existing links on the domain to the reconciler", () => {
	const result = runWithStub("banned.mjs", ["ban", "evil.example"], domainRows);
	assert.equal(result.status, 0);
	const update = result.stdout.split("\n").find((line) => line.includes("UPDATE links"));
	// Each slug is matched with the URL that was read, so a reused slug is spared.
	assert.match(
		update ?? "",
		/\(slug = 'apex' AND url = 'https:\/\/evil\.example\/a'\) OR \(slug = 'sub' AND url = 'https:\/\/www\.evil\.example\/b'\)\)/
	);
	assert.doesNotMatch(update ?? "", /lookalike|mention/);
});

test("purge-domain.mjs only reports without --yes", () => {
	const dryRun = runWithStub("purge-domain.mjs", ["evil.example"], domainRows);
	assert.equal(dryRun.status, 0);
	assert.match(dryRun.stdout, /Would delete apex/);
	assert.doesNotMatch(dryRun.stdout, /UPDATE links|lookalike|mention/);

	const confirmed = runWithStub("purge-domain.mjs", ["evil.example", "--yes"], domainRows);
	assert.equal(confirmed.status, 0);
	assert.match(confirmed.stdout, /UPDATE links .*slug = 'apex' .*slug = 'sub'/);
});

// --yes must not read the owner's links back (a large owner overflows the
// Wrangler output buffer), so it reports the UPDATE's own change count.
test("purge-owner.mjs --yes reports the UPDATE's change count without listing rows", () => {
	withStub(
		`if (!command.includes("UPDATE")) process.exit(9);
console.log('[{"results":[],"meta":{"changes":3}}]');`,
		(run) => {
			const result = run("purge-owner.mjs", ["user_abc", "--yes"]);
			assert.equal(result.status, 0, result.stderr);
			assert.match(result.stdout, /Marked 3 link\(s\) for deletion/);
		}
	);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
	["campaign-check.mjs", ["evil.example"]],
	["campaign-check.mjs", ["--commit"]],
	["campaign-check.mjs", ["--state"]],
	["seed-feed.mjs", []],
	["seed-feed.mjs", ["not-a-feed"]],
	["seed-feed.mjs", ["urlhaus", "--file"]],
	["seed-feed.mjs", ["urlhaus", "--force"]]
]) {
	test(`${script} rejects ${args.join(" ") || "missing arguments"} before running Wrangler`, () => {
		const result = runWithoutWrangler(script, args);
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
		const result = runWithoutWrangler("banned.mjs", ["ban", suffix]);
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

// A broken input guard must never let a test reach the real account.
function runWithoutWrangler(script, args) {
	return withStub('throw new Error("Unexpected Wrangler invocation");', (run) => run(script, args));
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

// Missing metadata must never look like a successful read or a zero-row write.
for (const [script, args, malformed, empty, failure, success] of [
	["purge-domain.mjs", ["evil.example"], { results: null }, { results: [] }, /no D1 result set/, /No links found/],
	["purge-owner.mjs", ["user_abc", "--yes"], { results: [], meta: {} }, { results: [], meta: { changes: 0 } }, /no D1 change count/, /No live links found/]
]) {
	test(`${script} distinguishes missing D1 data from an empty result`, () => {
		for (const payload of [[], [{}], [malformed]]) {
			const result = runWithD1Payload(script, args, payload);
			assert.equal(result.status, 1);
			assert.match(result.stderr, failure);
			assert.doesNotMatch(result.stdout, success);
		}
		const result = runWithD1Payload(script, args, [empty]);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, success);
	});
}

test("rejects surplus ban arguments and unsafe day counts before Wrangler", () => {
	withStub("process.exit(9)", (run) => {
		for (const [script, args] of [
			["banned.mjs", ["ban", "evil.example", "other.example"]],
			["abuse-top.mjs", ["--days", "9007199254740992"]]
		]) {
			const result = run(script, args);
			assert.equal(result.status, 1);
			assert.match(result.stderr, /Usage:/);
		}
	});
});

test("a malformed KV list cannot masquerade as an empty list", () => {
	const result = withStub('console.log("[{}]")', (run) => run("banned.mjs", ["list", "--manual"]));
	assert.equal(result.status, 1);
	assert.match(result.stderr, /invalid banned key name/);
});

test("a failed bulk read reports both streams and removes the request file", () => {
	withStub(`if (command.includes("key list")) console.log('[{"name":"banned:evil.example"}]');
else {
	console.error("Warning");
	console.log(JSON.stringify({ error: "bulk failure", file: args[3] }));
	process.exitCode = 7;
}`, (run) => {
		const result = run("banned.mjs", ["list", "--manual"]);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /Wrangler failed \(7\)/);
		assert.match(result.stderr, /Warning/);
		assert.match(result.stderr, /bulk failure/);
		const line = result.stderr.split("\n").find((line) => line.startsWith("{"));
		assert.equal(existsSync(JSON.parse(line).file), false);
	});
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
	for (const [input, hostname] of [
		["EVIL.Example.com.", "evil.example.com"],
		["пример.рф", "xn--e1afmkfd.xn--p1ai"],
		["customer.co.ke", "customer.co.ke"],
		["someone.github.io", "someone.github.io"],
		["a.b.c.evil.example", "a.b.c.evil.example"]
	]) {
		const result = runWithStub("banned.mjs", ["ban", input]);
		assert.equal(result.status, 0, result.stderr);
		assert.ok(result.stdout.includes(`banned:${hostname} `));
	}
});

test("banned.mjs refuses unreachable bans but still removes legacy keys", () => {
	const deep = "a.b.c.d.evil.example";
	const refused = runWithStub("banned.mjs", ["ban", deep]);
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /last 5 labels/);
	assert.equal(refused.stdout, "");
	const removed = runWithStub("banned.mjs", ["unban", deep]);
	assert.equal(removed.status, 0);
	assert.ok(removed.stdout.includes(`key delete --binding UWU banned:${deep} `));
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

const seedUpdate = `else if (command.includes("UPDATE links")) {
	if (!command.includes("slug = 'hit'")) process.exit(9);
	console.log('[{"meta":{"changes":1}}]');
}`;

test("seed-feed.mjs bulk-writes only new, guarded domains, then sweeps them", () => {
	withStub(
		`if (command.includes("key list")) console.log('[{"name":"banned:old.example"}]');
else if (command.includes("bulk put")) console.log("bulk put " + readFileSync(args[3], "utf8"));
${seedUpdate}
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
			assert.match(confirmed.stdout, /marked 1 existing link/);
		}
	);
});

// A sweep that failed after the bulk put left the keys behind; the re-run
// finds nothing new to write but must still sweep every accepted domain.
test("seed-feed.mjs re-run sweeps domains whose keys already exist", () => {
	withStub(
		`if (command.includes("key list")) console.log('[{"name":"banned:new.example"}]');
${seedUpdate}
else if (args.includes("--json")) console.log('[{"results":[{"slug":"hit","url":"https://new.example/x"}]}]');
else console.log(command);`,
		(run, directory) => {
			const feed = join(directory, "feed.txt");
			writeFileSync(feed, "new.example\n");
			const rerun = run("seed-feed.mjs", ["urlhaus", "--file", feed, "--yes"]);
			assert.equal(rerun.status, 0, rerun.stderr);
			assert.doesNotMatch(rerun.stdout, /bulk put/);
			assert.match(rerun.stdout, /marked 1 existing link/);
		}
	);
});

const domainRows = [
	{ slug: "apex", url: "https://evil.example./a" },
	{ slug: "sub", url: "https://www.evil.example/b" },
	{ slug: "lookalike", url: "https://evil.example.org/c" },
	{ slug: "mention", url: "https://safe.example/?next=evil.example" }
];

// Two URLs match at read time but only one still matches at write time.
function runDomainSweep(script, args) {
	const expected = domainRows.slice(0, 2)
		.map(({ slug, url }) => `(slug = '${slug}' AND url = '${url}')`)
		.join(" OR ");
	return withStub(
		`if (command.includes("UPDATE links")) {
	if (!command.includes(${JSON.stringify(expected)}) || /lookalike|mention/.test(command)) process.exit(9);
	console.log('[{"meta":{"changes":1}}]');
} else if (command.includes("SELECT")) {
	console.log(JSON.stringify([{ results: ${JSON.stringify(domainRows)} }]));
} else console.log(command);`,
		(run) => run(script, args)
	);
}

test("banned.mjs reports only rows still matching the slug and URL", () => {
	const result = runDomainSweep("banned.mjs", ["ban", "evil.example"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /marked 1 existing link/);
});

test("purge-domain.mjs finds encoded hostnames in the actual selection", () => {
	withStub(
		`import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE links(slug, url, lifecycle_state)");
db.exec("INSERT INTO links VALUES ('encoded', 'https://%65vil.example/', 'active'), ('safe', 'https://elsewhere.example/evil.example', 'active')");
const sql = args.at(-1);
const statement = db.prepare(sql);
console.log(JSON.stringify([sql.startsWith("SELECT") ? { results: statement.all() } : { meta: statement.run() }]));`,
		(run) => {
			const preview = run("purge-domain.mjs", ["evil.example"]);
			assert.equal(preview.status, 0, preview.stderr);
			assert.match(preview.stdout, /Would delete encoded/);
			assert.doesNotMatch(preview.stdout, /Would delete safe/);
			const apply = run("purge-domain.mjs", ["evil.example", "--yes"]);
			assert.equal(apply.status, 0, apply.stderr);
			assert.match(apply.stdout, /Marked 1 link/);
		}
	);
});

test("purge-domain.mjs previews matches but reports actual changes when confirmed", () => {
	const dryRun = runWithStub("purge-domain.mjs", ["evil.example"], domainRows);
	assert.equal(dryRun.status, 0);
	assert.match(dryRun.stdout, /Would delete apex/);
	assert.doesNotMatch(dryRun.stdout, /UPDATE links|lookalike|mention/);

	const confirmed = runDomainSweep("purge-domain.mjs", ["evil.example", "--yes"]);
	assert.equal(confirmed.status, 0, confirmed.stderr);
	assert.match(confirmed.stdout, /Marked 1 link/);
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

test("seed-feed.mjs rejects unparseable content before listing bans", () => {
	withStub("process.exit(9)", (run, directory) => {
		const feed = join(directory, "feed.txt");
		writeFileSync(feed, "# header\n2025-04-12 | location.cyou | expired");
		const result = run("seed-feed.mjs", ["auto", "--file", feed, "--yes"]);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /no parseable domains/);
	});
});

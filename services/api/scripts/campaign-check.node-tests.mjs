import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { analyse, nextState, urlShape } from "./campaign-check.mjs";

const NOW = 1_800_000_000;
const HOUR = 3600;
const EMPTY = { clicks: {}, alerted: {} };

const link = (slug, url, overrides = {}) => ({
	slug,
	url,
	owner_id: null,
	deleted_owner_hash: null,
	source: "dashboard",
	clicks: 0,
	created_at: NOW - HOUR,
	...overrides
});
const linksOn = (host, count, overrides) =>
	Array.from({ length: count }, (_, index) => link(`${host}-${index}`, `https://${host}/${index}`, overrides));
const seen = (links, alerted = {}) => ({
	clicks: Object.fromEntries(links.map((row) => [row.slug, 0])),
	alerted
});
const run = (links, state = EMPTY, banned = []) =>
	analyse({ links, state, banned: new Set(banned), now: NOW });

test("flags a domain at 3 new links, counting subdomains together", () => {
	assert.equal(run(linksOn("a.example", 2)).flagged, false);
	const report = run([...linksOn("a.example", 2), ...linksOn("x.a.example", 1)]);
	assert.deepEqual(report.domains[0].reasons, ["3 new links"]);
	// Separate sites under a hosting suffix are separate owners.
	assert.equal(run([...linksOn("a.github.io", 2), ...linksOn("b.github.io", 2)]).flagged, false);
});

test("flags 5 links in a week only when one of them is new", () => {
	const older = linksOn("a.example", 4, { created_at: NOW - 48 * HOUR });
	assert.deepEqual(run([...older, link("fresh", "https://a.example/")], seen(older)).domains[0].reasons, [
		"5 links in 7 days"
	]);
	const five = linksOn("a.example", 5, { created_at: NOW - 48 * HOUR });
	assert.equal(run(five, seen(five)).flagged, false);
});

test("flags 5 new anonymous links and 10 from one owner across domains", () => {
	const spread = (count, overrides) =>
		Array.from({ length: count }, (_, index) => link(`s${index}`, `https://site${index}.example/`, overrides));
	assert.equal(run(spread(4, { source: "web-anon" })).flagged, false);
	assert.deepEqual(run(spread(5, { source: "web-anon" })).reasons, ["5 new anonymous links"]);

	assert.equal(run(spread(9, { owner_id: "user_a" })).flagged, false);
	const [owner] = run(spread(10, { owner_id: "user_a" })).noisyOwners;
	assert.equal(owner.newLinks, 10);
	assert.match(owner.commands[0], /suspend user_a$/);
	// A deleted account can be purged but no longer suspended.
	const [deleted] = run(spread(10, { deleted_owner_hash: "ab".repeat(32) })).noisyOwners;
	assert.equal(deleted.commands.length, 1);
	assert.match(deleted.commands[0], /purge:owner (ab){32}$/);
});

test("flags clicks on old links by delta, with a lower bar for anonymous ones", () => {
	const flaggedAt = (delta, source) => {
		const row = link("old", "https://a.example/", { clicks: 10 + delta, source, created_at: NOW - 900 * HOUR });
		return run([row], { clicks: { old: 10 }, alerted: {} }).flagged;
	};
	assert.deepEqual([flaggedAt(4, "dashboard"), flaggedAt(5, "dashboard")], [false, true]);
	assert.deepEqual([flaggedAt(2, "web-anon"), flaggedAt(3, "web-anon")], [false, true]);
	assert.equal(flaggedAt(-5, "dashboard"), false);

	const together = linksOn("a.example", 3, { clicks: 1 });
	assert.deepEqual(run(together, seen(together)).domains[0].reasons, ["3 links gained clicks together"]);
});

test("a ban or raw IP is reported once, then only when it gets clicks", () => {
	const rows = [link("sub", "https://cdn.evil.example/"), link("ip", "http://192.0.2.7/x"), link("six", "http://[2001:db8::1]/")];
	const state = { ...seen(rows), banned: ["sub"], rawIp: ["ip", "six"] };
	assert.deepEqual(
		run(rows, seen(rows), ["evil.example"]).domains.map((entry) => entry.reasons),
		[["live links on a banned domain"], ["raw IP address"], ["raw IP address"]]
	);
	assert.equal(run(rows, state, ["evil.example"]).flagged, false);
	const moved = rows.map((row) => ({ ...row, clicks: 1 }));
	assert.equal(run(moved, state, ["evil.example"]).domains.filter((entry) => entry.reasons.length > 0).length, 3);
});

test("an earlier alert for something else does not hide a new ban", () => {
	const rows = linksOn("evil.example", 3);
	const state = nextState({ links: rows, state: EMPTY, report: run(rows), banned: new Set() });
	assert.equal(run(rows, state).flagged, false);
	assert.deepEqual(run(rows, state, ["evil.example"]).domains[0].reasons, ["live links on a banned domain"]);
});

test("a ban on one subdomain only suggests purging that subdomain", () => {
	const bad = link("bad", "https://bad.shared.example/");
	const commands = (links) => run(links, EMPTY, ["bad.shared.example"]).domains[0].commands;
	const purge = "pnpm --filter uwu-land-api purge:domain bad.shared.example";
	assert.deepEqual(commands([bad, link("ok", "https://ok.shared.example/")]), [purge]);
	// The wider ban needs the unbanned links to cross a threshold themselves.
	assert.deepEqual(commands([bad, ...linksOn("ok.shared.example", 3)]), [
		purge,
		"pnpm --filter uwu-land-api ban shared.example"
	]);
});

test("slugs named after object properties are counted like any other", () => {
	const rows = ["constructor", "__proto__"].map((slug) => link(slug, "https://a.example/", { clicks: 1 }));
	const report = run(rows);
	assert.equal(report.totals.clickDelta, 2);
	assert.equal(report.totals.newLinks, 2);
	const saved = nextState({ links: rows, state: EMPTY, report, banned: new Set() });
	assert.equal(run(rows, JSON.parse(JSON.stringify(saved))).activity, false);
});

test("without a state, only the last 24 hours are new and old clicks are ignored", () => {
	const report = run(
		[link("old", "https://a.example/", { clicks: 50, created_at: NOW - 25 * HOUR }), link("new", "https://b.example/")],
		null
	);
	assert.equal(report.stateMissing, true);
	assert.equal(report.flagged, false);
	assert.deepEqual(report.totals, { links: 2, newLinks: 1, newAnon: 0, clickDelta: 0 });
});

// Modelled on the December 2026 phishing run, with reserved names and made-up
// numbers.
test("reports a phishing run as one campaign without repeating its URLs", () => {
	const target = (index) => `7900000${String(index).padStart(4, "0")}`;
	const rows = Array.from({ length: 219 }, (_, index) =>
		link(`s${index}`, `https://gibberish.example/${target(index)}?m=${(0xa0000000 + index).toString(16)}`, {
			...(index < 10 ? { source: "web-anon" } : { owner_id: "user_spam" }),
			clicks: index === 50 ? 18 : 0
		})
	);
	const quiet = link("mine", "https://blog.example/");
	const report = run([quiet, ...rows], seen([quiet]));

	const [campaign, ...rest] = report.domains;
	assert.equal(campaign.domain, "gibberish.example");
	assert.deepEqual(campaign.reasons, ["219 new links", "s50 gained 18 clicks"]);
	assert.equal(campaign.newAnon, 10);
	assert.deepEqual(campaign.shapes, [{ shape: "/<11 digits>?<word>=<8 hex>", count: 219 }]);
	assert.deepEqual(campaign.commands, ["pnpm --filter uwu-land-api ban gibberish.example"]);
	assert.deepEqual(rest.map((entry) => entry.reasons), [[]]);
	assert.equal(report.noisyOwners[0].newLinks, 209);
	assert.doesNotMatch(JSON.stringify(report), /7900000/);
});

test("the report never repeats names, addresses or malformed URLs", () => {
	assert.equal(urlShape("https://a.example/go/34a19817"), "/<word>/<8 hex>");
	const named = [1, 2, 3].map((id) => link(`n${id}`, `https://a.example/u/jane?to=jane&mail=jane@mail.example&jane=${id}`));
	const report = JSON.stringify(run([...named, link("broken", "https://jane doe/")]));
	assert.match(report, /<malformed>/);
	assert.doesNotMatch(report, /jane/);
});

test("nextState remembers flagged domains and drops deleted links", () => {
	const links = [...linksOn("a.example", 3), link("ok", "https://ok.example/", { clicks: 2 })];
	const state = { clicks: { gone: 4 }, alerted: { gone: "old" }, banned: ["gone"] };
	const next = nextState({ links, state, report: run(links, state), banned: new Set(["ok.example"]) });
	assert.deepEqual(Object.keys(next.alerted), ["a.example-0", "a.example-1", "a.example-2"]);
	assert.deepEqual(next.banned, ["ok"]);
	assert.equal(next.clicks.ok, 2);
	assert.equal("gone" in next.clicks, false);
});

// Runs the real SQL against a stubbed Wrangler: the real one reads production.
test("a check reads every page, stages no URLs and saves only under its own id", () => {
	const directory = mkdtempSync(join(tmpdir(), "uwu-campaign-stub-"));
	try {
		const statePath = join(directory, "state.json");
		const entry = join(directory, "wrangler.mjs");
		writeFileSync(
			entry,
			`import { DatabaseSync } from "node:sqlite";
const args = process.argv.slice(2);
if (args.includes("key")) console.log("[]");
else {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE links(slug, url, owner_id, deleted_owner_hash, source, clicks, created_at, lifecycle_state)");
	const insert = db.prepare("INSERT INTO links VALUES (?, ?, 'user_private', NULL, 'dashboard', 2, 1, ?)");
	for (let index = 0; index < 450; index++) insert.run("s" + index, "https://odd.example/secret-path", "active");
	insert.run("leaving", "https://gone.example/", "pending_delete");
	console.log(JSON.stringify([{ results: db.prepare(args.at(-1)).all() }]));
}`
		);
		const cli = (...args) =>
			spawnSync(
				process.execPath,
				[fileURLToPath(new URL("./campaign-check.mjs", import.meta.url)), ...args, "--state", statePath],
				{ encoding: "utf8", env: { ...process.env, UWU_WRANGLER_ENTRY: entry } }
			);
		const check = () => {
			const result = cli();
			assert.equal(result.status, 0, result.stderr);
			return JSON.parse(result.stdout);
		};

		assert.equal(cli("--commit", "00000000").status, 1);
		const first = check();
		assert.equal(first.totals.links, 450);
		assert.doesNotMatch(readFileSync(`${statePath}.pending`, "utf8"), /https:|secret-path|user_private/);

		// Neither a superseded check nor a typo may save anything.
		const second = check();
		assert.equal(cli("--commit", first.checkId).status, 1);
		assert.equal(cli("--commit", second.checkId, "typo.example").status, 1);
		assert.equal(existsSync(statePath), false);

		const saved = cli("--commit", second.checkId, "odd.example");
		assert.equal(saved.status, 0, saved.stderr);
		const state = JSON.parse(readFileSync(statePath, "utf8"));
		assert.equal(state.clicks.s449, 2);
		assert.equal(state.alerted.s449, "odd.example: suspicious name");
		const third = check();
		assert.equal(third.activity, false);
		assert.equal(third.domains[0].alerted, true);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

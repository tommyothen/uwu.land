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

test("a banned domain or raw IP is flagged once, then only when it gets clicks", () => {
	const rows = [link("sub", "https://cdn.evil.example/"), link("ip", "http://192.0.2.7/x")];
	const alerted = { sub: "seen", ip: "seen" };
	assert.deepEqual(
		run(rows, seen(rows), ["evil.example"]).domains.map((entry) => entry.reasons),
		[["live links on a banned domain"], ["raw IP address"]]
	);
	assert.equal(run(rows, seen(rows, alerted), ["evil.example"]).flagged, false);
	const moved = rows.map((row) => ({ ...row, clicks: 1 }));
	assert.equal(run(moved, seen(rows, alerted), ["evil.example"]).flagged, true);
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
	assert.deepEqual(campaign.shapes, [{ shape: "/<11 digits>?m=<8 hex>", count: 219 }]);
	assert.deepEqual(campaign.commands, ["pnpm --filter uwu-land-api ban gibberish.example"]);
	assert.deepEqual(rest.map((entry) => entry.reasons), [[]]);
	assert.equal(report.noisyOwners[0].newLinks, 209);
	assert.doesNotMatch(JSON.stringify(report), /7900000/);
});

test("urlShape keeps plain words and hides everything else", () => {
	assert.equal(urlShape("https://a.example/go/34a19817"), "/go/<8 hex>");
	assert.equal(urlShape("https://a.example/u?to=jo@mail.example&n=7"), "/u?to=<text>&n=<1 digits>");
});

test("nextState remembers flagged and named domains and drops deleted links", () => {
	const links = [...linksOn("a.example", 3), link("odd", "https://odd.example/", { clicks: 2 }), link("ok", "https://ok.example/")];
	const state = { clicks: { gone: 4 }, alerted: { gone: "old" } };
	const next = nextState({ links, state, report: run(links, state), extraDomains: ["odd.example"] });
	assert.deepEqual(Object.keys(next.alerted), ["a.example-0", "a.example-1", "a.example-2", "odd"]);
	assert.equal(next.clicks.odd, 2);
	assert.equal("gone" in next.clicks, false);
});

// Against a stub `pnpm` on PATH: the real one reads production.
test("a check stages its state and --commit saves it", { skip: process.platform === "win32" }, () => {
	const directory = mkdtempSync(join(tmpdir(), "uwu-campaign-stub-"));
	try {
		const statePath = join(directory, "state.json");
		writeFileSync(
			join(directory, "pnpm"),
			'#!/bin/sh\ncase "$*" in *"key list"*) printf "[]" ;; *"--command SELECT"*) printf "%s" "$STUB_D1_JSON" ;; *) exit 9 ;; esac\n',
			{ mode: 0o755 }
		);
		const cli = (...args) =>
			spawnSync(
				process.execPath,
				[fileURLToPath(new URL("./campaign-check.mjs", import.meta.url)), ...args, "--state", statePath],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${directory}:${process.env.PATH}`,
						STUB_D1_JSON: JSON.stringify([{ results: [link("one", "https://odd.example/", { clicks: 2 })] }])
					}
				}
			);

		assert.equal(cli("--commit").status, 1);
		const checked = cli();
		assert.equal(checked.status, 0, checked.stderr);
		assert.equal(JSON.parse(checked.stdout).totals.links, 1);
		assert.equal(existsSync(statePath), false);

		// A typo must not silently save without the domain it meant to record.
		assert.equal(cli("--commit", "typo.example").status, 1);
		assert.equal(existsSync(statePath), false);

		assert.equal(cli("--commit", "odd.example").status, 0);
		const saved = JSON.parse(readFileSync(statePath, "utf8"));
		assert.deepEqual(saved.clicks, { one: 2 });
		assert.deepEqual(saved.alerted, { one: "odd.example: suspicious name" });
		assert.equal(JSON.parse(cli().stdout).activity, false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

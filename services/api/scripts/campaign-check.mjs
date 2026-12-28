import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "tldts";
import { canonicalHostname } from "../src/normalize.ts";
import { parseBannableDomain } from "./domain-sweep.mjs";
import { bannedKeyNames, d1Rows } from "./wrangler.mjs";

// Daily look for link-spam campaigns: compares every live link with the last
// committed check, applies the thresholds below and prints a JSON report.
// Read-only against production. Judging whether a domain name merely looks
// dodgy is left to whoever reads the report.
//
// A check only stages its state under a `checkId`; `--commit CHECK_ID` saves it.
// Commit after the alert has gone out, so a failed alert is raised again.

const DAY_SECONDS = 86_400;
// Rows read per D1 query. URLs are capped at 2048 characters on input, so a page
// of them stays well inside wrangler.mjs's MAX_BUFFER.
const PAGE_SIZE = 200;
const MALFORMED = "<malformed>";
const DEFAULT_STATE_PATH = join(homedir(), ".local/state/uwu-land-spam-check/state.json");

// Low on purpose: most links only ever get 0 to 5 clicks.
export const THRESHOLDS = {
	domainNewLinks: 3,
	domainWeekLinks: 5,
	anonNewLinks: 5,
	ownerNewLinks: 10,
	linkClicks: 5,
	anonLinkClicks: 3,
	domainClickedLinks: 3
};

/**
 * Builds the report from rows of `links`, the last committed state (null when
 * there is none) and the set of banned hostnames. A link is new when the last
 * state has not seen it, so a missed day is not lost. Without a state, new
 * means created in the last 24 hours and no clicks are counted as movement.
 */
export function analyse({ links, state, banned, now }) {
	const groups = new Map();
	const owners = new Map();
	const totals = { links: links.length, newLinks: 0, newAnon: 0, clickDelta: 0 };
	// Slugs whose ban or raw IP has already been reported. Older state files
	// have neither list, so those links are reported once more.
	const reported = { ban: new Set(state?.banned), ip: new Set(state?.rawIp) };

	for (const row of links) {
		const { domain, hostname, isIp } = destination(row.url);
		// Slugs are chosen by users, so one can be named `constructor`.
		const known = state !== null && Object.hasOwn(state.clicks, row.slug);
		const isNew = state === null ? row.created_at > now - DAY_SECONDS : !known;
		// Clamped: a counter that went backwards is not activity.
		const delta = state === null ? 0 : Math.max(0, row.clicks - (known ? state.clicks[row.slug] : 0));
		const anon = row.source === "web-anon";
		const link = { ...row, hostname, isIp, isNew, delta, anon, ban: matchingBan(hostname, banned) };
		const group = groups.get(domain);
		if (group === undefined) groups.set(domain, [link]);
		else group.push(link);

		totals.clickDelta += delta;
		if (!isNew) continue;
		totals.newLinks += 1;
		if (anon) totals.newAnon += 1;
		const owner = row.owner_id ?? row.deleted_owner_hash;
		if (owner !== null) owners.set(owner, (owners.get(owner) ?? 0) + 1);
	}

	const domains = [...groups]
		.map(([domain, group]) => summariseDomain(domain, group, { state, reported, now }))
		.sort((a, b) => b.reasons.length - a.reasons.length || b.newLinks - a.newLinks || b.clickDelta - a.clickDelta);
	const reasons =
		totals.newAnon >= THRESHOLDS.anonNewLinks ? [`${totals.newAnon} new anonymous links`] : [];
	const noisyOwners = [...owners]
		.filter(([, newLinks]) => newLinks >= THRESHOLDS.ownerNewLinks)
		.map(([owner, newLinks]) => ({
			owner,
			newLinks,
			commands: [
				...(owner.startsWith("user_") ? [`pnpm --filter uwu-land-api suspend ${owner}`] : []),
				`pnpm --filter uwu-land-api purge:owner ${owner}`
			]
		}));

	return {
		takenAt: new Date(now * 1000).toISOString(),
		stateMissing: state === null,
		flagged: reasons.length > 0 || noisyOwners.length > 0 || domains.some((entry) => entry.reasons.length > 0),
		activity: totals.newLinks > 0 || totals.clickDelta > 0,
		totals,
		reasons,
		noisyOwners,
		domains
	};
}

function summariseDomain(domain, group, { state, reported, now }) {
	const fresh = group.filter((link) => link.isNew);
	const clicked = group.filter((link) => link.delta > 0);
	const created = fresh.map((link) => link.created_at).sort((a, b) => a - b);
	const reasons = activityReasons(group, now);
	// Bad whatever the activity, so only repeated once something moves.
	if (group.some((link) => link.ban !== null && (link.delta > 0 || !reported.ban.has(link.slug)))) {
		reasons.push("live links on a banned domain");
	}
	if (group.some((link) => link.isIp && (link.delta > 0 || !reported.ip.has(link.slug)))) {
		reasons.push("raw IP address");
	}

	return {
		domain,
		reasons,
		bans: bansOn(group),
		alerted: group.every((link) => Object.hasOwn(state?.alerted ?? {}, link.slug)),
		links: group.length,
		weekLinks: madeThisWeek(group, now),
		newLinks: fresh.length,
		newAnon: fresh.filter((link) => link.anon).length,
		newBetween:
			created.length === 0
				? null
				: [created[0], created.at(-1)].map((seconds) => new Date(seconds * 1000).toISOString()),
		clickDelta: clicked.reduce((total, link) => total + link.delta, 0),
		clicked: clicked.map(({ slug, source, delta, clicks }) => ({ slug, source, delta, clicks })),
		sampleSlugs: (fresh.length > 0 ? fresh : group).slice(0, 5).map((link) => link.slug),
		hostnames: [...new Set(group.map((link) => link.hostname))].slice(0, 5),
		shapes: commonShapes(group),
		commands: reasons.length > 0 ? domainCommands(domain, group, now) : []
	};
}

function activityReasons(group, now) {
	const reasons = [];
	const newLinks = group.filter((link) => link.isNew).length;
	const weekLinks = madeThisWeek(group, now);
	if (newLinks >= THRESHOLDS.domainNewLinks) {
		reasons.push(`${newLinks} new links`);
	} else if (newLinks > 0 && weekLinks >= THRESHOLDS.domainWeekLinks) {
		reasons.push(`${weekLinks} links in 7 days`);
	}
	const clicked = group.filter((link) => link.delta > 0);
	for (const link of clicked) {
		if (link.delta >= (link.anon ? THRESHOLDS.anonLinkClicks : THRESHOLDS.linkClicks)) {
			reasons.push(`${link.slug} gained ${link.delta} clicks`);
		}
	}
	if (clicked.length >= THRESHOLDS.domainClickedLinks) {
		reasons.push(`${clicked.length} links gained clicks together`);
	}
	return reasons;
}

function madeThisWeek(group, now) {
	return group.filter((link) => link.created_at > now - 7 * DAY_SECONDS).length;
}

function bansOn(group) {
	return [...new Set(group.map((link) => link.ban))].filter((ban) => ban !== null);
}

// Purges only what is already banned: a ban on one subdomain says nothing about
// its siblings. `ban` sweeps existing links too, so it is suggested only when
// the links outside those bans cross a threshold themselves.
function domainCommands(domain, group, now) {
	const unbanned = group.filter((link) => link.ban === null);
	return [
		...bansOn(group).map((ban) => ["purge:domain", ban]),
		...(activityReasons(unbanned, now).length > 0 ? [["ban", domain]] : [])
	]
		.filter(([, target]) => parseBannableDomain(target) !== null)
		.map(([command, target]) => `pnpm --filter uwu-land-api ${command} ${target}`);
}

// Groups by registrable domain, since spam runs rotate subdomains. Private
// suffixes count, so two github.io sites or two tunnels stay separate. A URL
// that cannot be parsed is never echoed.
function destination(url) {
	if (!URL.canParse(url)) return { hostname: MALFORMED, domain: MALFORMED, isIp: false };
	const hostname = canonicalHostname(new URL(url).hostname) || MALFORMED;
	const { domain, isIp } = parse(hostname, { allowPrivateDomains: true });
	return { hostname, domain: domain ?? hostname, isIp: isIp === true };
}

/** The widest banned hostname covering this one, or null. */
function matchingBan(hostname, banned) {
	const labels = hostname.split(".");
	return labels.map((_label, index) => labels.slice(index).join(".")).findLast((name) => banned.has(name)) ?? null;
}

// The report shows URL shapes instead of URLs: a campaign's links often carry
// each target's phone number or a tracking token.
function commonShapes(group) {
	const counts = new Map();
	for (const link of group) {
		const shape = urlShape(link.url);
		counts.set(shape, (counts.get(shape) ?? 0) + 1);
	}
	return [...counts]
		.filter(([, count]) => count >= THRESHOLDS.domainNewLinks)
		.sort((a, b) => b[1] - a[1])
		.slice(0, 3)
		.map(([shape, count]) => ({ shape, count }));
}

/** `/go/79000000000?m=0a1b2c3d` becomes `/<word>/<11 digits>?<word>=<8 hex>`. */
export function urlShape(url) {
	if (!URL.canParse(url)) return MALFORMED;
	const { pathname, searchParams } = new URL(url);
	const query = [...searchParams].map(([key, value]) => `${tokenShape(key)}=${tokenShape(value)}`).join("&");
	return pathname.split("/").map(tokenShape).join("/") + (query === "" ? "" : `?${query}`);
}

function tokenShape(token) {
	if (token === "") return "";
	if (/^\d+$/.test(token)) return `<${token.length} digits>`;
	if (/^[0-9a-f]{8,}$/i.test(token)) return `<${token.length} hex>`;
	// Never printed, however plain: a short word can be somebody's name.
	return /^[a-z]+$/i.test(token) ? "<word>" : "<text>";
}

/**
 * The state to save once the report has been acted on. Links on flagged domains
 * are remembered as alerted, and banned or raw IP links as reported.
 */
export function nextState({ links, state, report, banned }) {
	const reasons = new Map(
		report.domains
			.filter((entry) => entry.reasons.length > 0)
			.map((entry) => [entry.domain, `${entry.domain}: ${entry.reasons[0]}`])
	);
	const placed = links.map((link) => ({ ...link, ...destination(link.url) }));
	const alerted = placed.flatMap(({ slug, domain }) => {
		const before = state !== null && Object.hasOwn(state.alerted, slug) ? state.alerted[slug] : undefined;
		const reason = before ?? reasons.get(domain);
		return reason === undefined ? [] : [[slug, reason]];
	});
	return {
		takenAt: report.takenAt,
		clicks: Object.fromEntries(placed.map((link) => [link.slug, link.clicks])),
		alerted: Object.fromEntries(alerted),
		banned: placed.filter((link) => matchingBan(link.hostname, banned) !== null).map((link) => link.slug),
		rawIp: placed.filter((link) => link.isIp).map((link) => link.slug)
	};
}

function readState(path) {
	let state;
	try {
		state = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if (error.code !== "ENOENT") console.error(`Ignoring unreadable state file ${path}: ${error.message}`);
		return null;
	}
	if (
		isRecord(state?.clicks) &&
		isRecord(state.alerted) &&
		[state.banned, state.rawIp].every((list) => list === undefined || Array.isArray(list))
	) {
		return state;
	}
	console.error(`Ignoring state file ${path}: not in the expected shape.`);
	return null;
}

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Via a temp file and rename, so a crash cannot leave half a file.
function writeJson(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}

// Links already on their way out need no alert.
function liveLinks() {
	const links = [];
	let after = "";
	for (;;) {
		const page = d1Rows(
			`SELECT slug, url, owner_id, deleted_owner_hash, source, clicks, created_at FROM links WHERE lifecycle_state != 'pending_delete' AND slug > '${after.replaceAll("'", "''")}' ORDER BY slug LIMIT ${PAGE_SIZE}`
		);
		links.push(...page);
		const last = page.at(-1)?.slug;
		if (page.length < PAGE_SIZE || typeof last !== "string") break;
		after = last;
	}
	return links.sort((a, b) => b.created_at - a.created_at);
}

function check(statePath) {
	const state = readState(statePath);
	const links = liveLinks();
	const banned = new Set(bannedKeyNames().map((name) => name.slice("banned:".length)));
	const report = analyse({ links, state, banned, now: Math.floor(Date.now() / 1000) });
	const checkId = randomBytes(4).toString("hex");
	// No URLs or account ids: an uncommitted check would otherwise keep them
	// after the link or account is deleted.
	writeJson(`${statePath}.pending`, {
		checkId,
		next: nextState({ links, state, report, banned }),
		domains: [...Map.groupBy(links, (link) => destination(link.url).domain)].map(([domain, group]) => [
			domain,
			group.map((link) => link.slug)
		])
	});
	console.log(JSON.stringify({ checkId, ...report }, null, 2));
}

// Saves what that check saw, not a fresh read, so clicks that landed after the
// alert still count as movement next time.
function commit(statePath, checkId, suspicious) {
	const pendingPath = `${statePath}.pending`;
	let pending;
	try {
		pending = JSON.parse(readFileSync(pendingPath, "utf8"));
	} catch {
		console.error("Nothing to commit. Run `pnpm campaign:check` first.");
		process.exit(1);
	}
	if (pending.checkId !== checkId) {
		console.error(`Check ${checkId} is not the latest one, so its alert may be out of date. Nothing was saved.`);
		process.exit(1);
	}
	const slugs = new Map(pending.domains);
	const unknown = suspicious.filter((domain) => !slugs.has(domain));
	if (unknown.length > 0) {
		console.error(`Not in the last report: ${unknown.join(", ")}. Nothing was saved.`);
		process.exit(1);
	}
	const named = suspicious.flatMap((domain) => slugs.get(domain).map((slug) => [slug, `${domain}: suspicious name`]));
	const alerted = Object.fromEntries([...named, ...Object.entries(pending.next.alerted)]);
	writeJson(statePath, { ...pending.next, alerted });
	rmSync(pendingPath);
	console.log(`Saved the check from ${pending.next.takenAt}.`);
}

function main() {
	const args = process.argv.slice(2);
	let statePath = DEFAULT_STATE_PATH;
	const stateFlag = args.indexOf("--state");
	if (stateFlag !== -1) statePath = args.splice(stateFlag, 2)[1] ?? "";
	const [action, checkId, ...domains] = args;
	const committing = action === "--commit" && checkId !== undefined;
	if (statePath === "" || (args.length > 0 && !committing) || args.slice(1).some((arg) => arg.startsWith("-"))) {
		console.error("Usage: campaign-check.mjs [--commit CHECK_ID [SUSPICIOUS_DOMAIN...]] [--state PATH]");
		process.exit(1);
	}
	if (committing) commit(statePath, checkId, domains);
	else check(statePath);
}

const invokedDirectly =
	process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "tldts";
import { captureWrangler, d1Rows, parseBannableDomain } from "./domain-sweep.mjs";

// Daily look for link-spam campaigns: compares every live link with the last
// committed check, applies the thresholds below and prints a JSON report.
// Read-only against production. Judging whether a domain name merely looks
// dodgy is left to whoever reads the report.
//
// A check only stages its state; `--commit` saves it. Commit after the alert
// has gone out, so a failed alert is raised again by the next check.

const DAY_SECONDS = 86_400;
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

	for (const row of links) {
		const { domain, hostname, isIp } = destination(row.url);
		const isNew = state === null ? row.created_at > now - DAY_SECONDS : !Object.hasOwn(state.clicks, row.slug);
		// Clamped: a counter that went backwards is not activity.
		const delta = state === null ? 0 : Math.max(0, row.clicks - (state.clicks[row.slug] ?? 0));
		const anon = row.source === "web-anon";
		const link = { ...row, hostname, isIp, isNew, delta, anon };
		groups.set(domain, [...(groups.get(domain) ?? []), link]);

		totals.clickDelta += delta;
		if (!isNew) continue;
		totals.newLinks += 1;
		if (anon) totals.newAnon += 1;
		const owner = row.owner_id ?? row.deleted_owner_hash;
		if (owner !== null) owners.set(owner, (owners.get(owner) ?? 0) + 1);
	}

	const domains = [...groups]
		.map(([domain, group]) => summariseDomain(domain, group, { state, banned, now }))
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

function summariseDomain(domain, group, { state, banned, now }) {
	const fresh = group.filter((link) => link.isNew);
	const clicked = group.filter((link) => link.delta > 0);
	const weekLinks = group.filter((link) => link.created_at > now - 7 * DAY_SECONDS).length;
	const isBanned = group.some((link) => isUnderBan(link.hostname, banned));
	const alerted = group.every((link) => Object.hasOwn(state?.alerted ?? {}, link.slug));

	const reasons = [];
	if (fresh.length >= THRESHOLDS.domainNewLinks) {
		reasons.push(`${fresh.length} new links`);
	} else if (fresh.length > 0 && weekLinks >= THRESHOLDS.domainWeekLinks) {
		reasons.push(`${weekLinks} links in 7 days`);
	}
	for (const link of clicked) {
		if (link.delta >= (link.anon ? THRESHOLDS.anonLinkClicks : THRESHOLDS.linkClicks)) {
			reasons.push(`${link.slug} gained ${link.delta} clicks`);
		}
	}
	if (clicked.length >= THRESHOLDS.domainClickedLinks) {
		reasons.push(`${clicked.length} links gained clicks together`);
	}
	// Bad whatever the activity, so only repeated once something moves.
	if (!alerted || clicked.length > 0) {
		if (isBanned) reasons.push("live links on a banned domain");
		if (group.some((link) => link.isIp)) reasons.push("raw IP address");
	}

	const created = fresh.map((link) => link.created_at);
	return {
		domain,
		reasons,
		banned: isBanned,
		alerted,
		links: group.length,
		weekLinks,
		newLinks: fresh.length,
		newAnon: fresh.filter((link) => link.anon).length,
		newBetween:
			fresh.length === 0
				? null
				: [created.reduce((a, b) => Math.min(a, b)), created.reduce((a, b) => Math.max(a, b))].map((seconds) =>
						new Date(seconds * 1000).toISOString()
					),
		clickDelta: clicked.reduce((total, link) => total + link.delta, 0),
		clicked: clicked.map(({ slug, source, delta, clicks }) => ({ slug, source, delta, clicks })),
		sampleSlugs: (fresh.length > 0 ? fresh : group).slice(0, 5).map((link) => link.slug),
		hostnames: [...new Set(group.map((link) => link.hostname))].slice(0, 5),
		shapes: commonShapes(group),
		commands: reasons.length > 0 ? domainCommands(domain, isBanned) : []
	};
}

// `ban` also sweeps existing links, so a purge is only useful once banned.
function domainCommands(domain, isBanned) {
	if (parseBannableDomain(domain) === null) return [];
	return [`pnpm --filter uwu-land-api ${isBanned ? "purge:domain" : "ban"} ${domain}`];
}

// Groups by registrable domain, since spam runs rotate subdomains. Private
// suffixes count, so two github.io sites or two tunnels stay separate.
function destination(url) {
	const { hostname, domain, isIp } = parse(url, { allowPrivateDomains: true });
	return { hostname: hostname ?? url, domain: domain ?? hostname ?? url, isIp: isIp === true };
}

function isUnderBan(hostname, banned) {
	const labels = hostname.split(".");
	return labels.some((_, index) => banned.has(labels.slice(index).join(".")));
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

/** `/79000000000?m=0a1b2c3d` becomes `/<11 digits>?m=<8 hex>`. */
export function urlShape(url) {
	if (!URL.canParse(url)) return "<malformed>";
	const { pathname, searchParams } = new URL(url);
	const query = [...searchParams].map(([key, value]) => `${tokenShape(key)}=${tokenShape(value)}`).join("&");
	return pathname.split("/").map(tokenShape).join("/") + (query === "" ? "" : `?${query}`);
}

function tokenShape(token) {
	if (token === "") return "";
	if (/^\d+$/.test(token)) return `<${token.length} digits>`;
	if (/^[0-9a-f]{8,}$/i.test(token)) return `<${token.length} hex>`;
	// Short plain words such as `go` or `login` identify a kit; anything else
	// could be personal.
	return /^[a-z-]{1,20}$/i.test(token) ? token : "<text>";
}

/**
 * The state to save once the report has been acted on. Links on flagged
 * domains, plus any on `extraDomains`, are remembered as alerted.
 */
export function nextState({ links, state, report, extraDomains = [] }) {
	const reasons = new Map(
		report.domains
			.filter((entry) => entry.reasons.length > 0)
			.map((entry) => [entry.domain, `${entry.domain}: ${entry.reasons[0]}`])
	);
	for (const domain of extraDomains) {
		if (!reasons.has(domain)) reasons.set(domain, `${domain}: suspicious name`);
	}
	const alerted = {};
	for (const { slug, url } of links) {
		const reason = state?.alerted[slug] ?? reasons.get(destination(url).domain);
		if (reason !== undefined) alerted[slug] = reason;
	}
	return {
		takenAt: report.takenAt,
		clicks: Object.fromEntries(links.map((link) => [link.slug, link.clicks])),
		alerted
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
	if (isRecord(state?.clicks) && isRecord(state.alerted)) return state;
	console.error(`Ignoring state file ${path}: not in the expected shape.`);
	return null;
}

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Via a temp file and rename, so a crash cannot leave half a file. Owner-only:
// the staged file holds destination URLs.
function writeJson(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}

function check(statePath) {
	const state = readState(statePath);
	// Links already on their way out need no alert.
	const links = d1Rows(
		"SELECT slug, url, owner_id, deleted_owner_hash, source, clicks, created_at FROM links WHERE lifecycle_state != 'pending_delete' ORDER BY created_at DESC"
	);
	const keys = JSON.parse(
		captureWrangler(["kv", "key", "list", "--binding", "UWU", "--prefix", "banned:", "--remote"])
	);
	const banned = new Set(keys.map((key) => key.name.slice("banned:".length)));
	const report = analyse({ links, state, banned, now: Math.floor(Date.now() / 1000) });
	writeJson(`${statePath}.pending`, { links, state, report });
	console.log(JSON.stringify(report, null, 2));
}

// Saves what the last check saw, not a fresh read, so clicks that landed after
// the alert still count as movement next time.
function commit(statePath, extraDomains) {
	const pendingPath = `${statePath}.pending`;
	let pending;
	try {
		pending = JSON.parse(readFileSync(pendingPath, "utf8"));
	} catch {
		console.error("Nothing to commit. Run `pnpm campaign:check` first.");
		process.exit(1);
	}
	const known = new Set(pending.report.domains.map((entry) => entry.domain));
	const unknown = extraDomains.filter((domain) => !known.has(domain));
	if (unknown.length > 0) {
		console.error(`Not in the last report: ${unknown.join(", ")}. Nothing was saved.`);
		process.exit(1);
	}
	writeJson(statePath, nextState({ ...pending, extraDomains }));
	rmSync(pendingPath);
	console.log(`Saved the check from ${pending.report.takenAt}.`);
}

function main() {
	const args = process.argv.slice(2);
	let statePath = DEFAULT_STATE_PATH;
	const stateFlag = args.indexOf("--state");
	if (stateFlag !== -1) statePath = args.splice(stateFlag, 2)[1] ?? "";
	const committing = args[0] === "--commit";
	const domains = committing ? args.slice(1) : args;
	if (statePath === "" || domains.some((arg) => arg.startsWith("-")) || (!committing && domains.length > 0)) {
		console.error("Usage: campaign-check.mjs [--commit [SUSPICIOUS_DOMAIN...]] [--state PATH]");
		process.exit(1);
	}
	if (committing) commit(statePath, domains);
	else check(statePath);
}

const invokedDirectly =
	process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();

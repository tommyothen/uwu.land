import { getDomain } from "tldts";
import { d1Rows, runWrangler } from "./wrangler.mjs";

// Rows read per D1 query. URLs are capped at 2048 characters on input, so even
// a page of worst-case percent-encoded URLs stays well inside
// wrangler.mjs's MAX_BUFFER.
const PAGE_SIZE = 200;
// Keeps each UPDATE well under D1's 100 KB statement limit.
const MAX_STATEMENT_LENGTH = 90_000;
// Hostnames per sweep query; at most a few KB of instr() clauses.
const DOMAINS_PER_QUERY = 50;
// Unary + keeps SQLite from choosing the lifecycle index and scanning every
// live row per page. Use the slug key for ordered reads and guarded updates.
// Both states are text literals, so dropping column affinity is harmless.
const LIVE_LINK = "+lifecycle_state IN ('active', 'pending_publish')";

/**
 * Turns an operator's DOMAIN argument into the hostname the worker sees, so a
 * unicode domain becomes punycode. Returns null for anything that is not a
 * plain multi-label hostname.
 */
export function parseHostname(value) {
	// URL parsing would quietly reduce `evil.example/path` or `user@evil.example`
	// to a hostname; an argument like that is more likely a mistake than intent.
	if (/[/?#@:\\\s]/.test(value) || !URL.canParse(`https://${value}`)) return null;
	const hostname = new URL(`https://${value}`).hostname;
	return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hostname) ? hostname : null;
}

/**
 * parseHostname, but also null for a registry or hosting suffix (`co.ke`,
 * `github.io`) whose subdomains belong to unrelated owners: a sweep on one
 * would take down every link under it. Matches isPublicSuffix in
 * src/ban-feeds.ts.
 */
export function parseBannableDomain(value) {
	const hostname = parseHostname(value);
	if (hostname === null) return null;
	return getDomain(hostname, { allowPrivateDomains: true }) === null ? null : hostname;
}

/**
 * Yields live links whose host is one of `domains` or a subdomain of one, a
 * page at a time. Pages are read lazily, so a caller that marks each page
 * before asking for the next keeps every Wrangler response bounded. Keyset
 * pagination on slug rather than OFFSET, because marked rows leave the result
 * set. Domains go in groups of DOMAINS_PER_QUERY, so seeding a whole feed costs
 * a handful of queries rather than one per domain.
 */
export function* linkPagesOnDomains(domains) {
	for (let index = 0; index < domains.length; index += DOMAINS_PER_QUERY) {
		const group = domains.slice(index, index + DOMAINS_PER_QUERY);
		// instr() only narrows the scan; the parsed hostname decides. Not LIKE:
		// D1 refuses LIKE patterns over 50 bytes, and feed hosts run longer.
		const matches = group.map((domain) => `instr(lower(url), '${sqlLiteral(domain)}') > 0`).join(" OR ");
		let after = "";
		for (;;) {
			const page = d1Rows(
				`SELECT slug, url FROM links WHERE ${LIVE_LINK} AND (${matches}) AND slug > '${sqlLiteral(after)}' ORDER BY slug LIMIT ${PAGE_SIZE}`
			);
			yield page.filter(
				(row) => typeof row.slug === "string" && group.some((domain) => urlIsUnderDomain(row.url, domain))
			);
			const last = page.at(-1)?.slug;
			if (page.length < PAGE_SIZE || typeof last !== "string") break;
			after = last;
		}
	}
}

/**
 * Hands links to the worker's reconciler, which removes their KV entries
 * (including the `urlmap:` dedup key) and then the row, on its next cron pass.
 * Each row matches on the URL that was read as well as the slug, so a slug
 * freed and reused since the read is left alone.
 */
export function markForDeletion(rows) {
	let clauses = [];
	let length = 0;
	const flush = () => {
		if (clauses.length === 0) return;
		runWrangler([
			"d1", "execute", "uwu-land", "--remote", "--command",
			`UPDATE links SET lifecycle_state = 'pending_delete' WHERE ${LIVE_LINK} AND (${clauses.join(" OR ")})`
		]);
		clauses = [];
		length = 0;
	};
	for (const row of rows) {
		const clause = `(slug = '${sqlLiteral(row.slug)}' AND url = '${sqlLiteral(row.url)}')`;
		if (length + clause.length > MAX_STATEMENT_LENGTH) flush();
		clauses.push(clause);
		length += clause.length + 4;
	}
	flush();
}

function urlIsUnderDomain(url, domain) {
	if (typeof url !== "string" || !URL.canParse(url)) return false;
	const hostname = new URL(url).hostname;
	return hostname === domain || hostname.endsWith(`.${domain}`);
}

function sqlLiteral(value) {
	return value.replaceAll("'", "''");
}

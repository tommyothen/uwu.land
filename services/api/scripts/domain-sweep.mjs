import { getDomain } from "tldts";
import { canonicalHostname } from "../src/normalize.ts";
import { d1Changes, d1Rows } from "./wrangler.mjs";

// Rows read per D1 query. URLs are capped at 2048 characters on input, so even
// a page of worst-case percent-encoded URLs stays well inside
// wrangler.mjs's MAX_BUFFER.
const PAGE_SIZE = 200;
// Keeps each UPDATE well under D1's 100 KB statement limit.
const MAX_STATEMENT_LENGTH = 90_000;
// Hostnames per sweep query; at most a few KB of instr() clauses.
const DOMAINS_PER_QUERY = 50;

/**
 * Turns an operator's DOMAIN argument into the hostname the worker sees, so a
 * unicode domain becomes punycode. Returns null for anything that is not a
 * plain multi-label hostname.
 */
export function parseHostname(value) {
	// URL parsing would quietly reduce `evil.example/path` or `user@evil.example`
	// to a hostname; an argument like that is more likely a mistake than intent.
	if (/[/?#@:\\\s]/.test(value) || !URL.canParse(`https://${value}`)) return null;
	const hostname = canonicalHostname(new URL(`https://${value}`).hostname);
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

// Use slug keysets because each update removes rows from the next page.
export function* linkPagesOnDomains(domains) {
	for (let index = 0; index < domains.length; index += DOMAINS_PER_QUERY) {
		const group = domains.slice(index, index + DOMAINS_PER_QUERY);
		// instr() only narrows the scan; the parsed hostname decides. Not LIKE:
		// D1 refuses LIKE patterns over 50 bytes, and feed hosts run longer.
		const matches = group.map((domain) => `instr(lower(url), '${sqlLiteral(domain)}') > 0`).join(" OR ");
		let after = "";
		for (;;) {
			const page = d1Rows(
				`SELECT slug, url FROM links WHERE lifecycle_state IN ('active', 'pending_publish') AND (${matches}) AND slug > '${sqlLiteral(after)}' ORDER BY slug LIMIT ${PAGE_SIZE}`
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

// Recheck both slug and URL in case a slug was reused after the read.
export function markDomainLinksForDeletion(domains) {
	let marked = 0;
	for (const rows of linkPagesOnDomains(domains)) {
		marked += markForDeletion(rows);
	}
	return marked;
}

function markForDeletion(rows) {
	let marked = 0;
	let clauses = [];
	let length = 0;
	const flush = () => {
		if (clauses.length === 0) return;
		marked += d1Changes(
			`UPDATE links SET lifecycle_state = 'pending_delete' WHERE lifecycle_state IN ('active', 'pending_publish') AND (${clauses.join(" OR ")})`
		);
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
	return marked;
}

function urlIsUnderDomain(url, domain) {
	if (typeof url !== "string" || !URL.canParse(url)) return false;
	const hostname = canonicalHostname(new URL(url).hostname);
	return hostname === domain || hostname.endsWith(`.${domain}`);
}

function sqlLiteral(value) {
	return value.replaceAll("'", "''");
}

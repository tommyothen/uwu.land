import { d1Rows } from "./wrangler.mjs";

const { days, by } = parseArgs(process.argv.slice(2));

// Seek to each stored state, including unfamiliar ones. CROSS JOIN keeps
// states first so SQLite can seek by state and date in links_lifecycle_idx
// even before ANALYZE.
const recentLinks = `WITH RECURSIVE states(state) AS (
	SELECT MIN(lifecycle_state) FROM links
	UNION ALL
	SELECT (SELECT MIN(lifecycle_state) FROM links WHERE lifecycle_state > states.state)
	FROM states WHERE state IS NOT NULL
), recent_links AS (
	SELECT l.* FROM states CROSS JOIN links l
	WHERE l.lifecycle_state = states.state
		AND l.created_at >= unixepoch('now') - ${days} * 86400
)`;

if (by === "owner") {
	topOwners();
} else {
	topDomains();
}

// Default view: links created in the window, grouped by destination hostname.
function topDomains() {
	// Long paths can exceed Wrangler's capture buffer. Look for the first
	// slash after "https://" (or "http://" plus one host character). Only
	// shorten simple ASCII domains, leaving unusual authorities and malformed
	// URLs intact for new URL and the diagnostic below.
	const sql = `${recentLinks}, candidates AS (
			SELECT url, source, created_at,
				substr(url, 1, 8 + instr(substr(url, 9, 255), '/')) AS prefix
			FROM recent_links
		)
		SELECT CASE
			WHEN length(url) <= 256 THEN url
			WHEN (prefix GLOB 'https://[a-z0-9]*.*/' OR prefix GLOB 'http://[a-z0-9]*.*/')
				AND substr(prefix, 7) NOT GLOB '*[^a-z0-9./]*'
				AND prefix NOT GLOB '*.[^a-z]*'
			THEN prefix ELSE url
		END AS url, source, created_at AS createdAt
		FROM candidates`;
	const rows = d1Rows(sql);
	const totals = new Map();

	for (const row of rows) {
		if (typeof row.url !== "string") continue;
		try {
			const hostname = new URL(row.url).hostname.toLowerCase();
			const current = totals.get(hostname) ?? {
				hostname,
				totalLinks: 0,
				anonLinks: 0,
				newestCreatedAt: null
			};
			current.totalLinks += 1;
			if (row.source === "web-anon") current.anonLinks += 1;
			const createdAt = new Date(Number(row.createdAt) * 1000);
			if (!Number.isNaN(createdAt.getTime())) {
				const iso = createdAt.toISOString();
				if (current.newestCreatedAt === null || iso > current.newestCreatedAt) {
					current.newestCreatedAt = iso;
				}
			}
			totals.set(hostname, current);
		} catch {
			console.error(`Skipping malformed stored URL: ${row.url}`);
		}
	}

	console.table(
		[...totals.values()].sort(
			(a, b) => b.totalLinks - a.totalLinks || a.hostname.localeCompare(b.hostname)
		)
	);
}

// `--by owner`: links created in the window, grouped by account. A live
// account shows its Clerk user id; a deleted one shows its deleted_owner_hash.
// Either value can be passed straight to `pnpm purge:owner`. Anonymous links
// have neither and are left to the default view.
function topOwners() {
	const rows = d1Rows(
		`${recentLinks}
		SELECT coalesce(l.owner_id, l.deleted_owner_hash) AS owner,
			CASE WHEN l.owner_id IS NULL THEN 'deleted' WHEN u.suspended_at IS NOT NULL THEN 'suspended' ELSE 'active' END AS account,
			COUNT(*) AS totalLinks,
			MAX(l.created_at) AS newestCreatedAt
		FROM recent_links l LEFT JOIN users u ON u.id = l.owner_id
		WHERE l.owner_id IS NOT NULL OR l.deleted_owner_hash IS NOT NULL
		GROUP BY l.owner_id, l.deleted_owner_hash
		ORDER BY totalLinks DESC, owner`
	);
	console.table(
		rows.map((row) => ({
			...row,
			newestCreatedAt: new Date(Number(row.newestCreatedAt) * 1000).toISOString()
		}))
	);
}

function parseArgs(args) {
	const options = { days: 7, by: "domain" };
	for (let index = 0; index < args.length; index += 2) {
		const [flag, value] = [args[index], args[index + 1]];
		if (flag === "--days" && /^\d+$/.test(value ?? "") && Number(value) > 0) {
			options.days = Number(value);
		} else if (flag === "--by" && (value === "domain" || value === "owner")) {
			options.by = value;
		} else {
			console.error(
				"Usage: abuse-top.mjs [--days N] [--by domain|owner] (N must be a positive integer)"
			);
			process.exit(1);
		}
	}
	return options;
}

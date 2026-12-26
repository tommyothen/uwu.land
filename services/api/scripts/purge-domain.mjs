import { linkPagesOnDomains, markDomainLinksForDeletion, parseBannableDomain } from "./domain-sweep.mjs";

const args = process.argv.slice(2);
const confirmed = args.includes("--yes");
const domains = args.filter((arg) => arg !== "--yes");
if (domains.length !== 1) {
	console.error("Usage: purge-domain.mjs DOMAIN [--yes]");
	process.exit(1);
}

const domain = parseBannableDomain(domains[0]);
if (domain === null) {
	console.error("Usage: purge-domain.mjs DOMAIN [--yes] (DOMAIN must be a hostname, not a bare public suffix)");
	process.exit(1);
}

if (confirmed) {
	const marked = markDomainLinksForDeletion([domain]);
	console.log(`Marked ${marked} link(s) for deletion. The reconciler cron removes up to 100 every five minutes.`);
} else {
	let found = 0;
	for (const rows of linkPagesOnDomains([domain])) {
		for (const row of rows) console.log(`Would delete ${row.slug} (${row.url})`);
		found += rows.length;
	}
	if (found === 0) console.log(`No links found for ${domain}.`);
}

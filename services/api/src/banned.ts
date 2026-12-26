// Path signatures of redirect campaigns that rotate throwaway domains faster
// than hostname bans can follow. `new URL` leaves percent-encoding alone, so
// the pathname is decoded before dot segments are resolved, then matched
// case-insensitively with empty segments ignored. That errs towards blocking
// any spelling some origin server might treat as the same path.
const BANNED_PATHS = new Set([
	// TDS spam seen October 2026: https://<random>.<random7>.com/wqamhcsom?r=..&t=..
	"/wqamhcsom"
]);

export function isBannedPath(pathname: string): boolean {
	let decoded = pathname;
	for (let iteration = 0; iteration < 3; iteration++) {
		try {
			const next = decodeURIComponent(decoded);
			if (next === decoded) break;
			decoded = next;
		} catch {
			break;
		}
	}
	const segments: string[] = [];
	for (const segment of decoded.toLowerCase().split("/")) {
		if (segment === "..") segments.pop();
		else if (segment !== "" && segment !== ".") segments.push(segment);
	}
	return BANNED_PATHS.has(`/${segments.join("/")}`);
}

export const BAN_WALK_LABELS = 5;

export async function isBannedHostname(
	kv: KVNamespace,
	hostname: string
): Promise<boolean> {
	const host = hostname.toLowerCase();
	const labels = host.split(".");
	if (labels.length < 2) return false;
	if (labels.length === 2) return (await kv.get(`banned:${host}`)) !== null;

	// Starts at most BAN_WALK_LABELS from the end so the KV reads per create stay
	// bounded however deep a hostname goes; a ban on a longer suffix never
	// matches. Stops before the final label on purpose: a `banned:com` key (one
	// typo during incident response is enough) would otherwise block every .com
	// destination and take link creation down service-wide.
	const first = Math.max(0, labels.length - BAN_WALK_LABELS);
	const keys: string[] = [];
	for (let index = first; index < labels.length - 1; index++) {
		keys.push(`banned:${labels.slice(index).join(".")}`);
	}

	// One round trip, at the cost of reading every suffix even on an early hit.
	const bans = await kv.get(keys);
	return [...bans.values()].some((value) => value !== null);
}

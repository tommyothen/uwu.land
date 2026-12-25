import { spawnSync } from "node:child_process";

// Every maintenance script reaches production through these helpers.

// Node stops a captured child at 1 MiB of output by default, which a wide D1
// read or a full ban list passes easily.
const MAX_BUFFER = 64 * 1024 * 1024;

/** Runs Wrangler with its output shown to the operator, exiting if it fails. */
export function runWrangler(args) {
	spawnWrangler(args, { stdio: "inherit" });
}

/** Runs Wrangler and returns its stdout, exiting with its error if it fails. */
export function captureWrangler(args) {
	return spawnWrangler(args, { encoding: "utf8", maxBuffer: MAX_BUFFER }).stdout;
}

/** Runs one D1 statement against production and returns its rows. */
export function d1Rows(sql) {
	const [entry] = d1Execute(sql);
	// Never read a malformed response as "no rows": dsar.mjs would export it as
	// holding no data, and a sweep would report a clean domain.
	if (!Array.isArray(entry?.results)) throw new Error("Wrangler returned no D1 result set");
	return entry.results;
}

/** Runs one D1 write against production and returns how many rows it changed. */
export function d1Changes(sql) {
	return d1Execute(sql).reduce((total, entry) => total + Number(entry?.meta?.changes ?? 0), 0);
}

/** Lists the names of every `banned:` key in production KV. */
export function bannedKeyNames() {
	const output = captureWrangler([
		"kv", "key", "list", "--binding", "UWU", "--prefix", "banned:", "--remote"
	]);
	return parseArray(output, "KV key list").flatMap((entry) =>
		typeof entry?.name === "string" ? [entry.name] : []
	);
}

function d1Execute(sql) {
	const output = captureWrangler([
		"d1", "execute", "uwu-land", "--remote", "--json", "--command", sql
	]);
	return parseArray(output, "D1");
}

function parseArray(output, source) {
	try {
		const payload = JSON.parse(output);
		if (!Array.isArray(payload)) throw new Error("expected an array");
		return payload;
	} catch (error) {
		throw new Error(`Wrangler returned invalid ${source} JSON: ${error.message}`);
	}
}

function spawnWrangler(args, options) {
	const result = spawnSync("pnpm", ["exec", "wrangler", ...args], {
		...options,
		shell: process.platform === "win32"
	});
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0) {
		// With --json, Wrangler reports API errors on stdout. Both are null when
		// the output was inherited, as the operator has already seen it.
		process.stderr.write(result.stderr || result.stdout || "");
		process.exit(result.status ?? 1);
	}
	return result;
}

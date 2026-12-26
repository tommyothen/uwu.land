import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// Every maintenance script reaches production through these helpers.

// Node stops a captured child at 1 MiB of output by default, which a wide D1
// read or a full ban list passes easily.
const MAX_BUFFER = 64 * 1024 * 1024;

// The tests point this at a stub so they never reach production.
const WRANGLER_ENTRY = process.env.UWU_WRANGLER_ENTRY ?? resolveWranglerEntry();

/** Runs Wrangler with its output shown to the operator, throwing if it fails. */
export function runWrangler(args) {
	spawnWrangler(args, { stdio: "inherit" });
}

/** Runs Wrangler and returns its stdout, throwing on failure. */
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
	const changes = d1Execute(sql).map((entry) => entry?.meta?.changes);
	// Never read a missing count as zero: the write may well have gone through.
	if (changes.length === 0 || !changes.every(Number.isInteger)) {
		throw new Error("Wrangler returned no D1 change count, so the write may or may not have applied");
	}
	return changes.reduce((total, count) => total + count, 0);
}

/** Lists the names of every `banned:` key in production KV. */
export function bannedKeyNames() {
	const output = captureWrangler([
		"kv", "key", "list", "--binding", "UWU", "--prefix", "banned:", "--remote"
	]);
	return parseArray(output, "KV key list").map((entry) => {
		if (typeof entry?.name !== "string" || !entry.name.startsWith("banned:") || entry.name === "banned:") {
			throw new Error("Wrangler returned an invalid banned key name");
		}
		return entry.name;
	});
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

/** Finds the script behind the `wrangler` command in the installed package. */
function resolveWranglerEntry() {
	const require = createRequire(import.meta.url);
	const manifest = require.resolve("wrangler/package.json");
	return join(dirname(manifest), require(manifest).bin.wrangler);
}

// Runs Wrangler's script with Node directly. Going through `pnpm` would need a
// shell on Windows, and the SQL in `args` can hold URLs that strangers chose.
function spawnWrangler(args, options) {
	const result = spawnSync(process.execPath, [WRANGLER_ENTRY, ...args], { ...options, shell: false });
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0) {
		// With --json, Wrangler reports API errors on stdout. Both are null when
		// the output was inherited, as the operator has already seen it.
		if (result.stderr) process.stderr.write(result.stderr);
		if (result.stdout) process.stderr.write(result.stdout);
		// Unwind the caller's finally block so temporary bulk files are removed.
		throw new Error(`Wrangler failed (${result.signal ?? result.status})`);
	}
	return result;
}

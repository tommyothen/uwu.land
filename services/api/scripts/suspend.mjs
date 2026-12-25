import { d1Changes } from "./wrangler.mjs";

// Suspends or unsuspends one account by Clerk user id. A suspended account can
// still sign in, list and delete its links, but every create is refused (see
// createLink in src/links.ts). Its existing links stay up; use
// `pnpm purge:owner <userId>` to take them down. Always runs against
// production (--remote).

const [action, userId, ...rest] = process.argv.slice(2);

// wrangler's CLI has no bound parameters, so the id must match a strict shape
// before it is interpolated into SQL.
if (
	(action !== "suspend" && action !== "unsuspend") ||
	rest.length !== 0 ||
	typeof userId !== "string" ||
	!/^user_[A-Za-z0-9]+$/.test(userId)
) {
	console.error("Usage: suspend.mjs <suspend | unsuspend> USER_ID (a Clerk id, user_...)");
	process.exit(1);
}

// coalesce keeps the original suspension time if the account is suspended twice.
const sql =
	action === "suspend"
		? `UPDATE users SET suspended_at = coalesce(suspended_at, unixepoch()) WHERE id = '${userId}'`
		: `UPDATE users SET suspended_at = NULL WHERE id = '${userId}'`;
const changes = d1Changes(sql);

if (changes === 0) {
	console.error(`No user found with id ${userId}.`);
	process.exit(1);
}
console.log(`${action === "suspend" ? "Suspended" : "Unsuspended"} ${userId}.`);

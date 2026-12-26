import { links as linksTable } from "@uwu/db/schema";
import { drizzle } from "drizzle-orm/d1";

/** D1 nests the constraint failure under Drizzle's own query error. */
function isUniqueViolation(error: unknown): boolean {
	for (
		let current: unknown = error;
		current instanceof Error;
		current = current.cause
	) {
		if (current.message.includes("UNIQUE constraint failed")) {
			return true;
		}
	}
	return false;
}

/**
 * Reports whether both the slug and any destination hash were free. The insert is
 * the check: the primary key rejects a slug any row holds, and the
 * links_reject_tombstoned_slug trigger (migration 0010) rejects a deleted one
 * with the same unique violation. Anything else (a D1 outage, say) is ours and
 * must not read as a taken slug, so it throws.
 */
export async function insertLink(db: D1Database, link: typeof linksTable.$inferInsert): Promise<boolean> {
	try {
		await drizzle(db).insert(linksTable).values(link).run();
		return true;
	} catch (error) {
		if (!isUniqueViolation(error)) {
			throw error;
		}
		return false;
	}
}

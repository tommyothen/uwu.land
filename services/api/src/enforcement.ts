import { DurableObject } from "cloudflare:workers";

import { insertLink } from "./insert-link";
import { reconcileLinkState } from "./link-reconciliation";
import type { FixedWindowUsage, RateLimitResult } from "./rate-limit";

export interface AbusePolicy {
	threshold: number;
	windowSeconds: number;
	blockSeconds: number;
}

export class Enforcement extends DurableObject<Cloudflare.Env> {
	// A cold instance must check storage. Only this object creates or deletes its tables.
	private schemaReady: boolean | undefined;
	#linkQueue: Promise<void> = Promise.resolve();

	/** Dedicated link:<slug> objects serialise KV work while D1 retains retry state. */
	async reconcileLink(slug: string): Promise<void> {
		const operation = this.#linkQueue.then(() => reconcileLinkState(this.env, slug));
		// One failed operation must not prevent the next request or cron retry.
		this.#linkQueue = operation.catch(() => {});
		await operation;
	}

	#domainQueue: Promise<unknown> = Promise.resolve();

	/** Serialise reservations on anon-domain:<domain> so contenders see the winning D1 row. */
	async reserveAnonymousLink(
		link: { slug: string; url: string; urlHash: string },
		maxRequests: number,
		windowSeconds: number
	) {
		const operation = this.#domainQueue.then(async () => {
			const now = Date.now();
			const limit = await this.limitFixedWindow(maxRequests, windowSeconds, now);
			if (!limit.allowed) return limit;

			const inserted = await insertLink(this.env.DB, {
				...link,
				source: "web-anon",
				lifecycleState: "pending_publish"
			});
			if (inserted) return "inserted" as const;

			// A duplicate URL or slug collision did not create a link. The alarm
			// may have cleared the expired window while the insert was running.
			if (this.hasSchema()) {
				this.ctx.storage.sql.exec("UPDATE fixed_window SET count = count - 1 WHERE id = 1");
			}
			return "conflict" as const;
		});
		this.#domainQueue = operation.catch(() => {});
		return operation;
	}

	// The alarm target already written to durable storage, so a fixed window's
	// worth of requests does not rewrite the same alarm on every check. Purely
	// in-memory: after a DO restart it is null and the first check reschedules.
	// That is correct and deliberate. Durable storage still holds the right
	// target, so rewriting it costs one extra write per restart.
	#scheduledAlarm: number | null = null;

	// The schema is created lazily on write paths only. Read-only touches
	// (isBlocked on every anonymous create, link:<slug> reconciliation) would
	// otherwise leave a permanent empty database behind with no cleanup alarm.
	private ensureSchema(): void {
		if (this.schemaReady) {
			return;
		}
		this.ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS fixed_window (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				count INTEGER NOT NULL,
				reset_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS abuse (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				count INTEGER NOT NULL,
				reset_at INTEGER NOT NULL,
				blocked_until INTEGER
			);
		`);
		this.schemaReady = true;
	}

	/** Whether a write has created the tables yet. Reads treat absent as empty. */
	private hasSchema(): boolean {
		if (this.schemaReady === undefined) {
			this.schemaReady =
				this.ctx.storage.sql
					.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'abuse'")
					.toArray().length > 0;
		}
		return this.schemaReady;
	}

	async limitFixedWindow(
		maxRequests: number,
		windowSeconds: number,
		now = Date.now()
	): Promise<RateLimitResult> {
		this.ensureSchema();
		const current = this.fixedWindow(now);
		if (current !== null && current.count >= maxRequests) {
			return {
				allowed: false,
				retryAfterSeconds: Math.max(
					1,
					Math.ceil((current.resetAt - now) / 1000)
				)
			};
		}

		const next =
			current === null
				? { count: 1, resetAt: now + windowSeconds * 1000 }
				: { count: current.count + 1, resetAt: current.resetAt };
		this.ctx.storage.sql.exec(
			`INSERT INTO fixed_window (id, count, reset_at) VALUES (1, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET count = excluded.count, reset_at = excluded.reset_at`,
			next.count,
			next.resetAt
		);
		// Incrementing a live window leaves its expiry unchanged.
		if (current === null || current.resetAt !== this.#scheduledAlarm) {
			await this.scheduleCleanup(now);
		}
		return { allowed: true };
	}

	async fixedWindowUsage(now = Date.now()): Promise<FixedWindowUsage | null> {
		return this.hasSchema() ? this.fixedWindow(now) : null;
	}

	async recordBannedAttempt(
		policy: AbusePolicy,
		now = Date.now()
	): Promise<void> {
		this.ensureSchema();
		const row = this.ctx.storage.sql
			.exec<{ count: number; reset_at: number; blocked_until: number | null }>(
				"SELECT count, reset_at, blocked_until FROM abuse WHERE id = 1"
			)
			.toArray()[0];
		const count = row === undefined || row.reset_at <= now ? 1 : row.count + 1;
		const resetAt =
			row === undefined || row.reset_at <= now
				? now + policy.windowSeconds * 1000
				: row.reset_at;
		const blockedUntil =
			count >= policy.threshold
				? now + policy.blockSeconds * 1000
				: row?.blocked_until ?? null;

		this.ctx.storage.sql.exec(
			`INSERT INTO abuse (id, count, reset_at, blocked_until) VALUES (1, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET
				count = excluded.count,
				reset_at = excluded.reset_at,
				blocked_until = excluded.blocked_until`,
			count,
			resetAt,
			blockedUntil
		);
		await this.scheduleCleanup(now);
	}

	async isBlocked(now = Date.now()): Promise<boolean> {
		if (!this.hasSchema()) {
			return false;
		}
		const row = this.ctx.storage.sql
			.exec<{ blocked_until: number | null }>(
				"SELECT blocked_until FROM abuse WHERE id = 1"
			)
			.toArray()[0];
		return row?.blocked_until !== null && row?.blocked_until !== undefined
			? row.blocked_until > now
			: false;
	}

	async clearStoredState(): Promise<void> {
		await this.ctx.storage.deleteAll();
		this.schemaReady = false;
		this.#scheduledAlarm = null;
	}

	async alarm(): Promise<void> {
		// The alarm that just fired is gone from storage, so the cache must not
		// suppress rescheduling a still-active expiry at the same target.
		this.#scheduledAlarm = null;
		await this.scheduleCleanup(Date.now());
	}

	private fixedWindow(now: number): FixedWindowUsage | null {
		const row = this.ctx.storage.sql
			.exec<{ count: number; reset_at: number }>(
				"SELECT count, reset_at FROM fixed_window WHERE id = 1"
			)
			.toArray()[0];
		return row === undefined || row.reset_at <= now
			? null
			: { count: row.count, resetAt: row.reset_at };
	}

	private latestActiveExpiry(now: number): number | null {
		const fixedWindow = this.ctx.storage.sql
			.exec<{ reset_at: number }>(
				"SELECT reset_at FROM fixed_window WHERE id = 1"
			)
			.toArray()[0];
		const abuse = this.ctx.storage.sql
			.exec<{ reset_at: number; blocked_until: number | null }>(
				"SELECT reset_at, blocked_until FROM abuse WHERE id = 1"
			)
			.toArray()[0];
		const expiries = [
			fixedWindow?.reset_at,
			abuse?.reset_at,
			abuse?.blocked_until ?? undefined
		].filter((expiry): expiry is number => expiry !== undefined && expiry > now);
		return expiries.length === 0 ? null : Math.max(...expiries);
	}

	private async scheduleCleanup(now: number): Promise<void> {
		const expiry = this.hasSchema() ? this.latestActiveExpiry(now) : null;
		if (expiry === null) {
			await this.ctx.storage.deleteAll();
			this.schemaReady = false;
			this.#scheduledAlarm = null;
			return;
		}
		if (expiry === this.#scheduledAlarm) {
			return;
		}
		// Alarms fire on the wall clock, so only schedule one when the expiry is
		// genuinely in the wall-clock future. Callers pass Date.now() in
		// production (always future), but tests may pass a logical `now`; without
		// this guard that would schedule an immediately-overdue alarm whose
		// handler runs against the real clock and wipes still-active state.
		if (expiry > Date.now()) {
			await this.ctx.storage.setAlarm(expiry);
			this.#scheduledAlarm = expiry;
		}
	}
}

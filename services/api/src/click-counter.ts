import { DurableObject } from "cloudflare:workers";

/** How long hits buffer in a counter before they are flushed to `links.clicks`. */
export const CLICK_FLUSH_DELAY_MS = 5 * 60 * 1000;
const CLICK_FLUSH_RETRY_MS = 60 * 1000;

async function seedClicks(env: Cloudflare.Env, slug: string): Promise<number | null> {
	const row = await env.DB.prepare("SELECT clicks FROM links WHERE slug = ?")
		.bind(slug)
		.first<{ clicks: number }>();
	return row?.clicks ?? null;
}

/**
 * One object per slug (`getByName(slug)`). It only exists while a link is
 * being clicked: each hit is one synchronous storage write, and an alarm
 * flushes the absolute total to `links.clicks` then deletes all state. D1 is
 * therefore the durable total and this object is a short-lived buffer of
 * `hits` on top of it, so storage never grows for dead links.
 *
 * Input gates do not hold across the D1 read in `seedClicks`, so
 * anything that seeds runs inside blockConcurrencyWhile. Without it a reset,
 * hit or second read could land between the seed and its use, mixing totals
 * from before and after a flush. Hits queue for those few milliseconds rather
 * than being dropped.
 *
 * Storage keys: `slug`, `hits` (clicks recorded since state was created) and
 * `base` (the seeded total, kept from a flush's first attempt so a retry after
 * a write that landed but reported failure cannot count `hits` twice).
 */
export class ClickCounter extends DurableObject<Cloudflare.Env> {
	// Avoids a getAlarm() round trip on every hit once a flush is scheduled.
	#flushScheduled = false;

	async increment(slug: string): Promise<void> {
		const kv = this.ctx.storage.kv;
		if (kv.get<string>("slug") === undefined) kv.put("slug", slug);
		kv.put("hits", (kv.get<number>("hits") ?? 0) + 1);
		if (this.#flushScheduled) return;
		if ((await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(Date.now() + CLICK_FLUSH_DELAY_MS);
		}
		this.#flushScheduled = true;
	}

	/** The exact total, including hits not yet flushed to D1. Never writes. */
	async clicks(slug: string): Promise<number | null> {
		return this.ctx.blockConcurrencyWhile(async () => {
			const base = this.ctx.storage.kv.get<number>("base") ?? (await seedClicks(this.env, slug));
			// A legacy KV redirect has nowhere to persist a total. Buffered
			// hits alone would disappear at the next alarm.
			return base === null ? null : base + (this.ctx.storage.kv.get<number>("hits") ?? 0);
		});
	}

	/** Cancels the flush alarm and clears all counter state, including buffered hits. */
	async reset(): Promise<void> {
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		this.#flushScheduled = false;
	}

	async alarm(): Promise<void> {
		await this.ctx.blockConcurrencyWhile(async () => {
			const kv = this.ctx.storage.kv;
			const slug = kv.get<string>("slug");
			if (slug !== undefined) {
				try {
					const base = kv.get<number>("base") ?? (await seedClicks(this.env, slug));
					if (base === null) return this.reset();
					kv.put("base", base);
					// Absolute, so a retried flush cannot double count. A missing row
					// means the link is gone, and the reset below is all that is left.
					await this.env.DB.prepare("UPDATE links SET clicks = ? WHERE slug = ?")
						.bind(base + (kv.get<number>("hits") ?? 0), slug)
						.run();
				} catch (error) {
					// Reschedule ourselves rather than lean on the runtime's capped retries.
					console.error(JSON.stringify({
						event: "click_flush_failed",
						error: error instanceof Error ? error.message : String(error)
					}));
					await this.ctx.storage.setAlarm(Date.now() + CLICK_FLUSH_RETRY_MS);
					this.#flushScheduled = true;
					return;
				}
			}
			await this.reset();
		});
	}
}

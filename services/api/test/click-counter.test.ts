import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { links, users } from "@uwu/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it } from "vitest";
import { resetD1 } from "./helpers/d1";

const db = drizzle(env.DB);

async function seedLink(slug: string, clicks = 0): Promise<void> {
	await db.insert(links).values({ slug, url: `https://example.com/${slug}`, ownerId: "owner", source: "api", clicks }).run();
}

async function storedClicks(slug: string): Promise<number | undefined> {
	return (await db.select().from(links).where(eq(links.slug, slug)).get())?.clicks;
}

async function storageKeys(slug: string): Promise<string[]> {
	return runInDurableObject(env.CLICK_COUNTER.getByName(slug), async (_, state) =>
		[...state.storage.kv.list()].map(([key]) => key)
	);
}

describe("ClickCounter", () => {
	beforeEach(async () => {
		await resetD1(env.DB);
		await db.insert(users).values({ id: "owner" }).run();
	});

	it("flushes the exact total to D1 on its alarm and then drops its state", async () => {
		await seedLink("flush", 9);
		const counter = env.CLICK_COUNTER.getByName("flush");
		await Promise.all(Array.from({ length: 5 }, () => counter.increment("flush")));
		expect(await counter.clicks("flush")).toBe(14);

		expect(await runDurableObjectAlarm(counter)).toBe(true);
		expect(await storedClicks("flush")).toBe(14);
		expect(await storageKeys("flush")).toEqual([]);

		await counter.increment("flush");
		expect(await runDurableObjectAlarm(counter)).toBe(true);
		expect(await storedClicks("flush")).toBe(15);
	});

	it("reuses the original base when a flush landed but needs retrying", async () => {
		const slug = "retry";
		await seedLink(slug, 8);
		const counter = env.CLICK_COUNTER.getByName(slug);
		await counter.increment(slug);
		// D1 already includes this hit, but the object never saw the acknowledgement.
		await runInDurableObject(counter, async (_, state) => {
			state.storage.kv.put("base", 7);
		});
		await counter.increment(slug);
		expect(await counter.clicks(slug)).toBe(9);
		expect(await runDurableObjectAlarm(counter)).toBe(true);
		expect(await storedClicks(slug)).toBe(9);
	});

	it("leaves no state behind when a reset races a flush", async () => {
		await seedLink("racing-reset", 3);
		const counter = env.CLICK_COUNTER.getByName("racing-reset");
		await counter.increment("racing-reset");

		await Promise.all([runDurableObjectAlarm(counter), counter.reset()]);
		expect(await storageKeys("racing-reset")).toEqual([]);
		expect(await runDurableObjectAlarm(counter)).toBe(false);
	});

	it("drops state for a link that no longer exists", async () => {
		const counter = env.CLICK_COUNTER.getByName("gone");
		await counter.increment("gone");
		expect(await runDurableObjectAlarm(counter)).toBe(true);
		expect(await storageKeys("gone")).toEqual([]);
	});
});

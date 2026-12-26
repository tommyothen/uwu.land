import { describe, expect, it } from "vitest";
import {
	LAUNCH_DISCOUNT_PCT,
	LAUNCH_LIMIT,
	LAUNCH_OFFER,
	LAUNCH_PRICES,
	TIERS
} from "./tiers";

describe("tier limits", () => {
	it("defines the anonymous limits", () => {
		expect(TIERS.anon.createPerDay).toBe(20);
	});

	it("sets free and First-Class quotas and prices", () => {
		expect(TIERS.free).toMatchObject({
			createPerDay: 250,
			apiKeys: 2
		});
		expect(TIERS.pro).toMatchObject({
			createPerDay: 10000,
			apiKeys: 10,
			displayName: "First-Class",
			priceUsdMonthly: 4,
			priceUsdLifetime: 40
		});
	});

	it("declares the 25% launch offer with exact sticker prices", () => {
		expect(LAUNCH_OFFER).toBe(true);
		expect(LAUNCH_DISCOUNT_PCT).toBe(25);
		expect(LAUNCH_LIMIT).toBe(1000);
		expect(LAUNCH_PRICES.monthly).toBe(3);
		expect(LAUNCH_PRICES.lifetime).toBe(30);
	});
});

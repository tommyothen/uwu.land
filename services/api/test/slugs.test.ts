import { describe, expect, it } from "vitest";
import { isReservedSlug, randomSlug, SLUG_RE } from "../src/slugs";

describe("slug validation", () => {
	it("accepts v1-compatible custom slug shapes", () => {
		expect(SLUG_RE.test("abc")).toBe(true);
		expect(SLUG_RE.test("a_b-C1")).toBe(true);
		expect(SLUG_RE.test("a".repeat(16))).toBe(true);
	});

	it("rejects invalid or reserved slugs", () => {
		expect(SLUG_RE.test("ab")).toBe(false);
		expect(SLUG_RE.test("a".repeat(17))).toBe(false);
		expect(SLUG_RE.test("sp ace")).toBe(false);
		expect(isReservedSlug("api")).toBe(true);
		expect(isReservedSlug("API")).toBe(true);
		expect(isReservedSlug("webhooks")).toBe(true);
	});

	it("reserves site, account and apps/web paths case-insensitively", () => {
		for (const slug of ["login", "Admin", "BILLING", "sign-in", "support"]) {
			expect(isReservedSlug(slug)).toBe(true);
		}
		expect(isReservedSlug("logins")).toBe(false);
	});

	it("generates 8-character slugs, too many to enumerate", () => {
		const slug = randomSlug();
		expect(slug).toHaveLength(8);
		expect(SLUG_RE.test(slug)).toBe(true);
	});
});

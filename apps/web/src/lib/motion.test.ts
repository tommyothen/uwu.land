import { afterEach, describe, expect, it, vi } from "vitest";
import { getGsap, loadGsap, prefersReducedMotion } from "./motion";
import { setReducedMotion } from "./motion-test-utils";

afterEach(() => {
	setReducedMotion(false);
});

describe("motion loader", () => {
	it("reads the reduced-motion preference from matchMedia", () => {
		setReducedMotion(true);
		expect(prefersReducedMotion()).toBe(true);
		setReducedMotion(false);
		expect(prefersReducedMotion()).toBe(false);
	});

	it("resolves null without fetching gsap under reduced motion", async () => {
		setReducedMotion(true);
		const imported = vi.fn();
		vi.doMock("gsap", () => {
			imported();
			throw new Error("unexpected import");
		});
		try {
			await expect(loadGsap()).resolves.toBeNull();
			expect(imported).not.toHaveBeenCalled();
		} finally {
			vi.doUnmock("gsap");
		}
	});

	it("retries a failed import and shares the successful instance", async () => {
		setReducedMotion(false);
		vi.doMock("gsap", () => {
			throw new Error("chunk unavailable");
		});
		try {
			await expect(loadGsap()).resolves.toBeNull();
			expect(getGsap()).toBeNull();
		} finally {
			vi.doUnmock("gsap");
		}
		const first = loadGsap();
		expect(loadGsap()).toBe(first);

		const gsap = await first;
		expect(gsap).not.toBeNull();
		expect(getGsap()).toBe(gsap);
	});
});

import { vi } from "vitest";

export function setReducedMotion(reduced: boolean) {
	window.matchMedia = vi.fn().mockImplementation((query: string) => ({
		matches: reduced && query === "(prefers-reduced-motion: reduce)",
		media: query,
		onchange: null,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		addListener: vi.fn(),
		removeListener: vi.fn(),
		dispatchEvent: vi.fn()
	}));
}

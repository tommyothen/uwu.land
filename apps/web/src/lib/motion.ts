type Gsap = (typeof import("gsap"))["gsap"];

let pending: Promise<Gsap | null> | null = null;
let loaded: Gsap | null = null;

export function prefersReducedMotion(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function" &&
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

/**
 * Shares the GSAP import across surfaces and retries after failure. Reduced-motion
 * visitors and the server must never pay for the bundle, so those cases resolve
 * null without importing and without caching the refusal. Call this from a user
 * interaction, not from mount.
 */
export function loadGsap(): Promise<Gsap | null> {
	if (import.meta.env.SSR || prefersReducedMotion()) return Promise.resolve(null);
	pending ??= import("gsap")
		.then((module) => {
			loaded = module.gsap;
			return loaded;
		})
		.catch(() => {
			pending = null;
			return null;
		});
	return pending;
}

/** Synchronous peek for animation entry points that cannot await. */
export function getGsap(): Gsap | null {
	return loaded;
}

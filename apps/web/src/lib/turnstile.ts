import { type RefCallback, useCallback, useEffect, useRef, useState } from "react";

/**
 * Public Turnstile site key. Production builds use the real widget, which only
 * serves uwu.land and app.uwu.land; dev and tests fall back to Cloudflare's
 * always-pass test key. VITE_TURNSTILE_SITE_KEY overrides either.
 */
const SITE_KEY: string =
	import.meta.env.VITE_TURNSTILE_SITE_KEY ||
	(import.meta.env.PROD
		? "0x4AAAAAAGIlX67F7ID-d8-W"
		: "1x00000000000000000000AA");

const SCRIPT_URL =
	"https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileApi {
	render(
		container: HTMLElement,
		options: {
			sitekey: string;
			appearance: "interaction-only";
			size: "flexible";
			theme: "light" | "dark";
			"response-field": false;
			callback: (token: string) => void;
			"expired-callback": () => void;
			"error-callback": () => void;
			"before-interactive-callback": () => void;
			"after-interactive-callback": () => void;
		}
	): string | undefined;
	reset(widgetId: string): void;
	remove(widgetId: string): void;
}

declare global {
	interface Window {
		turnstile?: TurnstileApi;
	}
}

let pending: Promise<TurnstileApi> | null = null;

/** Injects Cloudflare's script once per page; a failed load can be retried. */
function loadTurnstile(): Promise<TurnstileApi> {
	pending ??= new Promise<TurnstileApi>((resolve, reject) => {
		const script = document.createElement("script");
		script.src = SCRIPT_URL;
		script.async = true;
		const fail = (message: string) => {
			pending = null;
			script.remove();
			reject(new Error(message));
		};
		script.onload = () => {
			if (window.turnstile) resolve(window.turnstile);
			else fail("Turnstile loaded without its API");
		};
		script.onerror = () => fail("Turnstile failed to load");
		document.head.appendChild(script);
	});
	return pending;
}

/** The next token the widget will hand over, settled at most once. */
interface TokenSlot {
	promise: Promise<string>;
	settled: boolean;
	claimed: boolean;
	resolve: (token: string) => void;
	reject: (error: Error) => void;
}

function createSlot(): TokenSlot {
	let settle!: { resolve: (token: string) => void; reject: (error: Error) => void };
	const promise = new Promise<string>((resolve, reject) => {
		settle = { resolve, reject };
	});
	// Nobody may be waiting yet; a failure only matters once a send asks.
	promise.catch(() => {});
	const slot: TokenSlot = {
		promise,
		settled: false,
		claimed: false,
		resolve: (token) => {
			slot.settled = true;
			settle.resolve(token);
		},
		reject: (error) => {
			slot.settled = true;
			settle.reject(error);
		}
	};
	return slot;
}

export interface Turnstile {
	containerRef: RefCallback<HTMLDivElement>;
	interactive: boolean;
	/** Wait for a single-use token, then start the next challenge. */
	takeToken: () => Promise<string>;
}

interface Challenge {
	slot: TokenSlot;
	widget?: { api: TurnstileApi; id: string };
}

export function useTurnstile(enabled: boolean): Turnstile {
	const [container, containerRef] = useState<HTMLDivElement | null>(null);
	const [loadAttempt, setLoadAttempt] = useState(0);
	const active = useRef<Challenge | null>(null);
	const [interactive, setInteractive] = useState(false);

	// biome-ignore lint/correctness/useExhaustiveDependencies: loadAttempt is the retry trigger, so it must rerun the effect
	useEffect(() => {
		if (!enabled || container === null) return;
		// Callbacks retain only this mount's slots, even after the form returns.
		const challenge: Challenge = { slot: createSlot() };
		active.current = challenge;
		loadTurnstile()
			.then((api) => {
				if (active.current !== challenge) return;
				const id = api.render(container, {
					sitekey: SITE_KEY,
					appearance: "interaction-only",
					size: "flexible",
					theme: document.documentElement.classList.contains("dark")
						? "dark"
						: "light",
					"response-field": false,
					callback: (token) => challenge.slot.resolve(token),
					"expired-callback": () => {
						if (challenge.slot.settled) challenge.slot = createSlot();
					},
					"error-callback": () =>
						challenge.slot.reject(new Error("Turnstile challenge failed")),
					"before-interactive-callback": () => {
						if (active.current === challenge) setInteractive(true);
					},
					"after-interactive-callback": () => {
						if (active.current === challenge) setInteractive(false);
					}
				});
				if (!id) throw new Error("Turnstile failed to render");
				challenge.widget = { api, id };
			})
			.catch((error: Error) => challenge.slot.reject(error));
		return () => {
			active.current = null;
			challenge.slot.reject(new Error("Turnstile is not active"));
			const { widget } = challenge;
			if (widget) widget.api.remove(widget.id);
			setInteractive(false);
		};
	}, [enabled, container, loadAttempt]);

	const takeToken = useCallback(async () => {
		const challenge = active.current;
		if (!enabled || !challenge) throw new Error("Turnstile is not active");
		const { slot } = challenge;
		if (slot.claimed) throw new Error("Turnstile token already requested");
		slot.claimed = true;
		try {
			return await slot.promise;
		} finally {
			if (active.current === challenge && challenge.slot === slot) {
				challenge.slot = createSlot();
				const { widget } = challenge;
				if (widget) widget.api.reset(widget.id);
				else setLoadAttempt((attempt) => attempt + 1);
			}
		}
	}, [enabled]);

	return { containerRef, interactive, takeToken };
}

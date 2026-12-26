import type { CreateLinkResponse } from "@uwu/shared";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { AddressLabel } from "@/components/postal/address-label";
import { RubberStamp } from "@/components/postal/rubber-stamp";
import { createLink, UwuApiError } from "@/lib/api";
import { getGsap, loadGsap, prefersReducedMotion } from "@/lib/motion";
import { getQrStamp, loadQrStamp, type QrStamp } from "@/lib/qr-stamp-loader";
import { useClerkAuth } from "@/lib/session";
import { useTurnstile } from "@/lib/turnstile";

type Gsap = (typeof import("gsap"))["gsap"];
type GsapContext = ReturnType<Gsap["context"]>;
type GsapTimeline = ReturnType<Gsap["timeline"]>;

/** Beat 4 of §7.2: the result is held until the stamp plane clears (~740ms). */
const PLANE_EXIT_MS = 740;
/** Beats 6-7: the result lands and gets postmarked. */
const LAND_MS = 220;

const COPY = {
	invalid: "That doesn't look like a link. Check the address and try again.",
	server: "Something broke on our end. Not your fault. Give it another go.",
	rateLimited:
		"You've mailed a lot just now. The counter needs a minute, then we'll take the next one.",
	banned: "That destination isn't allowed on uwu.land.",
	human: "We couldn't check you're human. Give it another go.",
	domainLimited:
		"That site has had its fill of anonymous links today. Sign in to send more."
};

type Phase =
	| "idle"
	| "departing"
	| "awaiting"
	| "arriving"
	| "success"
	| "error";

/**
 * The lazy QR component, never the link it draws: whenever it arrives it renders
 * the link on screen at that moment, so a late load can't show an older QR.
 */
type QrState =
	| { status: "loading" }
	| { status: "failed" }
	| { status: "ready"; Stamp: QrStamp };

function toQrState(stamp: QrStamp | null, missing: "loading" | "failed"): QrState {
	return stamp ? { status: "ready", Stamp: stamp } : { status: missing };
}

interface PostalError {
	stamp: string;
	tone: "red" | "ink";
	message: string;
	retryAfter: number | null;
}

function isValidUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

function retryAfterFrom(error: UwuApiError): number | null {
	const raw = error.error.retry_after;
	return typeof raw === "number" && raw > 0 ? Math.floor(raw) : null;
}

/** The Turnstile widget failed before the create was sent. */
class HumanCheckError extends Error {}

function toPostalError(error: unknown): PostalError {
	if (error instanceof UwuApiError) {
		if (error.code === "rate_limited") {
			return {
				stamp: "MAILBOX FULL",
				tone: "ink",
				message: COPY.rateLimited,
				retryAfter: retryAfterFrom(error)
			};
		}
		if (error.code === "forbidden") {
			// The API distinguishes account-only destinations from suspended accounts.
			return { stamp: "RETURN TO SENDER", tone: "red", message: error.message, retryAfter: null };
		}
		if (error.code === "keyless_rate_limited") {
			return {
				stamp: "MAILBOX FULL",
				tone: "ink",
				message: "You've reached today's limit without a session. Refresh and sign in again.",
				retryAfter: null
			};
		}
		if (error.code === "invalid_body") {
			return { stamp: "RETURN TO SENDER", tone: "red", message: COPY.invalid, retryAfter: null };
		}
		if (error.code === "url_banned") {
			return { stamp: "RETURN TO SENDER", tone: "red", message: COPY.banned, retryAfter: null };
		}
		if (error.code === "turnstile_failed") {
			return { stamp: "RETURN TO SENDER", tone: "red", message: COPY.human, retryAfter: null };
		}
		// Its retry_after can run to most of a day, too long for a live countdown.
		if (error.code === "domain_rate_limited") {
			return { stamp: "MAILBOX FULL", tone: "ink", message: COPY.domainLimited, retryAfter: null };
		}
	}
	if (error instanceof HumanCheckError) {
		return { stamp: "RETURN TO SENDER", tone: "red", message: COPY.human, retryAfter: null };
	}
	return { stamp: "RETURN TO SENDER", tone: "red", message: COPY.server, retryAfter: null };
}

export function ShortenBox() {
	const [phase, setPhase] = useState<Phase>("idle");
	const [url, setUrl] = useState("");
	const [link, setLink] = useState<CreateLinkResponse | null>(null);
	const [error, setError] = useState<PostalError | null>(null);
	const [torn, setTorn] = useState(false);
	const [copyError, setCopyError] = useState<string | null>(null);
	const [countdown, setCountdown] = useState<number | null>(null);
	const [announce, setAnnounce] = useState("");
	const [savedToAccount, setSavedToAccount] = useState(false);
	const [qr, setQr] = useState(() => toQrState(getQrStamp(), "loading"));

	// Null on the anonymous landing page, where no Clerk provider is mounted. The
	// root only omits the provider when the server saw no session, so a signed-in
	// sender always has this and always gets the token path below.
	const auth = useClerkAuth();
	const signedIn = auth?.isLoaded === true && auth.isSignedIn;
	// Only senders known to be signed out get the widget (and its script).
	const turnstile = useTurnstile(auth === null || (auth.isLoaded && !auth.isSignedIn));

	const scope = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const planeExited = useRef(false);
	const authedRef = useRef(false);
	const apiResult = useRef<
		{ ok: true; link: CreateLinkResponse } | { ok: false; error: unknown } | null
	>(null);
	const planeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const landTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const timeline = useRef<GsapTimeline | null>(null);
	const gsapRef = useRef<Gsap | null>(null);
	const ctxRef = useRef<GsapContext | null>(null);
	const mounted = useRef(true);
	const warmed = useRef(false);

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			if (planeTimer.current) clearTimeout(planeTimer.current);
			if (landTimer.current) clearTimeout(landTimer.current);
			timeline.current?.kill();
			ctxRef.current?.revert();
			ctxRef.current = null;
			gsapRef.current = null;
		};
	}, []);

	function attachGsap(gsap: Gsap) {
		gsapRef.current = gsap;
		ctxRef.current = gsap.context(() => {}, scope);
	}

	/** Loads the QR stamp in the background, retrying if the last attempt failed. */
	function requestQrStamp() {
		setQr((current) => (current.status === "failed" ? { status: "loading" } : current));
		void loadQrStamp().then((stamp) => {
			if (mounted.current) setQr(toQrState(stamp, "failed"));
		});
	}

	// gsap and the QR stamp are fetched on the first touch of the input, never on
	// mount: a visitor who only reads the page downloads neither, and one who
	// asked for reduced motion skips gsap. Anyone who submits before gsap lands
	// takes the no-animation path below.
	function warmUp() {
		if (warmed.current) return;
		warmed.current = true;
		requestQrStamp();
		const ready = getGsap();
		if (ready) {
			attachGsap(ready);
			return;
		}
		void loadGsap().then((gsap) => {
			if (gsap && mounted.current) attachGsap(gsap);
		});
	}

	// Rate-limit countdown, 1Hz, announced politely.
	useEffect(() => {
		if (countdown === null) return;
		if (countdown <= 0) return;
		const id = setInterval(() => {
			setCountdown((current) => (current === null ? null : current - 1));
		}, 1000);
		return () => clearInterval(id);
	}, [countdown]);

	// The send press + the input folding shut behind the departing letter. The
	// plane itself lives in the AIR MAIL stamp (top-right of the page); we fire a
	// window event so it takes off — see the listener in the landing route.
	function takeoff() {
		const gsap = gsapRef.current;
		const ctx = ctxRef.current;
		if (!gsap || !ctx || !scope.current) {
			window.dispatchEvent(new CustomEvent("uwu:send"));
			return;
		}
		ctx.add(() => {
			timeline.current?.kill();
			const tl = gsap.timeline();
			timeline.current = tl;
			const clone = scope.current?.querySelector(".flight-clone");
			const button = scope.current?.querySelector<HTMLElement>(".send-button");

			if (button)
				tl.to(button, { scale: 0.96, duration: 0.09, ease: "power2.out" }, 0).to(
					button,
					{ scale: 1, duration: 0.24, ease: "power2.out" },
					0.09
				);
			if (clone)
				tl.to(
					clone,
					{ scaleX: 0, duration: 0.15, transformOrigin: "right center", ease: "power2.in" },
					0.09
				);
		});
		window.dispatchEvent(new CustomEvent("uwu:send"));
	}

	function landResult() {
		const gsap = gsapRef.current;
		const ctx = ctxRef.current;
		if (!gsap || !ctx || !scope.current) return;
		ctx.add(() => {
			const card = scope.current?.querySelector(".result-card");
			if (card)
				gsap.fromTo(
					card,
					{ y: -16, scale: 1.04, opacity: 0 },
					{ y: 0, scale: 1, opacity: 1, duration: LAND_MS / 1000, ease: "back.out(1.6)" }
				);
		});
	}

	function shake() {
		const gsap = gsapRef.current;
		const ctx = ctxRef.current;
		if (!gsap || !ctx || !scope.current) return;
		ctx.add(() => {
			const card = scope.current?.querySelector(".input-card");
			if (card)
				gsap.fromTo(
					card,
					{ x: -3 },
					{ x: 0, duration: 0.2, ease: "elastic.out(1, 0.3)" }
				);
		});
	}

	function tryProceed(motion: boolean) {
		if (!planeExited.current) return;
		const result = apiResult.current;
		if (result === null) {
			if (motion) setPhase("awaiting");
			return;
		}
		if (result.ok) arrive(result.link, motion);
		else fail(result.error, motion);
	}

	function arrive(created: CreateLinkResponse, motion: boolean) {
		if (!mounted.current) return;
		setSavedToAccount(authedRef.current);
		setLink(created);
		setAnnounce(
			`Your short link is ready: ${created.short_url.replace(/^https?:\/\//, "")}`
		);
		setPhase("arriving");
		if (motion) {
			requestAnimationFrame(landResult);
			landTimer.current = setTimeout(() => {
				if (mounted.current) setPhase("success");
			}, LAND_MS);
		} else {
			setPhase("success");
		}
	}

	function fail(thrown: unknown, motion: boolean) {
		if (!mounted.current) return;
		const postal = toPostalError(thrown);
		setError(postal);
		setCountdown(postal.retryAfter);
		setAnnounce(postal.message);
		setPhase("error");
		if (motion) shake();
		// Return focus to the input once it re-enables, value intact (spec §7.3.1).
		setTimeout(() => {
			if (mounted.current) inputRef.current?.focus({ preventScroll: true });
		}, 0);
	}

	function launch(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (phase !== "idle" && phase !== "error") return;
		const value = url.trim();
		if (value === "") return;

		// Reset transient state.
		timeline.current?.kill();
		if (planeTimer.current) clearTimeout(planeTimer.current);
		if (landTimer.current) clearTimeout(landTimer.current);
		planeExited.current = false;
		apiResult.current = null;
		authedRef.current = false;
		setError(null);
		setCountdown(null);
		setTorn(false);
		setSavedToAccount(false);

		// Invalid URL: the plane never launches (spec §6).
		if (!isValidUrl(value)) {
			fail(new UwuApiError({ status: 400, code: "invalid_body", message: "invalid" }), false);
			return;
		}

		// No gsap yet (submitted before the lazy fetch landed) means no choreography:
		// fall through the same immediate path reduced-motion senders take.
		const motion = !prefersReducedMotion() && gsapRef.current !== null;
		setPhase("departing");
		requestQrStamp();

		// Signed-in senders file the link under their account. A missing token
		// (unexpected) falls back to an anonymous create with no Turnstile token,
		// which the API serves from its small keyless quota. Everyone else proves
		// they're human with the Turnstile widget instead.
		const request: Promise<CreateLinkResponse> =
			signedIn
				? auth
						.getToken()
						.catch(() => null)
						.then((token) => {
							authedRef.current = token !== null;
							return createLink({ url: value }, token);
						})
				: turnstile.takeToken().then(
						(turnstileToken) =>
							createLink({ url: value, turnstile_token: turnstileToken }, null),
						() => {
							throw new HumanCheckError();
						}
					);

		request
			.then((created) => {
				apiResult.current = { ok: true, link: created };
				tryProceed(motion);
			})
			.catch((thrown) => {
				apiResult.current = { ok: false, error: thrown };
				tryProceed(motion);
			});

		if (motion) requestAnimationFrame(takeoff);
		planeTimer.current = setTimeout(
			() => {
				planeExited.current = true;
				tryProceed(motion);
			},
			motion ? PLANE_EXIT_MS : 0
		);
	}

	async function tear() {
		if (!link) return;
		setCopyError(null);
		try {
			await navigator.clipboard.writeText(link.short_url);
		} catch {
			const message = "Couldn’t copy automatically. Select the link and copy it instead.";
			setCopyError(message);
			setAnnounce(message);
			return;
		}
		setTorn(true);
		setAnnounce("Short link copied");
	}

	function reset() {
		timeline.current?.kill();
		setUrl("");
		setLink(null);
		setError(null);
		setTorn(false);
		setCopyError(null);
		setCountdown(null);
		setAnnounce("");
		setSavedToAccount(false);
		planeExited.current = false;
		apiResult.current = null;
		authedRef.current = false;
		setPhase("idle");
	}

	const showResult = (phase === "arriving" || phase === "success") && link !== null;
	const showForm = !showResult;
	const disabled = phase === "departing" || phase === "awaiting";

	// A couple of quiet postal notes for the curious (spec §9 easter eggs):
	// type "uwu", or try to mail uwu.land to itself.
	const eggNote = (() => {
		const value = url.trim();
		if (value === "") return null;
		if (value.toLowerCase() === "uwu") return "uwu~ not a link, but i felt that.";
		try {
			if (new URL(value).host.replace(/^www\./, "") === "uwu.land")
				return "mailing us to ourselves? bold. 🏤";
		} catch {
			// Not a URL yet — no note.
		}
		return null;
	})();

	return (
		<div
			ref={scope}
			className={`envelope-shell ${showResult ? "envelope-shell--result" : ""}`.trim()}
		>
			<span aria-live="polite" className="sr-only">
				{announce}
			</span>

			{showForm && (
				<form onSubmit={launch} noValidate>
					<label htmlFor="shorten-url" className="sr-only">
						URL to shorten
					</label>
					<div className="input-card relative flex items-stretch gap-1.5 rounded-[14px] border-2 border-foreground bg-card p-1.5 shadow-[5px_5px_0_var(--shadow-ink)] focus-within:border-ring">
						<input
							id="shorten-url"
							ref={inputRef}
							type="url"
							required
							disabled={disabled}
							value={url}
							onFocus={warmUp}
							onChange={(event) => {
								warmUp();
								setUrl(event.target.value);
							}}
							placeholder="https://verylongsite.com/a/really/long/path"
							className="min-w-0 flex-1 bg-transparent px-3 text-[15px] text-card-foreground outline-none placeholder:text-[color:var(--placeholder)] disabled:opacity-0"
						/>
						<button
							type="submit"
							disabled={disabled}
							className="send-button press shrink-0 rounded-[10px] bg-primary px-5 py-2.5 text-[15px] font-semibold text-primary-foreground shadow-[3px_3px_0_var(--shadow-ink)] disabled:cursor-not-allowed"
						>
							Send it
						</button>

						{disabled && url.trim() !== "" && (
							<span aria-hidden="true" className="flight-clone">
								{url.trim()}
							</span>
						)}

						{error && (
							<RubberStamp
								lines={[error.stamp]}
								tone={error.tone}
								shape="box"
								rotate={-6}
								pressFrom={error.tone === "red" ? 1.4 : 1.2}
								className="state-stamp"
							/>
						)}
					</div>

					<div
						ref={turnstile.containerRef}
						className={turnstile.interactive ? "mt-3" : undefined}
					/>

					{phase === "awaiting" && (
						<p className="mt-3 text-center font-mono text-xs text-muted-foreground">
							in transit…
						</p>
					)}

					{phase === "idle" && eggNote && (
						<p
							aria-hidden="true"
							className="mt-3 text-center font-mono text-xs text-muted-foreground"
						>
							{eggNote}
						</p>
					)}

					{error && (
						<p role="alert" className="mt-3 text-sm font-medium text-destructive">
							{error.message}
							{countdown !== null && countdown > 0 && (
								<span aria-live="polite" className="ml-1 font-mono">
									try again in {countdown}s
								</span>
							)}
						</p>
					)}
				</form>
			)}

			{showResult && link && (
				<div className="result-stack">
					<div className="result-card text-left">
						<div className="result-columns">
							{/* Holds the stamp's space so Copy doesn't move when it arrives. */}
							{qr.status === "loading" && (
								<div className="qr-stamp invisible" aria-hidden="true">
									<div className="qr-stamp-frame aspect-square" />
									<div className="h-11" />
								</div>
							)}
							{qr.status === "ready" && (
								<qr.Stamp url={link.short_url} slug={link.slug} onAnnounce={setAnnounce} />
							)}
							<div className="result-receipt">
								<div className="result-address min-w-0">
									<p className="text-base leading-[1.35] text-muted-foreground">
										<span className="font-semibold text-foreground">Delivered.</span>{" "}
										{savedToAccount ? (
											<>
												Filed under your{" "}
												<Link
													to="/dashboard"
													className="underline underline-offset-2 hover:text-foreground"
												>
													account
												</Link>
												.
											</>
										) : (
											"Your link now fits anywhere."
										)}
									</p>
									<AddressLabel
										url={link.short_url}
										copied={torn}
										onCopy={tear}
										focusable={copyError !== null}
									/>
									{copyError && (
										<p role="alert" className="result-copy-error">
											{copyError}
										</p>
									)}
								</div>
								<button
									type="button"
									onClick={reset}
									className="result-send rounded-[10px] border-2 border-foreground px-4 py-2 text-sm font-semibold text-foreground transition hover:bg-secondary"
								>
									Send another
								</button>
							</div>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}

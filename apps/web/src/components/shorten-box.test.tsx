import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLink, UwuApiError } from "@/lib/api";
import { getGsap, loadGsap, prefersReducedMotion } from "@/lib/motion";
import { setReducedMotion } from "@/lib/motion-test-utils";
import { loadQrStamp } from "@/lib/qr-stamp-loader";
import { ClerkAuthProvider } from "@/lib/session";
import { useTurnstile } from "@/lib/turnstile";
import { ShortenBox } from "./shorten-box";

type Gsap = (typeof import("gsap"))["gsap"];

// Mutable auth stub so individual tests can flip signed-in/out (house pattern:
// see account-panel.test.tsx) without re-mocking the module.
const { authState } = vi.hoisted(() => ({
	authState: {
		isLoaded: true,
		isSignedIn: false,
		getToken: vi.fn(async () => null as string | null)
	}
}));

// ShortenBox reads auth off a context the Clerk shell publishes, so it must not
// reach for the SDK itself: on the anonymous landing page no provider is mounted
// and the chunk is never downloaded. This factory throws if the import returns.
vi.mock("@clerk/react-router", () => {
	throw new Error("ShortenBox must not import Clerk's client SDK");
});

/** A visitor the root loader saw a session for: the Clerk shell is mounted. */
function renderWithClerk() {
	return render(
		<MemoryRouter>
			<ClerkAuthProvider value={authState}>
				<ShortenBox />
			</ClerkAuthProvider>
		</MemoryRouter>
	);
}

vi.mock("@/lib/api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/api")>();
	return { ...actual, createLink: vi.fn() };
});

// The real loader would pull the gsap bundle in; stub the fetch so the choreography
// is deterministic and so tests can watch when (and whether) it is requested.
vi.mock("@/lib/motion", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/motion")>();
	return { ...actual, loadGsap: vi.fn(), getGsap: vi.fn() };
});

// The widget itself is covered in turnstile.test.ts; here it just hands over a
// token, and tests can watch whether the box asked for one.
const { takeToken } = vi.hoisted(() => ({
	takeToken: vi.fn(async () => "tok_turnstile")
}));
vi.mock("@/lib/turnstile", () => ({
	useTurnstile: vi.fn(() => ({
		containerRef: { current: null },
		interactive: false,
		takeToken
	}))
}));

const createLinkMock = vi.mocked(createLink);
const useTurnstileMock = vi.mocked(useTurnstile);
const loadGsapMock = vi.mocked(loadGsap);
const getGsapMock = vi.mocked(getGsap);
const writeText = vi.fn();

function gsapStub(): Gsap {
	const timeline = { to: vi.fn(() => timeline), kill: vi.fn() };
	return {
		context: () => ({ add: (fn: () => void) => fn(), revert: vi.fn() }),
		timeline: () => timeline,
		fromTo: vi.fn(),
		set: vi.fn()
	} as unknown as Gsap;
}

const link = {
	slug: "abc12",
	short_url: "https://uwu.land/abc12",
	url: "https://example.com/page"
};

async function flush() {
	await act(async () => {
		// A few turns: getToken resolves, then createLink, then apiResult is set.
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
	});
}

async function advance(ms: number) {
	await act(async () => {
		vi.advanceTimersByTime(ms);
		await Promise.resolve();
		await Promise.resolve();
	});
}

// The animation bundle is fetched on the first touch of the input, so a realistic
// send focuses first and lets the loader settle before submitting.
async function submit(url = "https://example.com/page") {
	const input = screen.getByLabelText(/url/i);
	await act(async () => {
		fireEvent.focus(input);
		await Promise.resolve();
	});
	fireEvent.change(input, { target: { value: url } });
	fireEvent.submit(input.closest("form") as HTMLFormElement);
}

// Fake timers never let the real import settle, so the stamp loads up front.
beforeAll(async () => {
	await loadQrStamp();
});

beforeEach(() => {
	vi.useFakeTimers();
	setReducedMotion(false);
	getGsapMock.mockReturnValue(null);
	loadGsapMock.mockImplementation(async () =>
		prefersReducedMotion() ? null : gsapStub()
	);
	authState.isLoaded = true;
	authState.isSignedIn = false;
	authState.getToken = vi.fn(async () => null);
	takeToken.mockReset();
	takeToken.mockResolvedValue("tok_turnstile");
	Object.defineProperty(navigator, "clipboard", {
		value: { writeText },
		configurable: true
	});
});

afterEach(() => {
	vi.runOnlyPendingTimers();
	vi.useRealTimers();
	createLinkMock.mockReset();
	loadGsapMock.mockReset();
	getGsapMock.mockReset();
	writeText.mockReset();
});

describe("ShortenBox submit choreography", () => {
	it("holds the result until the plane exits on a fast success", async () => {
		createLinkMock.mockResolvedValueOnce(link);
		render(<ShortenBox />);
		await submit();
		await flush();

		// API is already back, but the plane has not exited yet.
		expect(screen.queryByText("uwu.land/abc12")).toBeNull();

		await advance(750);
		expect(screen.getByText("uwu.land/abc12")).toBeInTheDocument();
	});

	it("releases the landing tween on early reset and accepts the next send", async () => {
		const { gsap } = await import("gsap");
		getGsapMock.mockReturnValue(gsap);
		createLinkMock.mockResolvedValueOnce(link).mockResolvedValueOnce(link);
		const { container } = render(<ShortenBox />);
		await submit();
		await advance(750);
		await advance(20);

		const card = container.querySelector(".result-card");
		expect(gsap.getTweensOf(card)).not.toHaveLength(0);
		fireEvent.click(screen.getByRole("button", { name: "Send another" }));
		expect(gsap.getTweensOf(card)).toHaveLength(0);

		await advance(250);
		await submit();
		await advance(750);
		expect(createLinkMock).toHaveBeenCalledTimes(2);
		expect(screen.getByText("uwu.land/abc12")).toBeInTheDocument();
	});

	it("holds at the await label with a static in-transit line on a slow success", async () => {
		let resolve!: (value: typeof link) => void;
		createLinkMock.mockImplementationOnce(
			() => new Promise((r) => (resolve = r))
		);
		render(<ShortenBox />);
		await submit();
		await advance(750);

		expect(screen.getByText("in transit…")).toBeInTheDocument();
		expect(screen.queryByText("uwu.land/abc12")).toBeNull();

		await act(async () => {
			resolve(link);
			await Promise.resolve();
		});
		await flush();
		expect(screen.getByText("uwu.land/abc12")).toBeInTheDocument();
	});

	it("stamps RETURN TO SENDER, restores focus and keeps the value on failure", async () => {
		createLinkMock.mockRejectedValueOnce(
			new UwuApiError({ status: 500, code: "unknown", message: "boom" })
		);
		render(<ShortenBox />);
		await submit();
		await advance(750);
		await advance(1);

		expect(screen.getByText("RETURN TO SENDER")).toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Something broke on our end. Not your fault. Give it another go."
		);
		const input = screen.getByLabelText(/url/i) as HTMLInputElement;
		expect(input.value).toBe("https://example.com/page");
		expect(document.activeElement).toBe(input);
	});

	it.each([
		[403, "forbidden", "Sign in to create this link."],
		[403, "ip_blocked", "This IP address is temporarily blocked."],
		[503, "publication_pending", "Check GET /api/v1/links/reserved1 instead of creating the link again."],
		[503, "publication_pending", "Each anonymous retry counts towards your daily limit."]
	] as const)("preserves the API's %i %s advice", async (status, code, message) => {
		createLinkMock.mockRejectedValueOnce(new UwuApiError({ status, code, message }));
		render(<ShortenBox />);
		await submit();
		await advance(750);
		expect(screen.getByRole("alert")).toHaveTextContent(message);
	});

	it("explains how to recover when the keyless fallback runs out", async () => {
		authState.isSignedIn = true;
		createLinkMock.mockRejectedValueOnce(
			new UwuApiError({
				status: 429,
				code: "keyless_rate_limited",
				message: "Use the homepage or a free API key.",
				retry_after: 86400
			})
		);
		renderWithClerk();
		await submit();
		await advance(750);

		expect(screen.getByRole("alert")).toHaveTextContent(/limit.*sign in again/i);
		expect(screen.queryByText(/try again in/i)).toBeNull();
	});

	it.each([86400, undefined])("shows a stable daily limit message with delay %s", async (retry_after) => {
		vi.setSystemTime(new Date("2026-07-01T10:00:00"));
		createLinkMock.mockRejectedValueOnce(
			new UwuApiError({ status: 429, code: "rate_limited", message: "slow down", retry_after })
		);
		render(<ShortenBox />);
		await submit();
		await advance(750);
		expect(screen.getByText("MAILBOX FULL")).toBeInTheDocument();
		const alert = screen.getByRole("alert");
		expect(alert).toHaveTextContent(/daily limit/i);
		if (retry_after) expect(alert).toHaveTextContent(/2 Jul.*10:00/);
		else expect(alert).not.toHaveTextContent(/resets/i);
		const message = alert.textContent;
		await advance(2_000);
		expect(alert.textContent).toBe(message);
	});

	it("allows typing but blocks submit until Clerk resolves", async () => {
		authState.isLoaded = false;
		renderWithClerk();
		await submit();
		expect(screen.getByLabelText(/url/i)).toHaveValue("https://example.com/page");
		expect.soft(screen.getByRole("button", { name: "Send it" })).toBeDisabled();
		expect(takeToken).not.toHaveBeenCalled();
		expect(createLinkMock).not.toHaveBeenCalled();
	});

	it("never launches the plane for a client-side invalid URL", async () => {
		render(<ShortenBox />);
		await submit("not a url");
		await flush();

		expect(createLinkMock).not.toHaveBeenCalled();
		expect(screen.getByText("RETURN TO SENDER")).toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent(
			"That doesn't look like a link."
		);
	});

	it("copies via the address label and announces success", async () => {
		writeText.mockResolvedValue(undefined);
		createLinkMock.mockResolvedValueOnce(link);
		render(<ShortenBox />);
		await submit();
		await advance(750);
		await advance(250);

		const copyButton = screen.getByRole("button", { name: "Copy short link" });
		await act(async () => {
			fireEvent.click(copyButton);
			await Promise.resolve();
		});

		expect(writeText).toHaveBeenCalledWith("https://uwu.land/abc12");
		expect(copyButton).toHaveTextContent("Copied");
		expect(screen.getByText("Short link copied")).toBeInTheDocument();
	});

	it("keeps copy retryable and explains recovery when clipboard access fails", async () => {
		writeText.mockRejectedValueOnce(new Error("clipboard denied"));
		createLinkMock.mockResolvedValueOnce(link);
		render(<ShortenBox />);
		await submit();
		await advance(750);
		await advance(250);

		const copyButton = screen.getByRole("button", { name: "Copy short link" });
		await act(async () => {
			fireEvent.click(copyButton);
			await Promise.resolve();
		});

		expect(copyButton).toHaveTextContent("Copy");
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Couldn’t copy automatically. Select the link and copy it instead."
		);
		expect(screen.getByText("uwu.land/abc12")).toHaveAttribute("tabindex", "0");
	});

	it("stacks the result inside the fixed-size envelope shell (zero-CLS contract)", async () => {
		createLinkMock.mockResolvedValueOnce(link);
		const { container } = render(<ShortenBox />);
		// Idle: the shell holds the form; the reserve keeps its footprint from first paint.
		expect(container.querySelector(".envelope-shell > form")).not.toBeNull();

		await submit();
		await advance(750);
		await advance(250);

		// Landed: the result is a direct child of the shell via `.result-stack`, which the
		// stylesheet absolutely stacks over the (now-hidden) form so the swap shifts nothing.
		const shell = container.querySelector(".envelope-shell");
		const stack = shell?.querySelector(":scope > .result-stack");
		expect(stack).not.toBeNull();
		expect(stack?.querySelector(".result-card")).not.toBeNull();
		// Only one of form/result occupies the shell at a time.
		expect(container.querySelector(".envelope-shell > form")).toBeNull();
	});

	it("announces the ready link on an aria-live region", async () => {
		createLinkMock.mockResolvedValueOnce(link);
		render(<ShortenBox />);
		await submit();
		await advance(750);

		expect(
			screen.getByText("Your short link is ready: uwu.land/abc12")
		).toBeInTheDocument();
	});

	it("survives an unmount mid-flight", async () => {
		createLinkMock.mockImplementationOnce(() => new Promise(() => {}));
		const { unmount } = render(<ShortenBox />);
		await submit();
		await flush();
		expect(() => unmount()).not.toThrow();
		await advance(1000);
	});

	it("rebuilds cleanly on a resubmit after an error", async () => {
		createLinkMock
			.mockRejectedValueOnce(
				new UwuApiError({ status: 500, code: "unknown", message: "boom" })
			)
			.mockResolvedValueOnce(link);
		render(<ShortenBox />);
		await submit();
		await advance(750);
		await advance(1);
		expect(screen.getByText("RETURN TO SENDER")).toBeInTheDocument();

		await submit();
		await advance(750);
		expect(screen.getByText("uwu.land/abc12")).toBeInTheDocument();
	});

	it("creates anonymously with no provider mounted", async () => {
		createLinkMock.mockResolvedValueOnce(link);
		render(<ShortenBox />);
		await submit();
		await advance(750);

		expect(createLinkMock).toHaveBeenCalledWith(
			{ url: "https://example.com/page", turnstile_token: "tok_turnstile" },
			null
		);
		expect(useTurnstileMock).toHaveBeenLastCalledWith(true);
	});

	it("creates anonymously with a null token when signed out", async () => {
		createLinkMock.mockResolvedValueOnce(link);
		renderWithClerk();
		await submit();
		await advance(750);

		expect(createLinkMock).toHaveBeenCalledWith(
			{ url: "https://example.com/page", turnstile_token: "tok_turnstile" },
			null
		);
		expect(useTurnstileMock).toHaveBeenLastCalledWith(true);
		expect(screen.getByText("Your link now fits anywhere.").parentElement).toHaveTextContent(
			"Delivered. Your link now fits anywhere."
		);
	});

	it("tells the sender to retry when the human check fails, without creating", async () => {
		takeToken.mockRejectedValueOnce(new Error("Turnstile challenge failed"));
		render(<ShortenBox />);
		await submit();
		await advance(750);

		expect(createLinkMock).not.toHaveBeenCalled();
		expect(screen.getByRole("alert")).toHaveTextContent(
			"We couldn't check you're human. Give it another go."
		);
	});

	it("passes the Clerk token and acknowledges the account when signed in", async () => {
		authState.isSignedIn = true;
		authState.getToken = vi.fn(async () => "tok_123");
		createLinkMock.mockResolvedValueOnce(link);
		renderWithClerk();
		await submit();
		await advance(750);
		await advance(250);

		expect(createLinkMock).toHaveBeenCalledWith(
			{ url: "https://example.com/page" },
			"tok_123"
		);
		expect(useTurnstileMock).toHaveBeenLastCalledWith(false);
		expect(takeToken).not.toHaveBeenCalled();
		expect(screen.getByText(/Filed under your/)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "account" })).toHaveAttribute(
			"href",
			"/dashboard"
		);
	});

	it("falls back to an anonymous create when getToken unexpectedly returns null", async () => {
		authState.isSignedIn = true;
		authState.getToken = vi.fn(async () => null);
		createLinkMock.mockResolvedValueOnce(link);
		renderWithClerk();
		await submit();
		await advance(750);

		expect(createLinkMock).toHaveBeenCalledWith(
			{ url: "https://example.com/page" },
			null
		);
		expect(screen.getByText("Your link now fits anywhere.").parentElement).toHaveTextContent(
			"Delivered. Your link now fits anywhere."
		);
	});

	it("crossfades straight to the result under reduced motion (no plane, no in-transit)", async () => {
		setReducedMotion(true);
		createLinkMock.mockResolvedValueOnce(link);
		render(<ShortenBox />);
		await submit();
		await flush();
		await advance(1);

		expect(screen.queryByText("in transit…")).toBeNull();
		expect(screen.getByText("uwu.land/abc12")).toBeInTheDocument();
	});
});

describe("ShortenBox motion loading", () => {
	it("retries a failed animation load on refocus, never on every keystroke", async () => {
		loadGsapMock.mockResolvedValueOnce(null);
		render(<ShortenBox />);
		const input = screen.getByLabelText(/url/i);
		fireEvent.focus(input);
		await flush();
		fireEvent.change(input, { target: { value: "https://example.com" } });
		expect(loadGsapMock).toHaveBeenCalledTimes(1);
		fireEvent.blur(input);
		fireEvent.focus(input);
		await flush();
		expect(loadGsapMock).toHaveBeenCalledTimes(2);
	});

	it("requests no animation bundle until the input is touched", async () => {
		render(<ShortenBox />);
		expect(loadGsapMock).not.toHaveBeenCalled();

		const input = screen.getByLabelText(/url/i);
		await act(async () => {
			fireEvent.focus(input);
			await Promise.resolve();
		});
		expect(loadGsapMock).toHaveBeenCalledTimes(1);

		// Later keystrokes reuse the first fetch.
		fireEvent.change(input, { target: { value: "https://example.com" } });
		fireEvent.focus(input);
		expect(loadGsapMock).toHaveBeenCalledTimes(1);
	});

	it("delivers the link when the send beats the animation fetch", async () => {
		createLinkMock.mockResolvedValueOnce(link);
		render(<ShortenBox />);

		// Focus, type and submit in one synchronous burst: loadGsap has not resolved,
		// so the send takes the immediate no-animation path rather than stalling.
		const input = screen.getByLabelText(/url/i);
		fireEvent.focus(input);
		fireEvent.change(input, { target: { value: "https://example.com/page" } });
		fireEvent.submit(input.closest("form") as HTMLFormElement);

		await flush();
		await advance(1);

		expect(screen.queryByText("in transit…")).toBeNull();
		expect(screen.getByText("uwu.land/abc12")).toBeInTheDocument();
	});

	it("uses an already-warm gsap instance without refetching", async () => {
		getGsapMock.mockReturnValue(gsapStub());
		createLinkMock.mockResolvedValueOnce(link);
		render(<ShortenBox />);
		await submit();
		await flush();

		expect(loadGsapMock).not.toHaveBeenCalled();
		// Full choreography: the result waits for the plane to clear.
		expect(screen.queryByText("uwu.land/abc12")).toBeNull();
		await advance(750);
		expect(screen.getByText("uwu.land/abc12")).toBeInTheDocument();
	});
});

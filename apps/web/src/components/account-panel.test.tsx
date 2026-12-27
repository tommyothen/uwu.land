import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type MeResponse, TIERS } from "@uwu/shared";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createBillingCheckout,
	createBillingPortal,
	getMe,
	UwuApiError
} from "@/lib/api";
import { AccountPanel } from "./account-panel";

const { mockGetToken } = vi.hoisted(() => ({
	mockGetToken: vi.fn(async () => "tok")
}));

vi.mock("@clerk/react-router", () => ({
	useAuth: () => ({
		isLoaded: true,
		isSignedIn: true,
		getToken: mockGetToken
	})
}));

vi.mock("@/lib/api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/api")>();
	return {
		...actual,
		createBillingCheckout: vi.fn(),
		createBillingPortal: vi.fn(),
		getMe: vi.fn()
	};
});

const getMeMock = vi.mocked(getMe);
const createBillingCheckoutMock = vi.mocked(createBillingCheckout);
const createBillingPortalMock = vi.mocked(createBillingPortal);

function freeMe(overrides: Partial<MeResponse> = {}): MeResponse {
	return {
		user_id: "user_1",
		tier: "free",
		hasBillingHistory: false,
		plan: null,
		limits: TIERS.free,
		usage: { createdToday: 14, apiKeys: 1, resetAt: null },
		...overrides
	};
}

function proMe(
	overrides: Partial<MeResponse> & Pick<MeResponse, "plan">
): MeResponse {
	return freeMe({
		tier: "pro",
		hasBillingHistory: true,
		limits: TIERS.pro,
		...overrides
	});
}

afterEach(() => {
	getMeMock.mockReset();
	createBillingCheckoutMock.mockReset();
	createBillingPortalMock.mockReset();
	window.history.replaceState(null, "", "/");
	vi.useRealTimers();
});

describe("AccountPanel", () => {
	it("shows an error when the session lookup rejects", async () => {
		mockGetToken.mockRejectedValueOnce(new Error("offline"));
		render(<AccountPanel />);

		expect(await screen.findByRole("alert")).toHaveTextContent(/try again/i);
		expect(getMeMock).not.toHaveBeenCalled();
	});

	it("renders the current tier and its limits", async () => {
		getMeMock.mockResolvedValue(freeMe());
		render(
			<StrictMode>
				<AccountPanel />
			</StrictMode>
		);

		expect(await screen.findByText(/current plan/i)).toBeInTheDocument();
		expect(screen.getAllByText(/free/i).length).toBeGreaterThan(0);
		expect(
			screen.getByText(String(TIERS.free.createPerDay))
		).toBeInTheDocument();
		expect(screen.getByText("$3/mo · $30 lifetime")).toBeInTheDocument();
		expect(
			screen.getByText(String(TIERS.pro.createPerDay))
		).toBeInTheDocument();
	});

	it("presents the launch offer with struck regular prices for free users", async () => {
		getMeMock.mockResolvedValueOnce(freeMe());
		render(<AccountPanel />);

		expect(await screen.findAllByText("Launch offer · 25% off")).toHaveLength(
			2
		);

		expect(screen.getByText(/first 1,000 customers/i)).toBeInTheDocument();

		const struck = document.querySelectorAll("s");
		const struckText = Array.from(struck).map((el) => el.textContent);
		expect(struckText).toContain("$4");
		expect(struckText).toContain("$40");

		expect(screen.getByText("$3")).toBeInTheDocument();
		expect(screen.getByText("$30")).toBeInTheDocument();

		expect(screen.getByText(/lock in/i)).toBeInTheDocument();
		expect(screen.getByText("Lifetime")).toBeInTheDocument();
	});

	it("renders Stripe checkout choices for free-tier users", async () => {
		getMeMock.mockResolvedValueOnce(freeMe());
		render(<AccountPanel />);

		expect(
			await screen.findByRole("heading", { name: /upgrade to first-class/i })
		).toBeInTheDocument();
		expect(screen.getByText(/handled securely by Stripe/i)).toBeInTheDocument();
		expect(
			screen.getByRole("button", { name: "Go First-Class, $3 a month" })
		).toBeInTheDocument();
		expect(
			screen.getByRole("button", { name: "Go First-Class for life, $30 once" })
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: /manage subscription/i })
		).not.toBeInTheDocument();
	});

	it("starts monthly checkout and redirects to the returned URL", async () => {
		getMeMock.mockResolvedValueOnce(freeMe());
		createBillingCheckoutMock.mockResolvedValueOnce({ url: "#checkout" });
		const user = userEvent.setup();
		render(<AccountPanel />);

		await user.click(
			await screen.findByRole("button", {
				name: "Go First-Class, $3 a month"
			})
		);

		expect(createBillingCheckoutMock).toHaveBeenCalledWith("tok", "monthly");
		await waitFor(() => expect(window.location.hash).toBe("#checkout"));
	});

	it("starts lifetime checkout when the lifetime card is clicked", async () => {
		getMeMock.mockResolvedValueOnce(freeMe());
		createBillingCheckoutMock.mockResolvedValueOnce({ url: "#lifetime" });
		const user = userEvent.setup();
		render(<AccountPanel />);

		await user.click(
			await screen.findByRole("button", {
				name: "Go First-Class for life, $30 once"
			})
		);

		expect(createBillingCheckoutMock).toHaveBeenCalledWith("tok", "lifetime");
		await waitFor(() => expect(window.location.hash).toBe("#lifetime"));
	});

	it("disables checkout choices while a request is pending", async () => {
		getMeMock.mockResolvedValueOnce(freeMe());
		let resolveCheckout: ((value: { url: string }) => void) | undefined;
		createBillingCheckoutMock.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveCheckout = resolve;
			})
		);
		const user = userEvent.setup();
		render(<AccountPanel />);

		const lifetime = await screen.findByRole("button", {
			name: "Go First-Class for life, $30 once"
		});
		await user.click(lifetime);

		expect(lifetime).toBeDisabled();
		expect(lifetime).toHaveTextContent(/opening checkout/i);
		expect(
			screen.getByRole("button", { name: "Go First-Class, $3 a month" })
		).toBeDisabled();
		resolveCheckout?.({ url: "#done" });
		await waitFor(() => expect(window.location.hash).toBe("#done"));
	});

	it("shows a friendly checkout error", async () => {
		getMeMock.mockResolvedValueOnce(freeMe());
		createBillingCheckoutMock.mockRejectedValueOnce(
			new UwuApiError({
				status: 502,
				code: "billing_unavailable",
				message: "Billing is temporarily unavailable."
			})
		);
		const user = userEvent.setup();
		render(<AccountPanel />);

		await user.click(
			await screen.findByRole("button", {
				name: "Go First-Class, $3 a month"
			})
		);

		expect(await screen.findByRole("alert")).toHaveTextContent(
			/billing is temporarily unavailable/i
		);
	});

	it("does not offer a portal or promise cancellation for legacy pro access", async () => {
		getMeMock.mockResolvedValueOnce(proMe({ plan: null, hasBillingHistory: false }));
		render(<AccountPanel />);
		await screen.findByText(/keeping the post office running/i);
		expect.soft(screen.queryByRole("button", { name: /manage subscription/i })).toBeNull();
		expect(screen.queryByText(/stops renewing/i)).toBeNull();
	});

	it("reports retained keys above the limit without exceeding the meter maximum", async () => {
		getMeMock.mockResolvedValueOnce(freeMe({ usage: { createdToday: 0, apiKeys: 3, resetAt: null } }));
		render(<AccountPanel />);
		const meter = await screen.findByRole("progressbar", { name: "API keys" });
		expect(meter).toHaveAttribute("aria-valuenow", "2");
		expect(meter).toHaveAttribute("aria-valuetext", "3 of 2 active");
		expect(screen.getByText("3", { selector: "span" })).toBeVisible();
	});

	it("lets a monthly subscriber manage billing and make it lifetime", async () => {
		getMeMock.mockResolvedValueOnce(proMe({ plan: "monthly" }));
		createBillingPortalMock.mockResolvedValueOnce({ url: "#portal" });
		createBillingCheckoutMock.mockResolvedValueOnce({ url: "#lifetime" });
		const user = userEvent.setup();
		render(<AccountPanel />);

		expect(
			await screen.findByText(/keeping the post office running/i)
		).toBeInTheDocument();

		const manage = screen.getByRole("button", {
			name: /manage subscription/i
		});
		await user.click(manage);
		expect(createBillingPortalMock).toHaveBeenCalledWith("tok");
		await waitFor(() => expect(window.location.hash).toBe("#portal"));

		// The upgrade is not a forfeit, and the card has to say so.
		expect(screen.getByText(/stops renewing/i)).toBeInTheDocument();
		expect(
			screen.getByText(/keep the days you\S*ve already paid for/i)
		).toBeInTheDocument();

		const makeLifetime = screen.getByText(/make it lifetime/i);
		await user.click(makeLifetime);
		expect(createBillingCheckoutMock).toHaveBeenCalledWith("tok", "lifetime");
		await waitFor(() => expect(window.location.hash).toBe("#lifetime"));
	});

	// The receipts button also matters mid-upgrade: the old subscription is still
	// active, and the portal is where this user sees it winding down.
	it("thanks lifetime owners and hides subscription management", async () => {
		getMeMock.mockResolvedValueOnce(proMe({ plan: "lifetime" }));
		createBillingPortalMock.mockResolvedValueOnce({ url: "#receipts" });
		const user = userEvent.setup();
		render(<AccountPanel />);

		expect(
			await screen.findByText(/first-class for life/i)
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: /manage subscription/i })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: /go first-class/i })
		).not.toBeInTheDocument();
		expect(
			screen.queryByText(/make it lifetime/i)
		).not.toBeInTheDocument();

		const receipts = screen.getByRole("button", {
			name: /receipts & invoices/i
		});
		await user.click(receipts);
		expect(createBillingPortalMock).toHaveBeenCalledWith("tok");
		await waitFor(() => expect(window.location.hash).toBe("#receipts"));
	});

	it("hides the receipts button for lifetime owners without billing history", async () => {
		getMeMock.mockResolvedValueOnce(proMe({ plan: "lifetime", hasBillingHistory: false }));
		render(<AccountPanel />);

		expect(
			await screen.findByText(/first-class for life/i)
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: /receipts & invoices/i })
		).not.toBeInTheDocument();
	});

	it("offers the billing portal to a lapsed free user", async () => {
		getMeMock.mockResolvedValueOnce(freeMe({ hasBillingHistory: true }));
		createBillingPortalMock.mockResolvedValueOnce({ url: "#lapsed-portal" });
		const user = userEvent.setup();
		render(<AccountPanel />);

		expect(
			await screen.findByText(/past invoices or fix a failed payment/i)
		).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Billing portal" }));

		expect(createBillingPortalMock).toHaveBeenCalledWith("tok");
		await waitFor(() => expect(window.location.hash).toBe("#lapsed-portal"));
	});

	it("polls after checkout until First-Class is fresh and clears the query", async () => {
		vi.useFakeTimers();
		window.history.replaceState(null, "", "/dashboard/account?upgraded=1");
		getMeMock
			.mockResolvedValueOnce(freeMe({ hasBillingHistory: true }))
			.mockResolvedValueOnce(proMe({ plan: "monthly" }));
		render(<AccountPanel />);

		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(
			screen.getByText(/checking your payment/i)
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: /go first-class/i })
		).not.toBeInTheDocument();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(2_000);
		});

		expect(
			screen.getByText(/keeping the post office running/i)
		).toBeInTheDocument();
		expect(window.location.search).toBe("");
	});

	it("waits for lifetime access even when the subscriber already has First-Class", async () => {
		vi.useFakeTimers();
		window.history.replaceState(null, "", "/dashboard/account?upgraded=1&plan=lifetime&keep=1");
		getMeMock
			.mockResolvedValueOnce(proMe({ plan: "yearly" }))
			.mockResolvedValueOnce(proMe({ plan: "lifetime" }));
		render(<AccountPanel />);

		await act(() => vi.advanceTimersByTimeAsync(0));
		expect(screen.getByText(/checking your payment/i)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /make it lifetime/i })).not.toBeInTheDocument();

		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(screen.getByText(/first-class for life/i)).toBeInTheDocument();
		expect(window.location.search).toBe("?keep=1");
	});

	it.each([freeMe(), freeMe({ hasBillingHistory: true }), proMe({ plan: "monthly" })])(
		"offers help without another checkout on a delayed lifetime payment from $tier (billing history $hasBillingHistory)", async (account) => {
			vi.useFakeTimers();
			window.history.replaceState(null, "", "/dashboard/account?upgraded=1&plan=lifetime");
			getMeMock.mockResolvedValue(account);
			render(<AccountPanel />);
			await act(() => vi.advanceTimersByTimeAsync(0));
			expect.soft(screen.queryByText(/payment received/i)).toBeNull();
			await act(() => vi.advanceTimersByTimeAsync(30_000));
			expect(screen.getByText(/taking longer.*refresh/i)).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: /go first-class|make it lifetime/i })).toBeNull();
			const portal = screen.queryByRole("button", { name: /billing portal|manage subscription/i });
			if (account.hasBillingHistory) expect(portal).toBeEnabled();
			else expect(portal).toBeNull();
			expect(screen.getByRole("link", { name: /contact support/i }))
				.toHaveAttribute("href", "mailto:support@uwu.land");
			const polls = getMeMock.mock.calls.length;
			await act(() => vi.advanceTimersByTimeAsync(5_000));
			expect(getMeMock).toHaveBeenCalledTimes(polls);
		}
	);

	it("surfaces how much of today's quota is used and left", async () => {
		getMeMock.mockResolvedValue(freeMe({ usage: { createdToday: 14, apiKeys: 0, resetAt: null } }));
		render(
			<StrictMode>
				<AccountPanel />
			</StrictMode>
		);

		expect(await screen.findByText("14")).toBeInTheDocument();
		// Remaining allowance: 250 - 14 = 236.
		expect(screen.getByText(/236 left/i)).toBeInTheDocument();
		expect(screen.getByText(/2 of 2 slots available/i)).toBeInTheDocument();
	});

	it("humanizes the reset time when a window is active", async () => {
		const resetAt = new Date(
			Date.now() + (3 * 60 + 20) * 60 * 1000
		).toISOString();
		getMeMock.mockResolvedValue(freeMe({ usage: { createdToday: 14, apiKeys: 1, resetAt } }));
		render(
			<StrictMode>
				<AccountPanel />
			</StrictMode>
		);

		expect(await screen.findByText(/resets in 3h/i)).toBeInTheDocument();
	});

	it("handles a null reset instant before the first link of the day", async () => {
		getMeMock.mockResolvedValue(freeMe({ usage: { createdToday: 0, apiKeys: 1, resetAt: null } }));
		render(
			<StrictMode>
				<AccountPanel />
			</StrictMode>
		);

		expect(
			await screen.findByText(/after your first link/i)
		).toBeInTheDocument();
	});

	it("renders a distinct at-limit treatment when the quota is spent", async () => {
		getMeMock.mockResolvedValue(
			freeMe({
				usage: {
					createdToday: TIERS.free.createPerDay,
					apiKeys: 1,
					resetAt: new Date(Date.now() + 60 * 60 * 1000).toISOString()
				}
			})
		);
		render(
			<StrictMode>
				<AccountPanel />
			</StrictMode>
		);

		expect(await screen.findByText(/limit reached/i)).toBeInTheDocument();
		const meter = screen.getByRole("progressbar", { name: /links today/i });
		const fill = meter.firstElementChild as HTMLElement;
		expect(fill).toHaveClass("bg-destructive");
		expect(fill.style.width).toBe("100%");
	});
});

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountPanel } from "./account-panel";
import { KeyList } from "./key-list";
import { LinkTable } from "./link-table";

const auth = vi.hoisted(() => ({
	isLoaded: true,
	isSignedIn: true,
	sessionId: "first",
	getToken: async () => "tok"
}));

vi.mock("@clerk/react-router", () => ({ useAuth: () => auth }));

afterEach(() => {
	auth.sessionId = "first";
	vi.unstubAllGlobals();
});

function pendingRead(_url: string, { signal }: RequestInit) {
	return new Promise<Response>((_, reject) => {
		signal?.addEventListener("abort", () => reject(signal.reason));
	});
}

describe("dashboard reads", () => {
	it.each([LinkTable, KeyList, AccountPanel])(
		"cancels %s on session change and unmount",
		async (Panel) => {
			const fetch = vi.fn(pendingRead);
			vi.stubGlobal("fetch", fetch);
			const { rerender, unmount } = render(<Panel />);
			await waitFor(() => expect(fetch).toHaveBeenCalledOnce());

			auth.sessionId = "second";
			rerender(<Panel />);
			await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
			expect(fetch.mock.calls[0]?.[1].signal?.aborted).toBe(true);
			expect(fetch.mock.calls[1]?.[1].signal?.aborted).toBe(false);
			expect(screen.queryByRole("alert")).toBeNull();

			unmount();
			expect(fetch.mock.calls[1]?.[1].signal?.aborted).toBe(true);
		}
	);

	it("cancels an in-flight next page when leaving the table", async () => {
		const user = userEvent.setup();
		const fetch = vi.fn(pendingRead).mockResolvedValueOnce(Response.json({
			links: [{
				slug: "aaaaa",
				short_url: "https://uwu.land/aaaaa",
				url: "https://example.com",
				clicks: 0,
				created_at: "2026-07-09T10:00:00.000Z"
			}],
			cursor: "next"
		}));
		vi.stubGlobal("fetch", fetch);
		const { unmount } = render(<LinkTable />);
		await user.click(await screen.findByRole("button", { name: /load more/i }));
		expect(fetch.mock.calls[1]?.[1].signal?.aborted).toBe(false);
		unmount();
		expect(fetch.mock.calls[1]?.[1].signal?.aborted).toBe(true);
	});
});

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKey, deleteKey, listKeys, UwuApiError } from "@/lib/api";
import DashboardKeysPage from "../../app/routes/dashboard/keys";
import { KeyList } from "./key-list";

const { mockGetToken } = vi.hoisted(() => ({
	mockGetToken: vi.fn<() => Promise<string | null>>(async () => "tok")
}));

vi.mock("@clerk/react-router", () => ({
	useAuth: () => ({ isLoaded: true, isSignedIn: true, getToken: mockGetToken })
}));

vi.mock("@/lib/api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/api")>();
	return {
		...actual,
		createKey: vi.fn(),
		listKeys: vi.fn(),
		deleteKey: vi.fn()
	};
});

const listKeysMock = vi.mocked(listKeys);
const deleteKeyMock = vi.mocked(deleteKey);

const keyRow = {
	id: "k1",
	name: "hayasaka bot",
	display_prefix: "uwu_a1B2c3D4",
	created_at: "2026-07-09T10:00:00.000Z",
	last_used_at: null
};

afterEach(() => {
	listKeysMock.mockReset();
	deleteKeyMock.mockReset();
});

describe("KeyList", () => {
	it("skips the list request if unmounted while waiting for a token", async () => {
		let resolveToken!: (token: string) => void;
		const token = new Promise<string>((resolve) => {
			resolveToken = resolve;
		});
		mockGetToken.mockReturnValueOnce(token);

		const { unmount } = render(<KeyList />);
		unmount();
		resolveToken("tok");
		await token;

		expect(listKeysMock).not.toHaveBeenCalled();
	});

	it("keeps keys created before the first page arrives without duplicating them", async () => {
		listKeysMock.mockResolvedValueOnce({ keys: [keyRow, { ...keyRow, id: "old", name: "older" }] });
		const { rerender } = render(<KeyList />);
		rerender(<KeyList prepend={keyRow} />);
		rerender(<KeyList prepend={{ ...keyRow, id: "new", name: "newest" }} />);

		expect(await screen.findByText("older")).toBeInTheDocument();
		expect(screen.getByText("newest")).toBeInTheDocument();
		expect(screen.getByText(keyRow.name)).toBeInTheDocument();
	});

	it("clears the secret and row when a late first page includes a key revoked during reveal", async () => {
		let finish!: (page: { keys: (typeof keyRow)[] }) => void;
		listKeysMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
		vi.mocked(createKey).mockResolvedValueOnce({ ...keyRow, secret: "only-once" });
		deleteKeyMock.mockResolvedValueOnce(undefined);
		const user = userEvent.setup();
		render(<MemoryRouter><DashboardKeysPage /></MemoryRouter>);
		await user.type(screen.getByLabelText(/key name/i), keyRow.name);
		await user.click(screen.getByRole("button", { name: /create key/i }));
		expect(screen.getByText("only-once")).toBeVisible();
		finish({ keys: [keyRow] });
		await user.click(await screen.findByRole("button", { name: "Revoke" }));
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		expect(screen.queryByText("only-once")).toBeNull();
		expect(screen.queryByText(keyRow.display_prefix)).toBeNull();
		expect(screen.getByText(/no api keys yet/i)).toBeVisible();
	});

	it("renders keys with prefix and never-used state", async () => {
		listKeysMock.mockResolvedValueOnce({ keys: [keyRow] });
		render(<KeyList />);

		expect(await screen.findByText("hayasaka bot")).toBeInTheDocument();
		expect(screen.getByText("uwu_a1B2c3D4")).toBeInTheDocument();
		expect(screen.getByText(/never/i)).toBeInTheDocument();
	});

	it("revokes a key after inline confirm", async () => {
		listKeysMock.mockResolvedValueOnce({ keys: [keyRow] });
		deleteKeyMock.mockResolvedValueOnce(undefined);
		const user = userEvent.setup();
		render(<KeyList />);

		await user.click(await screen.findByRole("button", { name: /revoke/i }));
		expect(deleteKeyMock).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: /confirm/i }));

		expect(deleteKeyMock).toHaveBeenCalledWith("k1", "tok");
		await waitFor(() =>
			expect(screen.queryByText("hayasaka bot")).not.toBeInTheDocument()
		);
	});

	it("keeps the key and says why when the session has expired", async () => {
		listKeysMock.mockResolvedValueOnce({ keys: [keyRow] });
		const user = userEvent.setup();
		render(<KeyList />);

		await user.click(await screen.findByRole("button", { name: /revoke/i }));
		mockGetToken.mockResolvedValueOnce(null);
		await user.click(screen.getByRole("button", { name: /confirm/i }));

		expect(await screen.findByRole("alert")).toHaveTextContent(/session expired/i);
		expect(screen.getByText("hayasaka bot")).toBeInTheDocument();
		expect(deleteKeyMock).not.toHaveBeenCalled();
	});

	it("only drops the key once the API confirms, and keeps it on an error", async () => {
		listKeysMock.mockResolvedValueOnce({ keys: [keyRow] });
		let rejectDelete: ((error: UwuApiError) => void) | undefined;
		deleteKeyMock.mockReturnValueOnce(
			new Promise((_resolve, reject) => {
				rejectDelete = reject;
			})
		);
		const user = userEvent.setup();
		render(<KeyList />);

		await user.click(await screen.findByRole("button", { name: /revoke/i }));
		await user.click(screen.getByRole("button", { name: /confirm/i }));
		expect(screen.getByText("hayasaka bot")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /revoking/i })).toBeDisabled();

		rejectDelete?.(new UwuApiError({ status: 401, code: "unauthorized", message: "No." }));
		expect(await screen.findByRole("alert")).toHaveTextContent(/signed in/i);
		expect(screen.getByText("hayasaka bot")).toBeInTheDocument();
	});

	it("shows an empty state", async () => {
		listKeysMock.mockResolvedValue({ keys: [] });
		render(
			<StrictMode>
				<KeyList />
			</StrictMode>
		);

		expect(await screen.findByText(/no api keys yet/i)).toBeInTheDocument();
	});
});

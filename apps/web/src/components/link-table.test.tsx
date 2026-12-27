import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createLink, deleteLink, listLinks } from "@/lib/api";
import DashboardLinksPage from "../../app/routes/dashboard/index";
import { LinkTable } from "./link-table";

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
		createLink: vi.fn(),
		listLinks: vi.fn(),
		deleteLink: vi.fn()
	};
});

const listLinksMock = vi.mocked(listLinks);
const deleteLinkMock = vi.mocked(deleteLink);

const rowA = {
	slug: "aaaaa",
	short_url: "https://uwu.land/aaaaa",
	url: "https://example.com/first",
	clicks: 3,
	created_at: "2026-07-09T10:00:00.000Z"
};
const rowB = {
	slug: "bbbbb",
	short_url: "https://uwu.land/bbbbb",
	url: "https://example.com/second",
	clicks: 0,
	created_at: "2026-07-08T10:00:00.000Z",
	external_ref: "discord:123"
};

afterEach(() => {
	listLinksMock.mockReset();
	deleteLinkMock.mockReset();
});

describe("LinkTable", () => {
	it("skips the list request if unmounted while waiting for a token", async () => {
		let resolveToken!: (token: string) => void;
		const token = new Promise<string>((resolve) => {
			resolveToken = resolve;
		});
		mockGetToken.mockReturnValueOnce(token);

		const { unmount } = render(<LinkTable />);
		unmount();
		resolveToken("tok");
		await token;

		expect(listLinksMock).not.toHaveBeenCalled();
	});

	it("keeps a creation ahead of a late first page", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowB] });
		const { rerender } = render(<LinkTable />);
		rerender(<LinkTable prepend={rowA} />);

		await screen.findByText("uwu.land/bbbbb");
		expect(screen.getAllByText(/uwu\.land\//)[0]).toHaveTextContent("uwu.land/aaaaa");
	});

	it("can fetch the next page after deleting the last visible link", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowA], cursor: "next" })
			.mockResolvedValueOnce({ links: [rowB] });
		deleteLinkMock.mockResolvedValueOnce(undefined);
		const user = userEvent.setup();
		render(<LinkTable />);
		await user.click(await screen.findByRole("button", { name: /delete/i }));
		await user.click(screen.getByRole("button", { name: /confirm/i }));
		expect(screen.queryByText("uwu.land/aaaaa")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: /load more/i }));
		expect(await screen.findByText("uwu.land/bbbbb")).toBeInTheDocument();
	});

	it("marks pending links and keeps deletion available without offering copy", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [{ ...rowA, publication_pending: true }] });
		render(<LinkTable />);
		expect(await screen.findByText("uwu.land/aaaaa")).toBeDisabled();
		expect(screen.getByText(/pending/i)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
	});

	it("removes the creation acknowledgement with the deleted link", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [] });
		vi.mocked(createLink).mockResolvedValueOnce(rowA);
		deleteLinkMock.mockResolvedValueOnce(undefined);
		const user = userEvent.setup();
		render(<DashboardLinksPage />);
		await user.type(screen.getByLabelText("URL"), rowA.url);
		await user.click(screen.getByRole("button", { name: "Create" }));
		expect(await screen.findByText("Created")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Delete" }));
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		expect(screen.queryByText("uwu.land/aaaaa")).not.toBeInTheDocument();
		expect(screen.queryByText("Created")).not.toBeInTheDocument();
	});

	it("renders rows from the API", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowA, rowB] });
		render(<LinkTable />);

		expect(await screen.findByText("uwu.land/aaaaa")).toBeInTheDocument();
		expect(screen.getByText("uwu.land/bbbbb")).toBeInTheDocument();
		expect(screen.getByText("discord:123")).toBeInTheDocument();
		expect(listLinksMock).toHaveBeenCalledWith("tok", undefined);
	});

	it("merges a new slug and ignores a deleted row on an overlapping page", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowA], cursor: "next" });
		let resolve!: (page: { links: (typeof rowA)[] }) => void;
		listLinksMock.mockReturnValueOnce(new Promise((finish) => { resolve = finish; }));
		deleteLinkMock.mockResolvedValueOnce(undefined);
		const user = userEvent.setup();
		const { rerender } = render(<LinkTable />);
		await user.click(await screen.findByRole("button", { name: "Load more" }));
		await user.click(screen.getByRole("button", { name: "Delete" }));
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		rerender(<LinkTable prepend={rowB} />);
		resolve({ links: [rowB, rowA] });
		await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
		expect(screen.getAllByText("uwu.land/bbbbb")).toHaveLength(1);
		expect(screen.queryByText("uwu.land/aaaaa")).not.toBeInTheDocument();
	});

	it("loads more with the cursor and appends", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowA], cursor: "cur1" });
		listLinksMock.mockResolvedValueOnce({ links: [rowB] });
		const user = userEvent.setup();
		render(<LinkTable />);

		await user.click(
			await screen.findByRole("button", { name: /load more/i })
		);

		expect(listLinksMock).toHaveBeenLastCalledWith("tok", "cur1");
		expect(await screen.findByText("uwu.land/bbbbb")).toBeInTheDocument();
		expect(screen.getByText("uwu.land/aaaaa")).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: /load more/i })
		).not.toBeInTheDocument();
	});

	it("explains a missing session when loading more links", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowA], cursor: "next" });
		const user = userEvent.setup();
		render(<LinkTable />);
		const more = await screen.findByRole("button", { name: /load more/i });
		mockGetToken.mockResolvedValueOnce(null);
		await user.click(more);

		expect(await screen.findByRole("alert")).toHaveTextContent(/session expired/i);
		expect(more).toBeEnabled();
		expect(listLinksMock).toHaveBeenCalledTimes(1);
	});

	it("offers the full link for manual copy without a clipboard", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowA] });
		const user = userEvent.setup();
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
		render(<LinkTable />);
		await user.click(await screen.findByTitle("Copy short link"));
		expect(screen.getByRole("alert")).toHaveTextContent(/select.*link/i);
		expect(screen.getByText(rowA.short_url)).toBeVisible();
	});

	it("deletes a row after inline confirm", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowA] });
		deleteLinkMock.mockResolvedValueOnce(undefined);
		const user = userEvent.setup();
		render(<LinkTable />);

		await user.click(await screen.findByRole("button", { name: /delete/i }));
		expect(deleteLinkMock).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: /confirm/i }));

		expect(deleteLinkMock).toHaveBeenCalledWith("aaaaa", "tok");
		await waitFor(() =>
			expect(screen.queryByText("uwu.land/aaaaa")).not.toBeInTheDocument()
		);
	});

	it("moves confirmation between rows and locks both during deletion", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowA, rowB] });
		let finishDelete!: () => void;
		deleteLinkMock.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				finishDelete = resolve;
			})
		);
		const user = userEvent.setup();
		render(<LinkTable />);
		const [rowOne, rowTwo] = await screen.findAllByRole("listitem");
		assert.isDefined(rowOne);
		assert.isDefined(rowTwo);
		const first = within(rowOne);
		const second = within(rowTwo);

		await user.click(first.getByText("Delete"));
		await user.click(second.getByText("Delete"));
		expect(first.getByText("Delete")).toBeEnabled();
		await user.click(second.getByText("Confirm"));
		expect(deleteLinkMock).toHaveBeenCalledWith(rowB.slug, "tok");
		expect(first.getByText("Delete")).toBeDisabled();
		expect(second.getByText("Cancel")).toBeDisabled();

		finishDelete();
		await waitFor(() => expect(first.getByText("Delete")).toBeEnabled());
		expect(screen.queryByText("uwu.land/bbbbb")).not.toBeInTheDocument();
	});

	it("keeps the row and says why when the session has expired", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowA] });
		const user = userEvent.setup();
		render(<LinkTable />);

		await user.click(await screen.findByRole("button", { name: /delete/i }));
		mockGetToken.mockResolvedValueOnce(null);
		await user.click(screen.getByRole("button", { name: /confirm/i }));

		expect(await screen.findByRole("alert")).toHaveTextContent(/session expired/i);
		expect(screen.getByText("uwu.land/aaaaa")).toBeInTheDocument();
		expect(deleteLinkMock).not.toHaveBeenCalled();
	});

	it("prepends a newly created link", async () => {
		listLinksMock.mockResolvedValueOnce({ links: [rowB] });
		const { rerender } = render(<LinkTable />);
		await screen.findByText("uwu.land/bbbbb");

		rerender(<LinkTable prepend={rowA} />);

		const links = await screen.findAllByText(/uwu\.land\//);
		expect(links[0]).toHaveTextContent("uwu.land/aaaaa");
	});

	it("shows an empty state when there are no links", async () => {
		listLinksMock.mockResolvedValue({ links: [] });
		render(
			<StrictMode>
				<LinkTable />
			</StrictMode>
		);

		expect(await screen.findByText(/no links yet/i)).toBeInTheDocument();
	});
});

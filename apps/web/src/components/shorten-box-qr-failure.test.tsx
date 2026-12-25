import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createLink } from "@/lib/api";
import { ShortenBox } from "./shorten-box";

// What an open tab sees once a deploy has replaced the hashed chunk. Its own
// file, because the mock would otherwise break every other ShortenBox test.
vi.mock("@/components/postal/qr-stamp", () => {
	throw new Error("Failed to fetch dynamically imported module");
});

vi.mock("@/lib/api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/api")>();
	return { ...actual, createLink: vi.fn() };
});

vi.mock("@/lib/motion", () => ({
	getGsap: () => null,
	loadGsap: async () => null,
	prefersReducedMotion: () => true
}));

vi.mock("@/lib/turnstile", () => ({
	useTurnstile: () => ({
		containerRef: { current: null },
		interactive: false,
		takeToken: async () => "tok_turnstile"
	})
}));

it("still shows the link and copy button when the QR stamp fails to load", async () => {
	vi.mocked(createLink).mockResolvedValueOnce({
		slug: "abc12",
		short_url: "https://uwu.land/abc12",
		url: "https://example.com/page"
	});
	render(<ShortenBox />);

	const input = screen.getByLabelText(/url/i);
	fireEvent.focus(input);
	fireEvent.change(input, { target: { value: "https://example.com/page" } });
	fireEvent.submit(input);

	expect(await screen.findByText("uwu.land/abc12")).toBeInTheDocument();
	expect(screen.getByRole("button", { name: "Copy short link" })).toBeInTheDocument();
	expect(screen.queryByRole("img", { name: /qr/i })).toBeNull();
});

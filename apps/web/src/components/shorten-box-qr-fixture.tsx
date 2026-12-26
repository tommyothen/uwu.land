import { fireEvent, render, screen } from "@testing-library/react";
import { expect, vi } from "vitest";
import { createLink } from "@/lib/api";
import { ShortenBox } from "./shorten-box";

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

export async function send(slug: string) {
	vi.mocked(createLink).mockResolvedValueOnce({
		slug,
		short_url: `https://uwu.land/${slug}`,
		url: "https://example.com/page"
	});
	const input = screen.getByLabelText(/url/i);
	fireEvent.focus(input);
	fireEvent.change(input, { target: { value: "https://example.com/page" } });
	fireEvent.submit(input);
	expect(await screen.findByText(`uwu.land/${slug}`)).toBeInTheDocument();
}

export function renderForm() {
	render(<ShortenBox />);
}

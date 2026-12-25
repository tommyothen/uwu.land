import { render, screen } from "@testing-library/react";
import { createStaticHandler, MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import * as catchAll from "./catch-all";
import ShortLinkNotFound, { loader } from "./not-found";

describe("dead letter office (404)", () => {
	it("presses the red RETURN TO SENDER stamp and points home", () => {
		render(
			<MemoryRouter>
				<ShortLinkNotFound />
			</MemoryRouter>
		);
		expect(screen.getByText("404")).toBeInTheDocument();
		expect(screen.getByText("RETURN TO SENDER")).toBeInTheDocument();
		expect(screen.getByText("NO SUCH ADDRESS")).toBeInTheDocument();
		const cta = screen.getByRole("link", { name: "Back to the post office" });
		expect(cta).toHaveAttribute("href", "/");
	});

	it.each(["/404", "/no-such-page"])("answers %s with a 404 status", async (path) => {
		const { query } = createStaticHandler([
			{ path: "/404", loader },
			{ path: "*", loader: catchAll.loader }
		]);
		const context = await query(new Request(`https://app.uwu.land${path}`));

		// `errors` stays empty: the page itself renders, not an error boundary.
		expect(context).toMatchObject({ statusCode: 404, errors: null });
	});
});

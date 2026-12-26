import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CloudField } from "./cloud-field";

describe("CloudField", () => {
	it("stretches all three decorative plates without cropping", () => {
		const { container } = render(<CloudField />);
		const svgs = container.querySelectorAll("svg");
		expect(svgs).toHaveLength(3);
		svgs.forEach((svg) => {
			expect(svg.getAttribute("viewBox")).toBe("0 370 1440 190");
			// Stretch, never slice: slicing crops the crests on wide viewports.
			expect(svg.getAttribute("preserveAspectRatio")).toBe("none");
		});
		expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
	});
});

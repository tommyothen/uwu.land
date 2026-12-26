import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Stamp } from "./stamp";

describe("Stamp", () => {
	it("is decorative and inherits its size unless explicitly sized", () => {
		const { container, rerender } = render(<Stamp />);
		const stamp = container.firstElementChild as HTMLElement;
		expect(stamp).toHaveAttribute("aria-hidden", "true");
		expect(stamp.style.getPropertyValue("--stamp-size")).toBe("");

		rerender(<Stamp size={64} />);
		expect(stamp.style.getPropertyValue("--stamp-size")).toBe("64px");
	});
});

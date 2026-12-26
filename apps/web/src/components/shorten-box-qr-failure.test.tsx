import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderForm, send } from "./shorten-box-qr-fixture";

// What an open tab sees once a deploy has replaced the hashed chunk. Its own
// file, because the mock would otherwise break every other ShortenBox test.
vi.mock("@/components/postal/qr-stamp", () => {
	throw new Error("Failed to fetch dynamically imported module");
});

it("still shows the link and copy button when the QR stamp fails to load", async () => {
	renderForm();
	await send("abc12");
	expect(screen.getByRole("button", { name: "Copy short link" })).toBeInTheDocument();
	expect(screen.queryByRole("img", { name: /qr/i })).toBeNull();
});

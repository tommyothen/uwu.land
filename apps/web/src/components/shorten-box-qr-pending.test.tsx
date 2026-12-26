import { act, fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderForm, send } from "./shorten-box-qr-fixture";

const { chunk } = vi.hoisted(() => {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { chunk: { promise, resolve } };
});

// A chunk request that stalls until the test releases it. Its own file, because
// the import is cached for good once it settles.
vi.mock("@/components/postal/qr-stamp", async () => {
	await chunk.promise;
	return { QrStamp: ({ url }: { url: string }) => <img alt={`QR for ${url}`} /> };
});

it("delivers a copyable link while the QR stalls, then draws the newest link's QR", async () => {
	const writeText = vi.fn(async () => {});
	Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
	renderForm();

	await send("first");
	const copyButton = screen.getByRole("button", { name: "Copy short link" });
	expect(copyButton).toBeEnabled();
	fireEvent.click(copyButton);
	expect(await screen.findByText("Short link copied")).toBeInTheDocument();
	expect(writeText).toHaveBeenCalledWith("https://uwu.land/first");
	expect(screen.queryByRole("img", { name: /qr/i })).toBeNull();

	fireEvent.click(screen.getByRole("button", { name: "Send another" }));
	await send("second");
	await act(async () => chunk.resolve());

	expect(await screen.findByRole("img", { name: /qr/i })).toHaveAccessibleName(
		"QR for https://uwu.land/second"
	);
});

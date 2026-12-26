import { createExecutionContext, env } from "cloudflare:test";
import { expect, it } from "vitest";
import { createApp } from "../src/worker";

it.each([
	["GET", "/"],
	["GET", "/favicon.ico"],
	["GET", "/api/v1/me"],
	["OPTIONS", "/api/v1/links"],
	["POST", "/webhooks/stripe"]
])("sets security headers on %s %s", async (method, path) => {
	const response = await createApp().fetch(
		new Request(`https://uwu.land${path}`, { method }),
		env,
		createExecutionContext()
	);
	expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(response.headers.get("X-Frame-Options")).toBe("DENY");
	expect(response.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
});

it("sets security headers on immutable redirects", async () => {
	const app = createApp();
	const location = "https://app.uwu.land/path";
	app.get("/test/redirect", () => Response.redirect(location, 307));

	const response = await app.request("/test/redirect");
	expect(response.status).toBe(307);
	expect(response.headers.get("Location")).toBe(location);
	expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(response.headers.get("X-Frame-Options")).toBe("DENY");
	expect(response.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
});

it("overrides route policy while preserving the stream and cookies", async () => {
	const app = createApp();
	const body = new Response("streamed").body;
	app.get("/test/stream", () => new Response(body, {
		headers: [
			["X-Frame-Options", "SAMEORIGIN"],
			["Set-Cookie", "a=1"],
			["Set-Cookie", "b=2"]
		]
	}));

	const response = await app.request("/test/stream");
	expect(response.headers.get("X-Frame-Options")).toBe("DENY");
	expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
	expect(response.body).toBe(body);
	expect(await response.text()).toBe("streamed");
});

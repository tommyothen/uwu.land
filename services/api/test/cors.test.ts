import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { workerFetch } from "./helpers/worker";

const devOrigin = "http://localhost:3000";

const dashboard = "https://app.uwu.land";

function preflight(origin: string): Request {
	return new Request("https://uwu.land/api/v1/links", {
		method: "OPTIONS",
		headers: {
			Origin: origin,
			"Access-Control-Request-Method": "POST"
		}
	});
}

describe("CORS on /api/v1", () => {
	it.each([
		{ origin: dashboard, configured: undefined, allowed: true },
		{ origin: dashboard, configured: devOrigin, allowed: true },
		{ origin: devOrigin, configured: devOrigin, allowed: true },
		{ origin: devOrigin, configured: undefined, allowed: false },
		{ origin: devOrigin, configured: "", allowed: false },
		{ origin: "https://evil.example", configured: devOrigin, allowed: false }
	])("$origin with CORS_DEV_ORIGIN=$configured", async ({ origin, configured, allowed }) => {
		const response = await workerFetch(
			preflight(origin),
			{ ...env, CORS_DEV_ORIGIN: configured },
			createExecutionContext()
		);
		expect(response.headers.get("access-control-allow-origin")).toBe(allowed ? origin : null);
		if (allowed) expect(response.headers.get("access-control-max-age")).toBe("7200");
	});
});

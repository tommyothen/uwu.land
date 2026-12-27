import {
	createExecutionContext,
	env,
	waitOnExecutionContext
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ABUSE_THRESHOLD, isIpBlocked, recordBannedAttempt } from "../src/abuse";
import type { Env } from "../src/worker";
import { resetD1 } from "./helpers/d1";
import { clearKv } from "./helpers/kv";
import { workerFetch } from "./helpers/worker";

describe("redirects", () => {
	beforeEach(async () => {
		await resetD1(env.DB);
		await clearKv(env.UWU);
	});

	it("redirects hits to the stored URL and counts them on top of the D1 total", async () => {
		await env.UWU.put("abcde", "https://example.com/a");
		await env.DB.prepare("INSERT INTO links (slug, url, source, clicks, created_at) VALUES (?, ?, ?, ?, 0)")
			.bind("abcde", "https://example.com/a", "web-anon", 1).run();
		const ctx = createExecutionContext();

		const response = await workerFetch(
			new Request("https://uwu.land/abcde", {
				headers: { Referer: "https://ref.example/path" }
			}),
			env as Env,
			ctx
		);

		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("https://example.com/a");
		await waitOnExecutionContext(ctx);
		expect(await env.CLICK_COUNTER.getByName("abcde").clicks("abcde")).toBe(2);
	});

	it("still redirects but stops counting after 10 hits per IP per slug a minute", async () => {
		await env.UWU.put("hammer", "https://example.com/h");
		await env.DB.prepare("INSERT INTO links (slug, url, source, created_at) VALUES (?, ?, 'web-anon', 0)")
			.bind("hammer", "https://example.com/h").run();
		const hit = async (ip: string) => {
			const ctx = createExecutionContext();
			const response = await workerFetch(
				new Request("https://uwu.land/hammer", {
					cf: {},
					headers: { "CF-Connecting-IP": ip }
				}),
				env as Env,
				ctx
			);
			await waitOnExecutionContext(ctx);
			return response.status;
		};

		for (let i = 0; i < 12; i++) {
			expect(await hit("198.51.100.7")).toBe(302);
		}
		expect(await hit("198.51.100.8")).toBe(302);
		expect(await env.CLICK_COUNTER.getByName("hammer").clicks("hammer")).toBe(11);
	});

	it("still counts a redirect when Analytics Engine throws", async () => {
		await env.UWU.put("offline", "https://example.com/a");
		await env.DB.prepare("INSERT INTO links (slug, url, source, created_at) VALUES (?, ?, 'web-anon', 0)")
			.bind("offline", "https://example.com/a").run();
		const ctx = createExecutionContext();
		const response = await workerFetch(
			new Request("https://uwu.land/offline"),
			{
				...env,
				CLICK_EVENTS: {
					writeDataPoint() {
						throw new Error("Analytics unavailable");
					}
				}
			} as Env,
			ctx
		);

		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("https://example.com/a");
		await waitOnExecutionContext(ctx);
		expect(await env.CLICK_COUNTER.getByName("offline").clicks("offline")).toBe(1);
	});

	it("redirects hits for IPs blocked from creating links", async () => {
		await env.UWU.put("abcde", "https://example.com/a");
		const ip = "203.0.113.70";
		for (let i = 0; i < ABUSE_THRESHOLD; i++) {
			await recordBannedAttempt(env.ENFORCEMENT, ip);
		}
		expect(await isIpBlocked(env.ENFORCEMENT, ip)).toBe(true);
		const ctx = createExecutionContext();

		const response = await workerFetch(
			new Request("https://uwu.land/abcde", {
				cf: {},
				headers: { "CF-Connecting-IP": ip }
			}),
			env as Env,
			ctx
		);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("https://example.com/a");
	});

	it("redirects misses to the app 404 page", async () => {
		const response = await workerFetch(
			new Request("https://uwu.land/missing"),
			env as Env,
			createExecutionContext()
		);

		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("https://app.uwu.land/404");
	});

	it("never treats bookkeeping keys as slugs", async () => {
		await env.UWU.put("ratelimit:anon:1.2.3.4", JSON.stringify({ count: 3, resetAt: 1 }));

		const response = await workerFetch(
			new Request("https://uwu.land/ratelimit%3Aanon%3A1.2.3.4"),
			env as Env,
			createExecutionContext()
		);

		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("https://app.uwu.land/404");
	});

	it("returns a 404 for unknown API paths", async () => {
		const response = await workerFetch(
			new Request("https://uwu.land/api/nope"),
			env as Env,
			createExecutionContext()
		);

		expect(response.status).toBe(404);
		expect(response.headers.get("location")).toBeNull();
	});
});

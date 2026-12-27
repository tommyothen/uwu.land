import { createExecutionContext, env, runDurableObjectAlarm } from "cloudflare:test";
import { Hono } from "hono";
import { beforeAll, expect, it } from "vitest";
import { linkStats } from "../src/links";
import type { Env } from "../src/worker";
import { resetD1 } from "./helpers/d1";

const app = new Hono<{ Bindings: Env }>().get("/stats/:slug", linkStats);

// Stats read the click counter, which seeds itself from D1.
beforeAll(() => resetD1(env.DB));

it("limits public stats, including missing slugs, to 60 requests per IP", async () => {
	await env.UWU.put("stats-test", "https://example.com");
	await env.DB.prepare("INSERT INTO links (slug, url, source, created_at) VALUES ('stats-test', 'https://example.com', 'web-anon', 0)").run();
	const request = (ip: string, slug = "stats-test") => app.fetch(new Request(`https://uwu.land/stats/${slug}`, {
		cf: {}, headers: { "CF-Connecting-IP": ip }
	}), env as Env, createExecutionContext());
	for (let i = 0; i < 60; i++) {
		expect((await request("192.0.2.60", i % 2 ? "missing" : "stats-test")).status).toBe(i % 2 ? 404 : 200);
	}
	const denied = await request("192.0.2.60");
	expect(denied.status).toBe(429);
	expect(Number(denied.headers.get("Retry-After"))).toBeGreaterThan(0);
	expect((await request("192.0.2.61")).status).toBe(200);
});

it("shares the stats quota across spoofed direct-request IPs", async () => {
	for (let i = 0; i < 61; i++) {
		const response = await app.fetch(new Request("https://uwu.land/stats/missing", {
			headers: { "CF-Connecting-IP": `192.0.2.${i}` }
		}), env as Env, createExecutionContext());
		expect(response.status).toBe(i < 60 ? 404 : 429);
	}
});

it("does not report a reset count for a KV-only redirect after the alarm", async () => {
	const slug = "kv-only";
	await env.UWU.put(slug, "https://example.com/");
	const counter = env.CLICK_COUNTER.getByName(slug);
	await counter.increment(slug);
	const stats = () => app.fetch(new Request(`https://uwu.land/stats/${slug}`, {
		cf: {}, headers: { "CF-Connecting-IP": "192.0.2.201" }
	}), env, createExecutionContext());
	const before = await stats();
	expect(await runDurableObjectAlarm(counter)).toBe(true);
	const after = await stats();
	const unavailable = { status: 503, code: "stats_unavailable" };
	expect([await before.json(), await after.json()]).toMatchObject([unavailable, unavailable]);
	expect(await env.DB.prepare("SELECT 1 FROM links WHERE slug = ?").bind(slug).first()).toBeNull();
});

it("reports the live counter total, including hits not yet flushed to D1", async () => {
	await env.UWU.put("stats-live", "https://example.com");
	await env.DB.prepare("INSERT INTO links (slug, url, source, clicks, created_at) VALUES (?, ?, ?, ?, 0)")
		.bind("stats-live", "https://example.com", "web-anon", 4).run();
	await env.CLICK_COUNTER.getByName("stats-live").increment("stats-live");
	const response = await app.fetch(new Request("https://uwu.land/stats/stats-live", {
		cf: {}, headers: { "CF-Connecting-IP": "192.0.2.200" }
	}), env as Env, createExecutionContext());
	await expect(response.json()).resolves.toEqual({ slug: "stats-live", clicks: 5 });
});

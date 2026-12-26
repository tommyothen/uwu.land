import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { isBannedHostname, isBannedPath } from "../src/banned";
import { clearKv } from "./helpers/kv";

describe("isBannedHostname", () => {
	beforeEach(async () => {
		await clearKv(env.UWU);
	});

	it("matches the exact host and its parent domains", async () => {
		await env.UWU.put("banned:example.com", "1");

		expect(await isBannedHostname(env.UWU, "example.com")).toBe(true);
		expect(await isBannedHostname(env.UWU, "sub.deep.example.com")).toBe(true);
		expect(await isBannedHostname(env.UWU, "EXAMPLE.COM")).toBe(true);
	});

	it("picks up an empty ban added between creation and publication", async () => {
		const host = "www.Example.COM";
		expect(await isBannedHostname(env.UWU, host)).toBe(false);
		await env.UWU.put("banned:example.com", "");
		expect(await isBannedHostname(env.UWU, host)).toBe(true);
		expect(await isBannedHostname(env.UWU, "example.com")).toBe(true);
	});

	it("leaves unrelated hosts alone", async () => {
		await env.UWU.put("banned:example.com", "1");

		expect(await isBannedHostname(env.UWU, "notexample.com")).toBe(false);
		expect(await isBannedHostname(env.UWU, "example.com.evil.test")).toBe(false);
	});

	it("never matches a bare final label", async () => {
		await env.UWU.put("banned:com", "1");

		expect(await isBannedHostname(env.UWU, "example.com")).toBe(false);
		expect(await isBannedHostname(env.UWU, "sub.example.com")).toBe(false);
		expect(await isBannedHostname(env.UWU, "com")).toBe(false);
	});

	it("only walks the last five labels of a deep host", async () => {
		await env.UWU.put("banned:d.c.b.example.com", "1");
		await env.UWU.put("banned:e.d.c.b.example.com", "1");

		expect(await isBannedHostname(env.UWU, "x.y.z.d.c.b.example.com")).toBe(true);
		await env.UWU.delete("banned:d.c.b.example.com");
		expect(await isBannedHostname(env.UWU, "e.d.c.b.example.com")).toBe(false);
	});

	it("still matches a banned literal IP address", async () => {
		await env.UWU.put("banned:198.51.100.7", "1");

		expect(await isBannedHostname(env.UWU, "198.51.100.7")).toBe(true);
		expect(await isBannedHostname(env.UWU, "198.51.100.8")).toBe(false);
	});
});

describe("isBannedPath", () => {
	it("decodes up to three layers before resolving dot segments", () => {
		let path = "/x%2f..%2f%77qamhcsom";
		for (let layer = 1; layer <= 3; layer++) {
			expect(isBannedPath(path)).toBe(true);
			path = encodeURIComponent(path);
		}
		expect(isBannedPath(path)).toBe(false);
	});
	it("retains the last decoded path when an escape is malformed", () => {
		expect(isBannedPath("/%/../wqamhcsom")).toBe(true);
		expect(isBannedPath("/%25%2f..%2fwqamhcsom")).toBe(true);
	});
	it("matches a campaign path regardless of case or trailing slash", () => {
		expect(isBannedPath("/wqamhcsom")).toBe(true);
		expect(isBannedPath("/WQAMHCSOM/")).toBe(true);
	});

	it("sees through percent-encoding and doubled slashes", () => {
		expect(isBannedPath("/%77qamhcsom")).toBe(true);
		expect(isBannedPath("//wqamhcsom//")).toBe(true);
		expect(isBannedPath("/%2Fwqamhcsom")).toBe(true);
	});

	it("resolves dot segments hidden behind encoded slashes", () => {
		expect(isBannedPath("/x%2f..%2fwqamhcsom")).toBe(true);
		expect(isBannedPath("/wqamhcsom%2f.")).toBe(true);
	});

	it("checks the raw path when percent-decoding fails", () => {
		expect(isBannedPath("/%E0%A4%A/../wqamhcsom")).toBe(true);
		expect(isBannedPath("/wqamhcsom/%/..")).toBe(true);
		expect(isBannedPath("/%/../safe")).toBe(false);
	});

	it("ignores malformed percent-encoding", () => {
		expect(isBannedPath("/%E0%A4%A")).toBe(false);
	});

	it("leaves other paths alone", () => {
		expect(isBannedPath("/")).toBe(false);
		expect(isBannedPath("/wqamhcsom/extra")).toBe(false);
		expect(isBannedPath("/docs/wqamhcsom")).toBe(false);
	});
});

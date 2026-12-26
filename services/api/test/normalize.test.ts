import { describe, expect, it } from "vitest";
import { normalizeUrl } from "../src/normalize";

describe("normalizeUrl", () => {
	it.each([
		["HTTPS://EXAMPLE.com/", "https://example.com"],
		["https://EXAMPLE.com/Mixed/Path?q=KeepMe", "https://example.com/Mixed/Path?q=KeepMe"],
		["https://example.com/app#/a", "https://example.com/app#/a"],
		["https://example.com/#/a/", "https://example.com#/a/"],
		["https://example.com/#/a", "https://example.com#/a"],
		["https://example.com/path?q=1#", "https://example.com/path?q=1"],
		["https://example.com:443/path", "https://example.com/path"],
		["http://example.com:80/path", "http://example.com/path"],
		["https://example.com./path", "https://example.com/path"],
		["https://SUB.example.com../", "https://sub.example.com"],
		["https://example.com/", "https://example.com"],
		["https://example.com/path/", "https://example.com/path/"]
	])("normalises %s to %s", (input, expected) => {
		expect(normalizeUrl(input)).toBe(expected);
	});
});

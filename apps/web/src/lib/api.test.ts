import { type MeResponse, TIERS } from "@uwu/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBillingCheckout,
	createBillingPortal,
	createKey,
	createLink,
	deleteKey,
	deleteLink,
	getMe,
	listKeys,
	listLinks,
	UwuApiError
} from "./api";

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" }
	});
}

beforeEach(() => {
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	fetchMock.mockReset();
	vi.unstubAllGlobals();
});

function lastRequest(): { url: string; init: RequestInit } {
	const call = fetchMock.mock.calls.at(-1);
	if (!call) {
		throw new Error("fetch was not called");
	}
	return { url: call[0] as string, init: (call[1] ?? {}) as RequestInit };
}

describe("createLink", () => {
	it("POSTs anonymously without an Authorization header", async () => {
		const created = {
			slug: "abc12",
			short_url: "https://uwu.land/abc12",
			url: "https://example.com"
		};
		fetchMock.mockResolvedValueOnce(jsonResponse(created, 201));

		const result = await createLink({ url: "https://example.com" }, null);

		const { url, init } = lastRequest();
		expect(url).toBe("https://uwu.land/api/v1/links");
		expect(init.method).toBe("POST");
		expect(new Headers(init.headers).has("Authorization")).toBe(false);
		expect(JSON.parse(init.body as string)).toEqual({
			url: "https://example.com"
		});
		expect(result).toEqual(created);
	});

	it("sends a Bearer token when provided", async () => {
		fetchMock.mockResolvedValueOnce(jsonResponse({}, 201));

		await createLink({ url: "https://e.com", slug: "mine" }, "jwt-token");

		const { init } = lastRequest();
		expect(new Headers(init.headers).get("Authorization")).toBe(
			"Bearer jwt-token"
		);
	});

	it("throws UwuApiError with the envelope code on failure", async () => {
		fetchMock.mockResolvedValueOnce(
			jsonResponse(
				{ status: 409, code: "slug_taken", message: "Slug is already taken." },
				409
			)
		);

		const request = createLink({ url: "https://e.com" }, null);
		await expect(request).rejects.toBeInstanceOf(UwuApiError);
		await expect(request).rejects.toMatchObject({ code: "slug_taken", message: "Slug is already taken." });
	});

	it("keeps retry_after from a rate-limited envelope", async () => {
		fetchMock.mockResolvedValueOnce(
			jsonResponse(
				{ status: 429, code: "rate_limited", message: "Slow down.", retry_after: 42 },
				429
			)
		);

		const request = createLink({ url: "https://e.com" }, null);
		await expect(request).rejects.toMatchObject({ error: { retry_after: 42 } });
	});

	it("keeps the message but not the code of an envelope from a newer API", async () => {
		fetchMock.mockResolvedValueOnce(
			jsonResponse({ status: 418, code: "brand_new", message: "New thing." }, 418)
		);

		const request = createLink({ url: "https://e.com" }, null);
		await expect(request).rejects.toMatchObject({ code: "unknown", message: "New thing." });
	});

	it("throws a generic UwuApiError when the body is not an envelope", async () => {
		fetchMock.mockResolvedValueOnce(new Response("boom", { status: 500 }));

		const request = createLink({ url: "https://e.com" }, null);
		await expect(request).rejects.toBeInstanceOf(UwuApiError);
		await expect(request).rejects.toMatchObject({ code: "unknown" });
	});
});

describe("listLinks", () => {
	it("GETs with the token and no cursor by default", async () => {
		fetchMock.mockResolvedValueOnce(jsonResponse({ links: [] }));

		await listLinks("tok");

		const { url, init } = lastRequest();
		expect(url).toBe("https://uwu.land/api/v1/links");
		expect(init.method).toBe("GET");
		expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok");
	});

	it("wires the cursor as a query parameter", async () => {
		fetchMock.mockResolvedValueOnce(jsonResponse({ links: [] }));

		await listLinks("tok", "abc+/=cursor");

		const { url } = lastRequest();
		expect(url).toBe(
			"https://uwu.land/api/v1/links?cursor=abc%2B%2F%3Dcursor"
		);
	});
});

describe("deleteLink", () => {
	it("resolves void on 204", async () => {
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));

		await expect(deleteLink("abc12", "tok")).resolves.toBeUndefined();

		const { url, init } = lastRequest();
		expect(url).toBe("https://uwu.land/api/v1/links/abc12");
		expect(init.method).toBe("DELETE");
	});
});

describe("keys and me", () => {
	it("getMe returns the parsed body", async () => {
		const me: MeResponse = {
			user_id: "user_1",
			tier: "free",
			hasBillingHistory: false,
			plan: null,
			limits: TIERS.free,
			usage: { createdToday: 0, apiKeys: 1, resetAt: null }
		};
		fetchMock.mockResolvedValueOnce(jsonResponse(me));

		expect(await getMe("tok")).toEqual(me);
		expect(lastRequest().url).toBe("https://uwu.land/api/v1/me");
	});

	it("createKey POSTs the name and returns the secret payload", async () => {
		const created = {
			id: "k1",
			name: "bot",
			secret: "uwu_secret",
			display_prefix: "uwu_secret12"
		};
		fetchMock.mockResolvedValueOnce(jsonResponse(created, 201));

		expect(await createKey({ name: "bot" }, "tok")).toEqual(created);
		const { url, init } = lastRequest();
		expect(url).toBe("https://uwu.land/api/v1/keys");
		expect(init.method).toBe("POST");
		expect(JSON.parse(init.body as string)).toEqual({ name: "bot" });
	});

	it("listKeys GETs /keys", async () => {
		fetchMock.mockResolvedValueOnce(jsonResponse({ keys: [] }));

		expect(await listKeys("tok")).toEqual({ keys: [] });
		const { url, init } = lastRequest();
		expect(url).toBe("https://uwu.land/api/v1/keys");
		expect(init.method).toBe("GET");
	});

	it("deleteKey resolves void on 204", async () => {
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));

		await expect(deleteKey("k1", "tok")).resolves.toBeUndefined();
		const { url, init } = lastRequest();
		expect(url).toBe("https://uwu.land/api/v1/keys/k1");
		expect(init.method).toBe("DELETE");
	});
});

describe("billing", () => {
	it("creates checkout with the requested cadence and session token", async () => {
		fetchMock.mockResolvedValueOnce(
			jsonResponse({ url: "https://checkout.stripe.com/c/pay_test" })
		);

		expect(await createBillingCheckout("tok", "lifetime")).toEqual({
			url: "https://checkout.stripe.com/c/pay_test"
		});
		const { url, init } = lastRequest();
		expect(url).toBe("https://uwu.land/api/v1/billing/checkout");
		expect(init.method).toBe("POST");
		expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok");
		expect(JSON.parse(init.body as string)).toEqual({ cadence: "lifetime" });
	});

	it("creates a portal session without a request body", async () => {
		fetchMock.mockResolvedValueOnce(
			jsonResponse({ url: "https://billing.stripe.com/p/session_test" })
		);

		expect(await createBillingPortal("tok")).toEqual({
			url: "https://billing.stripe.com/p/session_test"
		});
		const { url, init } = lastRequest();
		expect(url).toBe("https://uwu.land/api/v1/billing/portal");
		expect(init.method).toBe("POST");
		expect(init.body).toBeUndefined();
	});
});

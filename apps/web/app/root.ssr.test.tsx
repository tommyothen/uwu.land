// @vitest-environment node
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { useHasSession } from "@/lib/session";
import App, { Layout } from "./root";

// Runs under node because the static branch keys off import.meta.env.SSR, which
// is false under jsdom.

vi.mock("./clerk-shell", () => ({
	default: ({ children }: { children: ReactNode }) => children
}));

const { matches } = vi.hoisted(() => ({ matches: { value: [{ id: "root" }] } }));

vi.mock("react-router", () => ({
	Links: () => null,
	Meta: () => null,
	Outlet: () => <p>{useHasSession() ? "signed-in content" : "signed-out content"}</p>,
	Scripts: () => <script src="/entry.client.js" />,
	ScrollRestoration: () => null,
	useMatches: () => matches.value
}));

type AppProps = Parameters<typeof App>[0];

function renderDocument(routeId: string, hasSession = false): string {
	matches.value = [{ id: "root" }, { id: routeId }];
	return renderToString(
		<Layout>
			<App {...({ loaderData: { hasSession } } as AppProps)} />
		</Layout>
	);
}

describe("server-rendered documents", () => {
	it("sends a static route with the theme script and no client bundle", () => {
		const html = renderDocument("routes/docs");
		expect(html).toContain("signed-out content");
		expect(html).toContain("[data-theme-toggle]");
		expect(html).not.toContain("/entry.client.js");
	});

	it("keeps the client bundle on the landing page", () => {
		expect(renderDocument("routes/home")).toContain("/entry.client.js");
	});

	it("sends a signed-in visitor's static route complete, with no Clerk boundary to wait on", () => {
		// The lazy Clerk shell would leave only its null fallback in this string.
		expect(renderDocument("routes/docs", true)).toContain("signed-in content");
		expect(renderDocument("routes/home", true)).not.toContain("signed-in content");
	});
});

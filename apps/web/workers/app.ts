import { createRequestHandler } from "react-router";
import { withSecurityHeaders } from "./security-headers";

type Env = Record<string, never>;

const loadBuild = () => import("virtual:react-router/server-build");

// A build callback lets HMR pick up edits, but derives routes on every request.
let requestHandler = import.meta.env.PROD
	? undefined
	: createRequestHandler(loadBuild, import.meta.env.MODE);

export default {
	// Headers go on here rather than in entry.server.tsx: that entry only runs
	// for successful document SSR, so it would miss `.data` single-fetch
	// responses, loader/action redirects, Clerk's handshake redirects, and any
	// error response thrown before render. Everything the worker answers passes
	// through this one point.
	async fetch(request) {
		if (!requestHandler) {
			// The build imports this entry. Load it after startup, then let the
			// first cold request to resume initialise the handler for this isolate.
			const build = await loadBuild();
			requestHandler ??= createRequestHandler(build, import.meta.env.MODE);
		}
		return withSecurityHeaders(await requestHandler(request));
	}
} satisfies ExportedHandler<Env>;

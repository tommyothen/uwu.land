import type { Context } from "hono";
import {
	AuthError,
	type AuthOptions,
	type AuthPrincipal,
	resolveAuth
} from "./auth";
import { errorResponse } from "./errors";
import type { Env } from "./worker";

type SessionPrincipal = Extract<AuthPrincipal, { kind: "session" }>;

export async function authOrResponse(
	c: Context<{ Bindings: Env }>,
	options?: AuthOptions
): Promise<AuthPrincipal | Response> {
	try {
		return await resolveAuth(c.req.raw, c.env, c.executionCtx, options);
	} catch (error) {
		if (error instanceof AuthError) {
			return errorResponse(401, "unauthorized", "Unauthorized.");
		}
		throw error;
	}
}

export async function requireAuth(
	c: Context<{ Bindings: Env }>,
	options?: AuthOptions
): Promise<Exclude<AuthPrincipal, { kind: "anon" }> | Response> {
	const auth = await authOrResponse(c, options);
	if (auth instanceof Response) {
		return auth;
	}
	if (auth.kind === "anon") {
		return errorResponse(401, "unauthorized", "Authentication required.");
	}
	return auth;
}

export async function requireSession(
	c: Context<{ Bindings: Env }>,
	options: { auth?: AuthOptions },
	apiKeyMessage: string
): Promise<SessionPrincipal | Response> {
	const auth = await requireAuth(c, options.auth);
	if (auth instanceof Response) {
		return auth;
	}
	if (auth.kind === "key") {
		return errorResponse(403, "forbidden", apiKeyMessage);
	}
	return auth;
}

/** Parses a request body (or raw body text) as JSON, or null when it is not. */
export async function readJson(input: Request | string): Promise<unknown> {
	try {
		return typeof input === "string" ? JSON.parse(input) : await input.json();
	} catch {
		return null;
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

// Signature verification buffers the body. Ignore absent or malformed lengths
// so intermediaries cannot accidentally prevent delivery of a valid webhook.
export function declaredBodyTooLarge(header: string | undefined): boolean {
	const declared = Number(header);
	return Number.isFinite(declared) && declared > 1_048_576;
}

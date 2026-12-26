import { apiKeys } from "@uwu/db/schema";
import {
	type ApiKeySummary,
	type CreateKeyResponse,
	type ListKeysResponse,
	TIERS
} from "@uwu/shared";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import * as z from "zod";
import type { AuthOptions } from "./auth";
import { errorResponse } from "./errors";
import { generateApiKey } from "./keys";
import { DurableObjectFixedWindow } from "./rate-limit";
import { readJson, requireSession } from "./request-utils";
import type { Env } from "./worker";

const createKeySchema = z.object({
	name: z.string().trim().min(1).max(80)
});

export interface KeyRouteOptions {
	auth?: AuthOptions;
}

export async function createKey(
	c: Context<{ Bindings: Env }>,
	options: KeyRouteOptions = {}
): Promise<Response> {
	const auth = await requireSession(c, options, "API keys cannot manage keys.");
	if (auth instanceof Response) {
		return auth;
	}

	const rateLimit = await new DurableObjectFixedWindow(
		c.env.ENFORCEMENT,
		10,
		60
	).limit(`keys:user:${auth.userId}`);
	if (!rateLimit.allowed) {
		return errorResponse(
			429,
			"rate_limited",
			"Rate limit exceeded.",
			rateLimit.retryAfterSeconds
		);
	}

	const body = await readJson(c.req.raw);
	const parsed = createKeySchema.safeParse(body);
	if (!parsed.success) {
		return errorResponse(400, "invalid_body", "Invalid request body.");
	}

	const generated = await generateApiKey();
	const id = crypto.randomUUID();
	const inserted = await c.env.DB.prepare(
		`INSERT INTO api_keys (
			id, user_id, name, key_hash, display_prefix, created_at
		)
		SELECT ?, ?, ?, ?, ?, unixepoch()
		WHERE (
			SELECT count(*)
			FROM api_keys
			WHERE user_id = ? AND revoked_at IS NULL
		) < ?`
	)
		.bind(
			id,
			auth.userId,
			parsed.data.name,
			generated.hash,
			generated.displayPrefix,
			auth.userId,
			TIERS[auth.tier].apiKeys
		)
		.run();
	if (inserted.meta.changes === 0) {
		return errorResponse(409, "key_limit", "API key limit reached.");
	}

	return Response.json(
		{
			id,
			name: parsed.data.name,
			secret: generated.secret,
			display_prefix: generated.displayPrefix
		} satisfies CreateKeyResponse,
		{ status: 201 }
	);
}

export async function listKeys(
	c: Context<{ Bindings: Env }>,
	options: KeyRouteOptions = {}
): Promise<Response> {
	const auth = await requireSession(c, options, "API keys cannot manage keys.");
	if (auth instanceof Response) {
		return auth;
	}

	// Older inserts used Date.now(). Keep their precision and sort both units together.
	const createdAtMs = sql<number>`CASE WHEN ${apiKeys.createdAt} >= 1000000000000
		THEN ${apiKeys.createdAt} ELSE ${apiKeys.createdAt} * 1000 END`;
	const rows = await drizzle(c.env.DB)
		.select({
			id: apiKeys.id,
			name: apiKeys.name,
			displayPrefix: apiKeys.displayPrefix,
			createdAtMs,
			lastUsedAt: apiKeys.lastUsedAt
		})
		.from(apiKeys)
		.where(and(eq(apiKeys.userId, auth.userId), isNull(apiKeys.revokedAt)))
		.orderBy(desc(createdAtMs))
		.all();

	return Response.json({
		keys: rows.map((row) => ({
			id: row.id,
			name: row.name,
			display_prefix: row.displayPrefix,
			created_at: new Date(row.createdAtMs).toISOString(),
			last_used_at: row.lastUsedAt?.toISOString() ?? null
		} satisfies ApiKeySummary))
	} satisfies ListKeysResponse);
}

export async function deleteKey(
	c: Context<{ Bindings: Env }, "/api/v1/keys/:id">,
	options: KeyRouteOptions = {}
): Promise<Response> {
	const auth = await requireSession(c, options, "API keys cannot manage keys.");
	if (auth instanceof Response) {
		return auth;
	}

	const id = c.req.param("id");

	const [revoked] = await drizzle(c.env.DB)
		.update(apiKeys)
		.set({ revokedAt: sql`coalesce(${apiKeys.revokedAt}, unixepoch())` })
		.where(and(eq(apiKeys.id, id), eq(apiKeys.userId, auth.userId)))
		.returning({ id: apiKeys.id })
		.all();
	if (revoked === undefined) {
		return errorResponse(404, "not_found", "API key not found.");
	}

	return new Response(null, { status: 204 });
}

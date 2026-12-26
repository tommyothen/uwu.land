import { links as linksTable } from "@uwu/db/schema";
import {
	ANON_KEYLESS_CREATE_PER_DAY,
	type CreateLinkResponse,
	type LinkSummary,
	type ListLinksResponse,
	TIERS
} from "@uwu/shared";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { getDomain } from "tldts";
import * as z from "zod";
import { clientIp, ipKey, isIpBlocked, recordBannedAttempt } from "./abuse";
import { isAccountOnlyDestination } from "./account-only";
import {
	AuthError,
	type AuthOptions,
	type AuthPrincipal,
	resolveAuth
} from "./auth";
import { isBannedHostname, isBannedPath } from "./banned";
import {
	configuredLifetimePriceIds,
	configuredPriceIds,
	ENTITLING_STATUS_SQL
} from "./billing-shared";
import { errorResponse } from "./errors";
import { hashKey } from "./keys";
import { reconcileLink } from "./link-reconciliation";
import { canonicalHostname, normalizeUrl } from "./normalize";
import { DurableObjectFixedWindow } from "./rate-limit";
import { readJson } from "./request-utils";
import {
	generateSlug,
	type IdGenerator,
	isReservedSlug,
	isValidCustomSlug,
	SLUG_RE
} from "./slugs";
import { anonymousTier } from "./turnstile";
import type { Env } from "./worker";

const createLinkSchema = z.object({
	url: z.string().max(2048).url(),
	slug: z.string().optional(),
	external_ref: z.string().max(64).optional(),
	turnstile_token: z.string().max(2048).optional()
});

const CREATE_WINDOW_SECONDS = 86_400;
const LIST_PAGE_SIZE = 25;
const ANON_CREATE_ATTEMPTS = 3;
const RANDOM_SLUG_ATTEMPTS = 20;
const MAX_HOST_LABELS = 10;
const ANON_DOMAIN_CREATES_PER_DAY = 10;

type AuthenticatedPrincipal = Extract<
	AuthPrincipal,
	{ kind: "key" | "session" }
>;
type LinkRow = typeof linksTable.$inferSelect;
type NewLink = typeof linksTable.$inferInsert;

const summaryColumns = {
	slug: linksTable.slug,
	url: linksTable.url,
	clicks: linksTable.clicks,
	createdAt: linksTable.createdAt,
	externalRef: linksTable.externalRef
};
type LinkSummaryRow = Pick<LinkRow, keyof typeof summaryColumns>;

export interface LinkHandlersOptions {
	generateId?: IdGenerator;
	auth?: AuthOptions;
	createPerDayLimit?: number;
}

export async function createLink(
	c: Context<{ Bindings: Env }>,
	options: LinkHandlersOptions = {}
): Promise<Response> {
	const auth = await authOrResponse(c, options.auth);
	if (auth instanceof Response) {
		return auth;
	}
	// Set by hand with `pnpm suspend`; existing links are left to purge:owner.
	if (auth.kind !== "anon" && auth.suspended) {
		return errorResponse(403, "forbidden", "This account is suspended.");
	}

	const body = await readJson(c.req.raw);
	const parsed = createLinkSchema.safeParse(body);
	if (!parsed.success) {
		return errorResponse(400, "invalid_body", "Invalid request body.");
	}

	// IP-based abuse blocking applies to anonymous callers only. Authenticated
	// callers (API key or session) share one source IP across many end users (a
	// Discord bot is the motivating case), so an IP block would let one bad actor
	// take down every legitimate user behind that key. Their banned-URL attempts
	// are still rejected below; abusive accounts are dealt with by hand.
	const ip = ipKey(c.req.raw);
	if (auth.kind === "anon" && (await isIpBlocked(c.env.ENFORCEMENT, ip))) {
		return errorResponse(
			403,
			"ip_blocked",
			"This address is temporarily blocked for abuse."
		);
	}
	const tier =
		auth.kind === "anon"
			? await anonymousTier(c.env, parsed.data.turnstile_token, clientIp(c.req.raw))
			: null;
	if (tier instanceof Response) {
		return tier;
	}

	if (
		auth.kind === "anon" &&
		(parsed.data.slug !== undefined || parsed.data.external_ref !== undefined)
	) {
		return errorResponse(
			403,
			"forbidden",
			"Custom slugs and external references require an account."
		);
	}

	const destination = new URL(parsed.data.url);
	if (!["http:", "https:"].includes(destination.protocol)) {
		return errorResponse(400, "invalid_body", "URL must use http or https.");
	}
	if (destination.username !== "" || destination.password !== "") {
		return errorResponse(400, "invalid_body", "URL credentials are not allowed.");
	}

	// Canonicalise the host before either hostname gate reads it. A trailing-dot
	// FQDN (`evil.com.`, `uwu.land.`) resolves to the same host but matches
	// neither the own-host check nor the banned-suffix walk, so it has to lose
	// the dot here rather than deeper in the create.
	const hostname = canonicalHostname(destination.hostname);
	if (hostname === "") {
		return errorResponse(400, "invalid_body", "URL host is invalid.");
	}
	destination.hostname = hostname;

	// Destinations must be public domain names. IP literals and dotless hosts
	// (`localhost`, intranet names) reach local or private services, and the
	// banned-hostname walk has no parent domain to match them against.
	if (isIpLiteral(hostname) || !hostname.includes(".")) {
		return errorResponse(400, "invalid_body", "URL host must be a domain name.");
	}
	// Real hosts are a handful of labels deep; past this they only pad out the
	// banned-hostname walk.
	if (hostname.split(".").length > MAX_HOST_LABELS) {
		return errorResponse(400, "invalid_body", "URL host has too many labels.");
	}

	if (isOwnHostname(destination.hostname, c.req.url)) {
		return errorResponse(400, "invalid_body", "uwu.land URLs are not allowed.");
	}

	if (auth.kind === "anon" && isAccountOnlyDestination(hostname)) {
		return errorResponse(
			403,
			"forbidden",
			"Anonymous links can't point at URL shorteners, free hosting or tunnels. Sign in to create this link."
		);
	}

	// Before the rate limit, so a malformed or reserved slug costs no quota.
	// Whether the slug is free needs storage reads, so that check stays after.
	const slugError =
		parsed.data.slug === undefined ? null : customSlugError(parsed.data.slug);
	if (slugError !== null) {
		return slugError;
	}

	// Keyless calls draw on their own small bucket first, then on the usual
	// anonymous quota as well. Checking the keyless bucket first means a caller
	// stuck on it does not also burn the quota their homepage creates share.
	if (tier === "keyless") {
		const keylessLimit = await new DurableObjectFixedWindow(
			c.env.ENFORCEMENT,
			ANON_KEYLESS_CREATE_PER_DAY,
			CREATE_WINDOW_SECONDS
		).limit(`anon-keyless:${ip}`);
		if (!keylessLimit.allowed) {
			return errorResponse(
				429,
				"keyless_rate_limited",
				`Keyless API calls are limited to ${ANON_KEYLESS_CREATE_PER_DAY} links a day. Use the uwu.land homepage or a free API key for more.`,
				keylessLimit.retryAfterSeconds
			);
		}
	}

	const rateLimit = await limitCreate(c, auth, options.createPerDayLimit);
	if (!rateLimit.allowed) {
		return errorResponse(
			429,
			"rate_limited",
			"Rate limit exceeded.",
			rateLimit.retryAfterSeconds
		);
	}

	// After the rate limit on purpose: a banned-destination attempt is a
	// well-formed create and must consume one token, so authenticated callers
	// (who are exempt from IP abuse blocking above) cannot probe banned destinations
	// without burning their own quota.
	if (
		isBannedPath(destination.pathname) ||
		(await isBannedHostname(c.env.UWU, destination.hostname))
	) {
		if (auth.kind === "anon") {
			await recordBannedAttempt(c.env.ENFORCEMENT, ip);
		}
		return errorResponse(400, "url_banned", "URL is banned.");
	}

	if (auth.kind === "anon") {
		return anonymousLink(c.env, destination, options.generateId);
	}

	const link: Omit<NewLink, "slug"> = {
		url: destination.toString(),
		ownerId: auth.userId,
		externalRef: parsed.data.external_ref ?? null,
		source: sourceForAuth(auth),
		lifecycleState: "pending_publish"
	};
	const slug =
		parsed.data.slug === undefined
			? await insertWithRandomSlug(c.env, link, options.generateId)
			: await insertWithCustomSlug(c.env, link, parsed.data.slug);
	if (slug === null) {
		return errorResponse(409, "slug_taken", "Slug is already taken.");
	}

	return publishLink(c.env, slug, destination.toString());
}

export async function listLinks(
	c: Context<{ Bindings: Env }>,
	options: LinkHandlersOptions = {}
): Promise<Response> {
	const auth = await requireAuth(c, options.auth);
	if (auth instanceof Response) {
		return auth;
	}

	const cursor = decodeCursor(c.req.query("cursor"));
	if (cursor instanceof Response) {
		return cursor;
	}

	const externalRef = c.req.query("external_ref");
	const db = drizzle(c.env.DB);
	const conditions = [
		eq(linksTable.ownerId, auth.userId),
		ne(linksTable.lifecycleState, "pending_delete")
	];
	if (externalRef !== undefined) {
		conditions.push(eq(linksTable.externalRef, externalRef));
	}
	if (cursor !== null) {
		const createdAt = sql.param(cursor.createdAt, linksTable.createdAt);
		conditions.push(
			sql`(${linksTable.createdAt}, ${linksTable.slug}) < (${createdAt}, ${cursor.slug})`
		);
	}

	const rows = await db
		.select(summaryColumns)
		.from(linksTable)
		.where(and(...conditions))
		.orderBy(desc(linksTable.createdAt), desc(linksTable.slug))
		.limit(LIST_PAGE_SIZE + 1)
		.all();
	const pageRows = rows.slice(0, LIST_PAGE_SIZE);
	const last = pageRows.at(-1);
	const response: ListLinksResponse = {
		links: pageRows.map(linkSummary)
	};
	if (rows.length > LIST_PAGE_SIZE && last !== undefined) {
		response.cursor = encodeCursor(last);
	}

	return Response.json(response);
}

export async function getLink(
	c: Context<{ Bindings: Env }>,
	options: LinkHandlersOptions = {}
): Promise<Response> {
	const auth = await requireAuth(c, options.auth);
	if (auth instanceof Response) {
		return auth;
	}

	const slug = c.req.param("slug");
	if (slug === undefined) {
		return errorResponse(404, "not_found", "Link not found.");
	}

	const row = await findLink(c.env.DB, slug);
	if (row === null) {
		return errorResponse(404, "not_found", "Link not found.");
	}
	if (row.ownerId !== auth.userId) {
		return errorResponse(403, "forbidden", "Link belongs to another user.");
	}

	return Response.json(linkSummary(row));
}

export async function deleteLink(
	c: Context<{ Bindings: Env }>,
	options: LinkHandlersOptions = {}
): Promise<Response> {
	const auth = await requireAuth(c, options.auth);
	if (auth instanceof Response) {
		return auth;
	}

	const slug = c.req.param("slug");
	if (slug === undefined) {
		return errorResponse(404, "not_found", "Link not found.");
	}

	// The links_tombstone_on_delete trigger (migration 0010) tombstones the slug
	// when reconciliation removes the row; until then the row itself holds it.
	const [marked] = await drizzle(c.env.DB)
		.update(linksTable)
		.set({ lifecycleState: "pending_delete" })
		.where(and(eq(linksTable.slug, slug), eq(linksTable.ownerId, auth.userId)))
		.returning({ slug: linksTable.slug })
		.all();
	if (marked === undefined) {
		return (await findLink(c.env.DB, slug)) === null
			? errorResponse(404, "not_found", "Link not found.")
			: errorResponse(403, "forbidden", "Link belongs to another user.");
	}

	try { await reconcileLink(c.env, marked); } catch { /* scheduled reconciliation owns the retry */ }
	return new Response(null, { status: 204 });
}

/** The row `me` selects. SQLite has no booleans, so EXISTS comes back as 0 or 1. */
interface AccountSummary {
	active_api_keys: number;
	has_customer: 0 | 1;
	lifetime_price_id: string | null;
	subscription_price_id: string | null;
}

export async function me(
	c: Context<{ Bindings: Env }>,
	options: LinkHandlersOptions = {}
): Promise<Response> {
	const auth = await requireAuth(c, options.auth);
	if (auth instanceof Response) {
		return auth;
	}
	const limiter = createLimiter(c, auth, options.createPerDayLimit);
	const [monthlyPriceId, yearlyPriceId] = configuredPriceIds(c.env);
	const [lifetimePriceId, lifetimeLaunchPriceId] = configuredLifetimePriceIds(
		c.env
	);
	const [createUsage, account] = await Promise.all([
		limiter.usage(scopeKey(c, auth)),
		c.env.DB.prepare(
			`SELECT
				(
					SELECT count(*) FROM api_keys
					WHERE user_id = ?1 AND revoked_at IS NULL
				) AS active_api_keys,
				EXISTS (
					SELECT 1 FROM stripe_customers
					WHERE user_id = ?1
				) AS has_customer,
				(
					SELECT price_id FROM stripe_lifetime_purchases
					WHERE user_id = ?1 AND status = 'paid' AND price_id IN (?2, ?3)
					LIMIT 1
				) AS lifetime_price_id,
				(
					SELECT price_id FROM stripe_subscriptions
					WHERE user_id = ?1 AND status IN (${ENTITLING_STATUS_SQL}) AND price_id IN (?4, ?5)
					LIMIT 1
				) AS subscription_price_id`
		)
			.bind(
				auth.userId,
				lifetimePriceId,
				lifetimeLaunchPriceId,
				monthlyPriceId,
				yearlyPriceId
			)
			.first<AccountSummary>()
	]);
	if (account === null) {
		throw new Error("Account summary query returned no row");
	}

	const plan =
		account.lifetime_price_id !== null
			? ("lifetime" as const)
			: account.subscription_price_id === null
				? null
				: account.subscription_price_id === yearlyPriceId
					? ("yearly" as const)
					: ("monthly" as const);

	return Response.json({
		user_id: auth.userId,
		tier: auth.tier,
		// API keys never see billing history.
		hasBillingHistory: auth.kind === "session" && account.has_customer === 1,
		plan,
		limits: {
			...TIERS[auth.tier],
			createPerDay: effectiveCreatePerDay(auth)
		},
		usage: {
			createdToday: createUsage?.count ?? 0,
			apiKeys: account.active_api_keys,
			resetAt:
				createUsage === null ? null : new Date(createUsage.resetAt).toISOString()
		}
	});
}

export async function linkStats(
	c: Context<{ Bindings: Env }>
): Promise<Response> {
	const rateLimit = await new DurableObjectFixedWindow(c.env.ENFORCEMENT, 60, 60)
		.limit(`stats:${ipKey(c.req.raw)}`);
	if (!rateLimit.allowed) {
		return errorResponse(429, "rate_limited", "Rate limit exceeded.", rateLimit.retryAfterSeconds);
	}
	const slug = c.req.param("slug");
	if (slug === undefined || !SLUG_RE.test(slug)) {
		return errorResponse(404, "not_found", "Link not found.");
	}

	if ((await c.env.UWU.get(slug)) === null) {
		return errorResponse(404, "not_found", "Link not found.");
	}

	return Response.json({
		slug,
		clicks: await c.env.CLICK_COUNTER.getByName(slug).clicks(slug)
	});
}

async function authOrResponse(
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

async function requireAuth(
	c: Context<{ Bindings: Env }>,
	options?: AuthOptions
): Promise<AuthenticatedPrincipal | Response> {
	const auth = await authOrResponse(c, options);
	if (auth instanceof Response) {
		return auth;
	}
	if (auth.kind === "anon") {
		return errorResponse(401, "unauthorized", "Authentication required.");
	}
	return auth;
}

async function limitCreate(
	c: Context<{ Bindings: Env }>,
	auth: AuthPrincipal,
	createPerDayLimit?: number
): ReturnType<DurableObjectFixedWindow["limit"]> {
	return createLimiter(c, auth, createPerDayLimit).limit(scopeKey(c, auth));
}

function createLimiter(
	c: Context<{ Bindings: Env }>,
	auth: AuthPrincipal,
	createPerDayLimit?: number
): DurableObjectFixedWindow {
	return new DurableObjectFixedWindow(
		c.env.ENFORCEMENT,
		createPerDayLimit ?? effectiveCreatePerDay(auth),
		CREATE_WINDOW_SECONDS
	);
}

function effectiveCreatePerDay(auth: AuthPrincipal): number {
	if (
		auth.kind !== "anon" &&
		auth.limitedUntil !== null &&
		auth.limitedUntil.getTime() > Date.now()
	) {
		return TIERS.anon.createPerDay;
	}
	const tier = auth.kind === "anon" ? "anon" : auth.tier;
	return TIERS[tier].createPerDay;
}

function scopeKey(c: Context<{ Bindings: Env }>, auth: AuthPrincipal): string {
	if (auth.kind === "anon") {
		return `anon:${ipKey(c.req.raw)}`;
	}
	if (auth.emailHash !== null) {
		return `identity:${auth.emailHash}`;
	}
	return `user:${auth.userId}`;
}

/**
 * Caps fresh anonymous links per registrable domain, so a spam run cannot
 * rotate subdomains of one throwaway domain past the per-IP limit. Private
 * suffixes count as registrable, so one github.io site does not use up every
 * other's allowance. IP literals and bare hosts key on themselves. Dedupe hits
 * hand back an existing link, so only fresh creates count.
 */
async function limitAnonymousDomain(
	env: Env,
	hostname: string
): ReturnType<DurableObjectFixedWindow["limit"]> {
	const domain = getDomain(hostname, { allowPrivateDomains: true }) ?? hostname;
	return new DurableObjectFixedWindow(
		env.ENFORCEMENT,
		ANON_DOMAIN_CREATES_PER_DAY,
		CREATE_WINDOW_SECONDS
	).limit(`anon-domain:${domain}`);
}

/**
 * Anonymous creates share one link per destination, and links_url_hash_unique
 * is what actually enforces that — the dedupe read cannot, because a concurrent
 * create can insert between the read and this one. That loser, and a create
 * that draws a slug already reserved by a row KV has not published yet, both
 * arrive as unique violations. Both are recoverable, so re-read the dedupe
 * answer and hand back the winning slug instead of a 500.
 */
async function anonymousLink(
	env: Env,
	destination: URL,
	generateId?: IdGenerator
): Promise<Response> {
	const normalized = normalizeUrl(destination.toString());
	const urlHash = await hashKey(normalized);

	for (let attempt = 0; attempt < ANON_CREATE_ATTEMPTS; attempt++) {
		const deduped = await dedupeAnonymousLink(env, urlHash, normalized);
		if (deduped !== null) {
			return deduped;
		}
		if (attempt === 0) {
			const domainLimit = await limitAnonymousDomain(env, destination.hostname);
			if (!domainLimit.allowed) {
				return errorResponse(
					429,
					"domain_rate_limited",
					"Too many anonymous links to this domain today.",
					domainLimit.retryAfterSeconds
				);
			}
		}

		const slug = await generateSlug(env.UWU, generateId);
		try {
			await drizzle(env.DB)
				.insert(linksTable)
				.values({
					slug,
					url: destination.toString(),
					ownerId: null,
					externalRef: null,
					source: "web-anon",
					lifecycleState: "pending_publish",
					urlHash
				})
				.run();
		} catch (error) {
			if (!isUniqueViolation(error)) {
				throw error;
			}
			const winner = await dedupeAnonymousLink(env, urlHash, normalized);
			if (winner !== null) {
				return winner;
			}
			// Another request may have claimed the hash since the dedupe read.
			if (await urlHashReserved(env.DB, urlHash)) {
				return publicationPending();
			}
			continue;
		}

		return publishLink(env, slug, destination.toString());
	}

	throw new Error("Unable to create an anonymous link");
}

/**
 * Answers with the link already holding this hash, echoing the URL it stores:
 * that is where the slug redirects. Rows hashed before fragments joined the
 * dedupe key share a hash with the fragment-less URL but redirect elsewhere,
 * so a link whose URL does not normalise to `normalized` is never reused. Its
 * row gives up the hash so a fresh link can take it, and keeps redirecting.
 */
async function dedupeAnonymousLink(
	env: Env,
	urlHash: string,
	normalized: string
): Promise<Response | null> {
	let [reserved] = await drizzle(env.DB)
		.select({
			slug: linksTable.slug,
			url: linksTable.url,
			lifecycleState: linksTable.lifecycleState
		})
		.from(linksTable)
		.where(eq(linksTable.urlHash, urlHash))
		.limit(1)
		.all();
	if (reserved !== undefined && normalizeUrl(reserved.url) !== normalized) {
		await drizzle(env.DB).update(linksTable).set({ urlHash: null }).where(and(eq(linksTable.slug, reserved.slug), eq(linksTable.urlHash, urlHash))).run();
		reserved = undefined;
	}
	if (reserved?.lifecycleState === "pending_delete") {
		return publicationPending();
	}
	if (reserved !== undefined) {
		if (reserved.lifecycleState === "pending_publish" || (await env.UWU.get(reserved.slug)) === null) {
			if (reserved.lifecycleState === "active") await drizzle(env.DB).update(linksTable).set({ lifecycleState: "pending_publish" }).where(and(eq(linksTable.slug, reserved.slug), eq(linksTable.lifecycleState, "active"))).run();
			return publishLink(env, reserved.slug, reserved.url);
		}
		return createdLinkResponse(reserved.slug, reserved.url);
	}
	const mappedSlug = await env.UWU.get(`urlmap:${urlHash}`);
	const mappedUrl = mappedSlug === null ? null : await env.UWU.get(mappedSlug);
	if (mappedSlug !== null && mappedUrl !== null && normalizeUrl(mappedUrl) === normalized) {
		return createdLinkResponse(mappedSlug, mappedUrl);
	}
	return null;
}

async function urlHashReserved(
	dbBinding: D1Database,
	urlHash: string
): Promise<boolean> {
	const [row] = await drizzle(dbBinding)
		.select({ slug: linksTable.slug })
		.from(linksTable)
		.where(eq(linksTable.urlHash, urlHash))
		.limit(1)
		.all();
	return row !== undefined;
}

/** D1 nests the constraint failure under Drizzle's own query error. */
function isUniqueViolation(error: unknown): boolean {
	for (
		let current: unknown = error;
		current instanceof Error;
		current = current.cause
	) {
		if (current.message.includes("UNIQUE constraint failed")) {
			return true;
		}
	}
	return false;
}

function customSlugError(slug: string): Response | null {
	if (isReservedSlug(slug)) {
		return errorResponse(400, "slug_reserved", "Slug is reserved.");
	}
	if (!isValidCustomSlug(slug)) {
		return errorResponse(400, "invalid_body", "Invalid slug.");
	}
	return null;
}

/**
 * Inserts an owned link and reports whether the slug was free. The insert is
 * the check: the primary key rejects a slug any row holds, and the
 * links_reject_tombstoned_slug trigger (migration 0010) rejects a deleted one
 * with the same unique violation. Anything else (a D1 outage, say) is ours and
 * must not read as a taken slug, so it throws.
 */
async function insertOwnedLink(env: Env, link: NewLink): Promise<boolean> {
	try {
		await drizzle(env.DB).insert(linksTable).values(link).run();
		return true;
	} catch (error) {
		if (!isUniqueViolation(error)) {
			throw error;
		}
		return false;
	}
}

/** Returns null when the slug is taken. The KV read covers slugs from before D1. */
async function insertWithCustomSlug(
	env: Env,
	link: Omit<NewLink, "slug">,
	slug: string
): Promise<string | null> {
	if ((await env.UWU.get(slug)) !== null) {
		return null;
	}
	return (await insertOwnedLink(env, { ...link, slug })) ? slug : null;
}

async function insertWithRandomSlug(
	env: Env,
	link: Omit<NewLink, "slug">,
	generateId?: IdGenerator
): Promise<string> {
	for (let attempt = 0; attempt < RANDOM_SLUG_ATTEMPTS; attempt++) {
		const slug = await generateSlug(env.UWU, generateId);
		if (await insertOwnedLink(env, { ...link, slug })) {
			return slug;
		}
	}

	throw new Error("Unable to generate a unique slug");
}

async function findLink(dbBinding: D1Database, slug: string) {
	const [row] = await drizzle(dbBinding)
		.select({ ...summaryColumns, ownerId: linksTable.ownerId })
		.from(linksTable)
		.where(and(eq(linksTable.slug, slug), ne(linksTable.lifecycleState, "pending_delete")))
		.limit(1)
		.all();
	return row ?? null;
}

function linkSummary(row: LinkSummaryRow): LinkSummary {
	const summary: LinkSummary = {
		slug: row.slug,
		short_url: `https://uwu.land/${row.slug}`,
		url: row.url,
		clicks: row.clicks,
		created_at: row.createdAt.toISOString()
	};
	if (row.externalRef !== null) {
		summary.external_ref = row.externalRef;
	}
	return summary;
}

function sourceForAuth(auth: AuthPrincipal): "web-anon" | "api" | "dashboard" {
	if (auth.kind === "anon") {
		return "web-anon";
	}
	if (auth.kind === "key") {
		return "api";
	}
	return "dashboard";
}

function encodeCursor(row: Pick<LinkRow, "createdAt" | "slug">): string {
	return base64UrlEncode(
		JSON.stringify({
			created_at: row.createdAt.toISOString(),
			slug: row.slug
		})
	);
}

function decodeCursor(
	value: string | undefined
): { createdAt: Date; slug: string } | Response | null {
	if (value === undefined) {
		return null;
	}

	try {
		const parsed = JSON.parse(base64UrlDecode(value)) as Partial<{
			created_at: string;
			slug: string;
		}>;
		if (
			typeof parsed.created_at !== "string" ||
			typeof parsed.slug !== "string"
		) {
			return errorResponse(400, "invalid_body", "Invalid cursor.");
		}
		const createdAt = new Date(parsed.created_at);
		if (!Number.isFinite(createdAt.getTime())) {
			return errorResponse(400, "invalid_body", "Invalid cursor.");
		}
		return { createdAt, slug: parsed.slug };
	} catch {
		return errorResponse(400, "invalid_body", "Invalid cursor.");
	}
}

function base64UrlEncode(value: string): string {
	return btoa(value).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function base64UrlDecode(value: string): string {
	const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
	const padded = normalized.padEnd(
		normalized.length + ((4 - (normalized.length % 4)) % 4),
		"="
	);
	return atob(padded);
}

async function publishLink(env: Env, slug: string, url: string): Promise<Response> {
	try {
		const outcome = await reconcileLink(env, { slug });
		if (outcome === "banned") return errorResponse(400, "url_banned", "URL is banned.");
		if (outcome === "deleted") return errorResponse(404, "not_found", "Link was deleted before publication.");
		// Mid-deploy, an object still on the old code publishes but returns nothing.
		return createdLinkResponse(slug, url);
	} catch {
		return publicationPending();
	}
}

function createdLinkResponse(slug: string, url: string): Response {
	return Response.json({ slug, short_url: `https://uwu.land/${slug}`, url } satisfies CreateLinkResponse, { status: 201 });
}

function publicationPending(): Response {
	return errorResponse(503, "publication_pending", "Link publication is pending. Retry the same request shortly.");
}

/**
 * Whether a parsed, canonical hostname is an IP address. The URL parser
 * brackets every IPv6 host (IPv4-mapped included) and reads any host whose last
 * label is a decimal or hex number as IPv4, so `0x7f.1` and `127.1` count too.
 */
function isIpLiteral(hostname: string): boolean {
	const last = hostname.slice(hostname.lastIndexOf(".") + 1);
	return hostname.startsWith("[") || /^(?:0x[0-9a-f]*|\d+)$/.test(last);
}

/**
 * Own hostnames are the ones this worker answers on: the production domain, and
 * whichever host the request arrived at. The second half covers the *.workers.dev
 * preview deployments without blocking unrelated Workers apps, and Cloudflare
 * only routes hosts we own to this worker, so a forged Host can cost a caller a
 * rejection but can never buy one a bypass.
 */
function isOwnHostname(hostname: string, requestUrl: string): boolean {
	const lower = hostname.toLowerCase();
	if (lower === "uwu.land" || lower.endsWith(".uwu.land")) {
		return true;
	}
	return lower === canonicalHostname(new URL(requestUrl).hostname);
}

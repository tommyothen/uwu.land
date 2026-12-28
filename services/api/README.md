# uwu-land-api

The Cloudflare Worker behind `uwu.land`. One script does two jobs: the short-link
redirect hot path and the versioned `/api/v1` JSON API. It also receives Clerk and
Stripe webhooks and runs scheduled maintenance.

For the product overview, the full `/api/v1` endpoint table, and the stable error
codes, see the [root README](../../README.md). This file covers working inside the
package.

## Architecture

Routing is [Hono](https://hono.dev). `src/worker.ts` wires up the routes, the
scheduled (cron) handler, and the `Enforcement` Durable Object export.

| Area | Files |
| --- | --- |
| Redirects | `redirect.ts` (KV hot path), `slugs.ts`, `normalize.ts` |
| Links API | `links.ts`, `link-reconciliation.ts`, `click-counter.ts` |
| API keys | `keys.ts`, `keys-routes.ts` |
| Auth & identity | `auth.ts` (Clerk JWT + API-key verification), `identity.ts`, `crypto-utils.ts` |
| Billing | `billing-routes.ts`, `billing-shared.ts`, `stripe-webhook.ts` |
| Clerk lifecycle | `clerk-webhook.ts` |
| Abuse control | `abuse.ts`, `banned.ts`, `ban-sync.ts`, `ban-feeds.ts`, `rate-limit.ts`, `enforcement.ts` (Durable Object) |
| Plumbing | `errors.ts`, `request-utils.ts`, `env.d.ts` |

Redirects read the destination from KV. D1 holds link metadata and abuse records.

## Bindings

Declared in `wrangler.jsonc`:

| Binding | Type | Purpose |
| --- | --- | --- |
| `UWU` | KV | Redirect keys, reserved/dedup indexes, `banned:<domain>` blocklist |
| `CLICK_EVENTS` | Analytics Engine | Raw click events (created on first write) |
| `DB` | D1 (`uwu-land`) | Users, links, API keys, Stripe/Clerk state |
| `ENFORCEMENT` | Durable Object | Rate limiting, abuse enforcement and per-slug link reconciliation |
| `CLICK_COUNTER` | Durable Object | Exact per-slug click counts, flushed to `links.clicks` |
| `CLICK_LIMITER` | Rate limiting | Caps counted clicks per IP per slug |

Link reconciliation uses one `ENFORCEMENT` object named `link:<slug>` per slug.
Its queue serialises KV mutations and reads the current D1 row after queuing.
Rows stay `pending_publish` or `pending_delete` until the KV work finishes, so
cron can retry interrupted work and a slug stays reserved until cleanup completes.

Each redirect sends one hit to the `CLICK_COUNTER` object for its slug (at
most 10 per IP per slug a minute). The object writes the exact total to
`links.clicks` five minutes after its first unflushed hit, then deletes its
state, so only recently clicked links hold any.

Cron triggers: `*/5 * * * *` reconciles links;
`0 6 * * *` refreshes the ban list, prunes expired account tombstones and webhook
replay records, and checks for subscriptions left behind by deleted accounts.

The ban refresh pulls each feed in `src/ban-feeds.ts` (grabify IP loggers, and
URLhaus malware domains via malware-filter) and only ever adds `banned:` keys,
valued with the feed's name (`auto` or `urlhaus`). Each feed has its own cap on
new domains per run; a feed over its cap, or one that fails to fetch, is
skipped for that run without touching the others. Every ban's links are swept
afterwards either way.

## Config, vars, and secrets

Non-secret `vars` live in `wrangler.jsonc`: `CLERK_ISSUER`,
`STRIPE_PRICE_ID_MONTHLY`, `STRIPE_PRICE_ID_YEARLY`, `STRIPE_PRICE_ID_LIFETIME`,
`STRIPE_PRICE_ID_LIFETIME_LAUNCH` and `STRIPE_LAUNCH_COUPON_ID`.

Secrets never go in `vars`. Set them with `wrangler secret put`:

| Secret | Used by |
| --- | --- |
| `CLERK_WEBHOOK_SIGNING_SECRET` | `/webhooks/clerk` signature verification |
| `STRIPE_SECRET_KEY` | Stripe API calls (Checkout, Billing Portal, customers) |
| `STRIPE_WEBHOOK_SECRET` | `/webhooks/stripe` signature verification |
| `TURNSTILE_SECRET_KEY` | Turnstile siteverify for anonymous creates that send a token (token-less creates get the keyless 3 a day either way). Unset skips the check with a warning; use the always-pass test secret `1x0000000000000000000000000000000AA` locally |

Locally these go in `services/api/.dev.vars`, which wrangler reads and the web app
ignores. See [local development](../../README.md#local-development) for an example.

## Local development

```sh
cd services/api
pnpm exec wrangler d1 migrations apply uwu-land --local   # first run / after wiping .wrangler/state
pnpm exec wrangler dev --port 8787
```

`wrangler dev` simulates KV, D1, the Durable Object, and Analytics Engine locally.
For dashboard-JWT auth in dev, set `CLERK_ISSUER` in `.dev.vars` to your Clerk app's
Frontend API URL (`https://<slug>.clerk.accounts.dev`).

## Testing

```sh
pnpm --filter uwu-land-api test
```

This runs the [`@cloudflare/vitest-pool-workers`](https://developers.cloudflare.com/workers/testing/vitest-integration/)
specs in `test/` (real KV/D1/DO behavior inside workerd) plus the Node maintenance
tests in `scripts/*.node-tests.mjs`. `pnpm lint` (Biome) and `pnpm check-types`
(`tsc --noEmit`) cover the rest of CI.

## Deploy

Deploys run through Cloudflare Workers Builds on push to `main` (root directory
`services/api`, deploy command `wrangler deploy`). There is no build step, because
wrangler bundles the TypeScript source of `@uwu/db` and `@uwu/shared` directly. To
deploy by hand:

```sh
pnpm exec wrangler deploy
```

Schema changes ship separately, and before the code that needs them:

```sh
pnpm exec wrangler d1 migrations apply uwu-land --remote
```

Migrations live in `packages/db/migrations` (referenced via `migrations_dir`).

## Maintenance scripts

Run these from `services/api`; they operate on remote production infrastructure.
The [package scripts](package.json) list the available commands.

Ban feeds:

- `pnpm banned --auto` lists bans written by any feed (the value names it);
  `pnpm banned --manual` lists the rest.
- `pnpm ban:seed-urlhaus [--file PATH] [--yes]` seeds the URLhaus feed in one
  go, since its first import is far over the daily cap. It applies the same
  parsing and guards as the cron, skips keys that already exist, bulk-writes
  the rest with `wrangler kv bulk put`, then sweeps their links. Dry run
  without `--yes`. For another feed, run `node scripts/seed-feed.mjs <source>`.

Account moderation:

- `pnpm suspend <userId>` / `pnpm unsuspend <userId>` refuse or restore an
  account's creates. Its existing links stay up.
- `pnpm abuse:top --by owner [--days N]` groups recent links by account. Live
  accounts show their Clerk user id; deleted ones show the one-way
  `deleted_owner_hash` written when the account was deleted.
- `pnpm purge:owner <userId|ownerHash> [--yes]` marks all of that owner's links
  `pending_delete` for the reconciler to remove. Dry run without `--yes`.

Campaign check (read-only against production):

- `pnpm --silent campaign:check` compares every live link with the last saved
  check and prints a JSON report: new links, click movement and which domains or
  owners crossed a threshold, with commands to run. It shows URL shapes rather
  than full URLs, since a campaign's often hold personal data.
- `pnpm campaign:check --commit CHECK_ID [DOMAIN...]` saves that check as the new
  baseline, using the `checkId` from its report. Run it once the alert has gone
  out, naming any other domains you reported because they looked suspicious. It
  refuses if another check has run since. State lives in
  `~/.local/state/uwu-land-spam-check/state.json` (`--state PATH` to change it).

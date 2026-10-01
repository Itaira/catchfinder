# Catch Finder — Backend: Google sign-in, Pro proxy, billing (sub-project 2)

Status: draft for review · 2026-10-01 · Depends on sub-project 1 (PR #1)

Sub-project 1 built the extension side of Free/Pro: `CF_TIERS` account
state, the `cloud` provider stub and its request contract, the account bar
and profile view with "coming soon" buttons. This spec makes those real:
users sign in with Google, Pro users' requests go through our proxy with our
provider keys, and Stripe turns subscriptions on and off.

## Goals

- **Sign in with Google** from the account bar, with sessions that survive
  the browser restarting and refresh silently.
- **Pro proxy** that serves exactly the contract the extension already
  speaks (`/generate-json`, `/generate-text` SSE), with per-user metering and
  a 5,000 listings/day fair-use cap, using our Gemini key.
- **Billing**: $4.99/month, billed immediately (no trial), Stripe Checkout +
  Customer Portal, webhooks flip the tier. No card data ever touches the extension.
- Everything runs on one Supabase project (Auth, Postgres, Edge Functions);
  secrets live only in Supabase function secrets.

## Non-goals

- Affiliate links, ad networks (SP1 stubs stay).
- Claude as a Pro provider, Google Search grounding in Pro chat (cost; both
  are a flag away later).
- Web Store listing, privacy policy text (SP3).
- Team/seat plans, yearly pricing, coupons.
- Server-side enforcement of the *Free* cap (stays client-side).

## Decisions (settled)

| Decision | Choice | Why |
|---|---|---|
| Platform | Supabase only (Auth + Postgres + Edge Functions) | One dashboard, built-in Google OAuth, one JWT for auth/DB/functions |
| Auth flow | PKCE via `chrome.identity.launchWebAuthFlow`, GoTrue REST directly (no `supabase-js` in the worker) | Implicit flow's hash gets stripped by `launchWebAuthFlow`; REST is ~60 lines and matches how the worker already talks to providers |
| Extension ID | Pinned with a `key` in `manifest.json` | The OAuth redirect URL embeds the ID; it must not change between dev and store |
| Pro model | `gemini-3.8-flash` for rank, inspect and chat; same 5xx/429 ladder to `gemini-3.5-flash-lite` | Paid tier is rarely overloaded; ladder costs nothing to keep |
| Pro cap | 5,000 listings scored / day, UTC day, enforced in `generate-json` for `kind: "rank"` | 20× Free; blocks scripted abuse of our key |
| Price | $4.99 / month, billed on checkout (no trial), Stripe Checkout | Impulse range; margin is >95 % at expected usage |
| Tier source of truth | `profiles.tier` written only by the Stripe webhook (and the dev toggle locally) | Never trust the client for billing state |

## 1. Authentication

### Manifest

- `permissions`: add `"identity"`, `"alarms"`.
- `host_permissions`: add `"https://*.supabase.co/*"`.
- `key`: an RSA public key (generated once, committed) so the ID is stable.
  The derived ID is recorded in `docs/backend.md`; the redirect URL is
  `https://<id>.chromiumapp.org/`.

### Sign-in (`background.js`, `cmd: "signIn"`)

1. Generate a PKCE `code_verifier` (43–128 chars, `crypto.getRandomValues`)
   and `code_challenge = base64url(sha256(verifier))`.
2. `chrome.identity.launchWebAuthFlow({ interactive: true, url:
   `${SUPABASE_URL}/auth/v1/authorize?provider=google&redirect_to=${redirect}
   &code_challenge=${challenge}&code_challenge_method=s256` })`.
3. Parse `code` from the returned URL's query (`error`/`error_description`
   → thrown as a readable message; user-cancelled → silent).
4. `POST ${SUPABASE_URL}/auth/v1/token?grant_type=pkce` with header
   `apikey: <anon key>` and body `{ auth_code, code_verifier }` →
   `{ access_token, refresh_token, expires_in, expires_at, user }`.
5. Call the `account` function (below) with the access token → tier.
6. Write `cf_account = { tier, email: user.email, name:
   user.user_metadata.full_name, avatar: user.user_metadata.avatar_url,
   token: access_token, refreshToken, expiresAt: expires_at*1000,
   updatedAt }`. `CF_TIERS` picks it up through `storage.onChanged`.

### Session refresh

- `ensureFreshToken()` runs before every cloud request and on a
  `chrome.alarms` tick every 15 min: if `expiresAt - now < 5 min`, `POST
  /auth/v1/token?grant_type=refresh_token` with `{ refresh_token }` (header
  `apikey`), store the new pair. Concurrent callers share one in-flight
  refresh promise.
- Refresh failure (400/401/403) → `token` and `refreshToken` cleared,
  `tier` kept (so SP1's `sessionExpired` state shows "sign in again").
  Network failure → keep the current token and let the request fail
  normally.
- The alarm tick also calls `account` to re-sync `tier` (catches webhook
  changes without a sign-in).

### Sign-out (`cmd: "signOut"`)

`POST /auth/v1/logout` with the bearer token (best effort), then
`chrome.storage.local.remove("cf_account")`.

### Supabase / Google configuration (done by the owner, documented in
`docs/backend.md`)

- Google Cloud: OAuth client of type **Web application**; authorized
  redirect URI = `https://<project>.supabase.co/auth/v1/callback`.
- Supabase → Auth → Providers → Google: client ID + secret.
- Supabase → Auth → URL configuration → Redirect URLs: add
  `https://<extension-id>.chromiumapp.org/*`.
- Extension constants: `SUPABASE_URL`, `SUPABASE_ANON_KEY` in
  `background.js` (`cf_apiBase` override stays for local dev — it points at
  `${SUPABASE_URL}/functions/v1`; the `cloud` provider's paths become
  `/generate-json` and `/generate-text`).

## 2. Database

Migrations in `supabase/migrations/`. RLS enabled on every table.

```sql
create type tier as enum ('free', 'pro');

create table profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  tier tier not null default 'free',
  stripe_customer_id text unique,
  stripe_subscription_id text unique,
  subscription_status text,          -- trialing | active | past_due | canceled | ...
  current_period_end timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table usage_daily (
  user_id uuid not null references profiles(id) on delete cascade,
  day date not null,                 -- UTC
  listings int not null default 0,   -- rank listings scored (fair-use counter)
  requests int not null default 0,
  tokens_in bigint not null default 0,
  tokens_out bigint not null default 0,
  primary key (user_id, day)
);
```

- Trigger `on auth.users insert` → `insert into profiles (id, email)`.
- RLS: `profiles` / `usage_daily` → `select` where `auth.uid() = id/user_id`;
  no client `insert/update/delete` policies (service role bypasses RLS).
- `increment_usage(user_id, day, listings, requests, tokens_in, tokens_out)`
  SQL function (`security definer`) doing an upsert with `+=`, so metering
  is one round-trip and race-free.

## 3. Edge Functions (`supabase/functions/`)

All functions: CORS for the extension origin (`chrome-extension://<id>`)
and `*` in dev; JSON errors `{ error: { message } }`; `_shared/`:

- `auth.ts` — `requireUser(req)`: verifies the bearer JWT with the project
  JWT secret (`jose`), returns `{ userId, email }` or throws 401.
- `profile.ts` — `getProfile(userId)` via service-role client;
  `requirePro(profile)` throws 402 unless `tier = 'pro'` and
  `subscription_status in ('active','past_due')`.
- `gemini.ts` — port of the worker's `callGemini` / `callGeminiText` (REST
  `generateContent` / `streamGenerateContent?alt=sse`, structured output
  via `responseJsonSchema`, 5xx backoff, ladder `3.8-flash → 3.5-flash-lite`,
  usage from `usageMetadata`). Our key from the `GEMINI_API_KEY` secret.
- `usage.ts` — `meter(userId, { listings, requests, tokensIn, tokensOut })`
  → calls `increment_usage`; `todayListings(userId)`.
- `errors.ts` — `HttpError(status, message)` → response mapping.

Functions:

| Function | Method | Auth | Body → Response |
|---|---|---|---|
| `generate-json` | POST | Pro | `{ kind, system, parts, schema, maxTokens }` → `{ result, model, usage: { in, out, thinking } }`. For `kind: "rank"`, `listings = number of lines in the first text part after the header` (the worker sends `index|price|title` lines); if `todayListings + listings > 5000` → 429 `"Pro daily fair-use limit reached"`. Images in `parts` are URLs; the function fetches fbcdn bytes and inlines them (as the worker does today). |
| `generate-text` | POST | Pro | `{ kind, system, turns, images, maxTokens, stream }` → non-stream `{ text, sources: [], model, usage }`; stream: `text/event-stream` with `data: {"text":"…"}` chunks and a final `data: {"done":true,"sources":[],"model":"…"}`. Counts 1 request. |
| `account` | GET | user | → `{ tier, subscription_status, current_period_end, usage_today: { listings, requests }, limits: { listings_per_day: 5000 } }` |
| `create-checkout` | POST | user | → `{ url }` — Stripe Checkout Session (`mode: subscription`, price `STRIPE_PRICE_ID`, no trial, `client_reference_id = userId`, `customer_email`, reuse `stripe_customer_id` when present, `success_url` / `cancel_url` = a tiny static page in the Supabase project `public/` bucket or `https://catchfinder.app/thanks` placeholder). |
| `portal` | POST | user | → `{ url }` — Customer Portal session for `stripe_customer_id`; 404 if none. |
| `stripe-webhook` | POST | Stripe signature (`STRIPE_WEBHOOK_SECRET`), **no JWT** | Handles `checkout.session.completed` (link customer/subscription ids to the profile by `client_reference_id`), `customer.subscription.created|updated|deleted` (status + `current_period_end`; tier = `pro` iff status ∈ {active, past_due}, else `free`), `invoice.payment_failed` (status only). Idempotent: events are keyed by `id` in a small `stripe_events(id text primary key, received_at)` table; duplicates return 200 without side effects. |

Secrets (set with `supabase secrets set`): `GEMINI_API_KEY`,
`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID`,
`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL`, `SUPABASE_JWT_SECRET`,
`ALLOWED_ORIGIN` (`chrome-extension://<id>`).

Pro limits beyond the daily cap: `maxTokens` clamped to 16 000; `parts`
≤ 8 images; request body ≤ 1 MB (edge runtime default).

## 4. Extension changes (`background.js`, `content.js`, `manifest.json`)

- Worker: `signIn` / `signOut` / `accountSync` commands (one-shot
  `chrome.runtime.sendMessage`), `ensureFreshToken()`, alarm registration
  on install/startup, `cloudRequest` paths `/generate-json` and
  `/generate-text`, `apiBase` default `${SUPABASE_URL}/functions/v1`.
  `recordError` for cloud failures and `recordUsage({status:429})` on cloud
  429 (closes an SP1 deferred minor).
- Profile view: **Sign in with Google** → `signIn` (busy state, errors in
  the status line); **Upgrade to Pro** → `create-checkout` → `chrome.tabs
  .create({ url })`; **Manage subscription** → `portal` → new tab; **Sign
  out** → `signOut`. The "coming soon" copy goes away. After returning from
  Checkout the user's next `account` sync (alarm or sign-in) flips the tier;
  the profile view also offers a "Refresh status" link that calls
  `accountSync`.
- Usage tab: `PROVIDER_NAMES.cloud = "Catch Finder Cloud"`.
- Settings: the Pro note stays; nothing else.

## 5. Error handling (user-facing copy)

| Condition | Where | Message |
|---|---|---|
| Google popup closed | signIn | (silent, status line cleared) |
| OAuth error from Supabase | signIn | "Sign-in failed: <error_description>" |
| Refresh token rejected | ensureFreshToken | token cleared → profile: "Your Pro session expired — sign in again." |
| 402 from proxy | cloudRequest | "Your Pro subscription is inactive. Open your profile to manage it." |
| 429 from proxy | cloudRequest | "Pro daily fair-use limit reached — try again tomorrow." |
| Gemini failure inside the proxy | generate-* | 502 `{ error: { message: "<provider message>" } }` → worker shows it verbatim |
| Webhook signature invalid | stripe-webhook | 400, logged, no changes |

## 6. Testing

- **Deno unit tests** (`supabase/functions/**/*.test.ts`, `deno test`):
  `requireUser` (valid / expired / wrong secret), `requirePro` (every
  status), fair-use math (`todayListings + listings > 5000`), rank-line
  counting, `gemini.ts` ladder with a stubbed `fetch` (ported from the
  worker's tests), SSE framing of `generate-text`, webhook handler with
  recorded Stripe event fixtures (completed → pro; deleted → free; duplicate
  id → no-op), checkout session params.
- **Node tests** (`test/`): PKCE helper (verifier length/charset, challenge
  = base64url(sha256)), auth URL construction, redirect parsing (`code`,
  `error`, cancel), `ensureFreshToken` (no refresh when fresh; refresh when
  <5 min; single in-flight; failure clears tokens), `cloud` paths.
- **Local integration**: `supabase start` + `supabase functions serve
  --env-file supabase/.env.local`; a `scripts/smoke-cloud.sh` that signs a
  JWT with the local secret and curls `generate-json` / `generate-text`
  against a stubbed Gemini (env `GEMINI_STUB=1` makes `gemini.ts` return a
  canned reply). Stripe CLI `stripe listen --forward-to` + `stripe trigger
  checkout.session.completed` to exercise the webhook end to end.
- **Manual**: real sign-in from the loaded extension against the deployed
  project (dev build), Checkout in test mode with card `4242…`, tier flips
  to PRO within one alarm tick; Portal cancel flips back. No trial: the first
  charge happens at checkout.

## 7. Deployment

- `supabase link --project-ref <ref>`, `supabase db push`, `supabase
  functions deploy` (with `--no-verify-jwt` for `stripe-webhook` only),
  `supabase secrets set …`. Stripe webhook endpoint =
  `https://<project>.supabase.co/functions/v1/stripe-webhook`.
- Extension constants committed: `SUPABASE_URL`, anon key (public by
  design). `cf_apiBase` override remains for local.

## 8. Docs to update

New `docs/backend.md` (architecture, setup checklist for the owner, secrets
list, deploy commands, extension ID / redirect URL); `docs/providers.md`
(cloud paths, auth), `docs/tiers-and-ads.md` (sign-in/upgrade flows),
`docs/main.md` (architecture row for `supabase/`).

## Open items for SP3

Privacy policy must state what the proxy receives (listing text, photo
URLs, chat messages) and that Google is the sign-in provider; Web Store
listing needs the pinned extension ID; `version_name` loses `dev`.

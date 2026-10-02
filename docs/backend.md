# Backend — Supabase (auth, Pro proxy, billing)

One Supabase project runs everything Pro needs: **Auth** (Google sign-in),
**Postgres** (profiles, daily usage, webhook idempotency) and **Edge
Functions** (the proxy that holds our Gemini key, account/billing endpoints,
the Paddle webhook). Billing moved from Stripe to **Paddle** because Stripe doesn't onboard Israeli sellers; Paddle is the merchant of record (it collects VAT/sales tax, handles refunds and chargebacks, pays out monthly). Spec:
`superpowers/specs/2026-10-01-backend-auth-proxy-billing-design.md`.

```
extension (background.js)                     Supabase project
  signIn ── PKCE ──► /auth/v1/authorize ──► Google ──► /auth/v1/callback ──► chromiumapp.org/?code
          ◄──────── /auth/v1/token?grant_type=pkce  (access + refresh token)
  every 15 min / before each call: /auth/v1/token?grant_type=refresh_token
  cloud provider ──► functions/v1/generate-json | generate-text ──► Gemini (our key)
  profile view  ──► functions/v1/account | create-checkout | portal
create-checkout ──► Paddle transaction ──► catchfinder.vercel.app/checkout.html?_ptxn=… (Paddle.js overlay)
Paddle ──► functions/v1/paddle-webhook ──► profiles.tier / subscription_status
```

## Layout

| Path | Role |
|---|---|
| `supabase/config.toml` | Local stack config. **Ports moved to 553xx** (another project on this machine holds 543xx). |
| `supabase/migrations/20261002000000_paddle_billing.sql` | Renames `stripe_*` → `paddle_*` columns and `stripe_events` → `webhook_events`; adds `profiles.billing_event_at` (ordering guard). |
| `supabase/migrations/20261001000000_profiles_usage.sql` | `profiles`, `usage_daily`, `stripe_events`, `increment_usage()`, new-user trigger, RLS + grants. |
| `supabase/functions/_shared/` | `errors` (HttpError → `{error:{message}}`), `cors`, `auth` (JWT via `SUPABASE_JWKS` or secret), `profile` (`requirePro`), `usage` (cap, metering, rank counting), `db` (service-role client), `gemini` (REST client, ladder, SSE), `handlers` (pure proxy handlers), `account` (payload, checkout, portal), `webhook` (idempotent, order-tolerant Paddle events), `paddle` (REST client, customer/transaction/portal calls, `Paddle-Signature` verification). |
| `supabase/functions/<name>/index.ts` | `generate-json`, `generate-text`, `account`, `create-checkout`, `portal`, `paddle-webhook`. |
| `auth-core.js` | Extension-side PKCE helpers (`CF_AUTH`), loaded by the worker. |
| `scripts/db-test.sh`, `scripts/smoke-cloud.sh`, `scripts/smoke-paddle-webhook.sh` | Local DB assertions; end-to-end proxy smoke with a stubbed Gemini; webhook smoke with `openssl`-signed Paddle events. |
| `site/` | Static site deployed to Vercel project `catchfinder` → https://catchfinder.vercel.app (landing, legal pages, `checkout.html`, `thanks.html`). See [site.md](site.md). |

## Request contract (extension ↔ proxy)

- `POST /functions/v1/generate-json` `{ kind, system, parts, schema, maxTokens }` → `{ result, model, usage: { in, out, thinking } }`. `kind: "rank"` counts the `index|price|title` lines toward the **5,000 listings / UTC day** cap (429 when exceeded). Images in `parts` are URLs; the function inlines them.
- `POST /functions/v1/generate-text` `{ kind, system, turns, images, maxTokens, stream }` → `{ text, sources: [], model, usage }`, or with `stream: true` an SSE body of `data: {"text": "…"}` chunks and a final `data: {"done": true, "sources": [], "model": "…"}` (an in-stream failure is `data: {"error": {"message"}}`).
- `GET /functions/v1/account` → `{ tier, subscription_status, current_period_end, usage_today: { listings, requests }, limits: { listings_per_day } }`.
- `POST /functions/v1/create-checkout` → `{ url }`: finds or creates the Paddle customer by the signed-in user's email (linked to `profiles.paddle_customer_id`), creates a transaction for `PADDLE_PRICE_ID` with `custom_data.user_id`, and returns its checkout link — the account's **Default payment link** (`https://catchfinder.vercel.app/checkout.html`) + `?_ptxn=txn_…`, where Paddle.js opens the overlay. No per-transaction URL override is sent (that needs a fully approved domain; the default link doesn't). 409 if already Pro. `POST /functions/v1/portal` → `{ url }`: a fresh Paddle customer-portal session (overview URL only; 404 without a customer).
- Headers: `Authorization: Bearer <access token>`, `apikey: <anon key>`. Errors: 401 sign in, 402 subscription inactive, 429 fair-use, 5xx "having trouble", else the server message.
- Tier rule: `profiles.tier = 'pro'` **and** `subscription_status ∈ {active, past_due}`; written only by the webhook.
- Webhook rules (`paddle-webhook`): verifies `Paddle-Signature` (`ts=…;h1=…`, HMAC-SHA256 of `ts:rawBody` with `PADDLE_WEBHOOK_SECRET`, any h1 during rotation, 5-minute window) before parsing; 400 missing header, 401 bad signature, 500 on processing errors (Paddle retries every non-2xx). `transaction.completed` with a `subscription_id` links the ids and grants Pro (a completed transaction = paid period); `subscription.*` events set status, tier and `current_billing_period.ends_at`. Users are found by subscription id → `custom_data.user_id` → customer id. Ordering: events whose `occurred_at` is older than `profiles.billing_event_at` are ignored, so a late `past_due` can't revive a canceled subscription. Re-subscribe: an older subscription's events never overwrite the one on file (only `subscription.created` replaces it). Idempotent on `event_id` (`webhook_events`), released again if applying throws.
- Proxy image fetches are limited to `*.fbcdn.net` / `*.facebook.com`, 6 MB per photo, 10 s timeout.

## Auth details

- PKCE (`code_challenge_method=s256`) through `chrome.identity.launchWebAuthFlow`; the redirect is `https://<extension-id>.chromiumapp.org/`. The code is exchanged at `/auth/v1/token?grant_type=pkce` with `{ auth_code, code_verifier }`.
- Refresh 5 minutes before expiry (`grant_type=refresh_token`), single in-flight refresh. A rejected refresh clears `token`/`refreshToken` but keeps `tier`, so the profile shows "session expired — sign in again". A network error keeps the current token.
- Functions verify tokens against `SUPABASE_JWKS` (ES256 project keys **and** the legacy `oct` HS256 key); `SUPABASE_JWT_SECRET` is a fallback. The platform no longer injects the secret.
- **Extension ID is pinned** by the `key` in `manifest.json`: `lpfijllnlbbgaelcillhechcgoclomhj` → redirect URL `https://lpfijllnlbbgaelcillhechcgoclomhj.chromiumapp.org/`. The matching private key (`cf-ext-key.pem`) is **not** in the repo; keep it somewhere safe. The store package (`scripts/package.sh`) strips `key`, so the Web Store assigns its own ID: after the first upload, add `https://<store-id>.chromiumapp.org/*` to the Supabase redirect URLs ([launch-checklist.md](launch-checklist.md) §6).

## Owner setup checklist (one-time)

1. **Supabase project** — create it; note the project ref, the URL (`https://<ref>.supabase.co`) and the anon key. Paste them into `background.js` (`SUPABASE_URL`, `SUPABASE_ANON_KEY`).
2. **Google OAuth client** (Google Cloud Console → Credentials → OAuth client, type **Web application**): authorized redirect URI `https://<ref>.supabase.co/auth/v1/callback`. Copy the client ID + secret into Supabase → Authentication → Providers → Google.
3. **Supabase → Authentication → URL configuration → Redirect URLs**: add `https://lpfijllnlbbgaelcillhechcgoclomhj.chromiumapp.org/*` (and the store ID's URL later).
4. **Paddle** (sandbox first: https://sandbox-vendors.paddle.com): product "Catch Finder Pro" with a $4.99 monthly price → `PADDLE_PRICE_ID` (sandbox: `pri_01m3yjvrbxfg20qz9a4rzkb1dg`). Developer tools → Authentication → API key → `PADDLE_API_KEY`; client-side token → paste into `site/checkout.html` (`PADDLE_CLIENT_TOKEN`) and redeploy the site. Developer tools → Notifications → new webhook destination `https://<ref>.supabase.co/functions/v1/paddle-webhook` with events `transaction.completed`, `subscription.created`, `subscription.activated`, `subscription.updated`, `subscription.canceled`, `subscription.past_due`, `subscription.paused`, `subscription.resumed` → its secret key → `PADDLE_WEBHOOK_SECRET`. **My account → Settings → Website approval**: add `catchfinder.vercel.app`; then **Checkout → Checkout configuration → Default payment link** = `https://catchfinder.vercel.app/checkout.html` (required — Paddle refuses to create transactions without it). Webhooks live under **Events → Notifications**. For live: same steps in the live dashboard (vendors.paddle.com), website approval of catchfinder.vercel.app (or your domain), `PADDLE_ENV=production`, and `PADDLE_ENV = "production"` in `site/checkout.html`.
5. **Deploy** (from the repo root):
   ```bash
   supabase login
   supabase link --project-ref <ref>
   supabase db push
   supabase secrets set GEMINI_API_KEY=… PADDLE_API_KEY=… PADDLE_WEBHOOK_SECRET=… \
     PADDLE_ENV=sandbox PADDLE_PRICE_ID=pri_… \
     ALLOWED_ORIGIN=chrome-extension://lpfijllnlbbgaelcillhechcgoclomhj PRO_DAILY_LISTINGS=5000
   supabase functions deploy generate-json generate-text account create-checkout portal
   supabase functions deploy paddle-webhook --no-verify-jwt   # also pinned in config.toml ([functions.paddle-webhook] verify_jwt = false)
   (cd site && vercel deploy --prod)                            # the checkout page
   ```
   (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWKS` are injected by the platform.)
6. Reload the extension, open the profile → **Sign in with Google** → **Upgrade to Pro** (Paddle sandbox test card `4242 4242 4242 4242`, any future expiry, CVC `100`) → the badge flips to PRO within one 15-minute sync (or "Refresh status").

## Secrets

| Name | Where | Used by |
|---|---|---|
| `GEMINI_API_KEY` | function secret | `_shared/gemini.ts` (`GEMINI_STUB=1` returns canned replies instead) |
| `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET` | function secrets | checkout / portal / webhook signature |
| `PADDLE_ENV`, `PADDLE_PRICE_ID` | function config | sandbox vs production API, the Pro price (the checkout page is the Default payment link set in Paddle) |
| `ALLOWED_ORIGIN` | function secret | CORS (`*` locally) |
| `PRO_DAILY_LISTINGS` | function secret | fair-use cap (default 5000) |

Nothing secret lives in the extension: the anon key and project URL are public identifiers.

## Local development

```bash
supabase start                                   # Docker; ports 55321 (API) / 55322 (DB)
cp supabase/.env.local.example supabase/.env.local
supabase functions serve --env-file supabase/.env.local
./scripts/db-test.sh                             # migration assertions
./scripts/smoke-cloud.sh                         # json + SSE + 402 + 401 + usage row (GEMINI_STUB=1)
./scripts/smoke-paddle-webhook.sh                # forged 401, signed → pro, replay no-op, cancel → free
cd supabase/functions && deno test --allow-env --allow-read _shared/
./test/run-all.sh                                # extension-side node tests
```
Point the extension at the local stack with `cf_apiBase = "http://127.0.0.1:55321/functions/v1"` in `chrome.storage.local` (DevTools on the worker).

## Data the backend holds

Per user: email, tier, Paddle customer/subscription ids and status, period end; per day: counts of listings/requests/tokens. The proxy sees what the extension sends: listing titles/prices, photo URLs (fetched for inspection, not stored), chat messages. Nothing is logged beyond Supabase's function logs. The public privacy policy (`site/privacy.html`) is written from this section; keep them in sync.

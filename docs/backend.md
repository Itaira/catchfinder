# Backend — Supabase (auth, Pro proxy, billing)

One Supabase project runs everything Pro needs: **Auth** (Google sign-in),
**Postgres** (profiles, daily usage, webhook idempotency) and **Edge
Functions** (the proxy that holds our Gemini key, account/billing endpoints,
the Stripe webhook). Spec:
`superpowers/specs/2026-10-01-backend-auth-proxy-billing-design.md`.

```
extension (background.js)                     Supabase project
  signIn ── PKCE ──► /auth/v1/authorize ──► Google ──► /auth/v1/callback ──► chromiumapp.org/?code
          ◄──────── /auth/v1/token?grant_type=pkce  (access + refresh token)
  every 15 min / before each call: /auth/v1/token?grant_type=refresh_token
  cloud provider ──► functions/v1/generate-json | generate-text ──► Gemini (our key)
  profile view  ──► functions/v1/account | create-checkout | portal
Stripe ──► functions/v1/stripe-webhook ──► profiles.tier / subscription_status
```

## Layout

| Path | Role |
|---|---|
| `supabase/config.toml` | Local stack config. **Ports moved to 553xx** (another project on this machine holds 543xx). |
| `supabase/migrations/20261001000000_profiles_usage.sql` | `profiles`, `usage_daily`, `stripe_events`, `increment_usage()`, new-user trigger, RLS + grants. |
| `supabase/functions/_shared/` | `errors` (HttpError → `{error:{message}}`), `cors`, `auth` (JWT via `SUPABASE_JWKS` or secret), `profile` (`requirePro`), `usage` (cap, metering, rank counting), `db` (service-role client), `gemini` (REST client, ladder, SSE), `handlers` (pure proxy handlers), `account` (payload, Checkout, Portal), `webhook` (idempotent Stripe events), `stripe` (client + crypto provider). |
| `supabase/functions/<name>/index.ts` | `generate-json`, `generate-text`, `account`, `create-checkout`, `portal`, `stripe-webhook`. |
| `auth-core.js` | Extension-side PKCE helpers (`CF_AUTH`), loaded by the worker. |
| `scripts/db-test.sh`, `scripts/smoke-cloud.sh` | Local DB assertions; end-to-end proxy smoke with a stubbed Gemini. |

## Request contract (extension ↔ proxy)

- `POST /functions/v1/generate-json` `{ kind, system, parts, schema, maxTokens }` → `{ result, model, usage: { in, out, thinking } }`. `kind: "rank"` counts the `index|price|title` lines toward the **5,000 listings / UTC day** cap (429 when exceeded). Images in `parts` are URLs; the function inlines them.
- `POST /functions/v1/generate-text` `{ kind, system, turns, images, maxTokens, stream }` → `{ text, sources: [], model, usage }`, or with `stream: true` an SSE body of `data: {"text": "…"}` chunks and a final `data: {"done": true, "sources": [], "model": "…"}` (an in-stream failure is `data: {"error": {"message"}}`).
- `GET /functions/v1/account` → `{ tier, subscription_status, current_period_end, usage_today: { listings, requests }, limits: { listings_per_day } }`.
- `POST /functions/v1/create-checkout` → `{ url }` (Stripe Checkout, $4.99/month, no trial, reuses the Stripe customer when known). `POST /functions/v1/portal` → `{ url }` (404 without a customer).
- Headers: `Authorization: Bearer <access token>`, `apikey: <anon key>`. Errors: 401 sign in, 402 subscription inactive, 429 fair-use, 5xx "having trouble", else the server message.
- Tier rule: `profiles.tier = 'pro'` **and** `subscription_status ∈ {active, past_due}`; written only by the webhook.
- Webhook rules: `checkout.session.completed` links the Stripe ids and grants Pro only when `payment_status = "paid"` (delayed payment methods wait for the subscription events — keep Checkout **card-only** unless you want that window); `customer.subscription.*` own the status; a `created` event may replace the subscription id, but `updated`/`deleted` for an older subscription than the one on file are ignored (re-subscribe safety); `invoice.payment_failed` only moves `active → past_due` and never touches the tier; event ids are recorded for idempotency and released again if applying throws, so Stripe's retry gets a real attempt. **Pin the webhook endpoint's API version** when creating it (the handler reads `subscription.current_period_end` and `invoice.subscription` at the top level, pre-2025-03-31 shapes).
- Proxy image fetches are limited to `*.fbcdn.net` / `*.facebook.com`, 6 MB per photo, 10 s timeout.

## Auth details

- PKCE (`code_challenge_method=s256`) through `chrome.identity.launchWebAuthFlow`; the redirect is `https://<extension-id>.chromiumapp.org/`. The code is exchanged at `/auth/v1/token?grant_type=pkce` with `{ auth_code, code_verifier }`.
- Refresh 5 minutes before expiry (`grant_type=refresh_token`), single in-flight refresh. A rejected refresh clears `token`/`refreshToken` but keeps `tier`, so the profile shows "session expired — sign in again". A network error keeps the current token.
- Functions verify tokens against `SUPABASE_JWKS` (ES256 project keys **and** the legacy `oct` HS256 key); `SUPABASE_JWT_SECRET` is a fallback. The platform no longer injects the secret.
- **Extension ID is pinned** by the `key` in `manifest.json`: `lpfijllnlbbgaelcillhechcgoclomhj` → redirect URL `https://lpfijllnlbbgaelcillhechcgoclomhj.chromiumapp.org/`. The matching private key (`cf-ext-key.pem`) is **not** in the repo; keep it somewhere safe. When publishing: upload the PEM with the first Web Store submission so the store ID equals the dev ID, or (simpler) publish once, read the store's ID, and add that second redirect URL to Supabase.

## Owner setup checklist (one-time)

1. **Supabase project** — create it; note the project ref, the URL (`https://<ref>.supabase.co`) and the anon key. Paste them into `background.js` (`SUPABASE_URL`, `SUPABASE_ANON_KEY`).
2. **Google OAuth client** (Google Cloud Console → Credentials → OAuth client, type **Web application**): authorized redirect URI `https://<ref>.supabase.co/auth/v1/callback`. Copy the client ID + secret into Supabase → Authentication → Providers → Google.
3. **Supabase → Authentication → URL configuration → Redirect URLs**: add `https://lpfijllnlbbgaelcillhechcgoclomhj.chromiumapp.org/*` (and the store ID's URL later).
4. **Stripe**: product "Catch Finder Pro", recurring price $4.99/month → `STRIPE_PRICE_ID`. Webhook endpoint `https://<ref>.supabase.co/functions/v1/stripe-webhook` for `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_failed` → signing secret `STRIPE_WEBHOOK_SECRET`. Enable the Customer Portal in Stripe settings.
5. **Deploy** (from the repo root):
   ```bash
   supabase login
   supabase link --project-ref <ref>
   supabase db push
   supabase secrets set GEMINI_API_KEY=… STRIPE_SECRET_KEY=… STRIPE_WEBHOOK_SECRET=… STRIPE_PRICE_ID=… \
     ALLOWED_ORIGIN=chrome-extension://lpfijllnlbbgaelcillhechcgoclomhj PRO_DAILY_LISTINGS=5000 \
     CHECKOUT_SUCCESS_URL=https://catchfinder.app/thanks CHECKOUT_CANCEL_URL=https://catchfinder.app/cancel PORTAL_RETURN_URL=https://catchfinder.app/account
   supabase functions deploy generate-json generate-text account create-checkout portal
   supabase functions deploy stripe-webhook --no-verify-jwt   # also pinned in config.toml ([functions.stripe-webhook] verify_jwt = false)
   ```
   (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWKS` are injected by the platform.)
6. Reload the extension, open the profile → **Sign in with Google** → **Upgrade to Pro** (Stripe test card `4242 4242 4242 4242`) → the badge flips to PRO within one 15-minute sync (or "Refresh status").

## Secrets

| Name | Where | Used by |
|---|---|---|
| `GEMINI_API_KEY` | function secret | `_shared/gemini.ts` (`GEMINI_STUB=1` returns canned replies instead) |
| `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID`, `STRIPE_WEBHOOK_SECRET` | function secrets | checkout / portal / webhook |
| `ALLOWED_ORIGIN` | function secret | CORS (`*` locally) |
| `PRO_DAILY_LISTINGS` | function secret | fair-use cap (default 5000) |
| `CHECKOUT_SUCCESS_URL`, `CHECKOUT_CANCEL_URL`, `PORTAL_RETURN_URL` | function secrets | Stripe redirects |

Nothing secret lives in the extension: the anon key and project URL are public identifiers.

## Local development

```bash
supabase start                                   # Docker; ports 55321 (API) / 55322 (DB)
cp supabase/.env.local.example supabase/.env.local
supabase functions serve --env-file supabase/.env.local
./scripts/db-test.sh                             # migration assertions
./scripts/smoke-cloud.sh                         # json + SSE + 402 + 401 + usage row (GEMINI_STUB=1)
cd supabase/functions && deno test --allow-env --allow-read _shared/
./test/run-all.sh                                # extension-side node tests
```
Point the extension at the local stack with `cf_apiBase = "http://127.0.0.1:55321/functions/v1"` in `chrome.storage.local` (DevTools on the worker).

## Data the backend holds

Per user: email, tier, Stripe customer/subscription ids and status, period end; per day: counts of listings/requests/tokens. The proxy sees what the extension sends: listing titles/prices, photo URLs (fetched for inspection, not stored), chat messages. Nothing is logged beyond Supabase's function logs. This section feeds the privacy policy (SP3).

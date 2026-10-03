# Launch checklist

What's left between the current build (Paddle sandbox, unpublished) and a public
Chrome Web Store launch with paid Pro. Most of these are owner-only steps in
outside dashboards. Tick them off here as they're done.

The short, ordered version is [publish-todo.md](publish-todo.md).

Related: [store-listing.md](store-listing.md) (what to paste into the Web Store),
[backend.md](backend.md) (secrets, deploy commands, Paddle setup),
[main.md](main.md).

## 1. Paddle live

- [ ] Paddle live account (https://vendors.paddle.com): complete **business verification** (identity, payout bank details) as the sole proprietor "Itai Raviv".
- [ ] **Website approval** for `catchfinder.vercel.app` (or your custom domain, §5). Paddle reviews the site itself, so it must already show the product, pricing, Terms naming the seller (Itai Raviv), the Privacy and Refund policies, and links to all three in the navigation. All of this is live now.
- [ ] Create the live product "Catch Finder Pro" with a **$4.99 / month** price and **no trial**. Note the live `pri_…` id.
- [ ] Live **API key** (Developer tools → Authentication), with permissions for customers, transactions, subscriptions and customer portal sessions.
- [ ] Live **webhook destination** `https://zxegjyulrbgxnnremnvl.supabase.co/functions/v1/paddle-webhook` with the same 8 events as sandbox (see backend.md). Copy its secret.
- [ ] **Default payment link** = `https://catchfinder.vercel.app/checkout.html` (Checkout → Checkout settings).
- [ ] Live **client-side token**: put it in `site/checkout.html` (`PADDLE_CLIENT_TOKEN`) and set `PADDLE_ENV = "production"` there. Redeploy the site (`cd site && vercel deploy --prod --yes`).
- [ ] Function secrets, set with no space after `=` and never echoed:
  `! supabase secrets set PADDLE_ENV=production PADDLE_PRICE_ID=pri_… PADDLE_API_KEY=… PADDLE_WEBHOOK_SECRET=…`
- [ ] Buy Pro once with a real card, check the badge flips to PRO, then refund yourself from the Paddle dashboard and check it flips back.

## 2. Keys to rotate

These were pasted into the development chat and must be treated as exposed:

- [ ] **Supabase personal access token** (`sbp_fc8d…`): revoke at supabase.com → Account → Access tokens, create a new one, `supabase login --token …`.
- [ ] **Paddle sandbox API key** (ends `…_AJh`): revoke in the sandbox dashboard and replace the `PADDLE_API_KEY` secret (or let the live key replace it in §1).
- [ ] **Gemini API key** (`AQ.Ab8R…`): delete it in Google AI Studio, create a new one and set `! supabase secrets set GEMINI_API_KEY=…`.
- [ ] Keep `cf-ext-key.pem` (the private key that pins the dev extension ID) out of the repo and backed up somewhere safe.

## 3. Gemini billing

- [ ] The AI Studio project behind `GEMINI_API_KEY` has run out of prepaid credits (Pro scans return "Catch Finder Cloud is having trouble"). Add credits or switch the project to postpaid billing, and set a **budget alert** in Google Cloud Billing.
- [ ] Then run one live Pro scan, inspect and chat end to end (this was put on hold to avoid spending).

## 4. Identity and contact

- [ ] **Dedicated support address** (e.g. support@ your domain, or a separate Gmail). It currently uses the personal `itai.raviv1@gmail.com` in: `site/*.html` (footer, FAQ, legal pages), `docs/store-listing.md`, and the Web Store listing. Search for the address and replace every occurrence.
- [ ] **Business address and phone for the Web Store trader declaration.** The Pro plan makes you a trader, and EU users see the name, address and phone publicly. Use a business address (a registered *osek patur/murshe*, a virtual office or a PO box) rather than your home, and decide before submitting.
- [ ] Optional: register a business (*osek patur*) so Paddle payouts and Israeli tax reporting are in order. Ask an accountant.

## 5. Custom domain (optional)

- [ ] Buy a domain, add it to the Vercel project `catchfinder`, and update:
  - `homepage_url` in `manifest.json`
  - `SITE_URL` in `content.js`
  - the Paddle default payment link and website approval
  - the store listing URLs.

## 6. Chrome Web Store

- [ ] Developer account at https://chrome.google.com/webstore/devconsole ($5 one-time fee, 2-step verification on the Google account).
- [ ] Build the upload: `sh scripts/package.sh` → `dist/catch-finder-1.3.0.zip`. It runs the tests, strips `version_name` (so the developer Force-Pro toggle never ships) and `key`, and refuses if a `REPLACE` placeholder is left in.
- [ ] Fill in the listing, privacy practices and distribution tabs from [store-listing.md](store-listing.md), upload the 5 screenshots and the promo tile, and complete the trader declaration (§4).
- [ ] **Extension ID:** the store assigns a new ID (the zip has no `key`). After the first upload, copy it from the dashboard and:
  - add `https://<store-id>.chromiumapp.org/*` to Supabase → Authentication → URL configuration → Redirect URLs (keep the dev one).
  - set `ALLOWED_ORIGIN=chrome-extension://<store-id>`. `_shared/cors.ts` takes a single origin. The extension's `*.supabase.co` host permission already exempts its requests from CORS, so the dev build keeps working either way.
- [ ] **Publish the Google OAuth consent screen** (Google Cloud Console → Google Auth Platform / OAuth consent screen → Audience → **Publish app**, status *In production*). Fill in the app name, home page `https://catchfinder.vercel.app`, privacy URL `https://catchfinder.vercel.app/privacy.html`, terms URL and the authorized domain. While it is in *Testing* only listed test users can sign in, and sign-in is required, so everyone else (including the Web Store reviewer) gets "Access blocked". The app only asks for email/profile scopes, so no sensitive-scope verification is needed. Uploading a logo triggers Google's brand verification (a few days), so skip the logo or allow for that. Check sign-in with a Google account that isn't a test user.
- [ ] Submit for review. Expect a few days; host permissions on facebook.com and the `identity` sign-in usually get a closer look.
- [ ] After approval: replace "Coming soon to the Chrome Web Store" and the `#pricing` install links on `site/index.html` with the store URL, and redeploy.

## 7. Legal review

- [ ] Have someone qualified read `site/privacy.html`, `terms.html` and `refund.html`, especially:
  - the Israeli governing-law clause
  - GDPR rights for EU users
  - the Chrome Web Store Limited Use statement.
- [ ] Re-check the pages whenever data handling changes (a new AI provider, analytics, an ad network) and update their "Last updated" date.

## 8. Future web or mobile app

The extension may only show contextual, non-personalized ads, and may never sell user data (Chrome Web Store Limited Use). A separate web or mobile app could do more with ads and data, but only after it has its own consent setup:

- [ ] Its own privacy notice (the extension's policy doesn't cover it).
- [ ] A GDPR/ePrivacy consent banner (a certified CMP if you use Google ads) before any non-essential cookies or ad tracking.
- [ ] CCPA/CPRA "Do Not Sell or Share" opt-out for California users.
- [ ] Apple App Tracking Transparency prompt and a privacy nutrition label (iOS), and the Google Play data safety form (Android).
- [ ] An ad network or data-sharing agreement only after the above, and never with data collected by the extension.

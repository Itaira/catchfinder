# Catch Finder — Launch prep (sub-project 3)

Status: draft for review · 2026-10-02 · Builds on PR #1 (tiers) and PR #2 (backend)

Get Catch Finder ready for two external reviews — **Paddle's live account
verification** (domain review + identity) and **Chrome Web Store review** —
and make sign-in mandatory for every user.

## Decisions (settled with the owner)

| Decision | Choice |
|---|---|
| Who must sign in | **Everyone**, Free included. Until signed in, the panel and popup show only a sign-in screen. |
| Seller identity | Brand-first: "Catch Finder" everywhere; the legal name **Itai Raviv** appears once, in the Terms' operator line (Paddle: "legal name preferred for sole proprietors"). Company / business address before the Chrome Web Store listing (checklist). |
| Contact email | The owner's personal Gmail **for now**, flagged on the launch checklist to replace with a dedicated support address. |
| Refunds | Full refund within **14 days** of any charge, via the Paddle receipt or email. |
| Domain | Stay on `catchfinder.vercel.app` for now; custom domain is a checklist item. |
| Data / ads | Only what Chrome Web Store Limited Use permits: contextual ads + affiliate links (based on the listing being viewed, not a user profile), aggregated and anonymized statistics for internal operations, business-transfer clause with explicit consent. **No sale of personal data, no personalized ads.** A future web/mobile app gets its own notice and consent flow (checklist). |
| Landing layout | Z-pattern hero → alternating "how it works" → horizontal strips (pricing, FAQ, footer), from the owner's reference article. Real UI screenshots, specific copy, no template tropes. |

## 1. Mandatory sign-in (extension)

- **Signed in** = `cf_account.token` present. A rejected refresh already clears
  the token (SP2), so an expired session falls back to the sign-in screen; a
  network failure keeps the token (no false sign-outs).
- **Panel gate** (`viewMode: "signin"`): replaces controls, status, list and
  account bar with one centered card — logo, one line ("Rank every listing in
  a Marketplace search by how good a deal it is"), **Sign in with Google**,
  a busy state, the error line, and links to Terms and Privacy on the site.
  After a successful sign-in the panel restores its normal layout (results
  view, empty state). `CF_TIERS.onChange` drives the switch, so signing out
  from any view returns to the gate immediately.
- **Popup gate**: when signed out the popup shows "Sign in to start" (sends
  `signIn` to the worker) instead of "Scan current search".
- **Options page**: works without sign-in (people need it to read about
  providers), unchanged.
- **Scan entry points** (`onScan`, popup "scan" message) refuse while signed
  out and show the gate.
- Free users still bring their own Gemini key after signing in. Their profile
  row is created by the existing trigger (tier `free`); no backend changes.
- The developer "Force Pro" flag does **not** bypass sign-in (it upgrades
  tier only).

## 2. Website (`site/`, catchfinder.vercel.app)

Pages: `index.html` (landing), `privacy.html`, `terms.html`, `refund.html`,
plus the existing `checkout.html` / `thanks.html`. A shared header (logo, nav:
How it works · Pricing · FAQ) and footer (Privacy · Terms · Refunds · Contact
email · "© 2026 Catch Finder") on every page — Paddle requires the legal pages
reachable from navigation.

Landing structure:
1. **Hero (Z-pattern)** — left: headline, two-sentence subhead, primary CTA
   "Add to Chrome" (placeholder → `#install` note "Coming to the Chrome Web
   Store" until the listing is live), secondary "See how it works". Right:
   the real panel screenshot showing ranked deals.
2. **How it works (alternating)** — three rows, image/text swapping sides:
   scan a search → see the catches ranked with reasons and retail price →
   inspect photos and ask questions. Each with a real screenshot.
3. **Pricing strip** — Free vs Pro table: price, daily listings, API key,
   ads, models, cancel anytime.
4. **FAQ strip** — 6 written questions: which sites, does it buy for me (no),
   what data leaves my browser, refunds, cancelling, Facebook account safety
   (we only read the page you're on; no posting, no logins).
5. **Footer**.

Design rules: one accent (the extension's violet), a real font pairing
loaded from Google Fonts (not a default-template face), restrained type
scale, asymmetric spacing, no gradient blobs / emoji / stock icons /
three-identical-cards, copy with concrete numbers and Marketplace context
(₪ prices). Responsive to 360 px. Light/dark: dark only (matches the product).

Screenshots: rendered from the stub harness with realistic made-up listings
(no real people, no Facebook branding), captured at 2× and cropped; reused for
the store listing.

## 3. Legal pages (content outline)

Each page: "Last updated" date, plain language, headings.

**Privacy Policy**
- Who we are: Catch Finder, operated by Itai Raviv (Israel); contact email.
- What we collect, as a table per tier:
  - All users: Google account email, name, profile photo (sign-in); account
    tier and subscription status; daily usage counts (listings, requests,
    tokens). Stored in Supabase, AWS eu-west-1 (Ireland).
  - Stored only in your browser: settings, your API keys, scan history,
    chats, usage tab data.
  - Free tier: listing text, photo links and chat messages go directly from
    your browser to the AI provider you chose with your own key (Google
    Gemini, Anthropic Claude, or Chrome's on-device model). On Google's free
    API tier Google may use prompts to improve its models.
  - Pro: listing text, photo links and chat messages pass through our servers
    to Google Gemini's paid API; not stored by us; Google's paid API terms
    don't use them for training.
  - Payments: Paddle (merchant of record) processes payment details; we
    receive customer/subscription ids and status, never card numbers.
- What we don't collect: browsing history, other sites, Facebook
  credentials, messages; we read only the Marketplace page you're on when you
  scan.
- **Advertising and data sharing**: contextual ads and affiliate links based
  on the listing you're viewing (we may earn a commission); no personal data
  shared with advertisers; **we don't sell personal data or use it for
  personalized advertising**; aggregated and anonymized statistics for
  internal operations; business transfer only with your explicit consent.
- Processors: Supabase, Google (sign-in, Gemini), Anthropic (only if you pick
  Claude with your key), Paddle, Vercel (website hosting).
- Retention and deletion: account data kept while the account exists;
  deletion on request by email within 30 days; usage counts deleted with the
  account.
- Your rights (GDPR-style: access, correction, deletion, export, objection),
  children (not for under 16), security, international transfers, changes
  to this policy (notice for material changes; consent where required).
- Chrome Web Store Limited Use statement.

**Terms of Service**
- Operator line: "Catch Finder is operated by Itai Raviv, an individual based
  in Israel."
- The service, accounts (Google sign-in), Free and Pro plans, Pro billing via
  Paddle (Paddle's buyer terms apply to the purchase), cancel anytime (access
  until the paid period ends), fair use (5,000 listings/day on Pro),
  acceptable use (personal use; comply with Facebook's terms; no automated
  bulk scraping beyond the extension's own behavior), AI output is an
  estimate not advice, third-party services, availability, disclaimers,
  limitation of liability, termination, changes, governing law Israel,
  contact.

**Refund Policy**
- 14 days from any charge, full refund, no questions; how to request (Paddle
  receipt link or email); after 14 days cancel anytime and keep Pro to the
  end of the period; refunds processed by Paddle.

These are drafts that match the code's behavior; the owner should have them
reviewed before taking real payments (stated in the checklist, not on the
pages).

## 4. Store listing (`docs/store-listing.md`)

Name "Catch Finder — Marketplace Deal Finder"; summary ≤ 132 chars; long
description; category Shopping; language English; single-purpose statement;
privacy practices answers (data types: personally identifiable information,
authentication information, website content; uses; Limited Use
certifications); one justification per permission (`storage`,
`unlimitedStorage`, `activeTab`, `scripting`, `tabs`, `offscreen`,
`identity`, `alarms`) and per host permission (facebook.com, fbcdn.net,
generativelanguage.googleapis.com, api.anthropic.com, supabase.co); privacy
policy URL; 5 screenshots 1280×800 (`site/img/store-*.png`); small promo tile
440×280. The extension's name avoids "Facebook" (trademark); descriptions use
it only to say what it works with.

## 5. Release build

- `scripts/package.sh` → `dist/catch-finder-<version>.zip` containing only
  extension runtime files (manifest, js, html, css, icons); strips
  `version_name` (so the developer Force-Pro row never ships); fails if any
  `REPLACE` placeholder remains or tests fail.
- Manifest: version `1.3.0`, updated description, `homepage_url` →
  catchfinder.vercel.app.

## 6. Launch checklist (`docs/launch-checklist.md`)

Paddle live (verification, domain review of the site, live product/price,
live API key + webhook + default payment link + client token,
`PADDLE_ENV=production`, `PADDLE_ENV = "production"` in checkout.html);
rotate every key pasted in chat (Supabase access token, Paddle sandbox key,
Gemini key); Gemini credits / postpaid billing; dedicated support email;
custom domain (optional); company or business address before the Chrome Web
Store trader declaration; Chrome Web Store developer account ($5), upload,
extension-ID handling (store ID → add its chromiumapp.org redirect in
Supabase); legal review of the pages; future web/mobile app: own privacy
notice + consent (GDPR consent banner, CCPA opt-out, Apple ATT, Play data
safety) before any ad network or data sharing beyond the above.

## 7. Testing

- Sign-in gate: harness assertions (signed out → only the gate; scan entry
  points refuse; sign-in success → normal panel; sign-out from profile → gate;
  rejected refresh → gate; Force-Pro flag doesn't bypass); popup gate via the
  options-style stub loader; existing SP1/SP2 harness suites still green.
- Site: a link checker script (every internal link and asset resolves; every
  page has the footer legal links); visual check in Chrome at 1440 px and
  390 px.
- Package script: produces a zip without `version_name`, without docs/tests/
  supabase/site, and refuses on placeholders.

## Out of scope

Affiliate ads implementation; server-side Free cap; Paddle live switch
itself (owner, via checklist); the web/mobile app.

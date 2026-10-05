# Catch Finder — Project Index

A Chrome extension (Manifest V3) that scans a Facebook Marketplace search, ranks
every listing by deal quality with an AI model of your choice — **Gemini** (free
API key), **Claude** (API key), or **Chrome's built-in Gemini Nano** (on-device,
no key) — and inspects photos for flaws on the listings you flag as catches.

## Current state

v1.3.0 (dev) — launch-ready build, not yet published. **Google sign-in is
required for every tier**: until signed in, the panel and popup show only a
sign-in gate. **Free / Pro tiers**: Free = bring-your-own Gemini key +
house-ad slots + a 250-listings/day cap with a counter; Pro = our keys via
the `cloud` provider (Supabase Edge Functions), no ads, 5,000/day fair use,
$4.99/month through Paddle (merchant of record, no trial). See
[tiers-and-ads.md](tiers-and-ads.md) and [backend.md](backend.md). The backend
is deployed (Supabase project `zxegjyulrbgxnnremnvl`, Paddle **sandbox**); the
billing loop is proven end to end in sandbox. The public website
(https://catchfinder.vercel.app: landing page, Privacy, Terms, Refunds,
checkout) is live. Its design is light, white and violet, Apple-like and modeled on
nomadpoint.app. It has frosted-glass surfaces, a floating pill nav, a split
hero with a rotating headline line next to the real panel, and sticky feature
sections that blur in as they scroll. The lens-and-hook logo is shared with the
extension (see [site.md](site.md)). The Web Store listing is drafted in
[store-listing.md](store-listing.md), and `scripts/package.sh` builds the
upload. What's left is owner-only (Paddle live, key rotation, Gemini credits,
Web Store account): the ordered list is [publish-todo.md](publish-todo.md), with details in [launch-checklist.md](launch-checklist.md). Provider is picked in Settings; new installs
default to **Gemini** (free key), existing installs with an Anthropic key stay
on **Claude**. Two-tier scoring:

- **Pass 1 — rank everything (cheap):** auto-scrolls the search, scrapes all
  listings, sends them to the selected provider in text-only batches (30, or 10
  for Nano), and ranks them 0–100 with a one-line reason and a 🔥 catch flag.
  Defaults: **Gemini 3.5 Flash-Lite** / **Claude Haiku 4.5**. Two scan-time
  filters run before scoring (so they save cost/quota): **Skip free / ₪1**
  placeholder listings, and **Only new** (skip listings already scanned for
  this search — per-search memory in `chrome.storage.local`). A **Max**
  picker (25 / 50 / 100 / 150 / All, default 50) caps how many eligible
  listings get scored, and stops auto-scrolling once that many are found. A
  **Stop** button aborts a running scan in either phase, keeping whatever was
  scored so far.
- **Pass 2 — deep inspect (sharp):** a per-listing button opens that listing's
  item page in a background tab, scrapes the **full photo gallery**, closes the
  tab, and sends the photos to a vision model to hunt for flaws and confirm the
  catch. Defaults: **Gemini 3.8 Flash** / **Claude Sonnet 4.6**. Nano only if the
  device's built-in model supports image input.
- **Chat on this listing:** a per-card **Chat** button opens a threaded
  follow-up conversation about that listing ("is this a fair price?", "what
  should I ask the seller?") using the provider's inspect model. The first
  turn scrapes the item page once for context; Gemini replies stream in and
  carry Google Search grounding citations. Threads persist per listing. See
  [chat.md](chat.md).

Decision log: a "log in with your Claude subscription" backend (via a local
Claude Code bridge) was considered and rejected for distribution — Anthropic
doesn't permit third-party products to use claude.ai subscription limits.
Bring-your-own-key + Gemini free tier covers the "free for users" goal.

## Architecture

| File | Role |
|------|------|
| `manifest.json` | MV3 config (v1.3.0, `version_name` "1.3.0 dev" gates the developer tier toggle; `scripts/package.sh` strips it and the dev-only `key` for the store zip; `homepage_url` = the site). Host perms for `*.facebook.com`, `api.anthropic.com`, `generativelanguage.googleapis.com`, `*.fbcdn.net` (photo bytes for Gemini/Nano), `*.supabase.co` (backend). `tabs` + `scripting` perms let the worker open/scrape/close item pages for the full photo set; `offscreen` hosts the on-device model. `icons` + `action.default_icon` point at `icons/icon{16,32,48,128}.png`. |
| `supabase/` | Backend: migration (`profiles`, `usage_daily`, `webhook_events`), Edge Functions (`generate-json`, `generate-text`, `account`, `create-checkout`, `portal`, `paddle-webhook`) and their `_shared/` modules + Deno tests. See [backend.md](backend.md). |
| `site/` | Static site on Vercel (https://catchfinder.vercel.app): landing page (`index.html` + shared `style.css` + `main.js` for the nav, hero video and scroll animations; self-hosted fonts in `fonts/`; logo `favicon.svg` with PNG fallbacks), `privacy.html`, `terms.html`, `refund.html`, `checkout.html` (Paddle.js overlay opened with `?_ptxn=`), `thanks.html`; `img/` holds the screenshots, the hero video (`demo.mp4`) and the promo tile. See [site.md](site.md). |
| `scripts/` | `screenshots.mjs` (store/site images), `record-demo.mjs` (hero video), `page-shot.mjs` (responsive page capture), `render-svg.mjs` (SVG → transparent PNG icons), `check-site.py` (site link checker), `package.sh` (Web Store zip), plus the backend smoke scripts. See [site.md](site.md). |
| `auth-core.js` | PKCE helpers for Google sign-in (`CF_AUTH`), loaded by the worker. |
| `tiers.js` | Shared module (`CF_TIERS`) loaded before `content.js` and by the options page: account state / `isPro()`, free daily quota, ad-slot component with pluggable sources. See [tiers-and-ads.md](tiers-and-ads.md). |
| `content.js` | Runs on Marketplace pages: auto-scroll, scrape, the side-panel overlay UI, the per-listing chat view, account bar + profile view. See [scraping-and-ui.md](scraping-and-ui.md), [chat.md](chat.md), [tiers-and-ads.md](tiers-and-ads.md). |
| `background.js` | Service worker: reads provider config from storage, provider-agnostic `generateJSON()` (structured output, both scoring passes) and `generateText()` (multi-turn chat, streaming, grounding) → Claude / Gemini / Nano / Cloud (Pro proxy stub); `recordUsage()` ledger behind the usage tab; account commands (`signIn` / `signOut` / `accountSync` / `checkout` / `portal`) with PKCE sign-in and token refresh. See [scoring.md](scoring.md), [chat.md](chat.md), [providers.md](providers.md) and [usage.md](usage.md). |
| `nano-core.js` | Chrome Prompt API (Gemini Nano) wrapper + tolerant JSON parser; shared by the worker and the offscreen document. |
| `offscreen.html/js` | Offscreen document that hosts the `LanguageModel` session (the Prompt API isn't available in workers) and relays requests. |
| `overlay.css` | Styles for the injected panel (all classes namespaced `cf-`). |
| `options.html/js` | Provider picker (Gemini / Claude / Chrome built-in), per-provider keys + model dropdowns, Nano download button, default search intent (`chrome.storage.local`). See [options.md](options.md). |
| `popup.html/js` | Toolbar popup: trigger a scan / open settings; signed out it shows only "Sign in to start". |
| `test/` | Node regression scripts (no framework): `./test/run-all.sh` or `node test/<name>.test.js`. Gemini grounding-429 / 503 ladder / in-stream errors, usage ledger, tiers (account, quota, ads), cloud provider. `test/package.test.sh` checks the store zip. `test/harness/` is the stubbed-`chrome.*` DOM harness for the panel, options page and popup, plus `showcase.html` and `promo.html` for the images (see its README). |
| `icons/` | Extension icons at 16/32/48/128 px: the Catch Finder mark, a violet tile (#8F88FF → #7C74FF) with a white lens whose handle ends in a fishing hook, and a sparkle inside. They're rendered from `brand/logo.svg` (and `brand/logo-store.svg`, which pads the 128 px icon per Web Store guidance) with `node scripts/render-svg.mjs`. The same mark is inlined in `content.js` (`LOGO()`) for the panel header, the sign-in gate and the collapsed side tab, and used as the website favicon. |

### Data flow

```
content.js  --autoScroll--> scrapeListings()
     |  chrome.runtime.connect("catchfinder")
     v
background.js  --rank batches--> generateJSON() --> Claude (api.anthropic.com)
     ^                                          |-> Gemini (generativelanguage.googleapis.com)
     |  deep-inspect (photos) on demand         '-> Nano  (offscreen.html, on-device)
     |  chat (history + context) --> generateText() --> same three providers
     |      (progress: details / thinking / delta chunks; reply + sources)
content.js renders ranked side panel / chat thread
```

The API calls live in the **background worker**, not the content script, because
Facebook's page CSP blocks direct fetches to the API hosts from the page. The
worker reads the provider/keys/models from `chrome.storage.local` itself;
content.js only sends commands. Images go to Claude by **URL source**
(Anthropic fetches fbcdn server-side); for Gemini and Nano the worker fetches
the fbcdn bytes itself (base64 inline data / `Blob`). Details in
[providers.md](providers.md).

## Setup

1. `chrome://extensions` → enable Developer mode → **Load unpacked** → select this folder.
2. Open a Marketplace page → the panel shows **Sign in with Google** (required for every tier).
3. Click the extension → **Settings** → pick a provider (Gemini free key, Claude API key, or Chrome built-in), paste the key / download the on-device model, pick models, save.
4. Go to a Facebook Marketplace **search results** page → open the 🎯 panel → **Scan this search**.
5. Click **Deep inspect photos** on any catch for a vision flaw-check.
6. Click **Chat** on any card to ask follow-up questions about that listing.
7. **Pro:** account bar → profile → **Upgrade to Pro**; no key needed afterwards.

Release: `sh scripts/package.sh` → `dist/catch-finder-<version>.zip` (see [launch-checklist.md](launch-checklist.md)).

## Token optimization

Pass 1 (ranking) is tuned to minimize API tokens: compact `index|price|title`
input lines instead of JSON (no repeated keys / 16-digit ids / location),
short single-letter output keys, reasons capped to ~10 words, and larger
batches (30) to amortize the system prompt. Pass 2 (vision) caps photos at 6.
The scan-time filters (Skip free/₪1, Only new) also cut what gets scored.

## Search history & retail price

- **Retail price:** the ranking model returns an estimated "if bought new" price
  per listing (`n` field); each card shows `new ~<price>` and a savings `−X%`
  chip when it's below retail.
- **Search history:** every completed scan is saved to `chrome.storage.local`
  (`cf_history`, last 25, `unlimitedStorage` permission). The clock icon in the
  header opens a history view; click a past scan to reload its ranked results,
  or delete entries / clear all. Deep-inspect results are mirrored into the
  matching saved scan so they survive a reload.
- **API usage tab:** gauge icon in the header shows today's requests /
  tokens / 429s per model (Pacific day, matching Google's quota reset) with
  user-entered daily caps and a 7-day history. Gemini has no quota API, so
  the worker counts every call itself (`cf_usage`). See [usage.md](usage.md).
- **Tier state:** `cf_account` (tier, identity, access + refresh tokens, subscription status), `cf_devTier`
  (developer override), `cf_scanQuota` (free cap, local day), `cf_usageCaps`.
- **Chat threads:** stored separately in `cf_chats` keyed by listing id (last
  50 threads), with the scraped listing context cached on the thread so later
  turns don't re-open the item page. Cards show a message-count pill when a
  thread exists. See [chat.md](chat.md).

## Design

Refined dark UI: single restrained accent (violet), inline SVG icons (no emoji),
green→slate score badges (green = best deal), a subtle "CATCH" tag, real
thumbnails, switch toggles. See [scraping-and-ui.md](scraping-and-ui.md).
The Settings page and toolbar popup share the same token palette
(`--cf-bg #0c0d10`, `--cf-surface #16181d`, `--cf-accent #7c74ff`) and show
the logo (`icons/icon48.png`) in their headers, so all three surfaces match.

## Key decisions

- **Two-tier models** keep cost sane: full-coverage text ranking is cheap;
  vision runs only on hand-picked candidates.
- **Multi-provider (v1.1.0)** behind one `generateJSON()` seam; Gemini is the
  default for new installs (free tier), existing Claude users are migrated to
  `cf_provider = "claude"` automatically. Gemini uses the stable
  `generateContent` REST API (Google's newer `interactions` API is optional);
  Nano runs in an offscreen document because the Prompt API is not exposed to
  workers. See [providers.md](providers.md).
- **URL image source** avoids canvas-taint / CORS issues with fbcdn images.
- **Heuristic scraping** (anchor-based, not class-name-based) is resilient to
  Facebook's obfuscated/rotating class names but still best-effort.

## Live validation

Scraping was verified against live Facebook Marketplace (Tel Aviv; mixed
Hebrew/English titles, ₪ prices) via browser automation. Three fixes came out of
it and are in the code: multi-currency price detection, incremental accumulation
to survive the grid's DOM virtualization, and dropping strikethrough discount
prices. Result on live searches: 100% of listings parsed with complete
price/title/location/image fields. See [scraping-and-ui.md](scraping-and-ui.md).
The Anthropic API round-trip (rank + vision) is wired and validated for shape but
was not exercised end-to-end (needs a real API key in the loaded extension).
Likewise the Gemini and Nano paths (v1.1.0) were verified against current Google
/ Chrome documentation and unit-smoke-tested (JSON repair, schema conversion,
base64 chunking, retry parsing, provider migration) but not run against the live
APIs. The same applies to the chat path (`generateText()`: Gemini streaming +
Google Search grounding, Claude multi-turn, Nano session replay).

## Known limitations / next steps

- Deep inspect opens each item page in a **background tab** (inactive, then
  closed). It flashes briefly in the tab strip and adds ~3–4s per inspect for
  page render. Photo extraction relies on `alt="Product photo of …"` (English
  FB UI) with a size-based fallback for other locales — see
  [scoring.md](scoring.md).
- Facebook's DOM changes periodically; if titles/prices ever come out blank,
  `scrapeListings()` / `isPriceLine()` in `content.js` are where to adjust; if
  the photo set comes back empty, `pagePhotoExtractor()` in `background.js`.
- Ranking scores are anchored to typical market value (via the model's
  knowledge), not a computed price statistic across the search. A client-side
  median-per-category prior could sharpen Pass 1 later.

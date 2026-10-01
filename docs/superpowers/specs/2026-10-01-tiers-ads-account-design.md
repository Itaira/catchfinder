# Catch Finder — Free/Pro tiers, ad slots, account bar (extension side)

Status: draft for review · 2026-10-01 · Sub-project 1 of 3

This is the extension-side half of moving Catch Finder from a bring-your-own-key
tool to a product with a **Free** tier (BYO Gemini key, ads, daily cap) and a
**Pro** tier (Google login, hosted keys through a proxy, no ads, no cap).
Sub-project 2 (backend: Supabase auth, proxy, metering, Stripe) and
sub-project 3 (Chrome Web Store launch) get their own specs. Everything here
must work **without** the backend existing: login shows "coming soon", every
user is Free, and the Pro paths are exercised only by a dev flag.

## Goals

- Free users see the product's value and a clear reason to upgrade: a visible
  daily cap with a counter, and tasteful in-panel promotion. Pro users get a
  clean, ad-free, uncapped experience.
- Ads are **slots**, not a network: house ads today, an affiliate source
  stubbed, a network source possible later — one component, one tier check.
- Account UI is low-key: a slim bar at the bottom of the panel that fits the
  existing dark/violet design and never competes with results.
- Nothing in scraping, ranking, chat, history or the usage tab changes
  behavior for Pro users beyond the provider they talk to.

## Non-goals (this sub-project)

- Real Google login, token refresh, server-side quota, Stripe — sub-project 2.
- Affiliate links and partner tags — the `affiliate` ad source is an
  interface stub that returns `null` (slot stays empty / falls back to house).
- Store listing, privacy policy, permission justifications — sub-project 3.
- Server enforcement of the free cap. The Free cap is client-side by design;
  Pro quotas are enforced by the proxy later.

## Decisions (settled)

| Decision | Choice | Why |
|---|---|---|
| Free daily cap | **250 listings scored / day**, local-midnight reset | It's our rule, not Google's; "listings scored" is what costs quota and what users understand |
| Default Max picker | **150** (free choices 25/50/100/150; Pro adds 250/All) | Makes the cap bite after ~2 scans, keeps Pro meaningful |
| Listing ad | On-card house/affiliate card, **not** an interstitial | Chrome Web Store treats navigation-interrupting ads as obstructive |
| Ad sources at launch | `house` only; `affiliate` stubbed; `network` absent | No network chosen; mainstream networks reject extensions anyway |
| Account bar | Fixed strip at the panel bottom, 36 px, text-2 color, one accent badge | "Low key, fitting in" |
| Pro provider | New `cloud` provider in the worker (same payloads → proxy) | Keeps the `generateJSON` / `generateText` seam; backend plugs in without touching the UI |

## 1. Account state & tier

```
chrome.storage.local.cf_account = {
  tier: "free" | "pro",
  email?: string, name?: string, avatar?: string,   // from login (SP2)
  token?: string, expiresAt?: number,                // proxy auth (SP2)
  updatedAt: number
}
```

- Missing/invalid → `{ tier: "free" }`. Tier is read at panel init and on
  `chrome.storage.onChanged` (`cf_account`), re-rendering the account bar,
  the Max picker choices, the quota chip, and any mounted ad slots.
- `isPro()` is the **single** tier check used by the UI. No feature reads
  `cf_account` directly.
- Dev flag: `cf_devTier = "pro"` in storage (set from the options page's
  hidden "developer" row, visible only when `chrome.runtime.getManifest().
  version_name` contains `dev`) forces Pro so the ad-free/uncapped paths can
  be tested before the backend exists.
- Worker: `loadConfig()` reads `cf_account`; when `tier === "pro"` and a token
  is present, `provider` resolves to `"cloud"` regardless of the stored
  provider setting (the user's own keys are ignored while Pro). Settings
  shows the provider picker dimmed with "Pro uses Catch Finder Cloud".

## 2. Free daily cap

```
cf_scanQuota = { day: "YYYY-MM-DD" (local), used: number }
```

- `FREE_DAILY_LISTINGS = 250`. `quotaRemaining()` = `250 − used` for today,
  resetting when `day` ≠ today (local time).
- `onScan()` (Free only): `limit = min(maxPicker, quotaRemaining())`. If the
  remaining is 0, the scan button is replaced by **"Daily limit reached —
  Upgrade to Pro"** (accent-outlined, opens the Profile view) and `onScan`
  returns early. If remaining < Max picker, the status line notes
  `Scoring 37 of 50 (37 left today)`.
- After scoring: `used += res.scored` (partial/aborted scans count only what
  was scored; failed scans count 0). Written before the history save.
- Counter chip (account bar): `137 / 250 today` with a 2 px bar; turns amber
  at ≥ 80 %, red at 100 %. Pro: `Unlimited`.
- The Max picker's option list is rebuilt from `isPro()`: Free = 25/50/100/150;
  Pro = 25/50/100/150/250/All. A stored `cf_maxListings` outside the allowed
  set snaps to 150.
- Deep inspect and chat are **not** capped for Free (they're per-listing and
  cheap); they remain a Pro upsell only through ads.

## 3. Ad slots

### Component

`mountAd(placement, host, ctx)` in `content.js` (and a copy in
`options.js` for the settings page — the two documents can't share code
without a build step; keep it to ~40 lines).

```
placement: "settings" | "prescan" | "results" | "chat" | "listing"
ctx:       { listing? }          // for listing/results creatives
```

- Returns immediately (renders nothing) when `isPro()`.
- Asks sources in order for a creative: `affiliate(placement, ctx)` →
  `house(placement, ctx)`. First non-null wins. A creative is
  `{ title, body, cta, href | onClick, label: "Sponsored" | "Catch Finder" }`.
- Renders `.cf-ad` — same card chrome as results (surface, 1 px line,
  10 px radius), a 10 px uppercase label top-right, title + one-line body,
  one small CTA button. Never an image, never animated.
- Every mounted slot registers in a `mountedAds` set; on tier change to Pro
  they're removed.

### Placements & cadence

| Placement | Where | Cadence |
|---|---|---|
| `settings` | `options.html`, between the provider cards and the first provider section | 1 |
| `prescan` | Below the status line in the results view **only while `ranked` is empty** (replaces the "No listings yet" empty state's lower half) | 1 |
| `results` | In `render()`, after every **5th** card of the *current view* (post sort/filter) | ⌊n/5⌋ |
| `chat` | Bottom of the chat message list, above the composer, inside the scrolling area so they don't steal composer space | 2, stacked |
| `listing` | Inside each result card's footer, right of the Open/Chat/Inspect buttons, as a compact single-line creative (`.cf-ad-inline`) | 1 per card, but **only when the `affiliate` source returns a creative** — house ads never go inline |

### Sources

- `house`: three rotating creatives keyed by placement:
  - "Upgrade to Pro — no ads, no daily cap, sharper models." (CTA: *See Pro*)
  - "Tired of pasting API keys? Pro signs in with Google." (CTA: *See Pro*)
  - "Pro inspects photos with the strongest model." (CTA: *See Pro*)
  CTA opens the Profile view. Rotation index persists per session so the
  same creative doesn't repeat in adjacent slots.
- `affiliate`: **stub**. Signature `affiliate(placement, ctx) → creative | null`,
  returns `null` for now. Documented contract: when implemented it receives
  `ctx.listing` (`title`, `price`, `retail`, currency) and builds a
  "Buy new ~₪1,200" creative with a partner link; Amazon only for
  USD/EUR/GBP, eBay/AliExpress otherwise.
- `network`: not present; adding one = another function with the same
  signature placed first in the order.

### Policy guardrails (so SP3 doesn't bounce)

- Every creative is labeled; house ads say "Catch Finder", third-party ones
  "Sponsored".
- No ads outside the panel/options page; nothing injected into Facebook's own
  DOM or over its content; no interstitials; no auto-opening tabs.

## 4. Account bar & Profile view

### Bar

- `.cf-account` — fixed strip at the bottom of `.cf-panel` (the panel is a
  flex column; the bar is the last child, `flex: 0 0 36px`, the list shrinks).
  Visible in every view, including chat (where `.cf-controls` is hidden).
- Layout, left → right: 20 px avatar (initial in a surface circle when no
  image) · name or **Sign in** (text-2, 12 px) · tier badge (`PRO` accent
  pill / `FREE` muted pill, 10 px, uppercase) · spacer · quota chip
  (`137/250`, muted, with the 2 px bar underneath, Free only) · gear icon.
- Colors: `--cf-surface` background, 1 px `--cf-line` top border, no shadow.
  Hover on the profile area: `--cf-surface-2`. The only accent is the PRO
  badge. Font sizes 11–12 px.
- Clicking avatar/name opens the Profile view; gear opens the options page
  (same action as the header gear — the header gear stays for now).
- Signed-out Free: avatar is a neutral person glyph, text **Sign in**.

### Profile view (`viewMode: "profile"`)

- Header row: back button, "Account".
- Signed out: short pitch for Pro (3 bullets: no key setup, no ads, no daily
  cap, sharper models) and a **Sign in with Google** button. Until SP2
  ships, the button opens a toast "Pro is coming soon" and does nothing else.
- Signed in: avatar, name, email; tier badge; Free → **Upgrade to Pro**
  (disabled with "coming soon" until SP2); Pro → "Manage subscription"
  (Stripe portal link, SP2) and renewal date; **Sign out** (clears
  `cf_account`).
- Free users also see today's usage: `137 / 250 listings scored`, reset time.

## 5. `cloud` provider (worker)

- `PROVIDER_LABELS.cloud = "Catch Finder Cloud"`. `CF_API_BASE` constant
  (placeholder `https://api.catchfinder.app`, overridable via `cf_apiBase`
  in storage for local dev).
- `generateJSON()` → `POST {CF_API_BASE}/v1/generate-json` with
  `{ kind, system, parts, schema, maxTokens }`; `generateText()` →
  `POST /v1/generate-text` with `{ kind, system, turns, images, stream }`.
  Both send `Authorization: Bearer <cf_account.token>`. Images are sent as
  URLs (the proxy fetches fbcdn itself, as Claude does today).
- Response contract: JSON path returns the parsed object; text path returns
  `{ text, sources, model }` (SSE when `stream` is true, same `data:` framing
  as Gemini so `readGeminiSse` can be reused with a thin adapter).
- Errors: 401 → "Session expired — sign in again" (and clears the token);
  402 → "Your Pro subscription is inactive"; 429 → "Pro daily fair-use limit
  reached"; else the server's `error.message`.
- Until SP2: `CF_API_BASE` unreachable → the error "Pro backend isn't
  available yet". `providerStatus()` for `cloud` reports ready only when a
  token exists.
- Usage ledger records `provider: "cloud"` with the server-reported `model`.

## 6. Settings page changes

- Provider picker dimmed for Pro (see §1). A one-line explanation under it.
- `settings` ad slot (Free).
- Hidden developer row (see §1 dev flag).

## 7. Testing

Harness (`scratchpad/harness`, stubbed `chrome.*`):
- `results` cadence: 23 ranked cards → ads after cards 5, 10, 15, 20; filter
  to 4 cards → no ad.
- `chat` placement: exactly two house creatives at the bottom; different
  messages.
- `prescan` shows before the first scan, disappears once `ranked` has items,
  returns after history "clear"/empty results.
- Cap: `used = 230`, Max 50 → status "Scoring 20 of 50 (20 left today)",
  counter `250/250` afterwards, button turns into the upgrade CTA; next day
  key resets.
- Partial scan: abort after 15 scored → `used += 15`.
- Pro (dev flag): no `.cf-ad` anywhere, Max picker shows All, counter says
  Unlimited, provider dimmed in Settings.
- Account bar renders in results/history/chat/usage/profile; profile view
  round-trips (open, back restores scroll).

Vm tests (`test/`):
- `cloud` provider: request shape for JSON and text calls, bearer header,
  401/402/429 mappings, `cf_apiBase` override.
- `resolveProvider()` returns `cloud` for a Pro account with token, the
  stored provider otherwise.

## 8. Docs to update on completion

`docs/main.md` (tiers, architecture rows), new `docs/tiers-and-ads.md`
(cap, ad slots, sources, account bar, profile), `docs/providers.md` (cloud
provider), `docs/options.md` (dimmed picker, dev row, settings ad).

## Open items carried to later sub-projects

- SP2: Google OAuth via `chrome.identity.launchWebAuthFlow` + Supabase;
  proxy edge function with per-user metering and the fair-use limit; Stripe
  checkout/portal/webhooks; token refresh.
- SP3: privacy policy (what's sent to the proxy: listing text + photo URLs),
  host-permission justification (facebook.com, fbcdn), screenshots, listing.
- Affiliate implementation (partner accounts, link templates, currency
  routing) — slot contract is fixed here so it's additive.

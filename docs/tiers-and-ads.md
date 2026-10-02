# Tiers, free cap, ad slots, account bar

Extension-side half of the Free/Pro product (spec:
`superpowers/specs/2026-10-01-tiers-ads-account-design.md`). The backend half
(Google sign-in, proxy, Paddle billing) is in [backend.md](backend.md); until the
owner deploys it, the Pro paths can still be exercised through the developer
flag.

Code: `tiers.js` (shared module → global `CF_TIERS`), wiring in
`content.js` / `options.js`, styles in `overlay.css` (sections "Ad slots",
"Account bar", "Profile view"). `tiers.js` is listed before `content.js` in
`manifest.json` and loaded by `options.html` with a `<script>` tag.

## Account state (`CF_TIERS`)

- `chrome.storage.local.cf_account = { tier: "free"|"pro", email, name,
  avatar, token, expiresAt, updatedAt }`. Missing/invalid → `{ tier: "free" }`.
- `CF_TIERS.load()` primes a cache; `isPro()` is the **only** tier check in
  the UI — a Pro account counts only while it holds a proxy `token` (the
  same rule the worker's `resolveProvider()` uses, so UI and provider never
  disagree); `account().sessionExpired` flags a Pro account whose token was
  cleared by a 401, and the profile view then asks for a fresh sign-in; `account()` returns the cached object; `onChange(cb)` fires after
  any `cf_account` / `cf_devTier` storage change; `signOut()` removes
  `cf_account`.
- Developer flag: `cf_devTier = "pro"` forces Pro. The options page shows a
  "Developer" card with the toggle only when
  `chrome.runtime.getManifest().version_name` contains `dev`
  (currently `"1.3.0 dev"`; `scripts/package.sh` drops `version_name` for the
  store build, so the toggle never ships).
- The worker (`background.js` `resolveProvider()`) routes a Pro account that
  has a `token` to the `cloud` provider regardless of the stored provider —
  see [providers.md](providers.md).

## Free daily cap

- `FREE_DAILY_LISTINGS = 250` listings **scored** per **local** calendar day.
  `cf_scanQuota = { day: "YYYY-MM-DD", used }`; `CF_TIERS.quota.state()` →
  `{ day, used, limit, remaining, pro }` (`remaining = Infinity` for Pro);
  `quota.use(n)` adds `n` (≤ 0 is a no-op) and re-derives the day at write
  time, so a scan that crosses midnight counts for the new day.
- `onScan()` (`content.js`): Free with `remaining <= 0` → status "Daily limit
  reached…" and the scan button becomes **"Daily limit reached — Upgrade to
  Pro"** (`setLimitReached(true)`, `.cf-scan.cf-limit`). The CTA re-checks
  the quota on click, so after local midnight it scans instead of opening
  the profile; `refreshQuotaUI()` (bar + button) also runs on quota writes,
  tier changes, panel open and tab focus, and never touches the button
  mid-scan. Otherwise `limit = min(Max picker, remaining)`; when capped, every
  progress tick carries `· N left today`. `quota.use(res.scored)` runs after
  scoring, so partial/aborted scans count only what was scored and a thrown
  error counts nothing.
- Max picker: `rebuildMaxPicker(stored)` builds options from the tier —
  Free `25/50/100/150`, Pro adds `250` ("All"); default `150`; a stored value
  outside the allowed set snaps to 150.
- Client-side only by design; Pro quotas are enforced by the proxy later.

## Ad slots (`CF_TIERS.ads`)

- `pickCreative(placement, ctx)` (pure): returns `null` for Pro or unknown
  placements, else the first non-null creative from `SOURCES =
  [affiliate, house]`. Creative shape: `{ title, body, cta, label,
  href? | action: "pro" }`.
- `mountAd(placement, host, ctx)` renders `.cf-ad` (`.cf-ad-inline` for
  `listing`) with a label (`Catch Finder` for house, `Sponsored` for
  third-party), title, body and a CTA; `ctx.onCta(creative)` runs on a
  button CTA. Mounted nodes are tracked; `unmountAll()` removes them (used on
  tier change).
- Sources: `house` — three rotating Pro creatives (never on `listing`);
  `affiliate(placement, ctx)` — **stub returning `null`**. Contract when
  implemented: receives `ctx.listing { title, price, retail }`, returns a
  `Sponsored` creative with an `href` (Amazon only for USD/EUR/GBP; eBay /
  AliExpress otherwise). A network source is one more function placed first
  in `SOURCES`.

| Placement | Where | Cadence |
|---|---|---|
| `settings` | `options.html`, between the provider cards and the provider sections | 1 |
| `prescan` | Results view empty state (shown at init and whenever `ranked` is empty) | 1 |
| `results` | `render()`, after every 5th card of the current (sorted/filtered) view | ⌊n/5⌋ |
| `chat` | Bottom of the chat message list, inside the scroll area (`.cf-chat-ads`) | 2 |
| `listing` | Each card's `.cf-card-btns`, **affiliate source only** | 0 until affiliate ships |

Policy guardrails: every creative is labeled; nothing is injected outside
the panel / options page; no interstitials; no auto-opened tabs.

## Sign-in gate

Sign-in is mandatory on every tier. `CF_TIERS.isSignedIn()` is true while
`cf_account` holds a session `token`; the developer Pro flag does **not**
bypass it.

- **Panel** (`content.js`): `#cf-gate` is a card with "Sign in with Google" and
  Terms/Privacy links. `applyGate()` adds `.cf-gated` to the panel, which hides
  everything except the header (and only its close button) and the gate. It
  runs at init, on every `CF_TIERS.onChange`, and after each scan. `onScan()`
  refuses while signed out. `gateSignIn()` sends `{cmd: "signIn"}`: a closed
  popup is silent, errors show under the button, and success un-gates via
  the account change. A rejected refresh (token cleared, email kept) shows
  "Your session expired — sign in again."
- **Popup** (`popup.js`): signed out shows only **Sign in to start** (same
  command, errors in `#note`); signed in shows Scan.
- Harness: `test/harness/t10-asserts.js` (panel, `index.html?signedout=1`)
  and `popup-asserts.js` (`popup-stub.html`).

## Account bar

`#cf-account` — 36 px strip at the bottom of the panel, always visible
(results, history, usage, chat, profile). `renderAccountBar()`: avatar
(image / initial / person glyph), name or **Sign in**, `FREE`/`PRO` badge
(the badge is the only accent), quota chip `used/250` with a 2 px bar (amber
≥ 80 %, red at 100 %; Pro shows "Unlimited"), gear → options page. Re-renders
on `cf_scanQuota` changes and on tier change.

## Profile view (`viewMode: "profile"`)

`openProfile()` snapshots the current view/scroll/status (and the chat's
listing); `closeProfile()` returns to it (results restore scroll;
history/usage re-open; chat re-opens the same thread). Buttons send one-shot
commands to the worker (`chrome.runtime.sendMessage({ cmd })`): signed out →
**Sign in with Google** (`signIn`; a closed popup is silent, errors show in
the status line); signed-in Free → **Upgrade to Pro — $4.99 / month**
(`checkout`, opens Paddle checkout on catchfinder.vercel.app in a new tab) and "Already paid? Refresh status"
(`accountSync`); Pro → **Manage subscription** (`portal`) and a "Renews
<date>" line; **Sign out** (`signOut`). A Pro account whose session expired
shows "sign in again" with the sign-in button. Free users also see "Scored
today N / 250" and the reset time.

## Tests

- `node test/tiers-account.test.js`, `tiers-quota.test.js`, `tiers-ads.test.js`
  (vm-loaded `tiers.js` with a stubbed `chrome.storage`).
- `node test/cloud-provider.test.js` — worker side.
- `./test/run-all.sh` runs every test file.
- DOM behavior (picker, cap flow, ads cadence, profile, options page, sign-in
  gate, popup) is asserted in the stubbed harness, `test/harness/` (see its
  README).

# Launch prep — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mandatory Google sign-in for every user, a professional website with privacy/terms/refund pages, store-listing material with real screenshots, a release packaging script, and a go-live checklist.

**Architecture:** The sign-in gate is a view mode in `content.js` driven by a new `CF_TIERS.isSignedIn()` (token present), plus a popup gate. The stub DOM harness moves into the repo (`test/harness/`) so the UI checks are versioned; it seeds a signed-in account by default. Screenshots are rendered deterministically by headless Chrome from a harness "showcase" mode with made-up listings and Unsplash thumbnails. The site stays static HTML/CSS on Vercel.

**Tech Stack:** vanilla JS (extension), static HTML/CSS + Google Fonts (site), headless Chrome 154 (`--screenshot`), PIL for crops, Vercel CLI, node tests, zsh scripts.

**Spec:** `docs/superpowers/specs/2026-10-02-launch-prep-design.md`

## Global Constraints

- Signed in = `cf_account.token` non-empty. The dev Force-Pro flag never bypasses sign-in.
- Operator line exactly: "Catch Finder is operated by Itai Raviv, an individual based in Israel."
- Contact email (temporary): itai.raviv1@gmail.com — listed on the launch checklist for replacement.
- Refunds: full refund within 14 days of any charge.
- Data/ads wording: contextual ads + affiliate links; no sale of personal data; no personalized ads; aggregated/anonymized statistics for internal operations only; business transfer only with explicit consent.
- Backend region: Supabase AWS eu-west-1 (Ireland).
- Site: dark only, one accent `#7c74ff`, fonts from Google Fonts only, no gradient blobs / emoji / stock icons / three-identical-cards; responsive to 360 px.
- Screenshots: made-up listings only, no real people, no Facebook branding.
- Store screenshots 1280×800 PNG; promo tile 440×280.
- Package zip excludes docs, tests, supabase, site, scripts, dist; strips `version_name`; refuses on `REPLACE` placeholders.
- Node suite `./test/run-all.sh` and Deno suite stay green.

## Review Focus

1. **A user whose refresh is rejected while the panel is open** — must land on the gate without a reload; pinned in Task 2 (storage change → gate).
2. **Sign-in popup closed by the user** — the gate must return to its idle state with no error text; pinned in Task 2.
3. **Signed-out user triggering a scan from the toolbar popup** — no scan, gate shown; pinned in Tasks 2 and 3.
4. **Legal page linked from the footer missing on a page** — link checker fails; pinned in Task 7.
5. **Release zip accidentally shipping `version_name` dev or a placeholder** — package script refuses; pinned in Task 9.

---

### Task 0: Harness into the repo, signed-in by default

**Files:** Create `test/harness/` (move from the session scratchpad: `index.html`, `options-stub.html`, `t4-asserts.js`, `t4b-asserts.js`, `t4c-asserts.js`, `t5-asserts.js`, `t6-asserts.js`, `t9-asserts.js`, `fix-asserts.js`), `test/harness/README.md`.

- [ ] Copy the files; replace `/.harness/` asset paths with `/test/harness/`.
- [ ] In `index.html`, seed `store.cf_account = { tier:"free", email:"ada@example.com", name:"Ada", token:"t", refreshToken:"r", expiresAt: Date.now()+3600e3, updatedAt: 1 }` unless the URL has `?signedout=1`.
- [ ] Adapt `t6`/`t9` for the gate world: they start signed in; the signed-out branches move to Task 2's gate suite (`t10`).
- [ ] README: how to serve (`python3 -m http.server 8765 --bind 127.0.0.1` at repo root), the URL, and how to run each assert script.
- [ ] Run t4b, t5, t6, t9, fix in Chrome → all green (record counts). Commit.

### Task 1: `CF_TIERS.isSignedIn()`

**Files:** `tiers.js`, `test/tiers-account.test.js`.

- [ ] Failing test cases: no account → false; account with token → true; account with empty token → false; `cf_devTier=pro` without account → `isPro()` true but `isSignedIn()` false.
- [ ] Implement: `function isSignedIn() { return !!cached.token; }`, export it.
- [ ] `./test/run-all.sh` green. Commit.

### Task 2: Panel sign-in gate

**Files:** `content.js`, `overlay.css`, `test/harness/t10-asserts.js`.

**Interfaces:** `applyGate()` → boolean (true when gated); `viewMode: "signin"`; `#cf-gate` element; uses `chrome.runtime.sendMessage({cmd:"signIn"})`.

- [ ] Write `t10-asserts.js` (run with `?signedout=1`): only `#cf-gate` visible (controls, status, list, account bar hidden); header shows brand + close only; Terms/Privacy links point at catchfinder.vercel.app; a `cf-scan` message from the popup doesn't start a scan; clicking Sign in with the stub returning an account → gate gone, empty results view + account bar with the name; stub returning `{ok:true, account:null}` (popup closed) → gate stays, no error text; stub returning an error → error text in the gate; then from the signed-in panel: profile → Sign out → gate; seeding `cf_account.token=""` via storage → gate without reload; `cf_devTier=pro` with no account → still gated. Run → RED.
- [ ] Implement in `content.js`: gate markup in `buildPanel()` (`<div class="cf-gate" id="cf-gate" hidden>…</div>`), `applyGate()` toggling `panel.classList.toggle("cf-gated", gated)` and the gate's `hidden`; call it in `init()` after `CF_TIERS.load()`, in the `CF_TIERS.onChange` handler (when `!scan`) and in `afterScan()`; early return in `onScan()` when `!CF_TIERS.isSignedIn()` (call `applyGate()`); after a successful sign-in, `render()`.
- [ ] Styles: `.cf-panel.cf-gated > :not(.cf-header):not(.cf-gate) { display: none }`, hide header buttons except `#cf-hide` while gated, centered card using existing tokens.
- [ ] Run t10 + regression suites (t4b, t5, t6, t9, fix) → green. Commit.

### Task 3: Popup gate

**Files:** `popup.html`, `popup.js`, `test/harness/popup-stub.html`.

- [ ] Stub page loading `popup.html` with a `chrome` stub (pattern from `options-stub.html`); assertions: signed out → "Sign in to start" visible, Scan hidden; click → `signIn` sent; account written → Scan visible. Run → RED.
- [ ] Implement: popup loads `tiers.js`; `CF_TIERS.load()` → toggle `#signin` / `#scan`; `#signin` sends `{cmd:"signIn"}` and shows errors in `#note`; `CF_TIERS.onChange` re-toggles.
- [ ] Green. Commit.

### Task 4: Showcase data + screenshots

**Files:** `test/harness/showcase.html` (panel on a neutral backdrop, seeded ranked results/chat/profile states via `?state=results|catch|chat|pro|signin`), `site/img/thumbs/*.jpg` (8 product photos from Unsplash, Unsplash License, resized to 240 px), `site/img/CREDITS.md`, `scripts/screenshots.sh`.

- [ ] Pick 8 Unsplash photos (iPhone, road bike, sofa, PlayStation, standing desk, mirrorless camera, stroller, acoustic guitar); download, resize with PIL, record photographer + URL in CREDITS.md.
- [ ] `showcase.html`: loads tiers.js/content.js with the chrome stub, seeds `cf_history`/`ranked` with 12 made-up Tel Aviv listings (₪ prices, retail estimates, reasons, 3 catches), opens the requested state automatically.
- [ ] `scripts/screenshots.sh`: headless Chrome `--screenshot --window-size=1280,800 --virtual-time-budget=4000 --force-device-scale-factor=2` per state → PIL downscale to 1280×800 → `site/img/store-{results,catch,chat,pro,signin}.png`; hero and how-it-works crops (`site/img/hero.png`, `how-{scan,catches,inspect}.png`).
- [ ] Open each PNG and check visually. Commit.

### Task 5: Site design system + landing page

**Files:** `site/style.css` (rewrite), `site/index.html` (rewrite), `site/partials.md` (the canonical header/footer HTML copied into each page).

- [ ] Fonts: Instrument Serif (headlines) + Geist (body) via Google Fonts; type scale, spacing, tokens.
- [ ] Sections per spec §2: Z-pattern hero (copy left, `hero.png` right), alternating how-it-works (3 rows), pricing strip (Free vs Pro table), FAQ (6 Q&As, `<details>`), footer (Privacy · Terms · Refunds · contact · ©).
- [ ] Check in Chrome at 1440 and 390 widths. Commit.

### Task 6: Legal pages

**Files:** `site/privacy.html`, `site/terms.html`, `site/refund.html`; footer added to `checkout.html` and `thanks.html`.

- [ ] Write each page from spec §3 (every bullet there is a required section), "Last updated 2 October 2026", shared header/footer.
- [ ] Commit.

### Task 7: Link checker + deploy

**Files:** `scripts/check-site.sh`.

- [ ] Script: for each `site/*.html`, every `href`/`src` that is relative resolves to a file; every page contains links to `privacy.html`, `terms.html`, `refund.html`; exit non-zero with the offending page. Run → fix → green.
- [ ] `cd site && vercel deploy --prod --yes`; curl each page 200; visual check at 1440/390 on the live URL. Commit.

### Task 8: Store listing material

**Files:** `docs/store-listing.md`, `site/img/promo-440x280.png`.

- [ ] Write per spec §4 (name, ≤132-char summary — count it, long description, category, single purpose, privacy practices answers, a justification line per permission and host permission, privacy URL, screenshot list).
- [ ] Promo tile rendered via headless Chrome from a small `test/harness/promo.html`. Commit.

### Task 9: Manifest + package script

**Files:** `manifest.json`, `scripts/package.sh`, `test/package.test.sh`.

- [ ] Failing test script: runs `scripts/package.sh` into a temp dir; asserts the zip contains manifest.json, background.js, content.js, tiers.js, auth-core.js, nano-core.js, offscreen.*, options.*, popup.*, overlay.css, icons/*; contains no docs/, test/, supabase/, site/, scripts/; the manifest inside has no `version_name`; and that the script exits non-zero when a `REPLACE-` placeholder is present (use a temp copy).
- [ ] Implement `package.sh` (copy runtime files to a temp dir, strip `version_name` with python, grep for `REPLACE-`/`REPLACE_`, zip to `dist/catch-finder-<version>.zip`). Add `dist/` to `.gitignore`.
- [ ] Manifest: version `1.3.0`, description mentioning Gemini / Pro, `homepage_url`. Green. Commit.

### Task 10: Launch checklist + docs

**Files:** `docs/launch-checklist.md`, `docs/main.md`, `docs/tiers-and-ads.md`, `docs/backend.md`, `test/harness/README.md`.

- [ ] Checklist per spec §6 with checkboxes, grouped: Paddle live · Keys to rotate · Gemini billing · Identity & contact · Chrome Web Store · Legal review · Future web/mobile app.
- [ ] Docs: sign-in gate, site pages, screenshots script, package script, harness location. Commit.

## Self-review notes

- Spec §1 → Tasks 1–3; §2 → 4, 5, 7; §3 → 6; §4 → 8; §5 → 9; §6 → 10; §7 → tests in 0–3, 7, 9.
- Ruling carried from planning: legal and marketing copy is specified by the spec's outline and written during execution (writing it twice adds nothing); every outline bullet is a required section and Task 7's checker plus a read-through verify presence.
- Names: `CF_TIERS.isSignedIn`, `applyGate`, `#cf-gate`, `.cf-gated`, `viewMode "signin"`, `scripts/screenshots.sh`, `scripts/check-site.sh`, `scripts/package.sh`.

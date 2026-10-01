# Free/Pro Tiers, Ad Slots & Account Bar — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Free tier (250 listings/day cap with counter, default Max 150, house-ad slots) and the extension-side scaffolding for Pro (account state, minimal account bar + profile view, `cloud` provider stub), without any backend.

**Architecture:** A new `tiers.js` (classic script loaded before `content.js` and by `options.html`) owns account state, the daily quota and the ad-slot component behind a `CF_TIERS` global, so `content.js`/`options.js` only call `CF_TIERS.isPro()`, `CF_TIERS.quota.*` and `CF_TIERS.mountAd()`. `background.js` gains a `cloud` provider that posts the same payloads to `CF_API_BASE`. Pure logic is unit-tested in node (`test/*.test.js`, vm-loaded with a stubbed `chrome`); DOM behavior is checked in the stubbed harness page.

**Tech Stack:** Chrome MV3 extension, vanilla JS (no build step), node 22 for tests (`node test/<file>.test.js`), stub harness (`scratchpad/harness/index.html` served with `python3 -m http.server`).

**Spec:** `docs/superpowers/specs/2026-10-01-tiers-ads-account-design.md`

## Global Constraints

- `FREE_DAILY_LISTINGS = 250`, counted in listings **scored**, reset at **local** midnight (`YYYY-MM-DD` from the local date).
- Max picker default **150**; Free choices `[25, 50, 100, 150]`; Pro choices `[25, 50, 100, 150, 250]` where 250 (= `MAX_LISTINGS`) renders as "All".
- Ad placements: `settings`, `prescan`, `results` (after every 5th card of the current view), `chat` (2, bottom of message list), `listing` (inline on card, **affiliate source only**). Pro renders no ads. No interstitials, nothing injected outside the panel/options page. Every creative carries a label: house → "Catch Finder", third-party → "Sponsored".
- Account bar: 36 px, `--cf-surface` background, 1 px `--cf-line` top border, 11–12 px text in `--cf-text-2`, the `PRO` badge is the only accent.
- `isPro()` is the only tier check; nothing reads `cf_account` directly except `tiers.js` and the worker's `loadConfig()`.
- Dev flag `cf_devTier = "pro"` forces Pro (shown in Settings only when `version_name` contains `dev`).
- All CSS classes namespaced `cf-`. No emoji in new UI (inline SVG only).
- Node tests must stay framework-free and pass with `node test/<name>.test.js` (exit 0, every line `PASS`).
- The project is not a git repo today; Task 0 initializes one so the commit steps work.

## Review Focus

1. **Quota written after a scan that errored mid-scoring** — a thrown error must not count listings; pinned in Task 2 (`quotaUse(0)` no-op) and Task 4 (counter unchanged after a failed scan).
2. **Day rollover while the panel is open** — a scan started at 23:59 that finishes after midnight must count against the new day (`quotaUse` re-derives the day on write); pinned in Task 2.
3. **Stored `cf_maxListings` that is no longer allowed** (e.g. 250 saved while Pro, then tier drops to Free) — picker must snap to 150, not render an invalid option; pinned in Task 4.
4. **Tier change while results are on screen** — ads must disappear/appear without a rescan; pinned in Task 5 (harness: flip dev flag → `.cf-ad` count 0).
5. **Cloud provider with an expired token** — a 401 must clear the token and tell the user to sign in, not loop; pinned in Task 7.

---

### Task 0: Initialize the repository

**Files:**
- Create: `.gitignore`

- [ ] **Step 1: Init and ignore scratch files**

```bash
cd /Users/itai/claude-projects/catch-finder
git init -b main
printf '.harness\n.DS_Store\nCode_Generated_Image.png\n' > .gitignore
git add -A
git commit -m "chore: baseline before tiers/ads/account work

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

- [ ] **Step 2: Verify**

Run: `git log --oneline | head -1` → one commit.

---

### Task 1: `tiers.js` — account state, `isPro()`, tier change events

**Files:**
- Create: `tiers.js`
- Test: `test/tiers-account.test.js`

**Interfaces:**
- Produces (global `CF_TIERS`):
  - `async load()` → `{ tier, email?, name?, avatar?, token?, expiresAt?, updatedAt }`; also primes the cache.
  - `isPro()` → boolean (sync, from cache; `false` before `load()`).
  - `account()` → cached account object.
  - `onChange(cb)` → cb(account) after any `cf_account` / `cf_devTier` storage change.
  - `signOut()` → clears `cf_account`.
  - `FREE_DAILY_LISTINGS = 250`, `MAX_CHOICES_FREE = [25,50,100,150]`, `MAX_CHOICES_PRO = [25,50,100,150,250]`, `DEFAULT_MAX = 150`.

- [ ] **Step 1: Write the failing test**

```js
// test/tiers-account.test.js
// CF_TIERS account state: default free, pro from cf_account, dev override, change events.
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
function makeCtx(store) {
  const listeners = [];
  const ctx = {
    console, setTimeout, clearTimeout, Date, Intl,
    chrome: { storage: { local: {
      get: async (k) => { const keys = Array.isArray(k) ? k : [k]; const o = {}; for (const key of keys) if (key in store) o[key] = store[key]; return o; },
      set: async (o) => { const ch = {}; for (const k in o) ch[k] = { oldValue: store[k], newValue: o[k] }; Object.assign(store, o); listeners.forEach((f) => f(ch, "local")); },
      remove: async (k) => { const ch = {}; for (const key of [].concat(k)) { ch[key] = { oldValue: store[key] }; delete store[key]; } listeners.forEach((f) => f(ch, "local")); }
    }, onChanged: { addListener: (f) => listeners.push(f) } },
      runtime: { getManifest: () => ({ version: "1.2.0", version_name: "1.2.0 dev" }) } }
  };
  ctx.window = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, "tiers.js"), "utf8"), ctx, { filename: "tiers.js" });
  return ctx;
}
(async () => {
  const checks = {};
  let c = makeCtx({});
  checks["isPro false before load"] = c.CF_TIERS.isPro() === false;
  const acc = await c.CF_TIERS.load();
  checks["default account is free"] = acc.tier === "free" && c.CF_TIERS.isPro() === false;

  c = makeCtx({ cf_account: { tier: "pro", email: "a@b.c", token: "t", updatedAt: 1 } });
  await c.CF_TIERS.load();
  checks["pro from storage"] = c.CF_TIERS.isPro() === true && c.CF_TIERS.account().email === "a@b.c";

  c = makeCtx({ cf_account: { tier: "bogus" } });
  await c.CF_TIERS.load();
  checks["invalid tier → free"] = c.CF_TIERS.account().tier === "free";

  c = makeCtx({ cf_devTier: "pro" });
  await c.CF_TIERS.load();
  checks["dev flag forces pro"] = c.CF_TIERS.isPro() === true;

  const store = {};
  c = makeCtx(store);
  await c.CF_TIERS.load();
  let seen = null;
  c.CF_TIERS.onChange((a) => { seen = a; });
  await c.chrome.storage.local.set({ cf_account: { tier: "pro", token: "x", updatedAt: 2 } });
  checks["onChange fires with new account"] = seen && seen.tier === "pro" && c.CF_TIERS.isPro() === true;
  await c.CF_TIERS.signOut();
  checks["signOut → free"] = c.CF_TIERS.isPro() === false && !store.cf_account;

  checks["constants"] = c.CF_TIERS.FREE_DAILY_LISTINGS === 250 && c.CF_TIERS.DEFAULT_MAX === 150
    && c.CF_TIERS.MAX_CHOICES_FREE.join() === "25,50,100,150" && c.CF_TIERS.MAX_CHOICES_PRO.join() === "25,50,100,150,250";

  let fail = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? "PASS " : "FAIL ") + k); if (!v) fail++; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message); process.exit(1); });
```

- [ ] **Step 2: Run it — expect failure**

Run: `node test/tiers-account.test.js`
Expected: `FAIL threw: ENOENT ... tiers.js`

- [ ] **Step 3: Create `tiers.js` (account part)**

```js
// Catch Finder — tiers: account state, free daily quota, ad slots.
// Classic script shared by the content script (listed before content.js in
// manifest.json) and the options page (<script src="tiers.js">). Exposes one
// global, CF_TIERS; nothing else reads cf_account / cf_scanQuota directly.

// eslint-disable-next-line no-unused-vars
const CF_TIERS = (() => {
  const FREE_DAILY_LISTINGS = 250;
  const MAX_LISTINGS = 250;
  const MAX_CHOICES_FREE = [25, 50, 100, 150];
  const MAX_CHOICES_PRO = [25, 50, 100, 150, MAX_LISTINGS];
  const DEFAULT_MAX = 150;

  // ---- Account ---------------------------------------------------------------
  let cached = { tier: "free" };
  let devTier = "";
  const changeCbs = [];

  function normalize(raw) {
    const a = raw && typeof raw === "object" ? raw : {};
    const tier = a.tier === "pro" ? "pro" : "free";
    return {
      tier,
      email: typeof a.email === "string" ? a.email : "",
      name: typeof a.name === "string" ? a.name : "",
      avatar: typeof a.avatar === "string" ? a.avatar : "",
      token: typeof a.token === "string" ? a.token : "",
      expiresAt: Number(a.expiresAt) || 0,
      updatedAt: Number(a.updatedAt) || 0
    };
  }

  async function load() {
    const { cf_account, cf_devTier } = await chrome.storage.local.get(["cf_account", "cf_devTier"]);
    cached = normalize(cf_account);
    devTier = cf_devTier === "pro" ? "pro" : "";
    return account();
  }
  // The single tier check. The dev flag only ever upgrades (never hides Pro).
  function isPro() { return devTier === "pro" || cached.tier === "pro"; }
  function account() { return { ...cached, tier: isPro() ? "pro" : "free" }; }
  function onChange(cb) { changeCbs.push(cb); }
  async function signOut() { await chrome.storage.local.remove("cf_account"); }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (!changes.cf_account && !changes.cf_devTier) return;
    if (changes.cf_account) cached = normalize(changes.cf_account.newValue);
    if (changes.cf_devTier) devTier = changes.cf_devTier.newValue === "pro" ? "pro" : "";
    for (const cb of changeCbs) { try { cb(account()); } catch (_) { /* UI gone */ } }
  });

  return {
    FREE_DAILY_LISTINGS, MAX_LISTINGS, MAX_CHOICES_FREE, MAX_CHOICES_PRO, DEFAULT_MAX,
    load, isPro, account, onChange, signOut
  };
})();
```

- [ ] **Step 4: Run the test — expect pass**

Run: `node test/tiers-account.test.js` → 8 × `PASS`, exit 0.

- [ ] **Step 5: Commit**

```bash
git add tiers.js test/tiers-account.test.js
git commit -m "feat(tiers): account state, isPro(), tier change events

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 2: `tiers.js` — free daily quota

**Files:**
- Modify: `tiers.js` (add `quota` namespace before the `return`)
- Test: `test/tiers-quota.test.js`

**Interfaces:**
- Produces (`CF_TIERS.quota`):
  - `dayKey(d = new Date())` → local `YYYY-MM-DD`.
  - `async state()` → `{ day, used, limit: 250, remaining, pro }` (Pro: `remaining = Infinity`, `used` still reported).
  - `async use(n)` → adds `n` scored listings to today (re-derives the day at write time; `n <= 0` is a no-op); returns the new state.
  - `onChange` from Task 1 does **not** fire for quota; `cf_scanQuota` storage changes are observed by the UI directly.

- [ ] **Step 1: Write the failing test**

```js
// test/tiers-quota.test.js
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
function makeCtx(store, now) {
  const listeners = [];
  const RealDate = Date;
  class FakeDate extends RealDate { constructor(...a) { super(...(a.length ? a : [now()])); } static now() { return now(); } }
  const ctx = {
    console, setTimeout, clearTimeout, Date: FakeDate, Intl,
    chrome: { storage: { local: {
      get: async (k) => { const keys = Array.isArray(k) ? k : [k]; const o = {}; for (const key of keys) if (key in store) o[key] = store[key]; return o; },
      set: async (o) => { Object.assign(store, o); listeners.forEach((f) => f({}, "local")); },
      remove: async (k) => { delete store[k]; }
    }, onChanged: { addListener: (f) => listeners.push(f) } },
      runtime: { getManifest: () => ({ version: "1.2.0" }) } }
  };
  ctx.window = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, "tiers.js"), "utf8"), ctx, { filename: "tiers.js" });
  return ctx;
}
(async () => {
  const checks = {};
  let t = new Date(2026, 9, 1, 23, 59, 0).getTime(); // local 2026-10-01 23:59
  const store = {};
  const c = makeCtx(store, () => t);
  await c.CF_TIERS.load();
  const q = c.CF_TIERS.quota;
  checks["dayKey is local YYYY-MM-DD"] = q.dayKey() === "2026-10-01";
  let s = await q.state();
  checks["fresh state"] = s.used === 0 && s.remaining === 250 && s.limit === 250 && s.pro === false;
  s = await q.use(150);
  checks["use adds"] = s.used === 150 && s.remaining === 100 && store.cf_scanQuota.day === "2026-10-01";
  s = await q.use(0);
  checks["use(0) no-op"] = s.used === 150;
  s = await q.use(-5);
  checks["use(negative) no-op"] = s.used === 150;
  s = await q.use(200);
  checks["remaining floors at 0"] = s.used === 350 && s.remaining === 0;
  t = new Date(2026, 9, 2, 0, 1, 0).getTime(); // crossed local midnight
  s = await q.state();
  checks["new day resets"] = s.used === 0 && s.remaining === 250 && s.day === "2026-10-02";
  s = await q.use(10);
  checks["write re-derives day"] = store.cf_scanQuota.day === "2026-10-02" && s.used === 10;
  await c.chrome.storage.local.set({ cf_devTier: "pro" });
  s = await q.state();
  checks["pro → unlimited"] = s.pro === true && s.remaining === Infinity && s.used === 10;

  let fail = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? "PASS " : "FAIL ") + k); if (!v) fail++; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message); process.exit(1); });
```

- [ ] **Step 2: Run it — expect failure**

Run: `node test/tiers-quota.test.js` → `FAIL threw: Cannot read properties of undefined (reading 'dayKey')`

- [ ] **Step 3: Add the quota namespace to `tiers.js`** (insert before `return {`)

```js
  // ---- Free daily quota (listings scored per local day) ---------------------
  // cf_scanQuota = { day: "YYYY-MM-DD" (local), used }
  const quota = {
    dayKey(d = new Date()) {
      const p = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    },
    async _read() {
      const { cf_scanQuota } = await chrome.storage.local.get("cf_scanQuota");
      const day = quota.dayKey();
      const q = cf_scanQuota && cf_scanQuota.day === day ? cf_scanQuota : { day, used: 0 };
      return { day, used: Math.max(0, Number(q.used) || 0) };
    },
    _shape(q) {
      const pro = isPro();
      return { day: q.day, used: q.used, limit: FREE_DAILY_LISTINGS, pro,
        remaining: pro ? Infinity : Math.max(0, FREE_DAILY_LISTINGS - q.used) };
    },
    async state() { return quota._shape(await quota._read()); },
    async use(n) {
      const add = Math.floor(Number(n) || 0);
      const q = await quota._read(); // re-derives the day, so a scan that
      if (add > 0) {                 // crosses midnight counts for the new day
        q.used += add;
        await chrome.storage.local.set({ cf_scanQuota: q });
      }
      return quota._shape(q);
    }
  };
```

and add `quota` to the returned object: `load, isPro, account, onChange, signOut, quota`.

- [ ] **Step 4: Run both tier tests — expect pass**

Run: `node test/tiers-quota.test.js && node test/tiers-account.test.js` → all `PASS`.

- [ ] **Step 5: Commit**

```bash
git add tiers.js test/tiers-quota.test.js
git commit -m "feat(tiers): free daily listings quota (250/local day)

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 3: `tiers.js` — ad sources and `mountAd()`

**Files:**
- Modify: `tiers.js`
- Modify: `overlay.css` (append ad styles)
- Test: `test/tiers-ads.test.js`

**Interfaces:**
- Produces (`CF_TIERS.ads`):
  - `pickCreative(placement, ctx)` → `{ title, body, cta, label, href?, action? } | null` — pure, testable. Sources in order: `affiliate` (stub → `null`), `house`.
  - `mountAd(placement, host, ctx)` → the `.cf-ad` element appended to `host`, or `null` when Pro / no creative. `ctx.onCta(creative)` is called on CTA click when the creative has `action: "pro"`.
  - `unmountAll()` → removes every element mounted so far (used on tier → Pro).
  - `PLACEMENTS = ["settings","prescan","results","chat","listing"]`.
  - `affiliate(placement, ctx)` is exported so a later implementation can replace it: it must return a creative with `label: "Sponsored"` and an `href`, or `null`.

- [ ] **Step 1: Write the failing test**

```js
// test/tiers-ads.test.js
// pickCreative(): pro → null; listing placement is affiliate-only; house rotates; labels.
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
function makeCtx(store) {
  const listeners = [];
  const ctx = {
    console, setTimeout, clearTimeout, Date, Intl,
    chrome: { storage: { local: {
      get: async (k) => { const keys = Array.isArray(k) ? k : [k]; const o = {}; for (const key of keys) if (key in store) o[key] = store[key]; return o; },
      set: async (o) => { Object.assign(store, o); listeners.forEach((f) => f(Object.fromEntries(Object.keys(o).map((k) => [k, { newValue: o[k] }])), "local")); },
      remove: async (k) => { delete store[k]; }
    }, onChanged: { addListener: (f) => listeners.push(f) } },
      runtime: { getManifest: () => ({ version: "1.2.0" }) } }
  };
  ctx.window = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, "tiers.js"), "utf8"), ctx, { filename: "tiers.js" });
  return ctx;
}
(async () => {
  const checks = {};
  const c = makeCtx({});
  await c.CF_TIERS.load();
  const ads = c.CF_TIERS.ads;
  checks["placements list"] = ads.PLACEMENTS.join() === "settings,prescan,results,chat,listing";
  const a = ads.pickCreative("results", {});
  checks["house creative for results"] = !!a && a.label === "Catch Finder" && a.action === "pro" && typeof a.title === "string" && a.title.length > 0;
  const b = ads.pickCreative("results", {});
  const d = ads.pickCreative("results", {});
  checks["rotation: consecutive picks differ"] = a.title !== b.title && b.title !== d.title;
  checks["listing placement is affiliate-only → null while stubbed"] = ads.pickCreative("listing", { listing: { title: "x", price: "₪10", retail: "₪100" } }) === null;
  checks["unknown placement → null"] = ads.pickCreative("nope", {}) === null;
  checks["affiliate stub returns null"] = ads.affiliate("results", { listing: {} }) === null;
  await c.chrome.storage.local.set({ cf_devTier: "pro" });
  checks["pro → null everywhere"] = ads.PLACEMENTS.every((p) => ads.pickCreative(p, {}) === null);

  let fail = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? "PASS " : "FAIL ") + k); if (!v) fail++; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message); process.exit(1); });
```

- [ ] **Step 2: Run it — expect failure**

Run: `node test/tiers-ads.test.js` → `FAIL threw: Cannot read properties of undefined (reading 'PLACEMENTS')`

- [ ] **Step 3: Add the ads namespace to `tiers.js`** (insert before `return {`; add `ads` to the return)

```js
  // ---- Ad slots ---------------------------------------------------------------
  // One component, pluggable sources. Free tier only. House creatives today;
  // `affiliate` is a stub with a fixed contract so it can be filled in later;
  // a `network` source would be another function placed first in SOURCES.
  const PLACEMENTS = ["settings", "prescan", "results", "chat", "listing"];

  const HOUSE = [
    { title: "Upgrade to Pro", body: "No ads, no daily cap, sharper models.", cta: "See Pro" },
    { title: "Tired of pasting API keys?", body: "Pro signs in with Google — nothing to set up.", cta: "See Pro" },
    { title: "Sharper photo checks", body: "Pro inspects listings with the strongest model.", cta: "See Pro" }
  ];
  let houseIdx = 0;
  function house(placement) {
    if (placement === "listing") return null; // house ads never go inline on cards
    const c = HOUSE[houseIdx % HOUSE.length];
    houseIdx++;
    return { ...c, label: "Catch Finder", action: "pro" };
  }

  // Contract: receives ctx.listing { title, price, retail } and returns
  // { title, body, cta, href, label: "Sponsored" } or null. Not implemented yet.
  // eslint-disable-next-line no-unused-vars
  function affiliate(placement, ctx) { return null; }

  const SOURCES = [affiliate, house];

  function pickCreative(placement, ctx) {
    if (isPro() || !PLACEMENTS.includes(placement)) return null;
    for (const src of SOURCES) {
      const c = src(placement, ctx || {});
      if (c) return c;
    }
    return null;
  }

  const mounted = new Set();
  const escHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

  function mountAd(placement, host, ctx) {
    const c = pickCreative(placement, ctx);
    if (!c || !host) return null;
    const node = document.createElement("div");
    node.className = "cf-ad" + (placement === "listing" ? " cf-ad-inline" : "");
    node.dataset.placement = placement;
    const cta = c.href
      ? `<a class="cf-ad-cta" href="${escHtml(c.href)}" target="_blank" rel="noopener sponsored">${escHtml(c.cta)}</a>`
      : `<button class="cf-ad-cta" type="button">${escHtml(c.cta)}</button>`;
    node.innerHTML = `
      <span class="cf-ad-label">${escHtml(c.label)}</span>
      <div class="cf-ad-title">${escHtml(c.title)}</div>
      <div class="cf-ad-body">${escHtml(c.body)}</div>
      ${cta}`;
    const btn = node.querySelector("button.cf-ad-cta");
    if (btn) btn.onclick = () => { if (ctx && typeof ctx.onCta === "function") ctx.onCta(c); };
    host.appendChild(node);
    mounted.add(node);
    return node;
  }
  function unmountAll() {
    for (const n of mounted) { try { n.remove(); } catch (_) { /* detached */ } }
    mounted.clear();
  }

  const ads = { PLACEMENTS, pickCreative, mountAd, unmountAll, affiliate, house };
```

- [ ] **Step 4: Append ad styles to `overlay.css`**

```css

/* ---- Ad slots (free tier) ------------------------------------------------ */

.cf-ad {
  position: relative;
  background: var(--cf-surface);
  border: 1px solid var(--cf-line);
  border-radius: 10px;
  padding: 12px 14px;
  margin-bottom: 8px;
}
.cf-ad-label {
  position: absolute;
  top: 10px;
  right: 12px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--cf-muted);
}
.cf-ad-title { font-weight: 600; font-size: 13px; color: var(--cf-text); padding-right: 90px; }
.cf-ad-body { color: var(--cf-text-2); font-size: 12px; margin: 2px 0 8px; }
.cf-ad-cta {
  display: inline-block;
  background: var(--cf-accent-soft);
  color: var(--cf-accent);
  border: none;
  border-radius: 7px;
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
}
.cf-ad-cta:hover { background: rgba(124, 116, 255, 0.26); }
.cf-ad-inline {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  margin: 0;
  border-radius: 7px;
}
.cf-ad-inline .cf-ad-label { position: static; }
.cf-ad-inline .cf-ad-title { font-size: 12px; padding: 0; }
.cf-ad-inline .cf-ad-body { display: none; }
.cf-ad-inline .cf-ad-cta { padding: 3px 8px; }
```

- [ ] **Step 5: Run all three tier tests — expect pass**

Run: `for t in test/tiers-*.test.js; do node $t || exit 1; done` → all `PASS`.

- [ ] **Step 6: Commit**

```bash
git add tiers.js overlay.css test/tiers-ads.test.js
git commit -m "feat(tiers): ad slot component with house + stubbed affiliate sources

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 4: Wire `tiers.js` into the panel — Max picker, free cap, account bar

**Files:**
- Modify: `manifest.json` (content script `js` list; `version` → `1.2.0`, add `"version_name": "1.2.0 dev"`)
- Modify: `content.js` — constants (lines 9–13), `buildPanel()` markup (line ~237), `onScan()` (line ~346), `init()` (line ~1229), storage listener (line ~1245)
- Modify: `overlay.css` (append account bar styles)
- Test: harness (manual, documented below) + `node --check content.js`

**Interfaces:**
- Consumes: `CF_TIERS.load/isPro/onChange/quota/MAX_CHOICES_*/DEFAULT_MAX/FREE_DAILY_LISTINGS`.
- Produces: `rebuildMaxPicker()`, `renderAccountBar()`, `openProfile()` (stub that calls `showProfile()` from Task 6 — define `showProfile` as a no-op placeholder here: `async function showProfile() {}` is **not** allowed; instead Task 4 makes the bar's profile click call `openProfile()` which is implemented in Task 4 as `setStatus("Account — coming in the next step")` and replaced in Task 6).

- [ ] **Step 1: Manifest**

In `manifest.json` set `"version": "1.2.0"`, add `"version_name": "1.2.0 dev",` after it, and change the content script line to `"js": ["tiers.js", "content.js"],`. Validate: `python3 -c "import json; json.load(open('manifest.json'))"`.

- [ ] **Step 2: Constants in `content.js`** — replace lines 9–13 with:

```js
  const MAX_SCROLLS = 40;
  const MAX_LISTINGS = CF_TIERS.MAX_LISTINGS; // hard ceiling ("All" in the Max picker)
  const SCROLL_PAUSE = 1500;
  const DEFAULT_MAX = CF_TIERS.DEFAULT_MAX;
  // Picker choices depend on tier (Free stops at 150).
  const maxChoices = () => (CF_TIERS.isPro() ? CF_TIERS.MAX_CHOICES_PRO : CF_TIERS.MAX_CHOICES_FREE);
```

Then in `buildPanel()` replace the `<select id="cf-max">…</select>` with `<select id="cf-max"></select>` (options are built by `rebuildMaxPicker()`), and in `init()` replace the `maxEl.value = …` line with `rebuildMaxPicker(cfg.cf_maxListings);`.

- [ ] **Step 3: Add `rebuildMaxPicker()`** next to `setScanning()`:

```js
  // Options depend on tier; a stored value outside the allowed set snaps to
  // the default (e.g. 250 saved while Pro, then the tier drops to Free).
  function rebuildMaxPicker(stored) {
    const choices = maxChoices();
    const want = Number(stored != null ? stored : maxEl.value);
    maxEl.innerHTML = choices.map((n) =>
      `<option value="${n}">${n === MAX_LISTINGS ? "All" : n}</option>`).join("");
    maxEl.value = String(choices.includes(want) ? want : DEFAULT_MAX);
  }
```

- [ ] **Step 4: Account bar markup + renderer**

In `buildPanel()`, after `<div class="cf-list" id="cf-list"></div>` add:

```html
      <div class="cf-account" id="cf-account"></div>
```

Add after `setStatus()`:

```js
  // ---- Account bar (bottom strip) ------------------------------------------
  // Low-key by design: surface background, 11–12 px text, the PRO badge is the
  // only accent. Always visible, including chat mode.
  let accountEl;
  async function renderAccountBar() {
    accountEl = accountEl || panel.querySelector("#cf-account");
    const acc = CF_TIERS.account();
    const q = await CF_TIERS.quota.state();
    const initial = (acc.name || acc.email || "").trim().charAt(0).toUpperCase();
    const avatar = acc.avatar
      ? `<img class="cf-acc-avatar" src="${esc(acc.avatar)}" alt="" />`
      : initial
        ? `<span class="cf-acc-avatar cf-acc-initial">${esc(initial)}</span>`
        : `<span class="cf-acc-avatar">${icons.person(12)}</span>`;
    const name = acc.email ? esc(acc.name || acc.email) : "Sign in";
    const badge = `<span class="cf-acc-badge ${q.pro ? "cf-acc-pro" : ""}">${q.pro ? "PRO" : "FREE"}</span>`;
    const pct = q.pro ? 0 : Math.min(100, Math.round((q.used / q.limit) * 100));
    const quotaChip = q.pro
      ? `<span class="cf-acc-quota" title="Pro: no daily limit">Unlimited</span>`
      : `<span class="cf-acc-quota ${pct >= 100 ? "cf-q-over" : pct >= 80 ? "cf-q-warn" : ""}" title="Listings scored today (free tier)">
           ${q.used}<span class="cf-acc-of">/${q.limit}</span><i style="width:${pct}%"></i></span>`;
    accountEl.innerHTML = `
      <button class="cf-acc-profile" title="Account">${avatar}<span class="cf-acc-name">${name}</span>${badge}</button>
      ${quotaChip}
      <button class="cf-icon cf-acc-gear" title="Settings">${icons.gear(14)}</button>`;
    accountEl.querySelector(".cf-acc-profile").onclick = openProfile;
    accountEl.querySelector(".cf-acc-gear").onclick = () => chrome.runtime.openOptionsPage();
  }
  function openProfile() { setStatus("Account view arrives in the next step."); }
```

Add a `person` icon to `icons`:

```js
    person: (w) => svg('<circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/>', w),
```

- [ ] **Step 5: Free cap enforcement in `onScan()`**

Replace `const limit = Number(maxEl.value) || DEFAULT_MAX;` with:

```js
    const q = await CF_TIERS.quota.state();
    if (!q.pro && q.remaining <= 0) {
      setStatus(`Daily limit reached — ${q.limit} listings scored today. Upgrade to Pro for unlimited scans.`);
      setLimitReached(true);
      return;
    }
    const wanted = Number(maxEl.value) || DEFAULT_MAX;
    const limit = q.pro ? wanted : Math.min(wanted, q.remaining);
```

After `const pool = listings.filter(eligible).slice(0, limit);` add:

```js
      if (!q.pro && wanted > limit) {
        setStatus(`Scoring ${pool.length} of ${wanted} (${q.remaining} left today)…`, true);
      }
```

After `ranked = res.listings;` add:

```js
      // Count what was actually scored (partial/aborted scans count only that;
      // a thrown error above never reaches this line, so it counts nothing).
      const after = await CF_TIERS.quota.use(res.scored);
      if (!after.pro && after.remaining <= 0) setLimitReached(true);
```

Add next to `setScanning()`:

```js
  // Replaces the scan button with an upgrade CTA once the free cap is spent.
  function setLimitReached(on) {
    scanBtn.classList.toggle("cf-limit", on);
    scanBtn.disabled = false;
    scanBtn.textContent = on ? "Daily limit reached — Upgrade to Pro" : "Scan this search";
    scanBtn.onclick = on ? openProfile : () => (scan ? abortScan() : onScan());
  }
```

and make `setScanning(false)` end with `if (!scanBtn.classList.contains("cf-limit")) scanBtn.onclick = () => (scan ? abortScan() : onScan());` so a finished scan restores the normal handler unless the limit is up. (Also change the `scanBtn.onclick = …` line in `buildPanel()` to `setLimitReached(false);` placed after `scanBtn = panel.querySelector("#cf-scan");`.)

- [ ] **Step 6: `init()` and storage listener**

In `init()`, before `buildPanel();` add `await CF_TIERS.load();`. After `rebuildMaxPicker(...)` add:

```js
    await renderAccountBar();
    const q0 = await CF_TIERS.quota.state();
    setLimitReached(!q0.pro && q0.remaining <= 0);
    CF_TIERS.onChange(async () => {
      rebuildMaxPicker();
      await renderAccountBar();
      const q = await CF_TIERS.quota.state();
      setLimitReached(!q.pro && q.remaining <= 0);
    });
```

In the storage listener add: `if (changes.cf_scanQuota) renderAccountBar();`

- [ ] **Step 7: Styles** — append to `overlay.css`:

```css

/* ---- Account bar ---------------------------------------------------------- */

.cf-account {
  flex: 0 0 36px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 10px 0 8px;
  background: var(--cf-surface);
  border-top: 1px solid var(--cf-line);
  font-size: 12px;
  color: var(--cf-text-2);
}
.cf-acc-profile {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  background: transparent;
  border: none;
  color: inherit;
  font: inherit;
  padding: 4px 6px;
  border-radius: 7px;
  cursor: pointer;
  min-width: 0;
}
.cf-acc-profile:hover { background: var(--cf-surface-2); color: var(--cf-text); }
.cf-acc-avatar {
  width: 20px; height: 20px; border-radius: 50%;
  background: var(--cf-surface-2);
  display: inline-flex; align-items: center; justify-content: center;
  color: var(--cf-muted); font-size: 11px; font-weight: 600; flex: 0 0 auto;
  object-fit: cover;
}
.cf-acc-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 140px; }
.cf-acc-badge {
  font-size: 10px; font-weight: 700; letter-spacing: 0.06em;
  padding: 1px 6px; border-radius: 999px;
  background: var(--cf-surface-2); color: var(--cf-muted);
}
.cf-acc-badge.cf-acc-pro { background: var(--cf-accent-soft); color: var(--cf-accent); }
.cf-acc-quota {
  position: relative; margin-left: auto; font-size: 11px; color: var(--cf-muted);
  padding-bottom: 3px; white-space: nowrap;
}
.cf-acc-of { opacity: 0.7; }
.cf-acc-quota i {
  position: absolute; left: 0; bottom: 0; height: 2px; border-radius: 2px;
  background: var(--cf-accent); opacity: 0.8;
}
.cf-acc-quota.cf-q-warn i { background: #caa23a; }
.cf-acc-quota.cf-q-over i { background: #ef4444; }
.cf-acc-gear { width: 26px; height: 26px; }
.cf-scan.cf-limit {
  background: transparent;
  color: var(--cf-accent);
  border: 1px solid var(--cf-accent);
}
.cf-scan.cf-limit:hover { background: var(--cf-accent-soft); }
```

- [ ] **Step 8: Harness verification**

Update `scratchpad/harness/index.html`: add `<script src="/tiers.js"></script>` before `content.js`; stub `chrome.runtime.getManifest = () => ({ version: "1.2.0", version_name: "1.2.0 dev" })` and `chrome.storage.local.remove`. Serve (`python3 -m http.server 8765 --bind 127.0.0.1`, symlink `.harness`) and check via `javascript_tool`:
  - Max picker options are `25,50,100,150`; default `150` with empty storage; seed `cf_maxListings: 250` → picker shows `150`.
  - Seed `cf_scanQuota: { day: <today local>, used: 230 }`, Max 50 → status contains "Scoring 20 of 50 (20 left today)"; after the stub scan, bar reads `250/250` with the red bar and the scan button text is "Daily limit reached — Upgrade to Pro".
  - Seed `used: 250` → clicking Scan does nothing but the status line; counter unchanged.
  - Simulate a failed scan (stub emits `{type:"error"}`) → `cf_scanQuota.used` unchanged.
  - Set `cf_devTier: "pro"` via `chrome.storage.local.set` → bar shows `PRO` badge and `Unlimited`; picker gains `All`.
  - Account bar visible in results, history, usage, and chat views (36 px, bottom).
  Record what you saw in the commit message body.

- [ ] **Step 9: Commit**

```bash
node --check content.js && git add manifest.json content.js overlay.css
git commit -m "feat(ui): tier-aware Max picker, free daily cap with counter, account bar

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 5: Ad placements in the panel

**Files:**
- Modify: `content.js` — `render()`, `renderCard()`, `buildChatView()` / `renderChatMessages()`, `init()` tier-change handler
- Test: harness

**Interfaces:**
- Consumes: `CF_TIERS.ads.mountAd(placement, host, ctx)`, `CF_TIERS.ads.unmountAll()`, `openProfile()`.

- [ ] **Step 1: `prescan` + `results` in `render()`**

Replace the body of `render()` with:

```js
  function render() {
    setMode("results");
    listEl.innerHTML = "";
    const view = currentView();
    if (!view.length) {
      listEl.appendChild(
        el(
          "div",
          "cf-empty",
          `<div class="cf-empty-icon">${icons.target(40)}</div><div class="cf-empty-text">No listings yet — hit <b>Scan this search</b> to rank the results.</div>`
        )
      );
      CF_TIERS.ads.mountAd("prescan", listEl, { onCta: openProfile });
      return;
    }
    view.forEach((r, i) => {
      listEl.appendChild(renderCard(r));
      if ((i + 1) % 5 === 0) CF_TIERS.ads.mountAd("results", listEl, { onCta: openProfile, listing: r });
    });
  }
```

- [ ] **Step 2: `listing` placement in `renderCard()`**

Before `return card;` in `renderCard()` add:

```js
    // Inline affiliate slot (house ads never render here — see tiers.js).
    CF_TIERS.ads.mountAd("listing", card.querySelector(".cf-card-btns"), { listing: r });
```

- [ ] **Step 3: `chat` placement (2, bottom of the message list)**

At the end of `renderChatMessages()` (after the messages/typing indicator are appended, before any scroll-to-bottom), add:

```js
    // Two house slots at the bottom of the thread, inside the scroll area.
    const adHost = el("div", "cf-chat-ads");
    msgs.appendChild(adHost);
    CF_TIERS.ads.mountAd("chat", adHost, { onCta: openProfile, listing: chat.listing });
    CF_TIERS.ads.mountAd("chat", adHost, { onCta: openProfile, listing: chat.listing });
    if (!adHost.childElementCount) adHost.remove();
```

Append to `overlay.css`:

```css
.cf-chat-ads { margin-top: 14px; }
.cf-chat-ads .cf-ad { margin-bottom: 8px; }
```

- [ ] **Step 4: Tier change → re-render**

In the `CF_TIERS.onChange` handler from Task 4 add, before `rebuildMaxPicker();`:

```js
      CF_TIERS.ads.unmountAll();
      if (viewMode === "results") render();
      else if (viewMode === "chat" && chat) renderChatMessages();
```

- [ ] **Step 5: Harness verification**

With the stub scan returning 23 listings (set the stub's grid to 23 eligible items or `Max` to 25 with ≥ 25 eligible and check the first 23): `document.querySelectorAll('#cf-list .cf-ad[data-placement="results"]').length === 4` and the 5th child of `#cf-list` is an ad; toggle "Catches only" so the view has 4 cards → `0` ads. Before scanning: one `.cf-ad[data-placement="prescan"]`; after a scan with results: none. Open a chat: `.cf-chat-ads .cf-ad` count is 2 with different titles. `document.querySelectorAll('.cf-ad-inline').length === 0` (affiliate stubbed). Set `cf_devTier: "pro"` → `document.querySelectorAll('.cf-ad').length === 0` without rescanning; clear it → ads return.

- [ ] **Step 6: Commit**

```bash
node --check content.js && git add content.js overlay.css
git commit -m "feat(ads): prescan, results (every 5th), chat and listing slots

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 6: Profile view

**Files:**
- Modify: `content.js` — replace the `openProfile()` stub; add `showProfile()`; `setMode` unchanged (profile is a non-chat mode)
- Modify: `overlay.css`
- Test: harness

**Interfaces:**
- Consumes: `CF_TIERS.account()/quota.state()/signOut()`, `CF_TIERS.FREE_DAILY_LISTINGS`.
- Produces: `openProfile()` (snapshots scroll like `openChat`), `closeProfile()`.

- [ ] **Step 1: Replace the stub**

Delete `function openProfile() { setStatus("Account view arrives in the next step."); }` and add:

```js
  // ---- Profile view ---------------------------------------------------------
  let profileReturn = null; // { mode, scrollTop, status }
  function openProfile() {
    if (viewMode === "profile") return;
    profileReturn = { mode: viewMode, scrollTop: listEl.scrollTop, status: statusEl.textContent };
    showProfile();
  }
  function closeProfile() {
    const back = profileReturn || { mode: "results", scrollTop: 0, status: "" };
    profileReturn = null;
    if (back.mode === "history") showHistory();
    else if (back.mode === "usage") showUsage();
    else { render(); listEl.scrollTop = back.scrollTop; if (back.status) setStatus(back.status); }
  }
  async function showProfile() {
    setMode("profile");
    setStatus("Account");
    listEl.innerHTML = "";
    const acc = CF_TIERS.account();
    const q = await CF_TIERS.quota.state();
    if (viewMode !== "profile") return;
    const root = el("div", "cf-profile");
    const signedIn = !!acc.email;
    const resetAt = new Date(); resetAt.setHours(24, 0, 0, 0);
    root.innerHTML = `
      <div class="cf-chat-head">
        <button class="cf-icon cf-profile-back" title="Back">${icons.back()}</button>
        <div class="cf-chat-info"><div class="cf-chat-title">Account</div></div>
      </div>
      ${signedIn ? `
        <div class="cf-profile-card">
          <div class="cf-profile-id">
            ${acc.avatar ? `<img class="cf-profile-avatar" src="${esc(acc.avatar)}" alt="" />` : `<span class="cf-profile-avatar cf-acc-initial">${esc((acc.name || acc.email).charAt(0).toUpperCase())}</span>`}
            <div><div class="cf-profile-name">${esc(acc.name || acc.email)}</div><div class="cf-profile-email">${esc(acc.email)}</div></div>
            <span class="cf-acc-badge ${q.pro ? "cf-acc-pro" : ""}">${q.pro ? "PRO" : "FREE"}</span>
          </div>
          ${q.pro
            ? `<button class="cf-profile-btn" disabled title="Available once billing is live">Manage subscription</button>`
            : `<button class="cf-profile-btn cf-profile-primary" disabled title="Available once billing is live">Upgrade to Pro — coming soon</button>`}
          <button class="cf-profile-btn cf-profile-signout">Sign out</button>
        </div>`
      : `
        <div class="cf-profile-card">
          <div class="cf-profile-pitch-title">Catch Finder Pro</div>
          <ul class="cf-profile-pitch">
            <li>No API key to set up — sign in with Google</li>
            <li>No ads</li>
            <li>No daily cap</li>
            <li>Sharper models for ranking, photos and chat</li>
          </ul>
          <button class="cf-profile-btn cf-profile-primary cf-profile-signin">Sign in with Google</button>
          <div class="cf-profile-note">Pro is coming soon — you'll be able to sign in here.</div>
        </div>`}
      ${q.pro ? "" : `
        <div class="cf-profile-card">
          <div class="cf-profile-kv"><span>Scored today</span><b>${q.used} / ${q.limit}</b></div>
          <div class="cf-profile-kv"><span>Resets</span><b>${esc(resetAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))} (midnight)</b></div>
        </div>`}`;
    listEl.appendChild(root);
    root.querySelector(".cf-profile-back").onclick = closeProfile;
    const si = root.querySelector(".cf-profile-signin");
    if (si) si.onclick = () => setStatus("Pro is coming soon — sign-in isn't live yet.");
    const so = root.querySelector(".cf-profile-signout");
    if (so) so.onclick = async () => { await CF_TIERS.signOut(); showProfile(); };
  }
```

Update the header history/usage toggles so leaving the profile works: in the `CF_TIERS.onChange` handler add `else if (viewMode === "profile") showProfile();` after the chat branch.

- [ ] **Step 2: Styles** — append to `overlay.css`:

```css

/* ---- Profile view -------------------------------------------------------- */

.cf-profile-card {
  background: var(--cf-surface);
  border: 1px solid var(--cf-line);
  border-radius: 10px;
  padding: 14px;
  margin-bottom: 10px;
}
.cf-profile-id { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
.cf-profile-avatar {
  width: 36px; height: 36px; border-radius: 50%; background: var(--cf-surface-2);
  display: inline-flex; align-items: center; justify-content: center; font-weight: 600; color: var(--cf-text-2);
  object-fit: cover; flex: 0 0 auto;
}
.cf-profile-name { font-weight: 600; color: var(--cf-text); }
.cf-profile-email { color: var(--cf-muted); font-size: 11px; }
.cf-profile-pitch-title { font-weight: 600; font-size: 14px; color: var(--cf-text); margin-bottom: 6px; }
.cf-profile-pitch { margin: 0 0 12px; padding-left: 18px; color: var(--cf-text-2); font-size: 12px; }
.cf-profile-pitch li { margin: 3px 0; }
.cf-profile-btn {
  display: block; width: 100%; margin-top: 8px;
  background: var(--cf-surface-2); color: var(--cf-text);
  border: 1px solid var(--cf-line-strong); border-radius: 9px;
  padding: 9px; font-size: 13px; font-weight: 600; cursor: pointer;
}
.cf-profile-btn:disabled { opacity: 0.5; cursor: default; }
.cf-profile-primary { background: var(--cf-accent); color: #fff; border-color: transparent; }
.cf-profile-primary:not(:disabled):hover { background: var(--cf-accent-hover); }
.cf-profile-note { color: var(--cf-muted); font-size: 11px; margin-top: 8px; text-align: center; }
.cf-profile-kv { display: flex; justify-content: space-between; color: var(--cf-text-2); font-size: 12px; padding: 4px 0; }
.cf-profile-kv b { color: var(--cf-text); font-weight: 600; }
```

- [ ] **Step 3: Harness verification**

From results with a scrolled list: click the account bar → profile shows the Pro pitch + disabled-looking sign-in flow (clicking it sets the status text); back → results restored with the same `scrollTop`. Seed `cf_account: { tier: "free", email: "a@b.c", name: "Ada" }` → identity card, `FREE` badge, disabled "Upgrade to Pro — coming soon", Sign out → pitch view and bar reads "Sign in". Seed `cf_devTier: "pro"` → `PRO` badge, no "Scored today" card. Open profile from history → back returns to history.

- [ ] **Step 4: Commit**

```bash
node --check content.js && git add content.js overlay.css
git commit -m "feat(ui): profile view with tier, sign-in stub and usage summary

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 7: `cloud` provider in the worker

**Files:**
- Modify: `background.js` — `PROVIDER_LABELS`, `DEFAULTS`, `resolveProvider()`, `loadConfig()`, `generateJSON()`, `generateText()`, `providerStatus()`
- Test: `test/cloud-provider.test.js`

**Interfaces:**
- Produces: `callCloudJSON({ token, base, kind, system, parts, schema, maxTokens, signal })` → parsed object; `callCloudText({ token, base, kind, system, turns, images, maxTokens, onDelta })` → `{ text, sources, model }`. `CF_API_BASE = "https://api.catchfinder.app"`, overridable by `cf_apiBase`.
- Request contract (for sub-project 2): `POST {base}/v1/generate-json` body `{ kind, system, parts, schema, maxTokens }`; `POST {base}/v1/generate-text` body `{ kind, system, turns, images, maxTokens, stream }`; header `Authorization: Bearer <token>`. Text streaming uses SSE `data: {"text": "..."}` chunks and a final `data: {"done": true, "sources": [...], "model": "..."}`.

- [ ] **Step 1: Write the failing test**

```js
// test/cloud-provider.test.js
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
function makeCtx(store, fetchImpl) {
  const ctx = {
    console, setTimeout, clearTimeout, URL, TextDecoder, Blob, Intl, Date,
    importScripts() {}, CF_NANO: {}, parseJsonLoose: JSON.parse, fetch: fetchImpl,
    chrome: { runtime: { onConnect: { addListener() {} }, onMessage: { addListener() {} } },
      storage: { local: {
        get: async (k) => { if (Array.isArray(k)) { const o = {}; for (const key of k) if (key in store) o[key] = store[key]; return o; }
                            if (typeof k === "string") return k in store ? { [k]: store[k] } : {};
                            const o = { ...k }; for (const key in k) if (key in store) o[key] = store[key]; return o; },
        set: async (o) => Object.assign(store, o), remove: async (k) => { delete store[k]; } } } }
  };
  ctx.self = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), ctx, { filename: "background.js" });
  return ctx;
}
(async () => {
  const checks = {};
  const reqs = [];
  const okFetch = async (url, init) => {
    reqs.push({ url, auth: init.headers.Authorization || init.headers.authorization, body: JSON.parse(init.body) });
    if (url.endsWith("/v1/generate-json")) return { ok: true, status: 200, json: async () => ({ result: { results: [] } }) };
    return { ok: true, status: 200, body: null, text: async () => 'data: {"text":"Fair "}\n\ndata: {"text":"price."}\n\ndata: {"done":true,"sources":[{"title":"x","url":"https://x.y"}],"model":"gemini-3.8-flash"}\n\n' };
  };
  const store = { cf_account: { tier: "pro", token: "tok", updatedAt: 1 }, cf_apiBase: "http://127.0.0.1:9999", cf_provider: "gemini", cf_geminiKey: "g" };
  let c = makeCtx(store, okFetch);
  const cfg = await c.loadConfig();
  checks["pro+token resolves to cloud regardless of stored provider"] = cfg.provider === "cloud" && cfg.label === "Catch Finder Cloud" && cfg.cloudToken === "tok" && cfg.apiBase === "http://127.0.0.1:9999";
  const j = await c.generateJSON(cfg, { system: "s", userText: "x", schema: { type: "object" }, maxTokens: 100, kind: "rank" });
  checks["json path: parsed result"] = JSON.stringify(j) === '{"results":[]}';
  checks["json path: request shape"] = reqs[0].url === "http://127.0.0.1:9999/v1/generate-json" && reqs[0].auth === "Bearer tok"
    && reqs[0].body.kind === "rank" && reqs[0].body.schema.type === "object" && Array.isArray(reqs[0].body.parts) && reqs[0].body.maxTokens === 100;
  const deltas = [];
  const t = await c.generateText(cfg, { system: "s", turns: [{ role: "user", text: "fair?" }], images: ["https://img/1.jpg"], kind: "chat", onDelta: (d) => deltas.push(d) });
  checks["text path: streamed + assembled"] = t.text === "Fair price." && deltas.join("") === "Fair price." && t.sources.length === 1 && t.model === "gemini-3.8-flash";
  checks["text path: request shape"] = reqs[1].url.endsWith("/v1/generate-text") && reqs[1].body.stream === true && reqs[1].body.images[0] === "https://img/1.jpg" && reqs[1].body.turns[0].role === "user";
  const st = await c.providerStatus();
  checks["status ready with token"] = st.ready === true && st.provider === "cloud";

  // 401 clears the token and asks to sign in
  const store401 = { cf_account: { tier: "pro", token: "old", updatedAt: 1 } };
  c = makeCtx(store401, async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "expired" } }) }));
  const cfg401 = await c.loadConfig();
  let msg = "";
  try { await c.generateJSON(cfg401, { system: "s", userText: "x", schema: {}, maxTokens: 10, kind: "rank" }); } catch (e) { msg = e.message; }
  checks["401 → sign-in message and token cleared"] = /sign in/i.test(msg) && store401.cf_account.token === "";
  c = makeCtx({ cf_account: { tier: "pro", token: "t" } }, async () => ({ ok: false, status: 402, json: async () => ({}) }));
  try { msg = ""; await c.generateJSON(await c.loadConfig(), { system: "s", userText: "x", schema: {}, maxTokens: 10, kind: "rank" }); } catch (e) { msg = e.message; }
  checks["402 → subscription inactive"] = /subscription/i.test(msg);
  c = makeCtx({ cf_account: { tier: "pro", token: "t" } }, async () => ({ ok: false, status: 429, json: async () => ({}) }));
  try { msg = ""; await c.generateJSON(await c.loadConfig(), { system: "s", userText: "x", schema: {}, maxTokens: 10, kind: "rank" }); } catch (e) { msg = e.message; }
  checks["429 → fair-use message"] = /fair-use/i.test(msg);
  c = makeCtx({ cf_account: { tier: "pro" } }, okFetch); // pro without token
  const stNoTok = await c.providerStatus();
  checks["pro without token → not ready, stored provider used"] = (await c.loadConfig()).provider === "gemini" && stNoTok.provider === "gemini";

  let fail = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? "PASS " : "FAIL ") + k); if (!v) fail++; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message); process.exit(1); });
```

- [ ] **Step 2: Run it — expect failure**

Run: `node test/cloud-provider.test.js` → first check `FAIL` (provider is `gemini`), later ones throw.

- [ ] **Step 3: Implement in `background.js`**

Constants / labels (top of the file, after `GEMINI_API_BASE`):

```js
// Catch Finder Cloud (Pro): the same payloads go to our proxy, which holds
// the provider keys. Overridable for local dev via cf_apiBase in storage.
const CF_API_BASE = "https://api.catchfinder.app";
```

`PROVIDER_LABELS`: add `cloud: "Catch Finder Cloud"`. `DEFAULTS`: add `cf_account: null, cf_apiBase: ""`.

`resolveProvider(stored)` — add as the first lines:

```js
  // Pro with a session token always talks to our proxy; the user's own keys
  // are ignored while Pro (Settings shows the picker dimmed).
  const acc = stored.cf_account;
  if (acc && acc.tier === "pro" && typeof acc.token === "string" && acc.token) return "cloud";
```

`loadConfig()` — add to the returned object:

```js
    cloudToken: (stored.cf_account && stored.cf_account.token) || "",
    apiBase: (stored.cf_apiBase || "").trim().replace(/\/+$/, "") || CF_API_BASE
```

Add after `callNanoText`:

```js
// ---- Catch Finder Cloud (Pro proxy) ----------------------------------------

async function cloudRequest({ token, base, path, body, signal, stream }) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify(body),
    signal
  });
  if (res.ok) return res;
  let detail = "";
  try { detail = (await res.json())?.error?.message || ""; } catch (_) { /* ignore */ }
  if (res.status === 401) {
    // Expired/invalid session: drop the token so the UI falls back to Free
    // and asks for a fresh sign-in instead of retrying forever.
    const { cf_account } = await chrome.storage.local.get("cf_account");
    if (cf_account) await chrome.storage.local.set({ cf_account: { ...cf_account, token: "", updatedAt: Date.now() } });
    throw Object.assign(new Error("Your Pro session expired — sign in again."), { status: 401 });
  }
  if (res.status === 402) throw Object.assign(new Error("Your Pro subscription is inactive. Open your profile to manage it."), { status: 402 });
  if (res.status === 429) throw Object.assign(new Error("Pro daily fair-use limit reached — try again tomorrow."), { status: 429 });
  if (res.status >= 500) throw Object.assign(new Error("Catch Finder Cloud is having trouble — try again in a moment."), { status: res.status });
  throw Object.assign(new Error(detail || `Catch Finder Cloud error (HTTP ${res.status}).`), { status: res.status });
}

async function callCloudJSON({ token, base, kind, system, parts, schema, maxTokens, signal }) {
  const res = await cloudRequest({ token, base, path: "/v1/generate-json", body: { kind, system, parts, schema, maxTokens }, signal });
  const data = await res.json();
  if (!data || typeof data !== "object" || !("result" in data)) throw new Error("Catch Finder Cloud returned no result.");
  recordUsage({ provider: "cloud", model: data.model || "cloud", kind, usage: data.usage || null });
  return data.result;
}

// SSE: data: {"text": "..."} chunks, then data: {"done": true, "sources", "model"}.
async function callCloudText({ token, base, kind, system, turns, images, maxTokens, onDelta }) {
  const stream = typeof onDelta === "function";
  const res = await cloudRequest({ token, base, path: "/v1/generate-text", body: { kind, system, turns, images, maxTokens, stream }, stream });
  if (!stream) {
    const data = await res.json();
    recordUsage({ provider: "cloud", model: data.model || "cloud", kind, usage: data.usage || null });
    return { text: String(data.text || ""), sources: data.sources || [], model: data.model || "" };
  }
  const out = { text: "", sources: [], model: "" };
  const handle = (line) => {
    const s = line.trim();
    if (!s.startsWith("data:")) return;
    let d; try { d = JSON.parse(s.slice(5).trim()); } catch (_) { return; }
    if (typeof d.text === "string" && d.text) { out.text += d.text; try { onDelta(d.text); } catch (_) { /* UI gone */ } }
    if (d.done) { out.sources = Array.isArray(d.sources) ? d.sources : []; out.model = d.model || ""; }
  };
  if (!res.body || typeof res.body.getReader !== "function") {
    (await res.text()).split(/\r?\n/).forEach(handle);
  } else {
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      buf += dec.decode(value || new Uint8Array(), { stream: !done });
      const lines = buf.split(/\r?\n/); buf = lines.pop() || "";
      lines.forEach(handle);
      if (done) { handle(buf); break; }
    }
  }
  recordUsage({ provider: "cloud", model: out.model || "cloud", kind });
  if (!out.text) throw new Error("Catch Finder Cloud returned an empty reply.");
  return out;
}
```

`generateJSON()` — add before the final `throw`:

```js
  if (cfg.provider === "cloud") {
    return callCloudJSON({ token: cfg.cloudToken, base: cfg.apiBase, kind, system, parts: list, schema, maxTokens, signal });
  }
```

`generateText()` — add before the final `throw`:

```js
  if (cfg.provider === "cloud") {
    const out = await callCloudText({ token: cfg.cloudToken, base: cfg.apiBase, kind, system, turns: list, images: photos, maxTokens: CHAT_MAX_TOKENS, onDelta });
    return { text: out.text, sources: out.sources, model: out.model, fallback: false };
  }
```

`providerStatus()` — add a branch before the Nano `else`:

```js
  } else if (cfg.provider === "cloud") {
    out.ready = !!cfg.cloudToken;
    out.problem = out.ready ? "" : "Sign in to use Catch Finder Cloud.";
```

- [ ] **Step 4: Run all tests — expect pass**

Run: `for t in test/*.test.js; do node $t >/dev/null 2>&1 || { echo "FAIL $t"; node $t; exit 1; }; done; echo all green`

- [ ] **Step 5: Commit**

```bash
git add background.js test/cloud-provider.test.js
git commit -m "feat(worker): Catch Finder Cloud provider stub for Pro

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 8: Settings page — ad slot, dimmed picker for Pro, developer row

**Files:**
- Modify: `options.html` (script tag, ad host, dev row, styles)
- Modify: `options.js`

**Interfaces:**
- Consumes: `CF_TIERS.load/isPro/onChange/ads.mountAd`.

- [ ] **Step 1: `options.html`**

- Add `<script src="tiers.js"></script>` **before** `<script src="options.js"></script>`.
- After `</div>` closing `#providers` add `<div id="settings-ad"></div>` and `<p class="hint" id="proNote" style="display:none">Pro uses Catch Finder Cloud — your own keys are ignored while you're signed in to Pro.</p>`.
- Before the final `.card` (default intent) add:

```html
  <div class="card" id="devRow" style="display:none">
    <label>Developer</label>
    <p class="hint">Force the Pro tier locally to test the ad-free / uncapped paths before the backend exists.</p>
    <label class="check"><input type="checkbox" id="devPro" /> Force Pro tier</label>
  </div>
```

- Styles (inside the existing `<style>`): copy the `.cf-ad*` rules from `overlay.css` verbatim with `--cf-*` tokens (the page defines them in `:root`), plus `.providers.dimmed { opacity: 0.45; pointer-events: none; }` and `.check { display:flex; align-items:center; gap:8px; font-weight:400; }`.

- [ ] **Step 2: `options.js`**

At the top of `load()`:

```js
  await CF_TIERS.load();
  applyTier();
  CF_TIERS.onChange(applyTier);
  if (/dev/i.test(chrome.runtime.getManifest().version_name || "")) {
    document.getElementById("devRow").style.display = "";
    const { cf_devTier } = await chrome.storage.local.get("cf_devTier");
    document.getElementById("devPro").checked = cf_devTier === "pro";
  }
```

Add:

```js
function applyTier() {
  const pro = CF_TIERS.isPro();
  document.getElementById("providers").classList.toggle("dimmed", pro);
  document.getElementById("proNote").style.display = pro ? "" : "none";
  CF_TIERS.ads.unmountAll();
  if (!pro) CF_TIERS.ads.mountAd("settings", document.getElementById("settings-ad"), {});
}
document.getElementById("devPro").addEventListener("change", (e) =>
  e.target.checked ? chrome.storage.local.set({ cf_devTier: "pro" }) : chrome.storage.local.remove("cf_devTier"));
```

- [ ] **Step 3: Verify** by serving the folder and opening `options.html` with the harness's `chrome` stub injected (add a small inline stub before `tiers.js` while testing, remove after): ad card appears between picker and sections; toggling the dev checkbox dims the picker, shows the note, removes the ad. `node --check options.js`.

- [ ] **Step 4: Commit**

```bash
git add options.html options.js
git commit -m "feat(options): settings ad slot, Pro dimming, developer tier toggle

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 9: Documentation

**Files:**
- Create: `docs/tiers-and-ads.md`
- Modify: `docs/main.md`, `docs/providers.md`, `docs/options.md`, `docs/scraping-and-ui.md`

- [ ] **Step 1: `docs/tiers-and-ads.md`** — sections: Account state (`cf_account`, `cf_devTier`, `isPro()`), Free daily cap (`cf_scanQuota`, local day, counted after scoring, `setLimitReached`), Max picker by tier, Ad slots (component, sources, placements table, policy guardrails, how to add a network/affiliate), Account bar, Profile view, Tests (`test/tiers-*.test.js`, harness checks). Copy the placement table and the affiliate contract from the spec.

- [ ] **Step 2: `docs/main.md`** — Current state: add a "Tiers" paragraph (Free: BYO key + ads + 250/day; Pro: login + cloud provider, scaffolding only, backend pending); architecture table: add `tiers.js` row and the `cloud` provider mention in the `background.js` row; storage keys: `cf_account`, `cf_devTier`, `cf_scanQuota`; link `tiers-and-ads.md`. Bump the version mention to 1.2.0.

- [ ] **Step 3: `docs/providers.md`** — "Catch Finder Cloud" section with the request/response contract from Task 7 (paths, bodies, SSE framing, error mapping) and the `resolveProvider` rule.

- [ ] **Step 4: `docs/options.md`** — settings ad slot, dimmed picker + note, developer row (gated by `version_name`).

- [ ] **Step 5: `docs/scraping-and-ui.md`** — Max picker now tier-aware, default 150; onScan cap step; account bar + profile pointers.

- [ ] **Step 6: Commit**

```bash
git add docs
git commit -m "docs: tiers, ads, account bar, cloud provider

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

## Self-review notes

- Spec §1 → Tasks 1, 7 (worker side), 8 (dev row). §2 → Tasks 2, 4. §3 → Tasks 3, 5, 8. §4 → Tasks 4, 6. §5 → Task 7. §6 → Task 8. §7 → each task's test step. §8 → Task 9.
- Names used across tasks: `CF_TIERS.{load,isPro,account,onChange,signOut,quota.{dayKey,state,use},ads.{PLACEMENTS,pickCreative,mountAd,unmountAll,affiliate,house},FREE_DAILY_LISTINGS,MAX_LISTINGS,MAX_CHOICES_FREE,MAX_CHOICES_PRO,DEFAULT_MAX}`; content.js `rebuildMaxPicker, renderAccountBar, openProfile, closeProfile, showProfile, setLimitReached`; worker `CF_API_BASE, cloudRequest, callCloudJSON, callCloudText, cfg.cloudToken, cfg.apiBase`.
- Review Focus items 1–5 are pinned in Tasks 4 (1, 3), 2 (2), 5 (4), 7 (5).

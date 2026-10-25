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
      refreshToken: typeof a.refreshToken === "string" ? a.refreshToken : "",
      expiresAt: Number(a.expiresAt) || 0,
      subscriptionStatus: typeof a.subscriptionStatus === "string" ? a.subscriptionStatus : "",
      currentPeriodEnd: typeof a.currentPeriodEnd === "string" ? a.currentPeriodEnd : "",
      usageToday: a.usageToday && typeof a.usageToday === "object" ? a.usageToday : null,
      updatedAt: Number(a.updatedAt) || 0
    };
  }

  async function load() {
    const { cf_account, cf_devTier } = await chrome.storage.local.get(["cf_account", "cf_devTier"]);
    cached = normalize(cf_account);
    devTier = cf_devTier === "pro" ? "pro" : "";
    return account();
  }
  // Everyone gets the Pro tier (no daily cap, no ads, the largest scan size)
  // on their own provider key. Flip to false to bring back the Free limits.
  const ALL_PRO = true;
  // A paid Pro account holding a proxy token — the only case the worker's
  // resolveProvider() routes to Catch Finder Cloud (same rule, so the UI and
  // the provider never disagree).
  function isCloud() { return cached.tier === "pro" && !!cached.token; }
  // The single tier check; ALL_PRO and the dev flag only ever upgrade.
  function isPro() { return ALL_PRO || devTier === "pro" || isCloud(); }
  // `sessionExpired`: a Pro account whose token was cleared (401) — the
  // profile view asks for a fresh sign-in instead of offering an upgrade.
  function account() {
    return { ...cached, tier: isPro() ? "pro" : "free", sessionExpired: !ALL_PRO && cached.tier === "pro" && !cached.token && devTier !== "pro" };
  }
  // Signed in = holding a session token. The dev Pro flag deliberately
  // doesn't count.
  function isSignedIn() { return !!cached.token; }
  // Google sign-in is optional: the Free tier runs on the user's own Gemini /
  // Claude key or Chrome built-in AI. Flip to true to bring back the
  // mandatory sign-in gate (a rejected refresh then sends the UI back to it).
  const SIGN_IN_REQUIRED = false;
  function isGated() { return SIGN_IN_REQUIRED && !isSignedIn(); }
  function onChange(cb) { changeCbs.push(cb); }
  async function signOut() { await chrome.storage.local.remove("cf_account"); }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (!changes.cf_account && !changes.cf_devTier) return;
    if (changes.cf_account) cached = normalize(changes.cf_account.newValue);
    if (changes.cf_devTier) devTier = changes.cf_devTier.newValue === "pro" ? "pro" : "";
    for (const cb of changeCbs) { try { cb(account()); } catch (_) { /* UI gone */ } }
  });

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

  return {
    FREE_DAILY_LISTINGS, MAX_LISTINGS, MAX_CHOICES_FREE, MAX_CHOICES_PRO, DEFAULT_MAX,
    ALL_PRO, load, isPro, isCloud, isSignedIn, isGated, account, onChange, signOut, quota, ads
  };
})();
// Also reachable as a global property (node vm tests load this file into a
// context object; classic scripts in the extension see the const directly).
globalThis.CF_TIERS = CF_TIERS;

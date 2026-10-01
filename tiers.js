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
// Also reachable as a global property (node vm tests load this file into a
// context object; classic scripts in the extension see the const directly).
globalThis.CF_TIERS = CF_TIERS;

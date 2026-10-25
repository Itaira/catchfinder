// CF_TIERS account state: default free, pro from cf_account, dev override, change events.
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
// allPro: keep tiers.js's ALL_PRO switch as shipped; otherwise force it off
// so the Free-tier rules below stay covered.
function makeCtx(store, allPro = false) {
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
  vm.runInContext(fs.readFileSync(path.join(root, "tiers.js"), "utf8").replace("const ALL_PRO = true;", allPro ? "const ALL_PRO = true;" : "const ALL_PRO = false;"), ctx, { filename: "tiers.js" });
  return ctx;
}
module.exports = { makeCtx };
if (require.main === module) (async () => {
  const checks = {};
  let c = makeCtx({});
  checks["isPro false before load"] = c.CF_TIERS.isPro() === false;
  const acc = await c.CF_TIERS.load();
  checks["default account is free"] = acc.tier === "free" && c.CF_TIERS.isPro() === false;

  c = makeCtx({ cf_account: { tier: "pro", email: "a@b.c", token: "t", updatedAt: 1 } });
  await c.CF_TIERS.load();
  checks["pro from storage"] = c.CF_TIERS.isPro() === true && c.CF_TIERS.account().email === "a@b.c";

  c = makeCtx({ cf_account: { tier: "pro", email: "a@b.c", token: "", updatedAt: 1 } });
  await c.CF_TIERS.load();
  checks["pro without token → not pro, flagged sessionExpired"] = c.CF_TIERS.isPro() === false && c.CF_TIERS.account().tier === "free" && c.CF_TIERS.account().sessionExpired === true;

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

  c = makeCtx({});
  await c.CF_TIERS.load();
  checks["isSignedIn: no account → false"] = c.CF_TIERS.isSignedIn() === false;
  checks["sign-in optional: signed out isn't gated"] = c.CF_TIERS.isGated() === false;
  c = makeCtx({ cf_account: { tier: "free", email: "a@b.c", token: "t" } });
  await c.CF_TIERS.load();
  checks["isSignedIn: account with token → true"] = c.CF_TIERS.isSignedIn() === true;
  c = makeCtx({ cf_account: { tier: "pro", email: "a@b.c", token: "" } });
  await c.CF_TIERS.load();
  checks["isSignedIn: empty token → false"] = c.CF_TIERS.isSignedIn() === false;
  c = makeCtx({ cf_devTier: "pro" });
  await c.CF_TIERS.load();
  checks["dev Pro flag doesn't bypass sign-in"] = c.CF_TIERS.isPro() === true && c.CF_TIERS.isSignedIn() === false;
  const st2 = {}; c = makeCtx(st2); await c.CF_TIERS.load();
  await c.chrome.storage.local.set({ cf_account: { tier: "free", email: "a@b.c", token: "t" } });
  checks["isSignedIn follows storage changes"] = c.CF_TIERS.isSignedIn() === true;

  c = makeCtx({}, true);
  await c.CF_TIERS.load();
  checks["ALL_PRO: signed out is Pro, not cloud"] = c.CF_TIERS.ALL_PRO === true && c.CF_TIERS.isPro() === true
    && c.CF_TIERS.account().tier === "pro" && c.CF_TIERS.isCloud() === false && c.CF_TIERS.account().sessionExpired === false;
  c = makeCtx({ cf_account: { tier: "pro", email: "a@b.c", token: "t" } }, true);
  await c.CF_TIERS.load();
  checks["ALL_PRO: paid account with token is cloud"] = c.CF_TIERS.isCloud() === true;

  checks["constants"] = c.CF_TIERS.FREE_DAILY_LISTINGS === 250 && c.CF_TIERS.DEFAULT_MAX === 150
    && c.CF_TIERS.MAX_CHOICES_FREE.join() === "25,50,100,150" && c.CF_TIERS.MAX_CHOICES_PRO.join() === "25,50,100,150,250";

  let fail = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? "PASS " : "FAIL ") + k); if (!v) fail++; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message); process.exit(1); });

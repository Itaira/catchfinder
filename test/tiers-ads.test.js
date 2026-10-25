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
  vm.runInContext(fs.readFileSync(path.join(root, "tiers.js"), "utf8").replace("const ALL_PRO = true;", "const ALL_PRO = false;") /* Free-tier logic */, ctx, { filename: "tiers.js" });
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

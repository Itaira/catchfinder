// CF_TIERS.quota: local-day key, use() adds, floors at 0, day rollover, pro unlimited.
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
      set: async (o) => { const ch = {}; for (const k in o) ch[k] = { newValue: o[k] }; Object.assign(store, o); listeners.forEach((f) => f(ch, "local")); },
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

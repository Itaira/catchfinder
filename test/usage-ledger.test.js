// recordUsage(): counts requests/tokens/429s per Pacific day → cf_usage.
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const store = {};
let mode = "ok";
const ctx = {
  console, setTimeout, clearTimeout, URL, TextDecoder, Blob, Intl, Date,
  importScripts() {}, CF_NANO: {}, parseJsonLoose: JSON.parse,
  chrome: { runtime: { onConnect: { addListener() {} }, onMessage: { addListener() {} } },
    storage: { local: { get: async (k) => (k in store ? { [k]: JSON.parse(JSON.stringify(store[k])) } : {}), set: async (o) => Object.assign(store, o) } } },
  fetch: async () => mode === "429"
    ? { ok: false, status: 429, json: async () => ({ error: { message: "quota", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "0.01s" }] } }) }
    : { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"results":[]}' }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, thoughtsTokenCount: 7 } }) }
};
ctx.self = ctx; ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), ctx, { filename: "background.js" });
(async () => {
  const g = (kind) => ctx.callGemini({ apiKey: "k", model: "gemini-3.5-flash-lite", system: "s", parts: [{ type: "text", text: "x" }], maxTokens: 100, schema: { type: "object" }, kind });
  await g("rank"); await g("rank"); await g("inspect");
  mode = "429"; try { await g("rank"); } catch (_) {}
  await ctx.recordUsage({ provider: "nano", model: "gemini-nano", kind: "chat" });
  const day = ctx.usageDayKey();
  const u = store.cf_usage;
  const row = u[day].gemini["gemini-3.5-flash-lite"];
  const checks = {
    "day key is YYYY-MM-DD": /^\d{4}-\d{2}-\d{2}$/.test(day),
    "3 successful requests": row.requests === 3,
    "tokens summed": row.in === 360 && row.out === 90 && row.thinking === 21,
    "kinds split": row.kinds.rank === 2 && row.kinds.inspect === 1,
    "two 429s counted (initial + retry), not as requests": row.errors429 === 2 && row.requests === 3,
    "nano row": u[day].nano["gemini-nano"].requests === 1 && u[day].nano["gemini-nano"].kinds.chat === 1,
  };
  let fail = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? "PASS " : "FAIL ") + k); if (!v) fail++; }
  if (fail) { console.log(JSON.stringify(u, null, 1)); process.exit(1); }
})();

// gemini-3.8-flash saturated (503 UNAVAILABLE) → chat retries with backoff,
// then falls back to the rank model; inspect (JSON) gets the same ladder.
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const calls = [];
const ctx = {
  console, setTimeout, clearTimeout, URL, TextDecoder, Blob, Intl, Date,
  importScripts() {}, CF_NANO: {}, parseJsonLoose: JSON.parse,
  chrome: { runtime: { onConnect: { addListener() {} }, onMessage: { addListener() {} } },
    storage: { local: { get: async () => ({}), set: async () => {} } } },
  fetch: async (url, init) => {
    const model = decodeURIComponent(url.split("/models/")[1].split(":")[0]);
    const wantsJson = JSON.parse(init.body).generationConfig?.responseMimeType === "application/json";
    calls.push(model);
    if (model === "gemini-3.8-flash")
      return { ok: false, status: 503, json: async () => ({ error: { code: 503, status: "UNAVAILABLE", message: "The model is overloaded. Please try again later." } }) };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: wantsJson ? "{}" : "Fair price." }] }, finishReason: "STOP" }] }) };
  }
};
ctx.self = ctx; ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), ctx, { filename: "background.js" });
(async () => {
  ctx.GEMINI_5XX_BACKOFF_MS = 1; // keep the test fast (overridable constant)
  const cfg = { provider: "gemini", geminiKey: "k", geminiInspectModel: "gemini-3.8-flash", geminiRankModel: "gemini-3.5-flash-lite", label: "Gemini" };
  const t0 = Date.now();
  const out = await ctx.generateText(cfg, { system: "s", turns: [{ role: "user", text: "fair?" }], images: [], kind: "chat" });
  const n38 = calls.filter((m) => m === "gemini-3.8-flash").length, nLite = calls.filter((m) => m === "gemini-3.5-flash-lite").length;
  const checks = {
    "chat reply came back": out.text === "Fair price.",
    "3.8-flash retried (3 attempts) before giving up": n38 === 3,
    "fell back to flash-lite once": nLite === 1,
    "reply reports the fallback model": out.model === "gemini-3.5-flash-lite" && out.fallback === true,
  };
  calls.length = 0;
  const j = await ctx.generateJSON(cfg, { system: "s", userText: "x", schema: { type: "object" }, maxTokens: 50, kind: "inspect" });
  checks["inspect (JSON) also ladders to flash-lite"] = typeof j === "object" && calls[calls.length - 1] === "gemini-3.5-flash-lite";
  let fail = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? "PASS " : "FAIL ") + k); if (!v) fail++; }
  console.log("calls:", JSON.stringify(calls), "ms:", Date.now() - t0);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message); process.exit(1); });

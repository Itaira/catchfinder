// SSE endpoint answers HTTP 200 and then {"error":{"code":503}} → chat retries
// the plain endpoint once (same model) instead of surfacing "overloaded".
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const calls = [];
const sseBody = 'data: {"error":{"code":503,"status":"UNAVAILABLE","message":"The model is overloaded. Please try again later."}}\n\n';
const ctx = {
  console, setTimeout, clearTimeout, URL, TextDecoder, Blob, Intl, Date,
  importScripts() {}, CF_NANO: {}, parseJsonLoose: JSON.parse,
  chrome: { runtime: { onConnect: { addListener() {} }, onMessage: { addListener() {} } },
    storage: { local: { get: async () => ({}), set: async () => {} } } },
  fetch: async (url) => {
    const stream = url.includes("streamGenerateContent");
    calls.push(stream ? "stream" : "plain");
    if (stream) return { ok: true, status: 200, body: null, text: async () => sseBody };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "Fair price." }] }, finishReason: "STOP" }] }) };
  }
};
ctx.self = ctx; ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), ctx, { filename: "background.js" });
(async () => {
  const deltas = [];
  const out = await ctx.callGeminiText({ apiKey: "k", model: "gemini-3.8-flash", system: "s",
    contents: [{ role: "user", parts: [{ text: "fair?" }] }], maxTokens: 100, grounding: false, onDelta: (t) => deltas.push(t) });
  const checks = {
    "reply from plain endpoint": out.text === "Fair price.",
    "stream tried first, then plain": calls.join(",") === "stream,plain",
    "no deltas from the failed stream": deltas.length === 0,
  };
  let fail = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? "PASS " : "FAIL ") + k); if (!v) fail++; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message, e.status); process.exit(1); });

// Repro: free-tier Gemini key + google_search tool → Google's generic 429.
// Loads background.js in a vm with stubbed chrome/fetch.
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = require("path").join(__dirname, "..");
const calls = [];
const QUOTA_429 = {
  error: { code: 429, status: "RESOURCE_EXHAUSTED",
    message: "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.",
    details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_content_grounding_free_tier_requests", quotaId: "GenerateContentGroundingRequestsPerDayPerProjectPerModel-FreeTier", quotaValue: "0" }] },
              { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" }] }
};
const ctx = {
  console, setTimeout, clearTimeout, URL, TextDecoder, Blob,
  importScripts() {}, CF_NANO: {},
  chrome: { runtime: { onConnect: { addListener() {} }, onMessage: { addListener() {} } }, storage: { local: { get: async () => ({}) } } },
  fetch: async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: url.split("/").pop(), tools: !!body.tools });
    if (body.tools) return { ok: false, status: 429, json: async () => QUOTA_429 };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "Fair price." }] }, finishReason: "STOP" }] }) };
  }
};
ctx.self = ctx; ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), ctx, { filename: "background.js" });
(async () => {
  const t0 = Date.now();
  try {
    const out = await ctx.callGeminiText({ apiKey: "k", model: "gemini-3.8-flash", system: "s",
      contents: [{ role: "user", parts: [{ text: "is this a fair price?" }] }], maxTokens: 100, grounding: true });
    console.log("PASS reply:", out.text, "| calls:", JSON.stringify(calls), "| ms:", Date.now() - t0);
  } catch (e) {
    console.log("FAIL:", e.message, "| calls:", JSON.stringify(calls), "| ms:", Date.now() - t0);
    process.exit(1);
  }
})();
// --- follow-ups (run after the first case settles) ---
setTimeout(async () => {
  calls.length = 0;
  const args = { apiKey: "k", model: "gemini-3.8-flash", system: "s",
    contents: [{ role: "user", parts: [{ text: "again?" }] }], maxTokens: 100, grounding: true };
  await ctx.callGeminiText(args);
  console.log(calls.length === 1 && calls[0].tools === false ? "PASS second turn skips tool" : "FAIL second turn: " + JSON.stringify(calls));
  // genuine rate limit: 429 even without the tool
  ctx.fetch = async () => ({ ok: false, status: 429, json: async () => ({ error: { message: "You exceeded your current quota", details: [
    { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" }] },
    { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "0.2s" }] } }) });
  try { await ctx.callGeminiText(args); console.log("FAIL: should have thrown"); }
  catch (e) { console.log(/rate limit hit/.test(e.message) && /PerMinute/.test(e.message) ? "PASS genuine 429: " + e.message : "FAIL msg: " + e.message); }
}, 50);

// "cloud" provider (Pro proxy): resolution, request shapes, SSE text, error mapping.
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
function makeCtx(store, fetchImpl) {
  const ctx = {
    console, setTimeout, clearTimeout, URL, TextDecoder, Blob, Intl, Date,
    importScripts() {}, CF_NANO: {}, parseJsonLoose: JSON.parse, fetch: fetchImpl,
    URLSearchParams, btoa, atob, crypto: require("crypto").webcrypto,
    chrome: { runtime: { onConnect: { addListener() {} }, onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
      identity: { getRedirectURL: () => "https://x.chromiumapp.org/", launchWebAuthFlow: async () => "" },
      alarms: { create() {}, onAlarm: { addListener() {} } }, tabs: { create: async () => ({}) },
      storage: { local: {
        get: async (k) => { if (Array.isArray(k)) { const o = {}; for (const key of k) if (key in store) o[key] = store[key]; return o; }
                            if (typeof k === "string") return k in store ? { [k]: store[k] } : {};
                            const o = { ...k }; for (const key in k) if (key in store) o[key] = store[key]; return o; },
        set: async (o) => Object.assign(store, o), remove: async (k) => { delete store[k]; } } } }
  };
  ctx.self = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, "auth-core.js"), "utf8"), ctx, { filename: "auth-core.js" });
  vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), ctx, { filename: "background.js" });
  return ctx;
}
(async () => {
  const checks = {};
  const reqs = [];
  const okFetch = async (url, init) => {
    reqs.push({ url, auth: init.headers.Authorization || init.headers.authorization, body: JSON.parse(init.body) });
    if (url.endsWith("/generate-json")) return { ok: true, status: 200, json: async () => ({ result: { results: [] } }) };
    return { ok: true, status: 200, body: null, text: async () => 'data: {"text":"Fair "}\n\ndata: {"text":"price."}\n\ndata: {"done":true,"sources":[{"title":"x","url":"https://x.y"}],"model":"gemini-3.8-flash"}\n\n' };
  };
  const store = { cf_account: { tier: "pro", token: "tok", expiresAt: Date.now() + 1e7, updatedAt: 1 }, cf_apiBase: "http://127.0.0.1:9999", cf_provider: "gemini", cf_geminiKey: "g" };
  let c = makeCtx(store, okFetch);
  const cfg = await c.loadConfig();
  checks["pro+token resolves to cloud regardless of stored provider"] = cfg.provider === "cloud" && cfg.label === "Catch Finder Cloud" && cfg.cloudToken === "tok" && cfg.apiBase === "http://127.0.0.1:9999";
  const j = await c.generateJSON(cfg, { system: "s", userText: "x", schema: { type: "object" }, maxTokens: 100, kind: "rank" });
  checks["json path: parsed result"] = JSON.stringify(j) === '{"results":[]}';
  checks["json path: request shape"] = reqs[0].url === "http://127.0.0.1:9999/generate-json" && reqs[0].auth === "Bearer tok"
    && reqs[0].body.kind === "rank" && reqs[0].body.schema.type === "object" && Array.isArray(reqs[0].body.parts) && reqs[0].body.maxTokens === 100;
  const deltas = [];
  const t = await c.generateText(cfg, { system: "s", turns: [{ role: "user", text: "fair?" }], images: ["https://img/1.jpg"], kind: "chat", onDelta: (d) => deltas.push(d) });
  checks["text path: streamed + assembled"] = t.text === "Fair price." && deltas.join("") === "Fair price." && t.sources.length === 1 && t.model === "gemini-3.8-flash";
  checks["text path: request shape"] = reqs[1].url.endsWith("/generate-text") && reqs[1].body.stream === true && reqs[1].body.images[0] === "https://img/1.jpg" && reqs[1].body.turns[0].role === "user";
  const st = await c.providerStatus();
  checks["status ready with token"] = st.ready === true && st.provider === "cloud";

  const store401 = { cf_account: { tier: "pro", token: "old", expiresAt: Date.now() + 1e7, updatedAt: 1 } };
  c = makeCtx(store401, async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "expired" } }) }));
  const cfg401 = await c.loadConfig();
  let msg = "";
  try { await c.generateJSON(cfg401, { system: "s", userText: "x", schema: {}, maxTokens: 10, kind: "rank" }); } catch (e) { msg = e.message; }
  checks["401 → sign-in message and token cleared"] = /sign in/i.test(msg) && store401.cf_account.token === "";
  c = makeCtx({ cf_account: { tier: "pro", token: "t", expiresAt: Date.now() + 1e7 } }, async () => ({ ok: false, status: 402, json: async () => ({}) }));
  try { msg = ""; await c.generateJSON(await c.loadConfig(), { system: "s", userText: "x", schema: {}, maxTokens: 10, kind: "rank" }); } catch (e) { msg = e.message; }
  checks["402 → subscription inactive"] = /subscription/i.test(msg);
  c = makeCtx({ cf_account: { tier: "pro", token: "t", expiresAt: Date.now() + 1e7 } }, async () => ({ ok: false, status: 429, json: async () => ({}) }));
  try { msg = ""; await c.generateJSON(await c.loadConfig(), { system: "s", userText: "x", schema: {}, maxTokens: 10, kind: "rank" }); } catch (e) { msg = e.message; }
  checks["429 → fair-use message"] = /fair-use/i.test(msg);
  c = makeCtx({ cf_account: { tier: "pro" } }, okFetch); // pro without token
  const stNoTok = await c.providerStatus();
  checks["pro without token → not ready, stored provider used"] = (await c.loadConfig()).provider === "gemini" && stNoTok.provider === "gemini";

  let fail = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? "PASS " : "FAIL ") + k); if (!v) fail++; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message); process.exit(1); });

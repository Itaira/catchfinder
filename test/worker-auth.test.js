// background.js: PKCE sign-in, refresh (timing, single-flight, failure modes), sign-out, cloud paths.
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
function makeCtx(store, fetchImpl, identity) {
  const ctx = {
    console, setTimeout, clearTimeout, URL, URLSearchParams, TextEncoder, TextDecoder, Blob, Intl, Date, btoa, atob,
    crypto: require("crypto").webcrypto, importScripts() {}, CF_NANO: {}, parseJsonLoose: JSON.parse, fetch: fetchImpl,
    chrome: {
      runtime: { onConnect: { addListener() {} }, onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, id: "abcdefghijklmnopabcdefghijklmnop" },
      identity: { getRedirectURL: () => "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/", launchWebAuthFlow: identity },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      tabs: { create: () => Promise.resolve({}) },
      storage: { local: {
        get: async (k) => { if (Array.isArray(k)) { const o = {}; for (const key of k) if (key in store) o[key] = store[key]; return o; }
                            if (typeof k === "string") return k in store ? { [k]: store[k] } : {}; const o = { ...k }; for (const key in k) if (key in store) o[key] = store[key]; return o; },
        set: async (o) => Object.assign(store, o), remove: async (k) => { delete store[k]; } } }
    }
  };
  ctx.self = ctx; ctx.globalThis = ctx; vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, "auth-core.js"), "utf8"), ctx, { filename: "auth-core.js" });
  vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), ctx, { filename: "background.js" });
  return ctx;
}
(async () => {
  const checks = {}; const reqs = [];
  const fetchOk = async (url, init) => {
    reqs.push({ url, init: init || {} });
    if (url.includes("/auth/v1/token?grant_type=pkce")) return { ok: true, status: 200, json: async () => ({ access_token: "AT", refresh_token: "RT", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { email: "a@b.c", user_metadata: { full_name: "Ada", avatar_url: "https://img/a.png" } } }) };
    if (url.includes("/auth/v1/token?grant_type=refresh_token")) return { ok: true, status: 200, json: async () => ({ access_token: "AT2", refresh_token: "RT2", expires_at: Math.floor(Date.now() / 1000) + 3600 }) };
    if (url.endsWith("/functions/v1/account")) return { ok: true, status: 200, json: async () => ({ tier: "pro", subscription_status: "active" }) };
    if (url.endsWith("/auth/v1/logout")) return { ok: true, status: 204, json: async () => ({}) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  let store = {};
  let c = makeCtx(store, fetchOk, async ({ url }) => { const u = new URL(url); checks["launchWebAuthFlow gets a PKCE authorize url"] = u.pathname === "/auth/v1/authorize" && !!u.searchParams.get("code_challenge"); return u.searchParams.get("redirect_to") + "?code=CODE"; });
  const acc = await c.signIn();
  checks["pkce exchange sends code + verifier with apikey"] = reqs.some((r) => r.url.includes("grant_type=pkce") && r.init.headers.apikey && JSON.parse(r.init.body).auth_code === "CODE" && JSON.parse(r.init.body).code_verifier.length >= 43);
  checks["cf_account written with tokens + identity + tier"] = !!store.cf_account && store.cf_account.token === "AT" && store.cf_account.refreshToken === "RT" && store.cf_account.email === "a@b.c" && store.cf_account.name === "Ada" && store.cf_account.tier === "pro" && acc.tier === "pro";
  store.cf_account.expiresAt = Date.now() + 60 * 1000; reqs.length = 0;
  const t = await c.ensureFreshToken();
  checks["refreshes when <5 min left"] = t === "AT2" && store.cf_account.token === "AT2" && store.cf_account.refreshToken === "RT2";
  reqs.length = 0; await c.ensureFreshToken();
  checks["no refresh when fresh"] = !reqs.some((r) => r.url.includes("refresh_token"));
  store.cf_account.expiresAt = Date.now() + 1000; reqs.length = 0;
  await Promise.all([c.ensureFreshToken(), c.ensureFreshToken(), c.ensureFreshToken()]);
  checks["concurrent refresh shares one request"] = reqs.filter((r) => r.url.includes("refresh_token")).length === 1;
  const fetchBad = async (url, init) => url.includes("refresh_token") ? { ok: false, status: 401, json: async () => ({ error: "invalid_grant" }) } : fetchOk(url, init);
  store = { cf_account: { tier: "pro", token: "old", refreshToken: "bad", expiresAt: Date.now() - 1, email: "a@b.c" } };
  c = makeCtx(store, fetchBad, async () => "");
  let msg = ""; try { await c.ensureFreshToken(); } catch (e) { msg = e.message; }
  checks["rejected refresh clears tokens, keeps tier, says sign in"] = store.cf_account.token === "" && store.cf_account.refreshToken === "" && store.cf_account.tier === "pro" && /sign in again/i.test(msg);
  store = { cf_account: { tier: "pro", token: "keep", refreshToken: "r", expiresAt: Date.now() - 1 } };
  c = makeCtx(store, async (url) => { if (url.includes("refresh_token")) throw new TypeError("Failed to fetch"); return fetchOk(url, {}); }, async () => "");
  checks["network error keeps the token"] = (await c.ensureFreshToken()) === "keep" && store.cf_account.token === "keep";
  store = { cf_account: { tier: "pro", token: "AT", refreshToken: "RT", expiresAt: Date.now() + 1e6 } }; reqs.length = 0;
  c = makeCtx(store, fetchOk, async () => ""); await c.signOut();
  checks["signOut posts logout and clears cf_account"] = reqs.some((r) => r.url.endsWith("/auth/v1/logout")) && !store.cf_account;
  store = { cf_account: { tier: "pro", token: "AT", refreshToken: "RT", expiresAt: Date.now() + 1e6 } }; reqs.length = 0;
  c = makeCtx(store, async (url, init) => { reqs.push({ url, init: init || {} }); return { ok: true, status: 200, json: async () => ({ result: {} }) }; }, async () => "");
  await c.generateJSON(await c.loadConfig(), { system: "s", userText: "x", schema: {}, maxTokens: 10, kind: "rank" });
  checks["cloud json path = <SUPABASE_URL>/functions/v1/generate-json with apikey"] = /^https:\/\/[^/]+\.supabase\.co\/functions\/v1\/generate-json$/.test(reqs[0].url) && typeof reqs[0].init.headers.apikey === "string" && reqs[0].init.headers.apikey.length > 0;
  c = makeCtx({}, fetchOk, async () => undefined);
  checks["cancelled sign-in resolves null"] = (await c.signIn()) === null;
  // ---- review fix pass ----
  // #3: a transient refresh failure (503 / 429) must not wipe the session
  for (const code of [503, 429]) {
    store = { cf_account: { tier: "pro", token: "keep", refreshToken: "r", expiresAt: Date.now() - 1 } };
    c = makeCtx(store, async (url, init) => url.includes("refresh_token") ? { ok: false, status: code, json: async () => ({}) } : fetchOk(url, init), async () => "");
    checks[`refresh ${code} keeps the token`] = (await c.ensureFreshToken()) === "keep" && store.cf_account.token === "keep" && store.cf_account.refreshToken === "r";
  }
  // #8: Chrome's "did not approve" rejection is a cancel, not an error
  c = makeCtx({}, fetchOk, async () => { throw new Error("The user did not approve access."); });
  checks["popup closed ('did not approve') → null, no error"] = (await c.signIn()) === null;
  // #2: in-stream error chunk from the proxy surfaces as the provider's message
  store = { cf_account: { tier: "pro", token: "AT", refreshToken: "RT", expiresAt: Date.now() + 1e6 } };
  c = makeCtx(store, async (url) => url.endsWith("/generate-text")
    ? { ok: true, status: 200, body: null, text: async () => 'data: {"text":"Fair "}\n\ndata: {"error":{"message":"Gemini blocked the request (SAFETY)."}}\n\n' }
    : fetchOk(url, {}), async () => "");
  msg = "";
  try { await c.generateText(await c.loadConfig(), { system: "s", turns: [{ role: "user", text: "q" }], images: [], kind: "chat", onDelta: () => {} }); } catch (e) { msg = e.message; }
  checks["in-stream error chunk → thrown with Google's message"] = /SAFETY/.test(msg);
  let fail = 0; for (const [k, ok] of Object.entries(checks)) { console.log((ok ? "PASS " : "FAIL ") + k); if (!ok) fail++; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message); process.exit(1); });

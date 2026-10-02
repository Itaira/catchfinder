// Catch Finder — background service worker.
// Handles all model calls for every provider (Claude, Gemini, Chrome built-in
// Gemini Nano). Runs here (not the content script) because Facebook's page CSP
// would block fetches to the API hosts from the page. Config (provider, keys,
// model ids) is read from chrome.storage.local directly — content.js only
// sends the command + data.

importScripts("nano-core.js", "auth-core.js");

const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
// Verified against ai.google.dev/api/generate-content (Sep 2026): generateContent
// is "legacy but fully supported"; key goes in the x-goog-api-key header.
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
// Catch Finder Cloud (Pro): the same payloads go to our Supabase Edge
// Functions, which hold the provider keys. These two values are public by
// design (the anon key only identifies the project). `cf_apiBase` in storage
// overrides the functions base for local dev.
const SUPABASE_URL = "https://zxegjyulrbgxnnremnvl.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inp4ZWdqeXVscmJneG5ucmVtbnZsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTA5NDgxMDEsImV4cCI6MjEwNjUyNDEwMX0.bI35sA69svDfVA_MV1uP2xPIuuvUg9Rumm1Rj3QCcGU";
const AUTH_HEADERS = { "content-type": "application/json", apikey: SUPABASE_ANON_KEY };
const ACCOUNT_ALARM = "cf-account-sync";

// Larger batches amortize the (repeated) system prompt across fewer requests.
const RANK_BATCH_SIZE = 30;
// Gemini Nano has a small context window (and gets slow on long output).
const NANO_RANK_BATCH_SIZE = 10;
const MAX_INSPECT_PHOTOS = 6;
const NANO_MAX_INSPECT_PHOTOS = 4;
// Chat: requests are stateless, so every turn re-attaches a few listing
// photos to the earliest user message. Fewer for Nano's small context window.
const MAX_CHAT_PHOTOS = 4;
const NANO_MAX_CHAT_PHOTOS = 2;
const CHAT_MAX_TOKENS = 1200;
// Scraped item-page description is capped so a wall of text can't dominate
// the prompt (or Nano's context window).
const MAX_DESCRIPTION_CHARS = 3000;

// ---- Usage ledger (chrome.storage.local.cf_usage) ---------------------------
// Gemini exposes no "quota remaining" API, so the extension counts its own
// calls. Buckets are keyed by the calendar day in America/Los_Angeles because
// Google's free-tier daily quota resets at midnight Pacific; the panel's Usage
// tab reads this. Shape:
//   cf_usage[day][provider][model] = { requests, in, out, thinking, errors429,
//                                      kinds: { rank, inspect, chat } }
// Writes are serialized through a promise chain so overlapping calls (a chat
// turn during a scan) never lose an increment. Last USAGE_DAYS days are kept.

const USAGE_DAYS = 7;
let usageWriteChain = Promise.resolve();

function usageDayKey(d = new Date()) {
  // en-CA gives ISO-like YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

// `usage` = { in, out, thinking } token counts (any may be missing);
// `status` = HTTP status (429 increments errors429 instead of requests).
function recordUsage({ provider, model, kind, usage, status }) {
  usageWriteChain = usageWriteChain.then(async () => {
    const { cf_usage = {} } = await chrome.storage.local.get("cf_usage");
    const day = usageDayKey();
    const byProv = (cf_usage[day] = cf_usage[day] || {});
    const byModel = (byProv[provider] = byProv[provider] || {});
    const row = (byModel[model] = byModel[model] || { requests: 0, in: 0, out: 0, thinking: 0, errors429: 0, kinds: {} });
    if (status === 429) row.errors429++;
    else {
      row.requests++;
      row.kinds[kind || "other"] = (row.kinds[kind || "other"] || 0) + 1;
      row.in += Number(usage?.in) || 0;
      row.out += Number(usage?.out) || 0;
      row.thinking += Number(usage?.thinking) || 0;
    }
    for (const k of Object.keys(cf_usage).sort().slice(0, -USAGE_DAYS)) delete cf_usage[k];
    await chrome.storage.local.set({ cf_usage });
  }).catch(() => { /* never let bookkeeping break a request */ });
  return usageWriteChain;
}

// Last few provider errors (what the usage tab's "Recent errors" shows).
// Gives the user — and bug reports — the real status/model/request shape
// instead of just our friendly message.
const ERRORS_MAX = 12;
function recordError(entry) {
  usageWriteChain = usageWriteChain.then(async () => {
    const { cf_errors = [] } = await chrome.storage.local.get("cf_errors");
    cf_errors.unshift({ ts: Date.now(), ...entry });
    await chrome.storage.local.set({ cf_errors: cf_errors.slice(0, ERRORS_MAX) });
  }).catch(() => {});
}

function geminiUsage(data) {
  const u = data?.usageMetadata;
  return u ? { in: u.promptTokenCount, out: u.candidatesTokenCount, thinking: u.thoughtsTokenCount } : null;
}

// ---- Config (chrome.storage.local) ----------------------------------------

const PROVIDER_LABELS = {
  claude: "Claude",
  gemini: "Gemini",
  nano: "Chrome built-in AI",
  cloud: "Catch Finder Cloud"
};

const DEFAULTS = {
  cf_provider: "",            // resolved by resolveProvider()
  cf_apiKey: "",              // Anthropic key (name kept for back-compat)
  cf_rankModel: "claude-haiku-4-5",
  cf_inspectModel: "claude-sonnet-4-6",
  cf_geminiKey: "",
  // Current free-tier ids (verified on ai.google.dev/gemini-api/docs/models +
  // /pricing, Sep 2026). Gemini 2.5 ids still work for existing projects but
  // are "restricted" for new ones, so the defaults are 3.x.
  cf_geminiRankModel: "gemini-3.5-flash-lite",
  cf_geminiInspectModel: "gemini-3.8-flash",
  cf_intent: "",
  cf_account: null,
  cf_apiBase: ""
};

// Migration rule: existing users (with an Anthropic key) stay on Claude;
// everyone else starts on Gemini (free key).
function resolveProvider(stored) {
  // Pro with a session token always talks to our proxy; the user's own keys
  // are ignored while Pro (Settings shows the picker dimmed).
  const acc = stored.cf_account;
  if (acc && acc.tier === "pro" && typeof acc.token === "string" && acc.token) return "cloud";
  const p = stored.cf_provider;
  if (p === "claude" || p === "gemini" || p === "nano") return p;
  return stored.cf_apiKey ? "claude" : "gemini";
}

async function loadConfig() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  const provider = resolveProvider(stored);
  return {
    provider,
    label: PROVIDER_LABELS[provider],
    apiKey: (stored.cf_apiKey || "").trim(),
    rankModel: stored.cf_rankModel || DEFAULTS.cf_rankModel,
    inspectModel: stored.cf_inspectModel || DEFAULTS.cf_inspectModel,
    geminiKey: (stored.cf_geminiKey || "").trim(),
    geminiRankModel: stored.cf_geminiRankModel || DEFAULTS.cf_geminiRankModel,
    geminiInspectModel: stored.cf_geminiInspectModel || DEFAULTS.cf_geminiInspectModel,
    cloudToken: (stored.cf_account && stored.cf_account.token) || "",
    apiBase: (stored.cf_apiBase || "").trim().replace(/\/+$/, "") || `${SUPABASE_URL}/functions/v1`
  };
}

// ---- JSON schemas for structured outputs -----------------------------------

// Compact keys to cut output tokens: i=index, s=score, v=verdict,
// c=condition, r=reason, k=is_catch. Mapped back to full names client-side.
const RANK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["results"],
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["i", "s", "v", "c", "r", "k", "n"],
        properties: {
          i: { type: "integer", description: "Listing index, echoed from the input." },
          s: { type: "integer", description: "Deal quality 0-100." },
          v: { type: "string", description: "Short label, e.g. 'Strong catch', 'Fair', 'Overpriced'." },
          c: { type: "string", description: "Best-guess condition, e.g. 'Like new', 'Used - good', 'Unknown'." },
          r: { type: "string", description: "Reason for the score — max ~10 words, no full sentence needed." },
          k: { type: "boolean", description: "True only for standout deals (score >= 75)." },
          n: { type: "string", description: "Approx retail price if bought new, SAME currency symbol as the listing (e.g. '₪4200'). '?' if unknown or not a standard retail item." }
        }
      }
    }
  }
};

const INSPECT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["is_catch", "confidence", "condition_grade", "flaws", "summary", "recommendation"],
  properties: {
    is_catch: { type: "boolean" },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    condition_grade: { type: "string", description: "e.g. 'Excellent', 'Good', 'Fair', 'Poor'." },
    flaws: { type: "array", items: { type: "string" }, description: "Concrete visible flaws; empty if none seen." },
    summary: { type: "string", description: "One-line assessment of the photo(s)." },
    recommendation: { type: "string", description: "e.g. 'Worth pursuing', 'Ask for more photos', 'Pass'." }
  }
};

// ---- Provider-agnostic generation -----------------------------------------
// `parts` is a provider-neutral list: { type: "text", text } and
// { type: "image", url }. `userText` is shorthand for a single text part.
// Each provider arranges/encodes the parts the way its API wants.

// `signal` (AbortSignal, optional) cancels the in-flight HTTP request for the
// remote providers; Nano ignores it and finishes its current prompt.
async function generateJSON(cfg, { system, userText, parts, schema, maxTokens, kind, signal }) {
  const list = parts || [{ type: "text", text: userText }];
  const model = kind === "inspect" ? "inspectModel" : "rankModel";

  if (cfg.provider === "claude") {
    return callClaude({
      apiKey: cfg.apiKey,
      model: cfg[model],
      system,
      messages: [{ role: "user", content: claudeContent(list) }],
      max_tokens: maxTokens,
      schema,
      signal,
      kind
    });
  }
  if (cfg.provider === "gemini") {
    const { out } = await runGeminiLadder(geminiLadder(cfg, kind), (model) => callGemini({
      apiKey: cfg.geminiKey,
      model,
      system,
      parts: list,
      // Gemini 3.x are thinking models and thought tokens count toward
      // maxOutputTokens, so give it headroom over the Claude budget.
      maxTokens: maxTokens * 2,
      schema,
      kind,
      signal
    }));
    return out;
  }
  if (cfg.provider === "nano") {
    return callNano({ system, parts: list, schema, kind });
  }
  if (cfg.provider === "cloud") {
    return callCloudJSON({ token: cfg.cloudToken, base: cfg.apiBase, kind, system, parts: list, schema, maxTokens, signal });
  }
  throw new Error(`Unknown provider "${cfg.provider}".`);
}

// ---- Provider-agnostic free text (chat) -------------------------------------
// Multi-turn, unstructured counterpart of generateJSON(). `turns` is a neutral
// [{ role: "user" | "assistant", text }] list (oldest first, last = user);
// `images` are URLs attached to the EARLIEST user turn (requests are
// stateless, so they ride along on every call). Uses the provider's sharper
// "inspect" model. `onDelta(text)` receives streamed chunks when the provider
// supports it (Gemini only for now). → { text, sources: [{ title, url }] }.

async function generateText(cfg, { system, turns, images, kind, onDelta }) {
  const list = normalizeTurns(turns);
  const photos = (images || []).filter(Boolean);

  if (cfg.provider === "claude") {
    const text = await callClaudeText({
      apiKey: cfg.apiKey,
      model: cfg.inspectModel,
      system,
      messages: claudeMessages(list, photos),
      max_tokens: CHAT_MAX_TOKENS
    });
    return { text, sources: [] };
  }
  if (cfg.provider === "gemini") {
    const contents = await geminiContents(list, photos);
    const { out, model, fallback } = await runGeminiLadder(geminiLadder(cfg, kind), (m) => callGeminiText({
      apiKey: cfg.geminiKey,
      model: m,
      system,
      contents,
      // Thought tokens count toward maxOutputTokens (see generateJSON).
      maxTokens: CHAT_MAX_TOKENS * 2,
      grounding: kind === "chat",
      onDelta
    }));
    return { ...out, model, fallback };
  }
  if (cfg.provider === "nano") {
    const text = await callNanoText({ system, turns: list, images: photos.slice(0, NANO_MAX_CHAT_PHOTOS) });
    return { text, sources: [] };
  }
  if (cfg.provider === "cloud") {
    const out = await callCloudText({ token: cfg.cloudToken, base: cfg.apiBase, kind, system, turns: list, images: photos, maxTokens: CHAT_MAX_TOKENS, onDelta });
    return { text: out.text, sources: out.sources, model: out.model, fallback: false };
  }
  throw new Error(`Unknown provider "${cfg.provider}".`);
}

// Sanitizes a chat history for the APIs: only user/assistant roles with text,
// no leading assistant turn (Claude requires the first message to be a user
// one), consecutive same-role turns merged (roles must alternate), last turn
// must be the user's question.
function normalizeTurns(turns) {
  const out = [];
  for (const t of turns || []) {
    if (!t || (t.role !== "user" && t.role !== "assistant")) continue;
    const text = String(t.text || "").trim().slice(0, 4000);
    if (!text) continue;
    if (!out.length && t.role === "assistant") continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === t.role) prev.text += "\n\n" + text;
    else out.push({ role: t.role, text });
  }
  if (!out.length || out[out.length - 1].role !== "user") {
    throw new Error("No question to answer — type a message first.");
  }
  return out;
}

// ---- Claude (Anthropic Messages API) ---------------------------------------

// Images first, then the text — same order as before the refactor.
function claudeContent(parts) {
  const images = parts.filter((p) => p.type === "image")
    .map((p) => ({ type: "image", source: { type: "url", url: p.url } }));
  const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n\n");
  if (!images.length) return text;
  return [...images, { type: "text", text }];
}

// Chat turns → Messages API `messages`. The photo URLs go on the earliest
// user turn (images first, then text — same order as claudeContent).
function claudeMessages(turns, images) {
  let attached = false;
  return turns.map((t) => {
    const role = t.role; // "user" | "assistant" — same vocabulary as the API
    if (role === "user" && !attached && images.length) {
      attached = true;
      const parts = images.map((url) => ({ type: "image", url }));
      parts.push({ type: "text", text: t.text });
      return { role, content: claudeContent(parts) };
    }
    return { role, content: t.text };
  });
}

// Shared POST + error mapping for the JSON and free-text paths.
async function claudeRequest(apiKey, body, signal, kind) {
  if (!apiKey) throw new Error("No Claude API key set. Open Settings to add one.");

  const res = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      "anthropic-dangerous-direct-browser-access": "true"
    },
    body: JSON.stringify(body),
    signal
  });

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const err = await res.json();
      detail = err?.error?.message || detail;
    } catch (_) { /* ignore */ }
    if (res.status === 401) detail = "Claude API key is invalid. Check it in Settings.";
    else if (res.status === 429) {
      recordUsage({ provider: "claude", model: body.model, kind, status: 429 });
      detail = "Claude rate limit hit — wait a minute and try again.";
    }
    throw new Error(detail);
  }

  const data = await res.json();
  recordUsage({ provider: "claude", model: body.model, kind, usage: { in: data.usage?.input_tokens, out: data.usage?.output_tokens } });
  if (data.stop_reason === "refusal") {
    throw new Error("Claude declined this request.");
  }
  return data;
}

function claudeText(data) {
  return (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
}

async function callClaude({ apiKey, model, system, messages, max_tokens, schema, signal, kind }) {
  const data = await claudeRequest(apiKey, {
    model,
    max_tokens,
    system,
    messages,
    output_config: { format: { type: "json_schema", schema } }
  }, signal, kind);
  const textBlock = (data.content || []).find((b) => b.type === "text");
  if (!textBlock) throw new Error("No text in Claude response.");
  return JSON.parse(textBlock.text);
}

// Free-text multi-turn call: no structured output, no web tool (keeps cost
// predictable). A max_tokens cut-off still returns the partial reply.
async function callClaudeText({ apiKey, model, system, messages, max_tokens }) {
  const data = await claudeRequest(apiKey, { model, max_tokens, system, messages }, undefined, "chat");
  const text = claudeText(data).trim();
  if (!text) throw new Error("No text in Claude response.");
  return text;
}

// ---- Gemini (generateContent REST) -----------------------------------------
// Structured output: generationConfig.responseMimeType = "application/json" +
// responseJsonSchema (our JSON Schema as-is). If a model/API version rejects
// that field we fall back to the older responseSchema (OpenAPI subset).
// Images: Gemini won't fetch arbitrary URLs, so the worker fetches the fbcdn
// photo and sends it as base64 inlineData.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Chunked so huge photos don't blow the call stack via spread/apply.
function bytesToBase64(bytes) {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

async function fetchImageInline(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Photo fetch failed (HTTP ${res.status}).`);
  const ct = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const mimeType = ct.startsWith("image/") ? ct : "image/jpeg";
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { inlineData: { mimeType, data: bytesToBase64(bytes) } };
}

// Text first, then images (Google recommends the prompt before the image).
async function geminiParts(parts) {
  const out = parts.filter((p) => p.type === "text").map((p) => ({ text: p.text }));
  let failed = 0;
  for (const p of parts) {
    if (p.type !== "image") continue;
    try { out.push(await fetchImageInline(p.url)); } catch (_) { failed++; }
  }
  if (failed && out.length === parts.filter((p) => p.type === "text").length) {
    throw new Error("Couldn't download the listing photos to send to Gemini.");
  }
  return out;
}

// OpenAPI-subset conversion for the legacy responseSchema field: it rejects
// additionalProperties / $schema and other JSON-Schema-only keywords.
function toOpenApiSchema(schema) {
  if (Array.isArray(schema)) return schema.map(toOpenApiSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "additionalProperties" || k === "$schema" || k === "$id" || k === "default") continue;
    out[k] = (k === "properties")
      ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toOpenApiSchema(pv)]))
      : toOpenApiSchema(v);
  }
  return out;
}

// 5xx from Gemini ("The model is overloaded", UNAVAILABLE) is a capacity
// problem on Google's side that hits the flagship Flash models at every
// tier; Google's guidance is exponential backoff. Base delay (doubles each
// try; `var` so tests can shorten it).
var GEMINI_5XX_BACKOFF_MS = 1500;
const GEMINI_5XX_RETRIES = 2; // → 3 attempts per model

function geminiError(status, err, extra) {
  return Object.assign(new Error(geminiErrorMessage(status, err)), { status, detail: err?.message || "", ...(extra || {}) });
}
// Errors worth trying a different model for: overloaded / unavailable / quota.
function isGeminiCapacityError(e) {
  return !!e && (e.status === 503 || e.status === 500 || e.status === 504 || e.status === 429);
}

// Model ladder: the sharper inspect model first (chat / deep inspect), then
// the rank model (Flash-Lite — far more free quota and rarely overloaded).
// `run(model)` is tried per rung; a capacity error moves to the next rung,
// anything else is rethrown as-is. → { out, model, fallback }
function geminiLadder(cfg, kind) {
  const primary = kind === "rank" ? cfg.geminiRankModel : cfg.geminiInspectModel;
  return Array.from(new Set([primary, cfg.geminiRankModel].filter(Boolean)));
}
async function runGeminiLadder(models, run) {
  for (let i = 0; i < models.length; i++) {
    try {
      return { out: await run(models[i]), model: models[i], fallback: i > 0 };
    } catch (e) {
      if (i === models.length - 1 || !isGeminiCapacityError(e)) throw e;
      console.warn(`[catchfinder] ${models[i]} unavailable (${e.status}); trying ${models[i + 1]}`);
    }
  }
}

// Set once a request with the google_search tool is rejected (free tier);
// chat then runs ungrounded (no citations) until the worker restarts.
let geminiGroundingUnavailable = false;

function geminiRetryDelayMs(err) {
  const details = err?.details || [];
  for (const d of details) {
    const m = /^(\d+(?:\.\d+)?)s$/.exec(d?.retryDelay || "");
    if (m) return Math.round(parseFloat(m[1]) * 1000);
  }
  return null;
}

function geminiErrorMessage(status, err) {
  const msg = err?.message || `HTTP ${status}`;
  if (status === 400 && /api key/i.test(msg)) return "Gemini API key is invalid. Check it in Settings.";
  if (status === 401 || status === 403) return "Gemini API key was rejected (" + status + "). Check it in Settings, and that the Generative Language API is enabled.";
  if (status === 404) return `Gemini model not found — pick another model in Settings. (${msg})`;
  if (status === 429) {
    const quota = (err?.details || []).flatMap((d) => d?.violations || []).map((v) => v?.quotaId).find(Boolean);
    return "Gemini rate limit hit — wait a minute and try again." + (quota ? ` (${quota})` : "");
  }
  if (status === 503) return "Gemini is overloaded right now — try again in a moment.";
  return `Gemini: ${msg}`;
}

async function callGemini({ apiKey, model, system, parts, maxTokens, schema, kind, signal }) {
  if (!apiKey) throw new Error("No Gemini API key set. Open Settings to add one.");
  const url = GEMINI_API_BASE + encodeURIComponent(model) + ":generateContent";
  const contentParts = await geminiParts(parts);

  const makeBody = (compat) => {
    const generationConfig = {
      maxOutputTokens: maxTokens,
      responseMimeType: "application/json"
    };
    if (compat) generationConfig.responseSchema = toOpenApiSchema(schema);
    else generationConfig.responseJsonSchema = schema;
    // Keep thinking cheap on the bulk ranking pass (3.x models think by default).
    if (!compat && kind === "rank" && /^gemini-3/.test(model)) {
      generationConfig.thinkingConfig = { thinkingLevel: "low" };
    }
    return {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: contentParts }],
      generationConfig
    };
  };

  let compat = false;
  let retried429 = false;
  let tries5xx = 0;
  for (;;) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(makeBody(compat)),
      signal
    });
    if (res.status >= 500 && tries5xx < GEMINI_5XX_RETRIES) {
      tries5xx++;
      await sleep(GEMINI_5XX_BACKOFF_MS * 2 ** (tries5xx - 1));
      continue;
    }

    if (!res.ok) {
      let err = null;
      try { err = (await res.json())?.error || null; } catch (_) { /* ignore */ }
      const msg = err?.message || "";

      // Unknown/invalid field → retry once with the older schema field & no thinking config.
      if (res.status === 400 && !compat && /responseJsonSchema|thinking|Unknown name|Invalid JSON payload/i.test(msg)) {
        compat = true;
        continue;
      }
      // Free-tier rate limit → one retry honoring RetryInfo (capped), else bail.
      if (res.status === 429) recordUsage({ provider: "gemini", model, kind, status: 429 });
      if (res.status === 429 && !retried429) {
        retried429 = true;
        const delay = geminiRetryDelayMs(err);
        const wait = delay == null ? 3000 : delay;
        if (wait <= 20000) { await sleep(wait); continue; }
      }
      recordError({ provider: "gemini", model, kind, status: res.status, endpoint: "generateContent", detail: (err?.message || "").slice(0, 300) });
      throw geminiError(res.status, err);
    }

    const data = await res.json();
    recordUsage({ provider: "gemini", model, kind, usage: geminiUsage(data) });
    const block = data?.promptFeedback?.blockReason;
    if (block) throw new Error(`Gemini blocked the request (${block}).`);
    const cand = (data.candidates || [])[0];
    if (!cand) throw new Error("Gemini returned no answer (empty candidates).");
    const text = (cand.content?.parts || []).filter((p) => typeof p.text === "string" && !p.thought)
      .map((p) => p.text).join("");
    if (!text) {
      const why = cand.finishReason && cand.finishReason !== "STOP" ? ` (${cand.finishReason})` : "";
      throw new Error("Gemini returned no text" + why + ".");
    }
    if (cand.finishReason === "MAX_TOKENS") {
      throw new Error("Gemini response was cut off (token limit) — try a smaller search.");
    }
    return parseJsonLoose(text);
  }
}

// ---- Gemini free text: multi-turn, Google Search grounding, streaming -------
// Verified on ai.google.dev/gemini-api/docs/generate-content/google-search
// (Sep 2026): request `tools: [{ google_search: {} }]` (older models only
// take `google_search_retrieval`); response `candidates[0].groundingMetadata`
// = { webSearchQueries[], searchEntryPoint, groundingChunks[{web:{uri,title}}],
// groundingSupports[{segment, groundingChunkIndices}] }. Streaming is
// `{model}:streamGenerateContent?alt=sse`, each `data:` line a full
// GenerateContentResponse chunk.

// Chat turns → `contents` with user/model roles; photos (inline base64) ride
// on the earliest user turn, text part first. Photo download failures are
// tolerated here — a chat should still work text-only.
async function geminiContents(turns, images) {
  let attached = false;
  const out = [];
  for (const t of turns) {
    const role = t.role === "assistant" ? "model" : "user";
    let parts = [{ text: t.text }];
    if (role === "user" && !attached && images.length) {
      attached = true;
      try {
        parts = await geminiParts([{ type: "text", text: t.text }, ...images.map((url) => ({ type: "image", url }))]);
      } catch (_) { /* text-only */ }
    }
    out.push({ role, parts });
  }
  return out;
}

// groundingMetadata → [{ title, url }] (deduped by url, capped).
function geminiSources(meta) {
  const out = [];
  const seen = new Set();
  for (const c of (meta && meta.groundingChunks) || []) {
    const web = c && c.web;
    if (!web || typeof web.uri !== "string" || !/^https?:\/\//i.test(web.uri)) continue;
    if (seen.has(web.uri)) continue;
    seen.add(web.uri);
    out.push({ title: String(web.title || web.domain || web.uri), url: web.uri });
    if (out.length >= 6) break;
  }
  return out;
}

// Merges one GenerateContentResponse (a full reply or a stream chunk) into
// `acc`: text is appended (thought parts skipped), grounding chunks unioned.
function geminiAccumulate(acc, data, onDelta) {
  if (data?.error) throw geminiError(data.error.code || 500, data.error, { inStream: true });
  const block = data?.promptFeedback?.blockReason;
  if (block) throw new Error(`Gemini blocked the request (${block}).`);
  // usageMetadata arrives on the last stream chunk (cumulative) — keep the latest.
  if (data?.usageMetadata) acc.usage = geminiUsage(data);
  const cand = (data?.candidates || [])[0];
  if (!cand) return;
  acc.sawCandidate = true;
  const piece = (cand.content?.parts || []).filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text).join("");
  if (piece) {
    acc.text += piece;
    if (onDelta) { try { onDelta(piece); } catch (_) { /* UI gone */ } }
  }
  if (cand.finishReason) acc.finishReason = cand.finishReason;
  const gm = cand.groundingMetadata;
  if (gm && Array.isArray(gm.groundingChunks) && gm.groundingChunks.length) {
    acc.grounding.groundingChunks.push(...gm.groundingChunks);
  }
}

// Reads a `alt=sse` stream ("data: {json}" lines). Falls back to reading the
// whole body at once if the response has no readable stream, and to parsing
// the body as plain JSON (object, or the array form of streamGenerateContent
// without alt=sse) if no `data:` lines were seen at all.
async function readGeminiSse(res, acc, onDelta) {
  let sawData = false;
  let raw = "";
  const handleLine = (line) => {
    const s = line.trim();
    if (!s.startsWith("data:")) return;
    const json = s.slice(5).trim();
    if (!json || json === "[DONE]") return;
    let data;
    try { data = JSON.parse(json); } catch (_) { return; } // partial/garbled line
    sawData = true;
    geminiAccumulate(acc, data, onDelta);
  };

  if (!res.body || typeof res.body.getReader !== "function") {
    raw = await res.text();
    raw.split(/\r?\n/).forEach(handleLine);
  } else {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      const chunk = decoder.decode(value || new Uint8Array(), { stream: !done });
      raw += chunk;
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = done ? "" : lines.pop(); // keep a trailing partial line
      lines.forEach(handleLine);
      if (done) break;
    }
    if (buf) handleLine(buf);
  }

  if (!sawData && raw.trim()) {
    let data;
    try { data = JSON.parse(raw); } catch (_) { return; }
    for (const d of Array.isArray(data) ? data : [data]) geminiAccumulate(acc, d, onDelta);
  }
}

async function callGeminiText({ apiKey, model, system, contents, maxTokens, grounding, onDelta }) {
  if (!apiKey) throw new Error("No Gemini API key set. Open Settings to add one.");
  let stream = typeof onDelta === "function";
  let triedPlain = false; // one non-streaming retry if the stream itself errors
  const urlFor = () => GEMINI_API_BASE + encodeURIComponent(model) +
    (stream ? ":streamGenerateContent?alt=sse" : ":generateContent");

  // Grounding with Google Search is NOT available on the Gemini free tier
  // (ai.google.dev/gemini-api/docs/pricing: "Not available"; the grounding
  // quota is 0), and the 429 it returns is the generic "You exceeded your
  // current quota" — it never mentions the tool. So any 429 while the tool is
  // attached means "retry without it", and we remember that for the rest of
  // this worker's life so later turns don't waste a request on it.
  let useTool = !!grounding && !geminiGroundingUnavailable;
  // Keep thinking modest on 3.x: chat answers are short and grounded.
  let useThinking = /^gemini-3/.test(model);
  let retried429 = false;
  let tries5xx = 0;

  const makeBody = () => {
    const generationConfig = { maxOutputTokens: maxTokens };
    if (useThinking) generationConfig.thinkingConfig = { thinkingLevel: "low" };
    const body = { systemInstruction: { parts: [{ text: system }] }, contents, generationConfig };
    if (useTool) body.tools = [{ google_search: {} }];
    return body;
  };

  for (;;) {
    const res = await fetch(urlFor(), {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(makeBody())
    });
    if (res.status >= 500 && tries5xx < GEMINI_5XX_RETRIES) {
      tries5xx++;
      await sleep(GEMINI_5XX_BACKOFF_MS * 2 ** (tries5xx - 1));
      continue;
    }

    if (!res.ok) {
      let err = null;
      // Non-2xx bodies are JSON objects (or a one-element array on the
      // streaming endpoint without alt=sse).
      try { const j = await res.json(); err = (Array.isArray(j) ? j[0] : j)?.error || null; } catch (_) { /* ignore */ }
      const msg = err?.message || "";
      const aboutTool = /google_search|grounding|search|tool/i.test(msg);

      // The search tool is the most likely culprit for a 400 (unsupported
      // model / API tier), a 429 (no grounding quota on the free tier — the
      // message is generic, see above) or a 403 about the tool → retry
      // without it before anything else.
      if (res.status === 429) recordUsage({ provider: "gemini", model, kind: "chat", status: 429 });
      if (useTool && (res.status === 400 || res.status === 429 || (res.status === 403 && aboutTool))) {
        useTool = false;
        geminiGroundingUnavailable = true;
        continue;
      }
      if (useThinking && res.status === 400 && /thinking|Unknown name|Invalid JSON payload/i.test(msg)) {
        useThinking = false;
        continue;
      }
      if (res.status === 429 && !retried429) {
        retried429 = true;
        const delay = geminiRetryDelayMs(err);
        const wait = delay == null ? 3000 : delay;
        if (wait <= 20000) { await sleep(wait); continue; }
      }
      recordError({ provider: "gemini", model, kind: "chat", status: res.status, endpoint: stream ? "streamGenerateContent" : "generateContent",
        tool: useTool, thinking: useThinking, images: contents.reduce((n, c) => n + (c.parts || []).filter((p) => p.inlineData).length, 0),
        detail: (err?.message || "").slice(0, 300) });
      throw geminiError(res.status, err);
    }

    const acc = { text: "", finishReason: "", sawCandidate: false, grounding: { groundingChunks: [] }, usage: null };
    try {
      if (stream) await readGeminiSse(res, acc, onDelta);
      else geminiAccumulate(acc, await res.json(), null);
    } catch (e) {
      if (e && e.inStream) {
        recordError({ provider: "gemini", model, kind: "chat", status: e.status, endpoint: "streamGenerateContent (in-stream)",
          tool: useTool, thinking: useThinking, detail: (e.detail || "").slice(0, 300) });
        // The SSE endpoint sometimes answers 200 and then an error chunk; if
        // nothing streamed yet, try the plain endpoint once before failing.
        if (stream && !acc.text && !triedPlain && e.status >= 500) { triedPlain = true; stream = false; continue; }
      }
      throw e;
    }
    recordUsage({ provider: "gemini", model, kind: "chat", usage: acc.usage });

    if (!acc.sawCandidate) throw new Error("Gemini returned no answer (empty candidates).");
    const text = acc.text.trim();
    if (!text) {
      const why = acc.finishReason && acc.finishReason !== "STOP" ? ` (${acc.finishReason})` : "";
      throw new Error("Gemini returned no text" + why + ".");
    }
    // A MAX_TOKENS cut-off still yields a usable (partial) chat reply.
    return { text, sources: geminiSources(acc.grounding) };
  }
}

// ---- Chrome built-in AI (Gemini Nano, Prompt API) ---------------------------
// developer.chrome.com/docs/ai/prompt-api: "The Prompt API isn't available in
// Web Workers" — that includes this service worker, so the session lives in an
// offscreen document (offscreen.html + nano-core.js). If a future Chrome does
// expose `LanguageModel` to extension workers we use it here directly.

const OFFSCREEN_URL = "offscreen.html";
let offscreenCreating = null;

async function ensureOffscreen() {
  const url = chrome.runtime.getURL(OFFSCREEN_URL);
  const ctxs = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [url]
  });
  if (ctxs.length) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      // The Prompt API needs a document context; we also build Blobs from
      // downloaded photos there for image prompts.
      reasons: ["BLOBS"],
      justification: "Run Chrome's built-in on-device language model (Prompt API), which is not available in service workers."
    }).finally(() => { offscreenCreating = null; });
  }
  await offscreenCreating;
}

// Sends one request to the offscreen document (retrying briefly if it is
// still booting) and unwraps its { ok, result | error } envelope.
async function offscreenCall(cmd, payload) {
  await ensureOffscreen();
  let last;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const reply = await chrome.runtime.sendMessage({ target: "cf-offscreen", cmd, payload });
      if (!reply) throw new Error("No reply from the built-in AI helper page.");
      if (reply.ok) return reply.result;
      throw new Error(reply.error || "Built-in AI request failed.");
    } catch (e) {
      last = e;
      if (!/Receiving end does not exist|Could not establish connection/i.test(e.message || "")) throw e;
      await sleep(200 * (attempt + 1));
    }
  }
  throw last;
}

function nanoInWorker() {
  return typeof LanguageModel !== "undefined";
}

// → { availability: "unavailable"|"downloadable"|"downloading"|"available"|"unsupported", detail? }
async function nanoStatus() {
  try {
    if (nanoInWorker()) return await CF_NANO.status();
    return await offscreenCall("status");
  } catch (e) {
    return { availability: "unsupported", detail: e.message || String(e) };
  }
}

async function callNano({ system, parts, schema, kind }) {
  const out = nanoInWorker()
    ? await CF_NANO.generate({ system, parts, schema, kind })
    : await offscreenCall("generate", { system, parts, schema, kind });
  recordUsage({ provider: "nano", model: "gemini-nano", kind });
  return out;
}

// Free-text chat: the offscreen document builds a session with the system
// prompt + prior turns in initialPrompts and prompts the last question.
async function callNanoText({ system, turns, images }) {
  const out = nanoInWorker()
    ? await CF_NANO.chat({ system, turns, images })
    : await offscreenCall("chat", { system, turns, images });
  recordUsage({ provider: "nano", model: "gemini-nano", kind: "chat" });
  return out;
}

// ---- Catch Finder Cloud (Pro proxy) ----------------------------------------
// Contract (sub-project 2 implements the server):
//   POST {base}/v1/generate-json  { kind, system, parts, schema, maxTokens }  → { result, model?, usage? }
//   POST {base}/v1/generate-text  { kind, system, turns, images, maxTokens, stream }
//     stream=false → { text, sources, model, usage? }
//     stream=true  → SSE: data: {"text": "..."} chunks, then data: {"done": true, "sources": [], "model": ""}
//   Authorization: Bearer <cf_account.token>. Images are sent as URLs.

async function cloudRequest({ token, base, path, body, signal }) {
  const bearer = (await ensureFreshToken()) || token;
  const res = await fetch(base + path, {
    method: "POST",
    headers: { ...AUTH_HEADERS, authorization: "Bearer " + bearer },
    body: JSON.stringify(body),
    signal
  });
  if (res.ok) return res;
  let detail = "";
  try { detail = (await res.json())?.error?.message || ""; } catch (_) { /* ignore */ }
  recordError({ provider: "cloud", model: "cloud", kind: body && body.kind, status: res.status, endpoint: path, detail: detail.slice(0, 300) });
  if (res.status === 429) recordUsage({ provider: "cloud", model: "cloud", kind: body && body.kind, status: 429 });
  if (res.status === 401) {
    // Expired/invalid session: drop the token so the UI falls back to Free
    // and asks for a fresh sign-in instead of retrying forever.
    const { cf_account } = await chrome.storage.local.get("cf_account");
    if (cf_account) await chrome.storage.local.set({ cf_account: { ...cf_account, token: "", refreshToken: "", updatedAt: Date.now() } });
    throw Object.assign(new Error("Your Pro session expired — sign in again."), { status: 401 });
  }
  if (res.status === 402) throw Object.assign(new Error("Your Pro subscription is inactive. Open your profile to manage it."), { status: 402 });
  if (res.status === 429) throw Object.assign(new Error("Pro daily fair-use limit reached — try again tomorrow."), { status: 429 });
  if (res.status >= 500) throw Object.assign(new Error("Catch Finder Cloud is having trouble — try again in a moment."), { status: res.status });
  throw Object.assign(new Error(detail || `Catch Finder Cloud error (HTTP ${res.status}).`), { status: res.status });
}

async function callCloudJSON({ token, base, kind, system, parts, schema, maxTokens, signal }) {
  const res = await cloudRequest({ token, base, path: "/generate-json", body: { kind, system, parts, schema, maxTokens }, signal });
  const data = await res.json();
  if (!data || typeof data !== "object" || !("result" in data)) throw new Error("Catch Finder Cloud returned no result.");
  recordUsage({ provider: "cloud", model: data.model || "cloud", kind, usage: data.usage || null });
  return data.result;
}

async function callCloudText({ token, base, kind, system, turns, images, maxTokens, onDelta }) {
  const stream = typeof onDelta === "function";
  const res = await cloudRequest({ token, base, path: "/generate-text", body: { kind, system, turns, images, maxTokens, stream } });
  if (!stream) {
    const data = await res.json();
    recordUsage({ provider: "cloud", model: data.model || "cloud", kind, usage: data.usage || null });
    return { text: String(data.text || ""), sources: data.sources || [], model: data.model || "" };
  }
  const out = { text: "", sources: [], model: "" };
  const handle = (line) => {
    const s = line.trim();
    if (!s.startsWith("data:")) return;
    let d; try { d = JSON.parse(s.slice(5).trim()); } catch (_) { return; }
    if (d.error) { // the proxy reports a provider failure mid-stream with HTTP 200
      const message = (d.error && d.error.message) || "Catch Finder Cloud failed mid-reply.";
      recordError({ provider: "cloud", model: "cloud", kind, status: 200, endpoint: "/generate-text (in-stream)", detail: message.slice(0, 300) });
      throw Object.assign(new Error(message), { status: 502 });
    }
    if (typeof d.text === "string" && d.text) { out.text += d.text; try { onDelta(d.text); } catch (_) { /* UI gone */ } }
    if (d.done) { out.sources = Array.isArray(d.sources) ? d.sources : []; out.model = d.model || ""; }
  };
  if (!res.body || typeof res.body.getReader !== "function") {
    (await res.text()).split(/\r?\n/).forEach(handle);
  } else {
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      buf += dec.decode(value || new Uint8Array(), { stream: !done });
      const lines = buf.split(/\r?\n/); buf = lines.pop() || "";
      lines.forEach(handle);
      if (done) { handle(buf); break; }
    }
  }
  recordUsage({ provider: "cloud", model: out.model || "cloud", kind });
  if (!out.text) throw new Error("Catch Finder Cloud returned an empty reply.");
  return out;
}

function nanoProblem(st) {
  switch (st.availability) {
    case "available": return "";
    case "downloadable": return "Built-in model isn't downloaded yet — open Settings to download it.";
    case "downloading": return "Built-in model is still downloading — open Settings to finish.";
    case "unsupported": return "Chrome built-in AI isn't available in this browser (needs Chrome 138+ desktop). Pick Gemini or Claude in Settings.";
    default: return "Chrome built-in AI isn't available on this device/browser. Pick Gemini or Claude in Settings.";
  }
}

// ---- Status (which provider, is it usable) ---------------------------------

async function providerStatus() {
  const cfg = await loadConfig();
  const out = { provider: cfg.provider, label: cfg.label, ready: false, problem: "" };
  if (cfg.provider === "claude") {
    out.ready = !!cfg.apiKey;
    out.problem = out.ready ? "" : "No Claude API key set. Open Settings to add one.";
  } else if (cfg.provider === "gemini") {
    out.ready = !!cfg.geminiKey;
    out.problem = out.ready ? "" : "No Gemini API key set. Open Settings to add one.";
  } else if (cfg.provider === "cloud") {
    out.ready = !!cfg.cloudToken;
    out.problem = out.ready ? "" : "Sign in to use Catch Finder Cloud.";
  } else {
    const st = await nanoStatus();
    out.problem = nanoProblem(st);
    out.ready = !out.problem;
    if (st.detail) out.detail = st.detail;
  }
  return out;
}

async function requireReady() {
  const st = await providerStatus();
  if (!st.ready) throw new Error(st.problem);
  return loadConfig();
}

// ---- Pass 1: rank all listings from text -----------------------------------

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function rankSystemPrompt(intent) {
  const goal = intent && intent.trim()
    ? `The user is specifically hunting for: ${intent.trim()}.`
    : `The user is hunting for underpriced items and hidden gems in general.`;
  return `You are an expert Facebook Marketplace deal hunter. ${goal}

You are given listings from one search, one per line as: index|price|title. For EACH listing, judge how good a deal it is, weighing price vs. typical market/resale value for that kind of item, apparent condition from the title, and "catch" potential (clearly underpriced, seller likely doesn't know its value, high resale or utility).

Scoring guide: 100 = incredible catch, grab immediately; 75-90 = strong deal; ~50 = fair/market price; below 30 = overpriced or low value. Score primarily against typical market value, using the other listings as secondary context. Set k (is_catch) = true ONLY for genuinely standout deals (score >= 75).

Return one object per listing using these exact keys: i (the index, echoed back), s (score 0-100), v (short verdict label like "Strong catch"/"Fair"/"Overpriced"), c (best-guess condition like "Like new"/"Unknown"), r (reason, max ~10 words), k (is_catch), n (approximate retail price if bought new today, using the SAME currency symbol as the listing — your best estimate, e.g. "₪4200"; use "?" only if it is not a standard retail product or you truly cannot estimate). Keep r terse — a phrase, not a sentence.`;
}

// `signal` (AbortSignal) stops the scan between batches and aborts the
// in-flight request; whatever was scored so far is returned with
// `partial: true` and the never-sent listings are dropped.
// → { listings, partial, scored, total }
async function rankListings({ intent, listings }, onProgress, signal) {
  const cfg = await requireReady();
  const batchSize = cfg.provider === "nano" ? NANO_RANK_BATCH_SIZE : RANK_BATCH_SIZE;
  const batches = chunk(listings, batchSize);
  const system = rankSystemPrompt(intent);
  const byId = new Map();
  const sent = new Set();
  let done = 0;
  const aborted = () => !!(signal && signal.aborted);

  for (const batch of batches) {
    if (aborted()) break;
    // Compact "index|price|title" lines — far fewer tokens than JSON with
    // repeated keys, 16-digit ids, and location (which doesn't affect deal quality).
    const userText =
      "Listings (index|price|title):\n" +
      batch
        .map((l, i) => {
          const title = (l.title || "(no title)").replace(/\s+/g, " ").slice(0, 80);
          return `${i}|${l.price || "?"}|${title}`;
        })
        .join("\n");

    let out;
    try {
      out = await generateJSON(cfg, {
        system,
        userText,
        schema: RANK_SCHEMA,
        maxTokens: 8000,
        kind: "rank",
        signal
      });
    } catch (e) {
      if (aborted()) break; // fetch rejected with AbortError (or Nano finished late)
      throw e;
    }
    if (aborted()) break;
    for (const l of batch) sent.add(l.id);

    for (const row of (out && out.results) || []) {
      const l = batch[row.i];
      if (!l) continue;
      byId.set(l.id, {
        score: Number(row.s) || 0,
        verdict: row.v,
        condition: row.c,
        reason: row.r,
        is_catch: !!row.k,
        retail: row.n
      });
    }
    done += batch.length;
    onProgress && onProgress({ done, total: listings.length });
  }

  const partial = aborted();
  // Merge scores back onto the scraped listings, keeping ones the model skipped
  // (within a batch it did process); on abort, drop the batches never sent.
  const merged = listings
    .filter((l) => !partial || sent.has(l.id))
    .map((l) => {
      const s = byId.get(l.id);
      return {
        ...l,
        score: s ? s.score : 0,
        verdict: s ? s.verdict : "Not scored",
        condition: s ? s.condition : "Unknown",
        reason: s ? s.reason : `${cfg.label} did not return a score for this listing.`,
        is_catch: s ? s.is_catch : false,
        retail: s ? s.retail : ""
      };
    });
  return { listings: merged, partial, scored: merged.length, total: listings.length };
}

// ---- Item page: photos + description/details from a background tab ----------
// Listing photos are rendered by Facebook's JS after load (they are NOT in the
// initial HTML), so we open the item page in a background tab, scrape it, and
// close it. Verified live: this listing's photos carry
// alt="Product photo of <title>", which cleanly excludes similar-listing images.
// The same visit can also pull the description + detail lines (for chat);
// Facebook's DOM is obfuscated and localized, so that part is heuristic and
// never throws — an empty description is a valid outcome.

function waitForTabLoad(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (t) => {
      if (chrome.runtime.lastError) return;
      if (t && t.status === "complete") finish();
    });
    setTimeout(finish, timeoutMs);
  });
}

// Injected into the item page (runs in that tab's isolated world, so it must
// be self-contained — no calls to other worker functions). Returns
// { photos, title, description, details, seller }. executeScript awaits the
// returned promise, which lets us expand a collapsed description first.
async function pageListingExtractor(maxPhotos, maxDescription, wantDetails) {
  const out = { photos: [], title: "", description: "", details: [], seller: "" };
  const clean = (s) => String(s || "")
    .replace(/ /g, " ").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();

  // -- Photos (alt "Product photo of …" on the English UI; size fallback for
  //    localized UIs). Dedupe by the numeric photo id, keep the largest.
  try {
    const imgs = Array.from(document.querySelectorAll("img"));
    const isProduct = (im) => /^product photo of/i.test(im.getAttribute("alt") || "");
    let cand = imgs.filter((im) => /fbcdn\.net/.test(im.src) && isProduct(im));
    if (!cand.length) {
      cand = imgs.filter((im) => /fbcdn\.net/.test(im.src) && (im.naturalWidth || im.width) >= 500);
    }
    const byPhoto = new Map();
    for (const im of cand) {
      let path;
      try { path = new URL(im.src).pathname; } catch (_) { continue; }
      const key = (path.match(/\/(\d{6,})_/) || [])[1] || path; // stable photo id
      const w = im.naturalWidth || im.width;
      const prev = byPhoto.get(key);
      if (!prev || w > prev.w) byPhoto.set(key, { w, src: im.src });
    }
    out.photos = Array.from(byPhoto.values())
      .sort((a, b) => b.w - a.w)
      .slice(0, maxPhotos)
      .map((p) => p.src);
  } catch (_) { /* photos stay empty */ }

  if (!wantDetails) return out;

  // -- Description / details. Strategy: the description is the longest
  //    inline-only text block after the <h1> that isn't inside a link (the
  //    "similar listings" cards are links), nav, or form; the detail lines
  //    (condition, category, "listed N days ago in …") are the short lines
  //    between the title and the description in the same column.
  try {
    const meta = (sel) => { const m = document.querySelector(sel); return (m && m.getAttribute("content")) || ""; };
    const h1 = document.querySelector("h1");
    out.title = clean((h1 && h1.innerText) || meta('meta[property="og:title"]') || document.title).slice(0, 200);

    // Expand "See more" (localized) so the full description is in the DOM.
    const MORE = /^(see more|show more|read more|ראה עוד|ראי עוד|הצג עוד|הצגת עוד|קרא עוד|עוד|ver más|voir plus|mehr anzeigen|подробнее|ещё|المزيد|عرض المزيد)\W*$/i;
    let clicked = false;
    for (const el of document.querySelectorAll('[role="button"]')) {
      const t = clean(el.textContent);
      if (t.length > 25 || !MORE.test(t)) continue;
      if (h1 && !(h1.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      try { el.click(); clicked = true; } catch (_) { /* ignore */ }
    }
    if (clicked) await new Promise((r) => setTimeout(r, 500));

    const SKIP_INSIDE = 'a, nav, form, textarea, [contenteditable], [role="navigation"], [role="banner"], [role="dialog"], [role="complementary"]';
    const INLINE = new Set(["BR", "SPAN", "A", "B", "I", "EM", "STRONG", "U", "WBR"]);
    const BOILERPLATE = /purchase protection|buyer protection|meta pay|marketplace polic|commerce polic|is this still available|האם זה עדיין זמין|הגנת הקונה|מדיניות/i;
    const afterTitle = (el) => !h1 || !!(h1.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);

    let best = null;
    let bestLen = 0;
    for (const el of document.querySelectorAll("div, span, p")) {
      const len = (el.textContent || "").trim().length;
      if (len < 40 || len <= bestLen) continue;
      if (!afterTitle(el) || el.closest(SKIP_INSIDE)) continue;
      let inlineOnly = true;
      for (const c of el.children) { if (!INLINE.has(c.tagName)) { inlineOnly = false; break; } }
      if (!inlineOnly) continue;
      const text = clean(el.innerText);
      if (text.length < 40 || BOILERPLATE.test(text) || text === out.title) continue;
      best = el; bestLen = len;
    }
    if (best) out.description = clean(best.innerText).slice(0, maxDescription);

    // The info column = lowest common ancestor of the title and description
    // (or the first ancestor of the title that adds real content).
    let column = null;
    if (h1 && best) {
      for (let n = h1.parentElement; n; n = n.parentElement) { if (n.contains(best)) { column = n; break; } }
    } else if (h1) {
      const base = (h1.textContent || "").length;
      for (let n = h1.parentElement, i = 0; n && i < 12; n = n.parentElement, i++) {
        if ((n.textContent || "").length > base + 200) { column = n; break; }
      }
    }

    if (column) {
      const lines = clean(column.innerText).split("\n").map((l) => l.trim()).filter(Boolean);
      const head = (s) => s.slice(0, 30);
      const from = lines.findIndex((l) => out.title && l.startsWith(head(out.title)));
      const descHead = head((out.description.split("\n")[0] || "").trim());
      let to = descHead ? lines.findIndex((l, i) => i > from && l.startsWith(descHead)) : -1;
      if (to < 0) to = Math.min(lines.length, from + 1 + 20);
      const NOISE = /^(send|message|share|save|more|see more|שלח|שליחה|הודעה|שתף|שמור|עוד|ראה עוד|is this still available\??|האם זה עדיין זמין\??)$/i;
      const seen = new Set();
      for (const l of lines.slice(from + 1, to)) {
        if (l.length < 2 || l.length > 120 || NOISE.test(l) || MORE.test(l) || seen.has(l)) continue;
        seen.add(l);
        out.details.push(l);
        if (out.details.length >= 15) break;
      }
    }

    // Seller name: the profile link ("/marketplace/profile/<id>") in the
    // column (or anywhere on the page as a fallback).
    const scope = column || document;
    const prof = Array.from(scope.querySelectorAll('a[href*="/marketplace/profile/"]'))
      .map((a) => clean(a.innerText).split("\n")[0]).find((t) => t && t.length <= 80);
    if (prof) out.seller = prof;

    // Fallback description: Open Graph meta.
    if (!out.description) out.description = clean(meta('meta[property="og:description"]')).slice(0, maxDescription);
  } catch (_) { /* description/details stay empty */ }

  return out;
}

// Opens the item page in an inactive tab, runs the extractor, closes the tab.
// → extractor result, or null if the page/tab failed.
async function fetchListingPage(itemUrl, { maxPhotos = 8, details = false } = {}) {
  let tab;
  try {
    tab = await chrome.tabs.create({ url: itemUrl, active: false });
    await waitForTabLoad(tab.id);
    await sleep(2500); // let the gallery render
    const res = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: pageListingExtractor,
      args: [maxPhotos, MAX_DESCRIPTION_CHARS, details]
    });
    return (res && res[0] && res[0].result) || null;
  } finally {
    if (tab) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function fetchListingPhotos(itemUrl, max = 8) {
  const page = await fetchListingPage(itemUrl, { maxPhotos: max });
  return (page && page.photos) || [];
}

// Chat context from one item-page visit. Never throws: on any failure the
// context is the search-card thumbnail with an empty description.
async function fetchListingContext(listing) {
  const thumb = (listing.images && listing.images.length ? listing.images : [listing.image]).filter(Boolean);
  const ctx = { description: "", details: [], photos: thumb, sellerInfo: "", fetchedAt: new Date().toISOString() };
  try {
    const page = listing.url ? await fetchListingPage(listing.url, { maxPhotos: 8, details: true }) : null;
    if (page) {
      if (page.photos && page.photos.length) ctx.photos = page.photos;
      ctx.description = page.description || "";
      ctx.details = Array.isArray(page.details) ? page.details : [];
      ctx.sellerInfo = page.seller || "";
      if (page.title) ctx.pageTitle = page.title;
    }
  } catch (_) { /* keep the thumbnail-only context */ }
  return ctx;
}

// ---- Pass 2: deep-inspect one listing's photos -----------------------------

function inspectSystemPrompt(intent) {
  const goal = intent && intent.trim() ? ` The user is looking for: ${intent.trim()}.` : "";
  return `You are inspecting a single Facebook Marketplace listing's photo(s) to help decide if it's a real catch.${goal}

Examine the image(s) for condition and defects: cracks, scratches, dents, screen damage or burn-in, wear, stains, rust, missing parts, signs it's a stock photo rather than the actual item, or anything that contradicts the listing text. Grade the condition, list only concrete visible flaws (empty array if none are visible), give your confidence, a one-line summary, and a clear recommendation. Judge only what is actually visible in the photo(s).`;
}

async function inspectListing({ intent, listing }, onProgress) {
  const cfg = await requireReady();
  const maxPhotos = cfg.provider === "nano" ? NANO_MAX_INSPECT_PHOTOS : MAX_INSPECT_PHOTOS;

  // Start from the thumbnail, then try to upgrade to the full gallery from the
  // item page. If that fails (page changed, timeout), fall back to the thumbnail.
  let images = (listing.images && listing.images.length ? listing.images : [listing.image])
    .filter(Boolean);

  onProgress && onProgress({ stage: "photos" });
  try {
    const full = await fetchListingPhotos(listing.url, maxPhotos);
    if (full.length) images = full;
  } catch (_) { /* keep thumbnail */ }

  images = images.slice(0, maxPhotos);
  if (!images.length) throw new Error("No photo available for this listing.");
  onProgress && onProgress({ stage: "vision", photoCount: images.length });

  const parts = images.map((url) => ({ type: "image", url }));
  parts.push({
    type: "text",
    text:
      `Listing: ${listing.title || "(no title)"}\n` +
      `Price: ${listing.price || "unknown"}\n` +
      `Location: ${listing.location || "unknown"}\n` +
      `Claimed/apparent condition: ${listing.condition || "n/a"}\n\n` +
      `Inspect the photo(s) and assess whether this is a genuine catch or has hidden flaws.`
  });

  const result = await generateJSON(cfg, {
    system: inspectSystemPrompt(intent),
    parts,
    schema: INSPECT_SCHEMA,
    maxTokens: 1500,
    kind: "inspect"
  });
  return { ...result, photoCount: images.length };
}

// ---- Chat: follow-up questions about one listing ---------------------------
// Stateless per request: the UI sends the whole thread (last 20 messages) and
// the scraped `context` from the first turn, so the item page is opened once.

function chatSystemPrompt(intent, listing, context, cfg, photoCount) {
  const goal = intent && intent.trim() ? `The user's overall search goal: ${intent.trim()}.` : "";
  const facts = [
    `Title: ${listing.title || context.pageTitle || "(no title)"}`,
    `Price: ${listing.price || "unknown"}`,
    `Location: ${listing.location || "unknown"}`,
    listing.url ? `URL: ${listing.url}` : ""
  ].filter(Boolean).join("\n");

  const score = [
    `Score: ${listing.score != null ? listing.score + "/100" : "n/a"}${listing.is_catch ? " (flagged as a catch)" : ""}`,
    `Verdict: ${listing.verdict || "n/a"}`,
    `Reason: ${listing.reason || "n/a"}`,
    `Apparent condition: ${listing.condition || "unknown"}`,
    `Estimated retail price if bought new: ${listing.retail && listing.retail !== "?" ? listing.retail : "unknown"}`
  ].join("\n");

  const ins = listing.inspect;
  const inspect = ins
    ? `Photo inspection (a vision model examined ${ins.photoCount || "the"} listing photos):\n` +
      `Condition grade: ${ins.condition_grade || "n/a"} (confidence ${ins.confidence || "n/a"})\n` +
      `Visible flaws: ${(ins.flaws || []).length ? ins.flaws.join("; ") : "none seen"}\n` +
      `Summary: ${ins.summary || "n/a"}\nRecommendation: ${ins.recommendation || "n/a"}\nCatch: ${ins.is_catch ? "yes" : "no"}`
    : "Photo inspection: not run.";

  const details = (context.details || []).length ? `Listing details (as shown on the page):\n- ${context.details.join("\n- ")}` : "";
  const description = context.description
    ? `Seller's description:\n"""\n${context.description}\n"""`
    : "Seller's description: not available (couldn't read the listing page).";
  const seller = context.sellerInfo ? `Seller: ${context.sellerInfo}` : "";
  const photos = photoCount
    ? `${photoCount} listing photo(s) are attached to the first user message — use them when the question is about condition, contents, or what's included.`
    : "No photos are attached; you only have the text above.";
  const web = cfg.provider === "gemini"
    ? "You may use web search for facts outside the listing (specs, known issues, typical prices) — say briefly when you did."
    : "You have no web access; for specs and typical prices use your own knowledge and say it's approximate.";

  return `You are a sharp, friendly second-hand marketplace buying assistant helping the user decide about ONE Facebook Marketplace listing and negotiate well. ${goal}

${facts}

Deal ranking (from a first-pass model):
${score}

${inspect}

${details}

${description}
${seller}

${photos}
${web}

Rules:
- Answer in the user's language (match their message; listings are often Hebrew with ₪ prices).
- Be concise: a few sentences or a short bullet list, unless the user asks for depth.
- Only state what the listing, photos, or reliable general knowledge support. Never invent details the listing doesn't state (accessories, warranty, age, reason for selling…).
- If something can't be known from the listing, say so plainly and suggest the exact question to ask the seller.
- For "fair price" / offers: give a concrete range with a one-line rationale, using the listing's currency.
- Simple formatting only: plain text, **bold** for key figures, "- " bullet lines. No headings, tables, or HTML.`;
}

async function chatListing({ intent, listing, history, context }, onProgress) {
  const cfg = await requireReady();
  if (!listing || typeof listing !== "object") throw new Error("No listing selected.");
  const turns = normalizeTurns(history); // fail fast before opening the page

  // First turn: read the item page once (description, details, full photo
  // set). The UI passes the context back on later turns.
  let ctx = context && typeof context === "object" ? context : null;
  if (!ctx) {
    onProgress && onProgress({ stage: "details" });
    ctx = await fetchListingContext(listing);
  }
  const maxPhotos = cfg.provider === "nano" ? NANO_MAX_CHAT_PHOTOS : MAX_CHAT_PHOTOS;
  const images = (Array.isArray(ctx.photos) ? ctx.photos : []).filter(Boolean).slice(0, maxPhotos);

  onProgress && onProgress({ stage: "thinking" });
  const out = await generateText(cfg, {
    system: chatSystemPrompt(intent, listing, ctx, cfg, images.length),
    turns,
    images,
    kind: "chat",
    // Streaming deltas (Gemini). The final result still carries the full reply.
    onDelta: onProgress ? (text) => onProgress({ stage: "delta", text }) : undefined
  });
  return { reply: out.text, context: ctx, sources: out.sources || [], model: out.model || "", fallback: !!out.fallback };
}

// ---- Port wiring -----------------------------------------------------------

function safePost(port, msg) {
  try { port.postMessage(msg); } catch (_) { /* port closed */ }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "catchfinder") return;
  // One abortable job per port: `{cmd:"cancel"}` from the page (or the port
  // closing because the tab navigated away) aborts a running rank.
  let rankCtl = null;
  port.onDisconnect.addListener(() => { if (rankCtl) rankCtl.abort(); });
  port.onMessage.addListener(async (msg) => {
    try {
      if (msg.cmd === "cancel") {
        if (rankCtl) rankCtl.abort();
      } else if (msg.cmd === "status") {
        safePost(port, { type: "result", data: await providerStatus() });
      } else if (msg.cmd === "rank") {
        rankCtl = new AbortController();
        const data = await rankListings(msg, (p) => safePost(port, { type: "progress", ...p }), rankCtl.signal);
        safePost(port, { type: "result", data });
      } else if (msg.cmd === "inspect") {
        const data = await inspectListing(msg, (p) => safePost(port, { type: "progress", ...p }));
        safePost(port, { type: "result", data });
      } else if (msg.cmd === "chat") {
        const data = await chatListing(msg, (p) => safePost(port, { type: "progress", ...p }));
        safePost(port, { type: "result", data });
      } else {
        safePost(port, { type: "error", error: "Unknown command." });
      }
    } catch (e) {
      safePost(port, { type: "error", error: e.message || String(e) });
    }
  });
});

// One-shot messages (options page). Messages addressed to the offscreen
// document pass through untouched.
// ---- Account: sign-in (PKCE), refresh, sign-out, sync --------------------------
// Talks to Supabase Auth (GoTrue) REST directly — no supabase-js in the worker.

async function readAccount() {
  const { cf_account } = await chrome.storage.local.get("cf_account");
  return cf_account && typeof cf_account === "object" ? cf_account : null;
}
async function writeAccount(patch) {
  const cur = (await readAccount()) || { tier: "free" };
  const next = { ...cur, ...patch, updatedAt: Date.now() };
  await chrome.storage.local.set({ cf_account: next });
  return next;
}
const expiryMs = (d) => (d.expires_at ? d.expires_at * 1000 : Date.now() + (d.expires_in || 3600) * 1000);

// Google sign-in through Supabase Auth with PKCE. → account | null (cancelled)
async function signIn() {
  const verifier = CF_AUTH.randomVerifier();
  const challenge = await CF_AUTH.challengeFor(verifier);
  const redirect = chrome.identity.getRedirectURL();
  const url = CF_AUTH.authorizeUrl({ supabaseUrl: SUPABASE_URL, redirect, challenge });
  let returned;
  try { returned = await chrome.identity.launchWebAuthFlow({ url, interactive: true }); }
  catch (e) { if (/cancel|closed|did not approve/i.test(e.message || "")) return null; throw new Error("Sign-in failed: " + (e.message || e)); }
  const parsed = CF_AUTH.parseRedirect(returned);
  if (parsed.cancelled) return null;
  if (parsed.error) throw new Error("Sign-in failed: " + parsed.error);
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=pkce`, { method: "POST", headers: AUTH_HEADERS, body: JSON.stringify({ auth_code: parsed.code, code_verifier: verifier }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error("Sign-in failed: " + (data.error_description || data.msg || data.error || `HTTP ${res.status}`));
  const u = data.user || {}; const meta = u.user_metadata || {};
  await writeAccount({
    token: data.access_token, refreshToken: data.refresh_token || "", expiresAt: expiryMs(data),
    email: u.email || "", name: meta.full_name || meta.name || "", avatar: meta.avatar_url || meta.picture || ""
  });
  return syncAccount();
}

// Refresh 5 min before expiry; one in-flight refresh shared by all callers.
let refreshing = null;
async function ensureFreshToken() {
  const acc = await readAccount();
  if (!acc || !acc.token) return "";
  if (!CF_AUTH.needsRefresh(acc.expiresAt) || !acc.refreshToken) return acc.token;
  if (!refreshing) {
    refreshing = (async () => {
      let res;
      try { res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, { method: "POST", headers: AUTH_HEADERS, body: JSON.stringify({ refresh_token: acc.refreshToken }) }); }
      catch (_) { return acc.token; } // network: keep what we have, let the request fail normally
      if ([400, 401, 403].includes(res.status)) {
        // Session is gone: drop the tokens, keep the tier so the UI says "sign in again".
        await writeAccount({ token: "", refreshToken: "" });
        throw Object.assign(new Error("Your Pro session expired — sign in again."), { status: 401 });
      }
      if (!res.ok) return acc.token; // rate-limited / 5xx: transient, keep what we have
      const d = await res.json();
      const next = await writeAccount({ token: d.access_token, refreshToken: d.refresh_token || acc.refreshToken, expiresAt: expiryMs(d) });
      return next.token;
    })().finally(() => { refreshing = null; });
  }
  return refreshing;
}

async function signOut() {
  const acc = await readAccount();
  if (acc && acc.token) {
    try { await fetch(`${SUPABASE_URL}/auth/v1/logout`, { method: "POST", headers: { ...AUTH_HEADERS, authorization: "Bearer " + acc.token } }); } catch (_) { /* best effort */ }
  }
  await chrome.storage.local.remove("cf_account");
}

// Pull tier/status from the backend (`account` function). → account
async function syncAccount() {
  const token = await ensureFreshToken();
  if (!token) return readAccount();
  const cfg = await loadConfig();
  let res;
  try { res = await fetch(`${cfg.apiBase}/account`, { headers: { ...AUTH_HEADERS, authorization: "Bearer " + token } }); }
  catch (_) { return readAccount(); }
  if (res.status === 401) { await writeAccount({ token: "", refreshToken: "" }); return readAccount(); }
  if (!res.ok) return readAccount();
  const a = await res.json();
  return writeAccount({ tier: a.tier === "pro" ? "pro" : "free", subscriptionStatus: a.subscription_status || "", currentPeriodEnd: a.current_period_end || "", usageToday: a.usage_today || null });
}

// Checkout / portal: the function returns a URL; open it in a tab.
async function openBillingPage(path) {
  const token = await ensureFreshToken();
  if (!token) throw new Error("Sign in first.");
  const cfg = await loadConfig();
  const res = await fetch(`${cfg.apiBase}/${path}`, { method: "POST", headers: { ...AUTH_HEADERS, authorization: "Bearer " + token } });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.url) throw new Error((d.error && d.error.message) || `Could not open billing (HTTP ${res.status}).`);
  await chrome.tabs.create({ url: d.url });
  return { ok: true };
}

// Periodic tier re-sync (catches Stripe changes without a fresh sign-in).
// Guarded: the APIs exist in the real worker; test harnesses may stub fewer.
const scheduleSync = () => chrome.alarms?.create(ACCOUNT_ALARM, { periodInMinutes: 15 });
chrome.runtime.onInstalled?.addListener(scheduleSync);
chrome.runtime.onStartup?.addListener(scheduleSync);
chrome.alarms?.onAlarm?.addListener((a) => { if (a.name === ACCOUNT_ALARM) syncAccount().catch(() => {}); });

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target === "cf-offscreen") return false;
  if (msg.cmd === "signIn") { signIn().then((a) => sendResponse({ ok: true, account: a }), (e) => sendResponse({ ok: false, error: e.message || String(e) })); return true; }
  if (msg.cmd === "signOut") { signOut().then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: e.message || String(e) })); return true; }
  if (msg.cmd === "accountSync") { syncAccount().then((a) => sendResponse({ ok: true, account: a }), (e) => sendResponse({ ok: false, error: e.message || String(e) })); return true; }
  if (msg.cmd === "checkout") { openBillingPage("create-checkout").then(sendResponse, (e) => sendResponse({ ok: false, error: e.message || String(e) })); return true; }
  if (msg.cmd === "portal") { openBillingPage("portal").then(sendResponse, (e) => sendResponse({ ok: false, error: e.message || String(e) })); return true; }
  if (msg.cmd === "nanoStatus") {
    nanoStatus().then(sendResponse, (e) => sendResponse({ availability: "unsupported", detail: e.message || String(e) }));
    return true;
  }
  if (msg.cmd === "status") {
    providerStatus().then(sendResponse, (e) => sendResponse({ ready: false, problem: e.message || String(e) }));
    return true;
  }
  return false;
});

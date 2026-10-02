# AI providers — `background.js`, `nano-core.js`, `offscreen.*`

Since v1.1.0 the backend is provider-agnostic. Both passes (rank, inspect —
see [scoring.md](scoring.md)) build a neutral request and hand it to
`generateJSON(cfg, { system, userText | parts, schema, maxTokens, kind })`,
which dispatches to one of three providers. `parts` is a neutral list of
`{type:"text", text}` / `{type:"image", url}`; each provider encodes it its own
way.

The per-listing chat ([chat.md](chat.md)) uses a second seam,
`generateText(cfg, { system, turns, images, kind, onDelta })` → `{ text,
sources }`: free text, multi-turn (`turns` = `[{role:"user"|"assistant",
text}]`, normalized by `normalizeTurns()` — leading assistant turn dropped,
consecutive same-role turns merged, last turn must be the user's), photo URLs
attached to the earliest user turn, and the provider's **inspect** model.
Per-provider details are in the sections below.

## Config (chrome.storage.local) — read by the worker itself

| key | default |
|---|---|
| `cf_provider` | unset → `"claude"` if `cf_apiKey` is non-empty (existing users), else `"gemini"` |
| `cf_apiKey` (Anthropic) | `""` |
| `cf_rankModel` / `cf_inspectModel` | `claude-haiku-4-5` / `claude-sonnet-4-6` |
| `cf_geminiKey` | `""` |
| `cf_geminiRankModel` / `cf_geminiInspectModel` | `gemini-3.5-flash-lite` / `gemini-3.8-flash` |

content.js no longer sends keys or model ids over the port; it sends only
`{cmd, intent, listings|listing}`. `{cmd:"status"}` returns
`{provider, label, ready, problem}` so the UI can show the provider name and a
setup hint before scanning.

## Claude (`callClaude`)

Unchanged from v1: `POST api.anthropic.com/v1/messages`, `x-api-key`,
`anthropic-version: 2023-06-01`, `anthropic-dangerous-direct-browser-access`,
`output_config.format = {type:"json_schema", schema}`. Images go as
`{type:"image", source:{type:"url"}}` (Anthropic fetches fbcdn server-side),
images before text, batch 30. Friendly messages for 401 / 429.

The POST + error mapping now lives in `claudeRequest(apiKey, body)`, shared
by `callClaude` (JSON) and `callClaudeText` (chat: plain `messages` with
user/assistant roles built by `claudeMessages()`, `max_tokens` 1200, no
`output_config`, **no web tool** — cost stays predictable; a `max_tokens`
cut-off still returns the partial reply).

## Gemini (`callGemini`)

Verified against ai.google.dev (Sep 2026):

- Endpoint: `POST generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`
  with header `x-goog-api-key`. Google now recommends the newer
  `/v1beta/interactions` API for new projects, but states `generateContent`
  "remains fully supported"; we use it because its structured-output and
  inline-image shapes are the documented, stable ones.
- Structured output: `generationConfig.responseMimeType = "application/json"`
  + `generationConfig.responseJsonSchema = <our JSON Schema as-is>`. If the API
  answers 400 for that field, we retry once with the legacy `responseSchema`
  (OpenAPI subset via `toOpenApiSchema()`, which strips `additionalProperties`).
- Thinking: Gemini 3.x models think by default and thought tokens count toward
  `maxOutputTokens`, so the Gemini budget is 2× Claude's and the rank pass sets
  `thinkingConfig.thinkingLevel = "low"` (also dropped on the compat retry).
- Images: Gemini won't fetch arbitrary URLs, so the worker fetches each fbcdn
  photo (host permission `https://*.fbcdn.net/*`), base64-encodes it in 32 KB
  chunks (`bytesToBase64`), and sends `{inlineData:{mimeType,data}}` using the
  response `content-type`. Text part first, then images (Google's advice).
- **5xx / overloaded:** `503 UNAVAILABLE "The model is overloaded"` is a
  capacity problem on Google's side that hits the flagship Flash models at
  every tier (rank on Flash-Lite is rarely affected). Both Gemini loops retry
  any 5xx with exponential backoff (`GEMINI_5XX_BACKOFF_MS` 1.5 s → 3 s,
  `GEMINI_5XX_RETRIES` = 2, so 3 attempts per model). Errors are thrown via
  `geminiError()` and carry `.status`.
- **Model ladder** (`geminiLadder` / `runGeminiLadder`): chat and deep
  inspect try the inspect model first, then the rank model (Flash-Lite — more
  free quota, rarely overloaded); rank only uses the rank model. A rung is
  skipped on `isGeminiCapacityError` (503/500/504/429); any other error is
  rethrown immediately. `generateText()` returns `{ text, sources, model,
  fallback }` and `chatListing()` passes `model`/`fallback` to the UI, which
  shows "answered by gemini-3.5-flash-lite" under the bubble. This was the
  "Gemini is overloaded right now" chat failure (Oct 2026). Regression test:
  `node test/chat-503-fallback.test.js`.
- **In-stream errors:** the SSE endpoint can answer HTTP 200 and then an
  `{"error":{code,status,message}}` chunk. `geminiAccumulate` throws it via
  `geminiError(..., { inStream: true })` (typed, so the ladder applies) and
  `callGeminiText` retries the plain `generateContent` endpoint once for the
  same model if nothing had streamed yet (`triedPlain`). Test:
  `node test/chat-instream-error.test.js`.
- Every thrown Gemini error is also logged with its request shape via
  `recordError()` → `cf_errors` → the usage tab's "Recent errors"
  ([usage.md](usage.md)).
- Errors: 400 "API key not valid" → invalid-key message; 401/403 → rejected
  key; 404 → unknown model; 429 → one retry honoring `RetryInfo.retryDelay`
  (default 3 s, skipped if > 20 s) then "Gemini rate limit hit — wait a minute"
  with the offending `quotaId` from `QuotaFailure.violations` appended when
  Google sends one (e.g. `GenerateRequestsPerMinutePerProjectPerModel-FreeTier`);
  `promptFeedback.blockReason`, empty candidates, `MAX_TOKENS` → explicit errors.
- Model ids (free tier, from /docs/models + /docs/pricing): rank
  `gemini-3.5-flash-lite` (recommended) or `gemini-3.1-flash-lite`; inspect
  `gemini-3.8-flash` (recommended) or `gemini-3.5-flash`. The 2.5 family
  (`gemini-2.5-flash-lite`, `gemini-2.5-flash`) still works for projects that
  already used it but is marked restricted for new ones; `gemini-2.5-pro` lost
  its free tier in April 2026.

### Gemini chat: grounding + streaming (`callGeminiText`)

Verified on ai.google.dev/gemini-api/docs/generate-content/google-search and
/docs/thinking (Sep 2026). Note Google's docs now lead with the newer
`interactions` API (tool `{"type":"google_search"}`, citations as
`annotations`); the shapes below are the `generateContent` (legacy, still
supported) ones we use.

- **Multi-turn:** `contents` with `role: "user" | "model"` (built by
  `geminiContents()`); inline base64 photos on the earliest user turn, text
  part first; photo download failures degrade to text-only (never an error).
- **Google Search grounding:** request `tools: [{ google_search: {} }]`
  (older models only know `google_search_retrieval`; we don't support those).
  Response: `candidates[0].groundingMetadata = { webSearchQueries[],
  searchEntryPoint{renderedContent}, groundingChunks[{ web: { uri, title } }],
  groundingSupports[{ segment{startIndex,endIndex,text},
  groundingChunkIndices[] }] }`. `geminiSources()` maps `groundingChunks[].web`
  to `[{title, url}]` (deduped, max 6; `uri` is Google's
  `vertexaisearch…/grounding-api-redirect/…` link, `title` is the domain).
  Google bills per executed search query on Gemini 3 models. **On the free
  tier grounding is not available at all** (pricing page: "Not available";
  the grounding quota is 0) and the rejection is a 429 with Google's generic
  "You exceeded your current quota" text — it never mentions the tool. This
  was the "chat always says free limit reached" bug (fixed Oct 2026).
- **Retry ladder:** a 400 **or 429** while the tool is attached — or a 403
  whose message mentions search/grounding/tool — drops the tool and retries
  immediately, and sets the worker-level `geminiGroundingUnavailable` flag so
  later chat turns skip the tool (no citations) without spending a request;
  a further 400 mentioning `thinking`/`Unknown name` drops `thinkingConfig`;
  a 429 with no tool attached is a real rate limit and gets the same one
  `RetryInfo` retry as `callGemini`. Paid-tier keys still get grounding: the
  tool is only dropped after a rejection. Regression check:
  `node test/chat-grounding-429.test.js` (vm-loads `background.js` with a
  stubbed `fetch` that 429s whenever `body.tools` is present).
- **Thinking:** `thinkingConfig.thinkingLevel = "low"` on `gemini-3*` models
  (3.8-flash supports low/medium/high, 3.5-flash also `minimal`); budget is
  2× the Claude `max_tokens` (2400) because thoughts count toward it. A
  `MAX_TOKENS` finish still returns the partial text.
- **Streaming:** when `onDelta` is given the call goes to
  `{model}:streamGenerateContent?alt=sse`; `readGeminiSse()` parses `data:`
  lines (buffering across chunk boundaries), forwards each text piece to
  `onDelta`, and unions `groundingChunks` from whichever chunk carries them
  (usually a late one). If the body has no readable stream or no `data:`
  lines it is parsed as plain JSON (object or array). Non-2xx errors arrive
  before any delta, so the retry ladder above is unaffected by streaming.

## Chrome built-in AI — Gemini Nano (`nano-core.js`, `offscreen.*`)

- The Prompt API (`LanguageModel` global) is **not available in workers**
  (developer.chrome.com/docs/ai/prompt-api), so the session lives in an
  **offscreen document** (`offscreen.html` → `nano-core.js` + `offscreen.js`,
  permission `offscreen`, reason `BLOBS`). The worker creates it lazily
  (`ensureOffscreen`, guarded against double-creation with
  `chrome.runtime.getContexts`) and talks to it with
  `chrome.runtime.sendMessage({target:"cf-offscreen", cmd, payload})`. If a
  future Chrome exposes `LanguageModel` to extension workers, `background.js`
  calls `CF_NANO` directly (it `importScripts("nano-core.js")`).
- `CF_NANO.status()` → `{availability, image?}`; availability is normalized to
  `unavailable | downloadable | downloading | available | unsupported`
  (`unsupported` = no `LanguageModel` at all). Exposed to the options page via
  `chrome.runtime.sendMessage({cmd:"nanoStatus"})`. Downloading the model
  needs a user gesture, so the options page triggers `LanguageModel.create()`
  itself.
- `CF_NANO.generate()` creates a fresh session per request with the system
  prompt in `initialPrompts`, prompts with `responseConstraint: schema` (falls
  back to an unconstrained prompt + `parseJsonLoose()` repair if the
  constraint is rejected), and destroys the session.
- Images: requested via `expectedInputs: [{type:"text"},{type:"image"}]` and
  passed as `Blob`s (fetched in the offscreen document). If
  `availability()` for image input isn't `"available"`, Deep inspect fails
  with "Deep inspect needs Gemini or Claude".
- Small context window: rank batches of 10 (`NANO_RANK_BATCH_SIZE`), at most 4
  photos per inspect, `QuotaExceededError` mapped to a friendly message.
- **Chat** (`CF_NANO.chat({ system, turns, images })`, offscreen cmd `chat`,
  worker `callNanoText`): a fresh session whose `initialPrompts` are the
  system prompt + all prior turns (`role: "user" | "assistant"`), then
  `session.prompt()` with the last question. Photos (max 2,
  `NANO_MAX_CHAT_PHOTOS`) are attached as Blobs to the earliest user turn
  only if `availability({expectedInputs:[text,image]})` is `"available"`;
  otherwise the chat is text-only (no error). A quota overflow retries once
  with just the latest exchange and no photos, then fails with "conversation
  is too long — clear the chat or switch provider".

## Catch Finder Cloud (`cloud`, Pro)

Selected by `resolveProvider()` whenever `cf_account.tier === "pro"` **and**
a `token` is present (the user's own keys are ignored while Pro). Base URL
`${SUPABASE_URL}/functions/v1`, overridable via `cf_apiBase` for local dev.
`cloudRequest()` refreshes the access token first (`ensureFreshToken()`),
sends `apikey` + `Authorization: Bearer`, and logs failures to the usage tab.
The server side lives in `supabase/functions/` — see [backend.md](backend.md).
Contract:

- `POST {base}/generate-json` body `{ kind, system, parts, schema,
  maxTokens }` → `{ result, model?, usage? }` (`result` is the parsed object
  matching `schema`).
- `POST {base}/generate-text` body `{ kind, system, turns, images,
  maxTokens, stream }`; `stream=false` → `{ text, sources, model, usage? }`;
  `stream=true` → SSE `data: {"text": "..."}` chunks then
  `data: {"done": true, "sources": [...], "model": "..."}`.
- Header `Authorization: Bearer <cf_account.token>`. Images are URLs (the
  proxy fetches fbcdn itself).
- Error mapping (`cloudRequest`): 401 → "Your Pro session expired — sign in
  again." **and the token is cleared**; `CF_TIERS.isPro()` requires a token
  too, so the UI really does drop to Free (ads, cap, un-dimmed Settings) and
  the profile shows "session expired — sign in again" instead of looping; 402 → subscription inactive; 429 → Pro daily fair-use
  limit; 5xx → "having trouble"; else the server's `error.message`.
- `providerStatus()` is ready only with a token ("Sign in to use Catch Finder
  Cloud." otherwise). Usage is recorded under `provider: "cloud"` with the
  server-reported `model`. Test: `node test/cloud-provider.test.js`.

## Adding a provider

Add a branch in `generateJSON()`, a `call<Name>()` that accepts the neutral
`parts` list and returns parsed JSON matching `schema`, a label in
`PROVIDER_LABELS`, and a readiness check in `providerStatus()`. For chat, add
a branch in `generateText()` that takes normalized `turns` + `images` and
returns `{ text, sources }` (`sources` may be `[]`).

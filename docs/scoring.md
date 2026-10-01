# Scoring — `background.js`

All model calls live in the background service worker. Two operations, both
driven over a `chrome.runtime` port named `catchfinder`, plus a `status`
command. Which model answers is decided by the provider setting — see
[providers.md](providers.md).

## `generateJSON()`

Single provider-agnostic entry point for both passes:
`generateJSON(cfg, { system, userText | parts, schema, maxTokens, kind })`.
It dispatches to `callClaude` / `callGemini` / `callNano` and always returns
parsed JSON matching `schema`. For Claude this is byte-for-byte the v1
request (structured outputs via `output_config`, URL image sources); the
other providers are described in [providers.md](providers.md).

## Pass 1 — `rankListings()` (`cmd: "rank"`)

- Returns `{ listings, partial, scored, total }` (not a bare array).
- Reads config from storage (`requireReady()` throws the provider's setup
  problem, e.g. "No Gemini API key set", before any work is done).
- **Cancellable.** The port handler owns one `AbortController` per port;
  `{cmd:"cancel"}` from the page (or the port disconnecting) aborts it. The
  signal is threaded `rankListings → generateJSON → fetch` for Claude/Gemini,
  so the in-flight HTTP request is dropped too; Nano ignores the signal and
  just finishes its current batch. On abort the loop stops between batches,
  listings from batches that were never sent are dropped, and the result
  comes back with `partial: true` so the UI can say "Stopped — X of Y scored".
- Batches listings (`RANK_BATCH_SIZE = 30`; `NANO_RANK_BATCH_SIZE = 10` for
  Chrome built-in AI, whose context window is small) — larger batches amortize
  the repeated system prompt across fewer requests.
- **Token-optimized payload:** each batch is sent as compact `index|price|title`
  lines (no repeated JSON keys, no 16-digit ids, no location — none of which
  affect deal quality). Titles capped at 80 chars.
- **Compact output keys** to cut output tokens: `i` (index), `s` (score),
  `v` (verdict), `c` (condition), `r` (reason, ~10 words max), `k` (is_catch),
  `n` (estimated retail/new price in the listing's currency, or "?"); mapped
  back to full names client-side by index. Schema: `RANK_SCHEMA`.
- Reports `{done, total}` progress per batch back over the port.
- Merges scores onto the scraped listings by `id`; unscored listings get score 0
  and a "<Provider> did not return a score" reason.
- Defaults: Claude `claude-haiku-4-5`, Gemini `gemini-3.5-flash-lite`.

## Pass 2 — `inspectListing()` (`cmd: "inspect"`)

- **Full photo set:** `fetchListingPhotos(itemUrl)` → `fetchListingPage()`
  opens the item page in an inactive `chrome.tabs.create` tab, waits for load
  + a 2.5s render delay, runs `pageListingExtractor` via
  `chrome.scripting.executeScript`, then closes the tab. Listing photos are
  rendered by FB's JS *after* load (not in the initial HTML — verified), so a
  background HTML fetch won't work; the page must render.
- **`pageListingExtractor(maxPhotos, maxDescription, wantDetails)`**
  (injected, self-contained; formerly `pagePhotoExtractor`): collects `img`
  elements whose `alt` starts with "Product photo of" — this cleanly excludes
  similar-listing / "more from seller" images. Falls back to large (`≥500px`)
  fbcdn images for non-English UIs. Dedupes by the numeric photo id in the URL
  path, keeps the largest of each. Verified live (chair → 8 photos, iPhone →
  2). With `wantDetails` it also scrapes the description / detail lines /
  seller for the chat — see [chat.md](chat.md).
- Falls back to the search-card thumbnail if the item page yields nothing.
- Photos are capped at 6 (`MAX_INSPECT_PHOTOS`; 4 for Nano) and passed as
  neutral `{type:"image", url}` parts plus the listing text. Claude receives
  them as URL sources (Anthropic fetches fbcdn server-side); Gemini and Nano
  get the bytes fetched by the extension. Progress events
  (`stage: "photos"` → `"vision"`) drive the UI. Result carries `photoCount`.
- Schema: `INSPECT_SCHEMA` → `{ is_catch, confidence, condition_grade, flaws[], summary, recommendation }`.
- Defaults: Claude `claude-sonnet-4-6`, Gemini `gemini-3.8-flash`. Nano only if
  the device's Prompt API supports image input.

## `cmd: "chat"`

`chatListing()` — per-listing follow-up questions with the provider's
**inspect** model via `generateText()`. On the first turn it opens the item
page once (`fetchListingContext`, progress `stage: "details"`) and returns
the scraped `context` for the UI to pass back on later turns; then
`stage: "thinking"` and, for Gemini, streamed `stage: "delta"` chunks. Full
description in [chat.md](chat.md); provider specifics (Gemini Google Search
grounding + citations, Nano session shape) in [providers.md](providers.md).

## `cmd: "status"`

`providerStatus()` → `{ provider, label, ready, problem }`: key present for
Claude/Gemini; for Nano the Prompt API availability (`available` = ready;
`downloadable` / `downloading` / `unavailable` / `unsupported` map to
user-facing hints). Also reachable one-shot via `chrome.runtime.sendMessage`
(`{cmd:"status"}` and `{cmd:"nanoStatus"}`).

## Changing models

Model IDs come from `chrome.storage.local` (`cf_rankModel`, `cf_inspectModel`,
`cf_geminiRankModel`, `cf_geminiInspectModel`), set in the options page and
read by the worker itself; defaults are in `DEFAULTS` in `background.js`.

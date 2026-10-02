# API usage tab

Shows how many API calls the extension has made today, per model, so a
free-tier user can see how close they are to Google's daily cap. Gemini
exposes **no** "quota remaining" API (no headers, no endpoint), so the
extension counts its own calls; the user types the cap from
[aistudio.google.com/rate-limit](https://aistudio.google.com/rate-limit) once.

## Counting — `background.js`

- `recordUsage({ provider, model, kind, usage, status })` is called from every
  provider call site: `claudeRequest` (success + 429), `callGemini`
  (success + each 429, including the one that gets retried), `callGeminiText`
  (chat; usage is taken from the **last** SSE chunk's cumulative
  `usageMetadata`, kept on `acc.usage` by `geminiAccumulate`), `callNano` /
  `callNanoText` (requests only).
- Storage: `chrome.storage.local.cf_usage[day][provider][model] =
  { requests, in, out, thinking, errors429, kinds: { rank, inspect, chat } }`.
  A 429 increments `errors429` only — it is not a successful request.
- `day` = calendar date in **America/Los_Angeles** (`usageDayKey()`), because
  Google's free-tier daily quota resets at midnight Pacific. Last `USAGE_DAYS`
  (7) days are kept; older keys are pruned on every write.
- Writes go through a promise chain (`usageWriteChain`) so a chat turn during
  a scan can't lose an increment; failures are swallowed (bookkeeping never
  breaks a request).
- Token fields: Gemini `usageMetadata.promptTokenCount /
  candidatesTokenCount / thoughtsTokenCount`; Claude `usage.input_tokens /
  output_tokens`.

Regression test: `node test/usage-ledger.test.js`.

## View — `content.js` (`showUsage()`, `viewMode: "usage"`)

Gauge icon in the panel header (next to the history clock). Renders:

- Header bar: today's Pacific date and a countdown to the reset
  (`usageResetIn()`), plus a link to the AI Studio dashboard.
- One `.cf-usage-card` per model used today (sorted by requests): model,
  provider (`Catch Finder Cloud` for Pro proxy calls), big request count, `N × 429` chip if any, token line (in / out /
  thinking — hidden for Nano), kind chips, and an inline **daily cap** input.
  Caps persist as `cf_usageCaps[model]`; with a cap the card gets a bar and
  turns amber (`.cf-u-warn`) at ≥ 80 % and red (`.cf-u-over`) at ≥ 100 %.
  Nano cards show "on-device — no quota" instead of a cap.
- "Last N days — requests": one line per stored day, requests per model
  (provider-agnostic sum), today highlighted.
- Live: `chrome.storage.onChanged` re-runs `showUsage()` while the view is
  open, so counters climb during a scan and cap edits re-render immediately.

- **Recent errors**: the last `ERRORS_MAX` (12) provider errors written by
  `recordError()` in `background.js` (`cf_errors`): time, HTTP status, model,
  kind, request shape (endpoint, search tool on/off, thinking, photo count)
  and Google's own `error.message`. This is the first place to look when a
  scan/chat fails — it shows what the API actually said rather than the
  friendly mapping. **clear** empties the list.

Styles: `overlay.css` section "API usage view" (`.cf-usage-*`).

# Scraping & UI — `content.js`

Runs on `https://www.facebook.com/marketplace/*`. Injects the overlay, scrapes
the search, and calls the background worker.

## Scraping

**Verified live** against Facebook Marketplace (Tel Aviv, mixed Hebrew/English
titles, ₪ prices) — see "Live test findings" below.

- **`collectListings()`** drives the scroll+scrape loop. Facebook **virtualizes**
  the results grid: cards are removed from the DOM as they scroll out of view, so
  scraping once at the end would miss everything scrolled past. Instead this
  scrolls to the bottom (`SCROLL_PAUSE = 1500ms`), calls `scrapeListings()` on
  each tick, and **accumulates into a Map by id**. Stops after 4 stable
  accumulated counts, `MAX_SCROLLS = 40`, or `MAX_LISTINGS = 250`. Pacing is
  gentle to avoid tripping Facebook rate limits.
- **`scrapeListings()`** scrapes the currently-rendered DOM: finds
  `a[href*="/marketplace/item/"]`, dedupes by numeric item id, and per card:
  - `url` (path only, tracking query stripped), `id`
  - `image` (first `<img>` src) → used for deep inspect
  - `price` = first line matching `isPriceLine()` (`CURRENCY` symbol class covers
    `$ € £ ¥ ₩ ₹ ₪ ₺ ₽ ฿ ₴ ₦`, plus "Free" and bare `1,200`/`1200 kr` forms).
  - `title` / `location` from the **non-price** lines (after stripping badges
    like "Just listed"): title = first non-price line, location = last. A lone
    non-price line with a comma is treated as the location (title-less cards).

Anchor-based rather than class-name-based on purpose — Facebook rotates
obfuscated class names, but the item-link structure is stable.

### Live test findings (baked into the current code)

1. **Non-`$£€` currencies** (₪ etc.) — original regex missed them → `CURRENCY`
   symbol class now covers all common currencies.
2. **Grid virtualization** — cards recycle out of the DOM mid-scroll → switched
   from scrape-once to incremental accumulation (`collectListings`).
3. **Discount listings** show two price lines (current + strikethrough) → all
   price-like lines are filtered out before reading title/location, so a
   strikethrough price never lands in the title.

## UI (side panel)

- `buildPanel()` injects a fixed right-side panel (`.cf-panel`) plus a floating
  🎯 tab to reopen it. All CSS classes are namespaced `cf-` (`overlay.css`).
- Controls: search-intent input; two **scan-time** filters (below) and a
  **Max** picker; **Scan** button (becomes **Stop** while a scan runs); sort
  (best deal / price); and a “catches only” view filter.
- **Scan-time filters** (applied before scoring, so they also cut API cost):
  - **Skip free / ₪1** (default on) — drops placeholder / "contact for price"
    listings via `isPlaceholder()` (`Free`, or `priceNum(price) <= 1`).
  - **Only new** (default off) — skips listings already scanned for this search.
    Seen ids are stored in `chrome.storage.local` under `cf_seen[searchKey()]`
    (keyed by path + `query`, capped at 2000 ids). Every scan records all
    scraped ids, so a repeat scan only scores listings that appeared since. The
    **reset** link clears the seen set for the current search.
  - Both checkbox states persist (`cf_skipPlaceholder`, `cf_onlyNew`).
- **Max listings per scan** (`#cf-max`; options depend on tier — Free 25 /
  50 / 100 / 150, Pro adds All = `MAX_LISTINGS` 250; default **150**,
  persisted as `cf_maxListings`, rebuilt by `rebuildMaxPicker()`). The
  limit counts **eligible** listings — the scan-time filters are evaluated
  while scrolling (`collectListings(onTick, { limit, eligible })`), so
  "Max 25" stops auto-scrolling as soon as 25 scorable listings are in view
  instead of paging through the whole grid. The status line reads
  `Loading listings… (18/25)`. After scrolling the pool is
  `listings.filter(eligible).slice(0, limit)`; every scraped id is still
  recorded in `cf_seen`.
- **Free daily cap.** Before scrolling, `onScan()` reads
  `CF_TIERS.quota.state()`; at 0 remaining the scan button becomes the
  "Daily limit reached — Upgrade to Pro" CTA, otherwise the limit is capped
  to what's left and every progress tick says `· N left today`. After
  scoring, `quota.use(res.scored)`. Account bar + profile view are described
  in [tiers-and-ads.md](tiers-and-ads.md).
- **Stop button.** `onScan()` keeps an in-flight `scan = { aborted, job }`
  and `setScanning(true)` turns the scan button into a red-tinted **Stop**
  (`.cf-scan.cf-stop`) and disables the inputs. `abortScan()` sets the flag
  (the scroll loop checks `isAborted()` each tick → status "Stopped.") and,
  if scoring has started, calls `job.cancel()` — `runJob()` returns a promise
  with a `.cancel()` that posts `{cmd:"cancel"}` on the same port. The worker
  then resolves normally with `{ listings, partial: true, scored, total }`;
  the panel renders what was scored, shows "Stopped — 40 of 120 scored", and
  saves the partial scan to history. Pressing Stop between the two phases is
  handled too (the job is cancelled right after it's created). The popup's
  "scan" message is ignored while a scan is running.
- `render()` / `currentView()` sort + filter `ranked` and draw cards. Each card
  shows the **listing thumbnail** with a gradient **score badge** overlaid
  (tier-colored: hot / good / mid / low), title (🔥 if catch), price, location, a
  verdict **chip** + condition, reason, an **Open listing** link, and an
  **Inspect photos** button. Catch cards get an accent-tinted border.
- Modern dark theme (`overlay.css`): layered surfaces, hover lift on cards,
  gradient brand header, switch-style toggles, animated status/loading states,
  custom scrollbar. All classes namespaced `cf-`.
- `deepInspect()` runs Pass 2 for that listing and renders grade, confidence,
  a flaw list, and a recommendation inline (`renderInspectResult()`). The
  result is kept on the listing object (`r.inspect`) so it survives
  re-renders and is available to chat, and mirrored into the saved history
  entry (`persistInspectToHistory`).
- **Chat** button on every card opens a per-listing chat thread with the
  selected provider — third view mode `"chat"`. Cards with an existing thread
  show an accent-tinted button with a message count. Full description in
  [chat.md](chat.md) (UI section).
- View modes: `setMode("results" | "history" | "chat")` toggles the
  `cf-mode-chat` / `cf-list-chat` classes; chat hides the scan controls.
  Back from chat restores the results list's scroll position and status line.

## Messaging

`runJob(msg, onProgress)` opens a `catchfinder` port, forwards `progress`
events to the UI, and resolves on `result` / rejects on `error`. The popup can
also trigger a scan via `chrome.runtime.onMessage` (`type: "cf-scan"`).

The content script **never sends credentials or model ids** — the background
worker reads `cf_provider` / keys / models from `chrome.storage.local` itself
(see [options.md](options.md)). Messages:

- `{ cmd: "status" }` → `{ provider, label, ready, problem }`. `onScan()` runs
  this first via `checkStatus()`; if `!ready` it shows `problem` in the status
  line and stops. `label` (e.g. "Gemini", "Claude", "Chrome built-in AI") is
  cached in `providerLabel` and used in all user-facing copy ("Scoring N
  listings with Gemini…", "Inspecting 4 photos with Gemini…").
- `{ cmd: "rank", intent, listings }` → progress `{done, total}` → ranked array.
- `{ cmd: "inspect", intent, listing }` → progress `{stage, photoCount?}` →
  inspect result. Errors from the backend (e.g. "built-in model can't read
  images") are shown verbatim under the card as `Inspect failed: <message>`.
- `{ cmd: "chat", intent, listing, history, context }` → progress
  `{stage: "details" | "thinking" | "delta", text?}` → `{ reply, context,
  sources }`. See [chat.md](chat.md).

## Storage keys owned by content.js

| key | contents |
|---|---|
| `cf_intent`, `cf_skipPlaceholder`, `cf_onlyNew`, `cf_maxListings` | control state |
| `cf_usageCaps` | user-entered daily request caps per model (usage tab, see [usage.md](usage.md)); `cf_usage` itself is written by the worker |
| `cf_scanQuota`, `cf_account`, `cf_devTier` | owned by `tiers.js` — see [tiers-and-ads.md](tiers-and-ads.md) |
| `cf_seen[searchKey]` | ids already scanned per search (cap 2000) |
| `cf_history` | last 25 scans (`{ts, label, url, listings}`; listings carry `inspect` once deep-inspected) |
| `cf_chats` | per-listing chat threads (`{ [id]: {messages, context, updatedAt} }`, cap 50) |

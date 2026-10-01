# Chat on this listing

Per-listing follow-up chat with the selected provider (Gemini / Claude / Chrome built-in). Backend: `background.js`; UI: `content.js` + `overlay.css`.

## UI

Lives in `content.js` (section "Chat on this listing") with styles in
`overlay.css` (section "Chat on this listing", classes `cf-chat-*`, `cf-msg-*`,
`cf-typing*`).

### Entry point

- Every card has a **Chat** button (`.cf-chat-btn`, chat-bubble SVG icon) next
  to **Inspect photos**, both inside `.cf-card-btns`. If a thread already
  exists for that listing the button is accent-tinted (`.cf-has-thread`) and
  shows a message count pill (`.cf-chat-count`).
- Clicking it calls `openChat(r)` with the ranked listing object `r` itself —
  so `r.inspect` (deep-inspect result, see below) travels with it.

### View (`viewMode: "chat"`)

`setMode("chat")` adds `cf-mode-chat` to the panel (hides the scan controls so
the thread gets the height) and `cf-list-chat` to the list (turns it into a
fixed-height flex column). `buildChatView()` renders:

- **Header**: back button, listing thumbnail, title (`dir="auto"`), price,
  score badge (same `cf-s-*` tiers as cards), an **Open** link to the listing,
  and a **Clear chat** (trash) button that deletes the stored thread.
- **Message list** (`.cf-chat-msgs`): user bubbles right/accent, assistant
  bubbles left/surface. Every bubble has `dir="auto"` + `unicode-bidi:
  plaintext` so Hebrew replies align right.
- **Composer**: auto-growing textarea (`dir="auto"`, max 120px) + send button.
  Enter sends, Shift+Enter inserts a newline; input, send and clear are
  disabled while a reply is in flight. Keydown propagation is stopped so
  Facebook's hotkeys don't fire while typing.
- **Empty thread**: a one-line hint plus suggested-question chips
  (`CHAT_SUGGESTIONS`: "What should I ask the seller?", "Is this a fair
  price?", "Known issues with this model?", "Give me a negotiation tip").
  A chip sends that text as the first message.

### Sending a turn

`sendChat(text)` appends `{role:"user", text, ts}` to the thread, saves it,
then `requestReply()` runs the port job via the shared `runJob()`:

```
{ cmd: "chat", intent, listing: r, history, context }
```

- `history` = last `CHAT_HISTORY_SENT` (20) messages as `{role, text}`, oldest
  first; the last item is the new question.
- `context` = `thread.context` (whatever the backend returned in
  `data.context` last time) or `null` on a fresh thread.
- Progress: `stage:"details"` → indicator "Reading the listing…";
  `stage:"thinking"` → "Thinking…" (animated dots); `stage:"delta"` →
  `text` is appended to a live streaming bubble (`.cf-msg-stream`, rendered
  through the same markdown pass on every chunk). Before the first progress
  event the indicator is guessed from whether `context` exists.
- Result: `data.reply` is stored as an assistant message with `data.sources`
  and, when `data.fallback` is true, `model` (rendered as a small
  "answered by <model>" note via `fallbackHtml()` — see the Gemini model
  ladder in [providers.md](providers.md));
  `data.context` (if present) is stored on the thread for later turns. If
  `reply` is empty but deltas streamed, the streamed text is used.
- Error (port `error` or disconnect): an error bubble with **Retry**.
  Retry re-runs `requestReply()` with the same history — the question isn't
  duplicated. A thread restored whose last message is a user message (e.g.
  the panel was closed mid-turn) shows the same Retry bubble.
- Leaving the view mid-flight (back / history / scan) is safe: the in-flight
  turn still saves its reply to the thread; UI updates are guarded by
  `chat === session`.

### Rendering replies safely

`renderMd()` escapes everything first (`esc()`), then applies a minimal
markdown pass: `**bold**`, `` `code` ``, `- ` / `* ` / `• ` bullet lines →
`<ul>`, blank line → small gap, other lines → block. Links are handled in a
single regex pass (so a bare-URL match never lands inside an href it just
created): `[label](https://…)` and bare `http(s)://` URLs become
`<a target="_blank" rel="noopener">`; any other scheme stays plain text.
Trailing punctuation is kept out of bare URLs. User messages are plain
escaped text with `<br>` line breaks. `sources` (`[{title,url}]`, http(s)
only, max 6) render as small links under the reply (`.cf-chat-sources`).

### Persistence

`chrome.storage.local.cf_chats = { [listingId]: { messages, context, updatedAt } }`
(`messages` = `{role, text, ts, sources?}`). `saveThread()` stamps
`updatedAt` and drops the oldest threads beyond `CHATS_MAX` (50). An
in-memory mirror `chatsCache` is loaded at init and kept in sync via
`chrome.storage.onChanged`, so `renderCard()` can show thread indicators
synchronously. Reopening a listing's chat restores its thread; **Clear chat**
deletes the key.

### Back navigation & inspect results

- `openChat()` snapshots `listEl.scrollTop` and the status line;
  `closeChat()` calls `render()` (which redraws whatever `ranked` currently
  holds — including a loaded history entry's listings), restores the scroll
  position and status text.
- `deepInspect()` now stores its result as `r.inspect`, re-renders it on
  cards via `renderInspectResult()` (so it survives sort/filter re-renders),
  and mirrors it into the matching saved scan through
  `persistInspectToHistory(currentHistoryTs, id, res)`. `currentHistoryTs`
  is set when a scan is saved or a history entry is loaded.

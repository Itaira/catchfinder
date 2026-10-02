# Settings page — `options.html` / `options.js`

Provider picker + per-provider configuration. Everything is stored in
`chrome.storage.local`; the background worker reads it directly (the content
script never touches keys — see [scraping-and-ui.md](scraping-and-ui.md)).

## Theme

Styled with the same CSS tokens as the overlay panel (`:root` block at the top
of `options.html`: `--cf-bg`, `--cf-surface`, `--cf-surface-2`, `--cf-line*`,
`--cf-text*`, `--cf-accent #7c74ff`, `--cf-accent-soft`). The selected
provider card uses the accent border + soft accent fill; inputs get the
accent focus ring. `popup.html` carries the same tokens. Header = logo
(`icons/icon48.png`) + title, no emoji.

## Tier-aware bits

- `tiers.js` is loaded before `options.js`. `applyTier()` runs at load and on
  every tier change: Pro dims the provider picker (`.providers.dimmed`) and
  shows the note "Pro uses Catch Finder Cloud…"; Free mounts the `settings`
  ad slot (`#settings-ad`, house creative; its CTA reveals a short note —
  the real upgrade flow lives in the panel's profile view).
- **Developer** card (`#devRow`) with a "Force Pro tier" checkbox, shown only
  when the manifest's `version_name` contains `dev`; it writes/removes
  `cf_devTier`. See [tiers-and-ads.md](tiers-and-ads.md).

## Provider picker

Three radio cards at the top (`.provider`, selected state via `.selected`
toggled in JS); only the matching `.section` card is shown:

| Provider | `cf_provider` | Section | Fields |
|---|---|---|---|
| Gemini — free key (recommended) | `"gemini"` | `#section-gemini` | `cf_geminiKey`, `cf_geminiRankModel` (`gemini-3.5-flash-lite` default, `gemini-3.1-flash-lite`, `gemini-2.5-flash-lite`), `cf_geminiInspectModel` (`gemini-3.8-flash` default, `gemini-3.5-flash`, `gemini-2.5-flash`) — see [providers.md](providers.md). Step-by-step "get a key at aistudio.google.com/apikey" hint and a note that free-tier prompts may be used to improve Google's models. |
| Claude — API key | `"claude"` | `#section-claude` | `cf_apiKey`, `cf_rankModel`, `cf_inspectModel` (unchanged ids/defaults). |
| Chrome built-in — on-device | `"nano"` | `#section-nano` | No key. Status line + **Download on-device model** button. Warns that Deep inspect may be unavailable. |

`cf_intent` (default search intent) lives in its own card below and applies to
every provider. **Save** writes `cf_provider` plus all seven field keys in one
`storage.local.set`, regardless of which section is visible, so switching
providers never loses the other providers' keys.

## Default / migration rule

On load, if `cf_provider` is not one of the three values: use `"claude"` when
`cf_apiKey` is non-empty (existing users keep working), otherwise `"gemini"`.
This mirrors the rule the background worker applies.

## Chrome built-in (Gemini Nano) setup

- `refreshNanoStatus()` runs whenever the Nano card is shown. It first asks the
  worker with `chrome.runtime.sendMessage({cmd:"nanoStatus"})` →
  `{availability, detail?}`. If the worker doesn't answer (mid-reload, or the
  handler isn't implemented), it falls back to `LanguageModel.availability()`
  from the page itself, and to `"unsupported"` when `LanguageModel` is
  undefined.
- Availability → status line: `available` (green, button reads "Model ready"),
  `downloadable` / `downloading` (amber, button enabled), `unavailable` /
  `unsupported` (red, button disabled).
- The download button calls `LanguageModel.create({ monitor(m) { … } })`
  directly from the options page — a user gesture is required to trigger the
  model download. `downloadprogress` events drive a progress bar (handles both
  the 0..1 `loaded` form and the bytes `loaded/total` form). On success the
  session is destroyed and the status is re-queried; failures show
  `Download failed: <message>`.

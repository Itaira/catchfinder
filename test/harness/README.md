# DOM test harness

The extension's UI (content script, tiers, options page, popup) runs here
against a stubbed `chrome.*` API and a fake Marketplace grid, so behavior can
be asserted without loading the real extension.

Serve the repo root and open the pages in Chrome:

```bash
python3 -m http.server 8765 --bind 127.0.0.1   # from the repo root
```

- `http://127.0.0.1:8765/test/harness/index.html` — panel on a fake search
  (signed in as "Ada", Free). `?signedout=1` starts at the sign-in gate;
  `?seed=<json>` merges extra `chrome.storage.local` keys (e.g. a quota).
- `http://127.0.0.1:8765/test/harness/options-stub.html` — options page.
- `http://127.0.0.1:8765/test/harness/popup-stub.html` — toolbar popup.
- `http://127.0.0.1:8765/test/harness/showcase.html?state=results|list|catch|chat|pro|signin`
  — the panel with a caption column, used by `scripts/screenshots.mjs` for
  the store and site images (`&panelOnly=1` hides the caption). `?state=demo` loops four
  searches forever (types the hunt, scans, holds on the results) for
  `scripts/record-demo.mjs`.
- `http://127.0.0.1:8765/test/harness/promo.html` — the 440×280 promo tile.

Each `t*-asserts.js` returns `{ pass: [...], fail: [...] }`. Run one in the
page's DevTools console (or via browser automation):

```js
await eval(await fetch('/test/harness/t5-asserts.js', { cache: 'reload' }).then(r => r.text()))
```

| Script | Page | Covers |
|---|---|---|
| `t4-asserts.js` | index | Max picker + account bar basics |
| `t4b-asserts.js` | index `?seed={"cf_scanQuota":{"day":"<today>","used":230}}` | free cap, limit CTA, Pro flag |
| `t4c-asserts.js` | index `?seed={"cf_scanQuota":{"day":"<today>","used":100}}` | failed scan counts nothing |
| `t5-asserts.js` | index | ad placements |
| `t6-asserts.js` | index | profile view |
| `t9-asserts.js` | index | profile → worker commands |
| `fix-asserts.js` | index | midnight unlock, tier change mid-scan, profile ↔ chat |
| `t10-asserts.js` | index `?signedout=1` | sign-in gate |
| `popup-asserts.js` | popup-stub | popup sign-in gate |

Hard-reload assets (`fetch(f, {cache:'reload'})`) after editing extension files;
the dev server sends no cache headers.

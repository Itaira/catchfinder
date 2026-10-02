# Website, images and release scripts

The public site is static HTML on Vercel (project `catchfinder`,
https://catchfinder.vercel.app). It serves the landing page, the legal pages
Paddle and the Chrome Web Store require, and the Paddle checkout page.

## Pages (`site/`)

| Page | Purpose |
|---|---|
| `index.html` | Landing page. Z-pattern hero ("The real deals in your search, *first.*") with a real panel screenshot, a numbers strip (150 / 6 / 250), alternating how-it-works steps 01–03, a Free vs Pro comparison table, an FAQ (`<details>`), and a footer with the legal links and the Meta non-affiliation line. The CTAs point at `#pricing` with "Coming soon to the Chrome Web Store" until the store URL exists. |
| `privacy.html` | Privacy Policy: operator line (Itai Raviv, an individual in Israel), a data table per tier, processors (Supabase eu-west-1, Google, Anthropic, Paddle, Vercel), the permitted ads/data-sharing section (no sale of data, no personalized ads, contextual ads and affiliate disclosure only), retention and 30-day deletion, rights, children under 16, and the Chrome Web Store Limited Use statement. |
| `terms.html` | Terms of Service: Paddle as merchant of record and its buyer terms, fair use, AI-estimate disclaimer, Israeli law. |
| `refund.html` | 14-day full refund. A refund also cancels the subscription. |
| `checkout.html` | Paddle **Default payment link**. Paddle.js auto-opens the overlay for `?_ptxn=`. `PADDLE_ENV` / `PADDLE_CLIENT_TOKEN` are sandbox values until launch ([launch-checklist.md](launch-checklist.md) §1). |
| `thanks.html` | After checkout. |

Design: dark and editorial, built to avoid the look of a generic template. Instrument Serif headlines with Geist body text, **self-hosted** in `site/fonts/` (Latin subset, OFL texts alongside) so no visitor IPs go to Google, a single violet accent, and `style.css` shared by every page. Responsive breakpoints at 900 px and 420 px.

Contact address: currently the personal Gmail, flagged for replacement on the
checklist (§4).

Deploy: `cd site && vercel deploy --prod --yes`.

## Images (`site/img/`)

- `store-<state>.png` (1280×800, the Web Store screenshots) and `panel-<state>.png` (800×1600, the panel alone at 2x, used on the landing page) come from `node scripts/screenshots.mjs`. It serves the repo on :8766, drives headless Chrome over the DevTools protocol, and loads `test/harness/showcase.html?state=results|list|catch|chat|pro|signin`. That page runs the real `content.js` against a stubbed `chrome.*` with 12 made-up Tel Aviv listings.
- `thumbs/*.jpg`: CC0 product photos from Openverse (credits in `img/CREDITS.md`).
- `promo-440x280.png`: the Web Store small promo tile, rendered from `test/harness/promo.html` with `page-shot.mjs` at 2x and downscaled.

## Scripts

| Script | What it does |
|---|---|
| `node scripts/screenshots.mjs` | Regenerates the store and panel images (above). |
| `node scripts/page-shot.mjs <url> <width> <out.png>` | Full-page capture with mobile emulation below 600 px. Waits for lazy images and reports `horizontalOverflow`. Use it to check the site at 1440 and 390 px. |
| `python3 scripts/check-site.py` | Checks that every relative `href`/`src` in `site/*.html` resolves, every `#anchor` exists, and every page links to privacy, terms and refund. Exits non-zero on any failure. |
| `python3 test/site-copy.test.py` | Pins legal and disclosure copy to what the code does: what the policy says is sent where, no Google Fonts, the IP/log disclosure, the Web Store data answers, and the OAuth consent-screen checklist step. Update it when data handling changes. |
| `sh scripts/package.sh [outdir]` | Builds the Web Store zip `dist/catch-finder-<version>.zip` from the runtime files only. It strips `version_name` and `key`, and refuses if a `REPLACE-`/`REPLACE_` placeholder remains or `test/run-all.sh` fails. Tested by `sh test/package.test.sh`. |

The store listing text is in [store-listing.md](store-listing.md).

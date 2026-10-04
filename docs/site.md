# Website, images and release scripts

The public site is static HTML on Vercel (project `catchfinder`,
https://catchfinder.vercel.app). It serves the landing page, the legal pages
Paddle and the Chrome Web Store require, and the Paddle checkout page.

## Pages (`site/`)

| Page | Purpose |
|---|---|
| `index.html` | Landing page, modeled on nomadpoint.app (light, clean, Apple-like) in white and violet. A violet **announcement bar**, then a floating frosted-glass **pill nav** (sticky; `main.js` adds `.scrolled` for a stronger shadow). **Hero:** split layout. The left side has a heavy headline "Hunt the best deals" with a **rotating line** (`.rotator`: "on Marketplace. / on bikes. / on sofas. / on film cameras. / on everything.", blurring between words), a lede, the store-badge-style CTA (`.badge`, "Free for Chrome / Get Catch Finder"), "No credit card · Coming soon to the Chrome Web Store" and two underlined links. The right side shows the real panel screenshot in a frosted bezel (`.device`) over faint concentric rings, with three floating glass chips. Behind it all sits a ghosted, blurred, rotated grid of listing thumbnails (`.hero-bg`, masked clear around the copy), playing the role of the reference's faint map. Then come the **statement** (words sharpen from blur and light up as it scrolls), the glass numbers cards, and four sticky **feature films** (`.film`, `#how`): Scan any search / Check the photos / Ask before you message / "Rank it with Gemini. Claude. Chrome's AI." (the rotator drives the selected row of an HTML provider-picker card). Each film is 170vh with a sticky 100vh stage, and `main.js` sets `--vis` so the copy and art fade, rise and unblur in, then out. That only happens on screens wider than 900 px without reduced motion; otherwise they stack statically. After that: **pricing** as two glass cards (Free / Pro in a violet gradient) over blurred violet light, the FAQ as glass cards on a lavender wash, a closing CTA ("Don't be the one who overpays.") over a blurred orb, and the footer. Other blocks fade up from a blur as they enter (IntersectionObserver). With `prefers-reduced-motion` or no JS, everything is static and visible. |
| `privacy.html` | Privacy Policy: operator line (Itai Raviv, an individual in Israel), a data table per tier, processors (Supabase eu-west-1, Google, Anthropic, Paddle, Vercel), the permitted ads/data-sharing section (no sale of data, no personalized ads, contextual ads and affiliate disclosure only), retention and 30-day deletion, rights, children under 16, and the Chrome Web Store Limited Use statement. |
| `terms.html` | Terms of Service: Paddle as merchant of record and its buyer terms, fair use, AI-estimate disclaimer, Israeli law. |
| `refund.html` | 14-day full refund. A refund also cancels the subscription. |
| `checkout.html` | Paddle **Default payment link**. Paddle.js auto-opens the overlay for `?_ptxn=`. `PADDLE_ENV` / `PADDLE_CLIENT_TOKEN` are sandbox values until launch ([launch-checklist.md](launch-checklist.md) §1). |
| `thanks.html` | After checkout. |

Design: white (`--bg #fbfbfd`) and violet, with frosted glass (`--glass`, `--blur`: translucent white with `backdrop-filter`) over soft blurred violet light. The violet comes in two shades: `--brand #7c74ff` (the logo color) for decoration, and `--accent #5b50e6` for text and buttons (5.6:1 on white). Headlines are Geist 800 with tight tracking (-0.035em). Geist is the only font, a variable font (100–900) **self-hosted** in `site/fonts/` (Latin subset, OFL text alongside) so no visitor IPs go to Google. `style.css` is shared by every page, so the legal, checkout and thanks pages get the same pill nav and light theme. Responsive breakpoints are at 900 px and 420 px (at 420 px `.wrap` sets only `padding-inline`, so it doesn't wipe the film sections' vertical padding).

Logo: `favicon.svg` is the site's copy of `brand/logo.svg`. It's a purple tile (#8F88FF → #7C74FF) with a white magnifying lens whose handle ends in a fishing hook, and a sparkle inside. The PNGs are rendered from it with `node scripts/render-svg.mjs` (transparent background): `favicon-32.png`, `logo.png` (128, used in the header and footer) and `apple-touch-icon.png` (180, full square, rendered from a copy with `rx="0"`). Every page links the SVG icon, the 32 px PNG fallback and the apple-touch icon. The extension uses the same mark: its icons are rendered from `brand/logo.svg`, and `content.js` inlines it (see [main.md](main.md)). The store screenshots and promo tile were regenerated with it.

Contact address: currently the personal Gmail, flagged for replacement on the
checklist (§4).

Deploy: `cd site && vercel deploy --prod --yes`.

## Images (`site/img/`)

- `store-<state>.png` (1280×800, the Web Store screenshots) and `panel-<state>.png` (800×1600, the panel alone at 2x, used on the landing page) come from `node scripts/screenshots.mjs`. It serves the repo on :8766, drives headless Chrome over the DevTools protocol, and loads `test/harness/showcase.html?state=results|list|catch|chat|pro|signin`. That page runs the real `content.js` against a stubbed `chrome.*` with 12 made-up Tel Aviv listings.
- `thumbs/*.jpg` (240 px, the ghosted hero grid) and `photos/*.jpg` (640 px, unused since the light redesign): CC0 product photos from Openverse (credits in `img/CREDITS.md`).
- `promo-440x280.png`: the Web Store small promo tile, rendered from `test/harness/promo.html` with `page-shot.mjs` at 2x and downscaled.

## Scripts

| Script | What it does |
|---|---|
| `node scripts/screenshots.mjs` | Regenerates the store and panel images (above). |
| `node scripts/render-svg.mjs <in.svg> <size> <out.png> […]` | Rasterizes an SVG to transparent PNGs at the given sizes (headless Chrome). Used for the site icons. |
| `node scripts/page-shot.mjs <url> <width> <out.png>` | Full-page capture with mobile emulation below 600 px. Waits for lazy images and reports `horizontalOverflow`. Use it to check the site at 1440 and 390 px. |
| `python3 scripts/check-site.py` | Checks that every relative `href`/`src` in `site/*.html` resolves, every `#anchor` exists, and every page links to privacy, terms and refund. Exits non-zero on any failure. |
| `python3 test/site-copy.test.py` | Pins legal and disclosure copy to what the code does: what the policy says is sent where, no Google Fonts, the IP/log disclosure, the Web Store data answers, and the OAuth consent-screen checklist step. Update it when data handling changes. |
| `sh scripts/package.sh [outdir]` | Builds the Web Store zip `dist/catch-finder-<version>.zip` from the runtime files only. It strips `version_name` and `key`, and refuses if a `REPLACE-`/`REPLACE_` placeholder remains or `test/run-all.sh` fails. Tested by `sh test/package.test.sh`. |

The store listing text is in [store-listing.md](store-listing.md).

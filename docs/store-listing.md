# Chrome Web Store listing

Everything to paste into the Chrome Web Store developer dashboard for Catch
Finder. Images come from `node scripts/screenshots.mjs` (screenshots) and
`test/harness/promo.html` (promo tile). See [launch-checklist.md](launch-checklist.md)
for the account and payment steps around it.

The name avoids "Facebook" (Meta trademark). The descriptions use it only to
say what the extension works with.

## Store listing tab

**Name:** Catch Finder — Marketplace Deal Finder

**Summary** (132 characters max; this one is 126):

> Ranks every listing in a Facebook Marketplace search by how good a deal it is, and checks the photos for flaws before you buy.

**Category:** Shopping
**Language:** English

**Description:**

```
Catch Finder reads every listing in a Facebook Marketplace search, compares each asking price with what the item costs new, and puts the genuine bargains on top, with a one-line reason for every score.

HOW IT WORKS
• Search Marketplace as usual and open the Catch Finder panel.
• Press Scan. It scrolls the results for you and reads every listing.
• Listings come back ranked by deal score, with the estimated price new, the discount and a short reason.
• Placeholder prices (₪1, $1, "free") are skipped, and listings you've already seen can be hidden so the next scan only scores what's new.

CHECK THE PHOTOS
Inspect photos opens a listing's full gallery and looks for what sellers leave out: rust, scratches, missing parts, wear. You get a condition grade, the flaws it found and a recommendation before you send a message.

ASK BEFORE YOU MESSAGE
Chat about any listing: what to ask the seller, whether the price is fair, known problems with the model, what to offer. It already knows the title, price, description and photos.

PLANS
• Free: 250 listings a day. Use your own free Gemini API key, a Claude key, or Chrome's built-in on-device model. Small, clearly labeled ads.
• Pro ($4.99/month): 5,000 listings a day, AI included with nothing to set up, no ads. Cancel anytime; full refund within 14 days. Payments are handled by Paddle, our merchant of record.

Sign in with Google is required for both plans.

WHAT IT DOESN'T DO
Catch Finder never posts, messages sellers or acts on your Facebook account, and never asks for your Facebook password. It only reads the Marketplace page you're on and the listings you choose to inspect.

Scores are AI estimates: read a high score as "worth a closer look", not a guarantee.

Works with any Marketplace region, listings in English and Hebrew, and prices in any currency.

Catch Finder is not affiliated with, endorsed by or sponsored by Meta Platforms or Facebook.

Privacy policy: https://catchfinder.vercel.app/privacy.html
Support: itai.raviv1@gmail.com
```

**Graphic assets:**

| Asset | File | Size |
|---|---|---|
| Store icon | `icons/icon128.png` | 128×128 |
| Screenshot 1: ranked results | `site/img/store-results.png` | 1280×800 |
| Screenshot 2: photo inspection | `site/img/store-catch.png` | 1280×800 |
| Screenshot 3: listing chat | `site/img/store-chat.png` | 1280×800 |
| Screenshot 4: Pro | `site/img/store-pro.png` | 1280×800 |
| Screenshot 5: sign-in | `site/img/store-signin.png` | 1280×800 |
| Small promo tile | `site/img/promo-440x280.png` | 440×280 |

**Official URL / homepage:** https://catchfinder.vercel.app
**Support URL:** mailto:itai.raviv1@gmail.com (replace with a dedicated support address before launch; see the checklist)

## Privacy practices tab

**Single purpose:**

> Catch Finder helps people shopping on Facebook Marketplace find good deals: it ranks the listings in the search they are viewing by deal quality and lets them inspect and ask about individual listings.

**Permission justifications:**

| Permission | Justification |
|---|---|
| `storage` | Saves the user's settings, AI provider choice and API key, their account session, the daily scan counter and scan results. |
| `unlimitedStorage` | Keeps the list of listings already seen and recent results across many searches, which can exceed the default 10 MB quota with long histories. |
| `activeTab` | Lets the toolbar popup start a scan on the Marketplace tab the user is looking at. |
| `scripting` | Reads a listing's full description and photo gallery from its page when the user clicks Inspect photos or Chat. |
| `tabs` | Opens a listing in a background tab to read its full details for Inspect/Chat, waits for it to load and closes it; opens the checkout and subscription-management pages. |
| `offscreen` | Runs Chrome's built-in on-device AI model (Prompt API), which needs a document context and is unavailable in the service worker. |
| `identity` | Sign in with Google (required to use the extension) via `chrome.identity.launchWebAuthFlow`. |
| `alarms` | Refreshes the user's subscription status every 15 minutes so a Pro upgrade or cancellation takes effect without reopening the extension. |

**Host permission justifications:**

| Host | Justification |
|---|---|
| `https://*.facebook.com/*` | The extension's panel runs on Marketplace search pages and reads listing details from Marketplace item pages. |
| `https://*.fbcdn.net/*` | Downloads listing photos (served from Facebook's image CDN) so the AI can inspect them for flaws. |
| `https://generativelanguage.googleapis.com/*` | Free plan: sends listing text and photos to Google's Gemini API with the user's own API key. |
| `https://api.anthropic.com/*` | Free plan: sends listing text and photos to Anthropic's Claude API when the user chooses Claude and supplies their own key. |
| `https://*.supabase.co/*` | Catch Finder's own backend: sign-in, account and subscription status, and Pro AI requests. |

**Remote code:** No, I am not using remote code. (All JavaScript ships in the package; network calls return JSON data only.)

**Data usage — what the extension collects:**

| Data type | Collected? | What |
|---|---|---|
| Personally identifiable information | Yes | Google account email, name and profile photo URL, for sign-in, the account bar and the subscription. |
| Authentication information | Yes | Session tokens for the Catch Finder account (stored locally). Free-plan API keys stay in local storage and go only to the provider they belong to. |
| Website content | Yes | Text and photos of the Marketplace listings the user scans or inspects, sent to the AI provider to score them. On Pro they pass through our backend and are not stored. |
| Personal communications | Yes | The questions the user types into a listing chat. They go to the AI provider (through our backend on Pro) to answer them, and aren't stored on our servers. |
| Health, financial and payment, location, web history, user activity | No | Payment details are collected by Paddle on its own checkout, never by the extension. |

**Certifications** (tick all three):

- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

**Privacy policy URL:** https://catchfinder.vercel.app/privacy.html

## Distribution tab

- Visibility: Public
- Regions: All regions
- Payments: Free item (the Pro subscription is sold through Paddle on the website, not the Web Store).
- Trader declaration: Trader (the Pro plan is paid). See the checklist for the name/address/phone that will be shown publicly in the EU.

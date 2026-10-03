# Publish to-do

The order of what's left before Catch Finder goes live. Details for each step
(dashboard paths, exact values, commands) are in
[launch-checklist.md](launch-checklist.md). Tick items off as they're done.

## 1. Now: security and blockers
- [ ] Rotate the keys pasted into the development chat: the Supabase access token (`sbp_fc8d…`), the Paddle sandbox API key (`…_AJh`) and the Gemini key (`AQ.Ab8R…`). Set new values with `! supabase secrets set NAME=value` (no space after `=`).
- [ ] Add Gemini credits or switch the AI Studio project to postpaid billing, and set a budget alert. Pro scans fail until this is done.
- [ ] Run one real Pro scan, inspect and chat end to end.

## 2. Identity
- [ ] Dedicated support email to replace `itai.raviv1@gmail.com` on the site and in the store listing.
- [ ] Business address and phone for the Web Store trader declaration. They're shown publicly in the EU, so use a business address or PO box, not your home.
- [ ] Optional: register an *osek patur* for Paddle payouts and taxes. Ask an accountant.

## 3. Paddle live
- [ ] Business verification, then website approval for the site.
- [ ] Live product ($4.99/month, no trial), API key, webhook destination, default payment link and client token.
- [ ] `PADDLE_ENV=production` and the live keys in the function secrets; set the live client token and `PADDLE_ENV = "production"` in `site/checkout.html`, then redeploy the site.
- [ ] Buy Pro with a real card, then refund yourself. Check the badge flips to PRO and back.

## 4. Google sign-in
- [ ] Publish the OAuth consent screen ("In production"). While it's in Testing, only listed test users can sign in.

## 5. Chrome Web Store
- [ ] Developer account ($5, 2-step verification on).
- [ ] `sh scripts/package.sh`, upload `dist/catch-finder-1.3.0.zip`, and fill in the listing from [store-listing.md](store-listing.md), with the 5 screenshots and the promo tile.
- [ ] Add the store-assigned extension ID's redirect (`https://<store-id>.chromiumapp.org/*`) to Supabase, and set `ALLOWED_ORIGIN=chrome-extension://<store-id>`.
- [ ] Submit for review (usually a few days).
- [ ] After approval: replace "Coming soon to the Chrome Web Store" and the CTA links on the site with the store URL.

## 6. Recommended, not blocking
- [ ] Legal review of the Privacy, Terms and Refund pages.
- [ ] Optional custom domain instead of catchfinder.vercel.app.

## Code backlog (Claude can do these anytime)
- [ ] `package.sh`: make a relative output folder work, and warn before packaging uncommitted changes.
- [ ] Remove dead code: the unreachable profile sign-in branches and the no-op `applyGate()` in `afterScan`.
- [ ] Affiliate ad source (the slots exist; the source is a stub).
- [ ] Server-side Free cap (the 250/day limit is enforced only in the extension today).

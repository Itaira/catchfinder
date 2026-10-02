// Task 5: ad placements. Fresh page (no seed), Max 25 → stub scores 25 listings.
(async () => {
  const out = { pass: [], fail: [] };
  const ok = (n, c) => (c ? out.pass : out.fail).push(n);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const ads = (sel = '.cf-ad') => document.querySelectorAll(sel).length;
  const $ = (s) => document.querySelector(s);
  ok('prescan ad before first scan', ads('#cf-list .cf-ad[data-placement="prescan"]') === 1);
  document.querySelector('#cf-max').value = '25';
  document.querySelector('#cf-scan').click();
  for (let i = 0; i < 60 && !/Done|Stopped|Error/.test(document.querySelector('#cf-status').textContent); i++) await sleep(300);
  ok('25 scored', /Done — 25 scored/.test(document.querySelector('#cf-status').textContent));
  ok('no prescan ad after results', ads('[data-placement="prescan"]') === 0);
  ok('results ads: 5 (after every 5th card): ' + ads('#cf-list .cf-ad[data-placement="results"]'), ads('#cf-list .cf-ad[data-placement="results"]') === 5);
  const kids = [...document.querySelector('#cf-list').children];
  ok('6th child is an ad', kids[5] && kids[5].classList.contains('cf-ad'));
  ok('no inline listing ads (affiliate stubbed)', ads('.cf-ad-inline') === 0);
  ok('ads are labeled', [...document.querySelectorAll('.cf-ad-label')].every(l => l.textContent === 'Catch Finder'));
  // filter to few cards → no ads
  const co = document.querySelector('#cf-catches'); co.checked = true; co.dispatchEvent(new Event('change'));
  await sleep(100);
  const cards = ads('#cf-list .cf-card');
  ok('catches-only view: ads = floor(cards/5): cards ' + cards + ' ads ' + ads('#cf-list .cf-ad'), ads('#cf-list .cf-ad') === Math.floor(cards / 5));
  co.checked = false; co.dispatchEvent(new Event('change')); await sleep(100);
  // chat: two house ads at the bottom
  document.querySelector('.cf-chat-btn').click(); await sleep(300);
  const chatAds = [...document.querySelectorAll('.cf-chat-ads .cf-ad')];
  ok('chat: 2 ads', chatAds.length === 2);
  ok('chat: different titles', chatAds.length === 2 && chatAds[0].querySelector('.cf-ad-title').textContent !== chatAds[1].querySelector('.cf-ad-title').textContent);
  ok('chat ads inside message scroll area', chatAds.length === 2 && !!chatAds[0].closest('.cf-chat-msgs'));
  // CTA opens profile (stub for now: status text or profile view)
  if (chatAds[0]) { chatAds[0].querySelector('.cf-ad-cta').click(); await sleep(200); }
  ok('CTA triggers openProfile', /Account/.test(document.querySelector('#cf-status').textContent) || !!document.querySelector('.cf-profile'));
  // tier flip → no ads, without rescanning
  await chrome.storage.local.set({ cf_devTier: 'pro' }); await sleep(300);
  ok('pro: zero ads anywhere', ads() === 0);
  await chrome.storage.local.remove('cf_devTier'); await sleep(300);
  if ($('.cf-profile-back')) { $('.cf-profile-back').click(); await sleep(300); } // CTA opened the profile (no ads there by design)
  ok('free again: ads return (back in chat): ' + ads(), ads() > 0 && !!$('.cf-chat'));
  return out;
})()

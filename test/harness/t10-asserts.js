// Sign-in gate. Open index.html?signedout=1 (fresh page).
(async () => {
  const out = { pass: [], fail: [] };
  const ok = (n, c) => (c ? out.pass : out.fail).push(n);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  const shown = (el) => !!el && getComputedStyle(el).display !== 'none' && !el.hidden;
  const gate = () => $('#cf-gate');
  const gated = () => shown(gate()) && ['.cf-controls', '#cf-status', '#cf-list', '#cf-account'].every((s) => !shown($(s)));
  window.__cmds = [];

  ok('signed out → only the gate is shown', gated());
  ok('header keeps the brand + close, hides the other buttons', shown($('#cf-hide')) && !shown($('#cf-usage')) && !shown($('#cf-history')) && !shown($('#cf-settings')));
  const links = [...gate().querySelectorAll('a')].map((a) => a.href + '|' + a.target);
  ok('terms + privacy links open the site in a new tab', links.some((l) => /catchfinder\.vercel\.app\/terms\.html\|_blank/.test(l)) && links.some((l) => /catchfinder\.vercel\.app\/privacy\.html\|_blank/.test(l)));
  ok('no error text at rest', !gate().querySelector('.cf-gate-msg').textContent.trim());

  (window.__msgListeners || []).forEach((f) => f({ type: 'cf-scan' }));
  await sleep(600);
  ok('popup "scan" message while signed out → no scan, still gated', gated() && !document.querySelector('.cf-card') && !window.__cmds.includes('status'));

  window.__cancelSignIn = true; gate().querySelector('.cf-gate-signin').click(); await sleep(300); window.__cancelSignIn = false;
  ok('popup closed → idle again, no error, button enabled', gated() && !gate().querySelector('.cf-gate-msg').textContent.trim() && !gate().querySelector('.cf-gate-signin').disabled);

  window.__failSignIn = true; gate().querySelector('.cf-gate-signin').click(); await sleep(300); window.__failSignIn = false;
  ok('error → shown in the gate', gated() && /Sign-in failed/.test(gate().querySelector('.cf-gate-msg').textContent));

  gate().querySelector('.cf-gate-signin').click(); await sleep(500);
  ok('success → gate gone, panel + account bar back', !shown(gate()) && shown($('.cf-controls')) && shown($('#cf-account')) && /Ada/.test($('#cf-account').textContent));
  ok('success → results empty state', !!$('#cf-list .cf-empty'));

  $('#cf-account .cf-acc-profile').click(); await sleep(300);
  $('.cf-profile-signout').click(); await sleep(500);
  ok('sign out from profile → gate', gated());

  gate().querySelector('.cf-gate-signin').click(); await sleep(500);
  ok('sign back in after profile sign-out → results view, not the profile', !shown(gate()) && !$('.cf-profile') && !!$('#cf-list .cf-empty'));
  const acc = (await chrome.storage.local.get('cf_account')).cf_account;
  await chrome.storage.local.set({ cf_account: { ...acc, token: '', refreshToken: '' } }); await sleep(300);
  ok('rejected refresh (token cleared) → gate without reload', gated());
  ok('expired session → "sign in again" note', /session expired/i.test(gate().querySelector('.cf-gate-msg').textContent));

  await chrome.storage.local.remove('cf_account'); await chrome.storage.local.set({ cf_devTier: 'pro' }); await sleep(300);
  ok('dev Pro flag does not bypass sign-in', gated());
  await chrome.storage.local.remove('cf_devTier');
  return out;
})()

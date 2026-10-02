// Popup gate. Open popup-stub.html (signed out).
(async () => {
  const out = { pass: [], fail: [] };
  const ok = (n, c) => (c ? out.pass : out.fail).push(n);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  const shown = (el) => !!el && getComputedStyle(el).display !== 'none' && !el.hidden;
  for (let i = 0; i < 30 && !window.__ready; i++) await sleep(100);
  await sleep(200);
  ok('signed out → "Sign in to start" shown, Scan hidden', shown($('#signin')) && !shown($('#scan')));
  window.__failSignIn = true; $('#signin').click(); await sleep(200); window.__failSignIn = false;
  ok('error → shown in the note', shown($('#note')) && /Sign-in failed/.test($('#note').textContent));
  $('#signin').click(); await sleep(250);
  ok('sign in sends signIn', window.__cmds.includes('signIn'));
  ok('after sign-in → Scan shown, sign-in hidden', shown($('#scan')) && !shown($('#signin')));
  $('#scan').click(); await sleep(200);
  ok('scan while signed in → message to the tab', window.__cmds.includes('tab:cf-scan'));
  return out;
})()

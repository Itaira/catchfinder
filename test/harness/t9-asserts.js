// Profile buttons call the worker commands (signed in, Free). Fresh page.
(async () => {
  const out = { pass: [], fail: [] };
  const ok = (n, c) => (c ? out.pass : out.fail).push(n);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  window.__cmds = [];
  $('#cf-account .cf-acc-profile').click(); await sleep(300);
  ok('no "coming soon" copy', !/coming soon/i.test($('.cf-profile').textContent));
  ok('profile shows Upgrade with price', !!$('.cf-profile-upgrade') && /\$4\.99/.test($('.cf-profile-upgrade').textContent) && !$('.cf-profile-upgrade').disabled);
  $('.cf-profile-upgrade').click(); await sleep(300);
  ok('upgrade sends checkout', window.__cmds.includes('checkout'));
  ok('status mentions checkout tab', /Checkout opened/i.test($('#cf-status').textContent));
  $('.cf-profile-refresh').click(); await sleep(300);
  ok('refresh link sends accountSync', window.__cmds.includes('accountSync'));
  await chrome.storage.local.set({ cf_account: { ...(await chrome.storage.local.get('cf_account')).cf_account, tier: 'pro', currentPeriodEnd: '2026-11-01T00:00:00Z' } }); await sleep(300);
  ok('pro: Manage subscription enabled + renews line', !!$('.cf-profile-manage') && !$('.cf-profile-manage').disabled && /Renews/.test($('.cf-profile').textContent));
  $('.cf-profile-manage').click(); await sleep(300);
  ok('manage sends portal', window.__cmds.includes('portal'));
  await chrome.storage.local.set({ cf_account: { ...(await chrome.storage.local.get('cf_account')).cf_account, tier: 'free' } }); await sleep(200);
  await chrome.storage.local.set({ cf_usage: { [new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles'}).format(new Date())]: { cloud: { 'gemini-3.8-flash': { requests: 2, in: 10, out: 5, thinking: 0, errors429: 0, kinds: { chat: 2 } } } } } });
  $('#cf-usage').click(); await sleep(300);
  ok('usage tab labels cloud provider', /Catch Finder Cloud/.test($('#cf-list').textContent));
  $('#cf-account .cf-acc-profile').click(); await sleep(300);
  $('.cf-profile-signout').click(); await sleep(400);
  ok('sign out sends signOut and clears the account', window.__cmds.includes('signOut') && !(await chrome.storage.local.get('cf_account')).cf_account);
  return out;
})()

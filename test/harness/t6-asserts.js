// Profile view (signed in, Free). Fresh page, default signed-in seed.
(async () => {
  const out = { pass: [], fail: [] };
  const ok = (n, c) => (c ? out.pass : out.fail).push(n);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  $('#cf-max').value = '25'; $('#cf-scan').click();
  for (let i = 0; i < 60 && !/Done|Error/.test($('#cf-status').textContent); i++) await sleep(300);
  $('#cf-list').scrollTop = 400; await sleep(50);
  const before = $('#cf-list').scrollTop;
  ok('bar shows name', /Ada/.test($('#cf-account').textContent));
  $('#cf-account .cf-acc-profile').click(); await sleep(300);
  ok('profile view opens', !!$('.cf-profile') && /Account/.test($('#cf-status').textContent));
  ok('identity card + FREE badge', /ada@example.com/.test($('.cf-profile').textContent) && $('.cf-profile .cf-acc-badge') && $('.cf-profile .cf-acc-badge').textContent === 'FREE');
  ok('upgrade button live with price', !!$('.cf-profile-upgrade') && !$('.cf-profile-upgrade').disabled && /4\.99/.test($('.cf-profile-upgrade').textContent));
  ok('usage card shows 25 / 250', /25 \/ 250/.test($('.cf-profile').textContent));
  $('.cf-profile-back').click(); await sleep(200);
  ok('back restores results + scroll: ' + $('#cf-list').scrollTop, !!$('#cf-list .cf-card') && Math.abs($('#cf-list').scrollTop - before) < 5);
  await chrome.storage.local.set({ cf_account: { tier: 'pro', email: 'ada@example.com', name: 'Ada', token: 't', updatedAt: 2 } }); await sleep(300);
  $('#cf-account .cf-acc-profile').click(); await sleep(300);
  ok('pro: PRO badge + Manage subscription, no usage card', $('.cf-profile .cf-acc-badge') && $('.cf-profile .cf-acc-badge').textContent === 'PRO' && /Manage subscription/.test($('.cf-profile').textContent) && !/Scored today/.test($('.cf-profile').textContent));
  $('.cf-profile-back').click(); await sleep(200);
  $('#cf-history').click(); await sleep(200);
  $('#cf-account .cf-acc-profile').click(); await sleep(200);
  $('.cf-profile-back').click(); await sleep(200);
  ok('back from profile returns to history', /Search history/.test($('#cf-status').textContent));
  return out;
})()

// Fix pass: #1 midnight unlock, #3 tier change mid-scan, #4 profile returns to chat.
(async () => {
  const out = { pass: [], fail: [] };
  const ok = (n, c) => (c ? out.pass : out.fail).push(n);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  const today = CF_TIERS.quota.dayKey();
  // #1: cap hit today → simulate midnight by moving the stored day to yesterday
  await chrome.storage.local.set({ cf_scanQuota: { day: today, used: 250 } }); await sleep(200);
  ok('#1 setup: limit CTA shown', $('#cf-scan').classList.contains('cf-limit'));
  await chrome.storage.local.set({ cf_scanQuota: { day: '2000-01-01', used: 250 } }); await sleep(200);
  ok('#1 bar resets to 0/250 after rollover', $('#cf-account .cf-acc-quota').textContent.replace(/\s+/g,'') === '0/250');
  ok('#1 button back to Scan after rollover', !$('#cf-scan').classList.contains('cf-limit') && /Scan this search/.test($('#cf-scan').textContent));
  // #1b: even if the button were stale, clicking it must scan, not open the profile
  $('#cf-max').value = '25'; $('#cf-scan').click(); await sleep(400);
  ok('#1 click scans (status Loading/Scoring)', /Loading|Scoring/.test($('#cf-status').textContent));
  // #3: tier change during the in-flight scan must not wipe the list or corrupt the Stop button
  await chrome.storage.local.set({ cf_devTier: 'pro' }); await sleep(200);
  ok('#3 Stop button intact during scan: ' + $('#cf-scan').textContent, /Stop/.test($('#cf-scan').textContent) && $('#cf-scan').classList.contains('cf-stop'));
  ok('#3 no prescan ad / empty state while scanning', !$('[data-placement="prescan"]') && !$('#cf-list .cf-empty'));
  for (let i = 0; i < 60 && !/Done|Stopped|Error/.test($('#cf-status').textContent); i++) await sleep(300);
  ok('#3 scan finished: ' + $('#cf-status').textContent, /Done/.test($('#cf-status').textContent));
  ok('#3 after scan (pro): no ads, button Scan', !$('.cf-ad') && /Scan this search/.test($('#cf-scan').textContent));
  await chrome.storage.local.remove('cf_devTier'); await sleep(200);
  // #4: profile from chat returns to chat
  $('.cf-chat-btn').click(); await sleep(300);
  const title = $('.cf-chat-title') && $('.cf-chat-title').textContent;
  $('#cf-account .cf-acc-profile').click(); await sleep(300);
  ok('#4 profile opened from chat', !!$('.cf-profile'));
  $('.cf-profile-back').click(); await sleep(300);
  ok('#4 back returns to the same chat', !!$('.cf-chat') && $('.cf-chat-title') && $('.cf-chat-title').textContent === title);
  return out;
})()

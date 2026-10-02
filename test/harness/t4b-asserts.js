// Task 4 part B: cap enforcement. Expects seed cf_scanQuota {day: today, used: 230}, Max 50.
(async () => {
  const out = { pass: [], fail: [] };
  const ok = (n, c) => (c ? out.pass : out.fail).push(n);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const acc = () => document.querySelector('#cf-account .cf-acc-quota').textContent.replace(/\s+/g,'');
  ok('bar before: 230/250', acc() === '230/250');
  document.querySelector('#cf-max').value = '50';
  document.querySelector('#cf-scan').click();
  await sleep(900);
  const st = document.querySelector('#cf-status').textContent;
  ok('progress carries cap note (20 left today): ' + st, /20 left today/.test(st));
  for (let i = 0; i < 40 && !/Done|Stopped|Error/.test(document.querySelector('#cf-status').textContent); i++) await sleep(300);
  ok('scored 20', /Done — 20 scored/.test(document.querySelector('#cf-status').textContent));
  await sleep(200);
  ok('bar after: 250/250', acc() === '250/250');
  ok('bar red', !!document.querySelector('#cf-account .cf-acc-quota.cf-q-over'));
  const btn = document.querySelector('#cf-scan');
  ok('button is limit CTA: ' + btn.textContent, btn.classList.contains('cf-limit') && /Daily limit reached/.test(btn.textContent));
  // clicking does not start a scan
  btn.click(); await sleep(300);
  ok('no scan started (status unchanged)', !/Loading/.test(document.querySelector('#cf-status').textContent));
  // pro flag → unlimited + All option + button restored
  await chrome.storage.local.set({ cf_devTier: 'pro' }); await sleep(200);
  ok('pro: Unlimited chip', /Unlimited/.test(document.querySelector('#cf-account').textContent));
  ok('pro: PRO badge', !!document.querySelector('#cf-account .cf-acc-pro'));
  ok('pro: picker has All', [...document.querySelectorAll('#cf-max option')].some(o => o.textContent === 'All'));
  ok('pro: scan button restored', !btn.classList.contains('cf-limit') && /Scan this search/.test(btn.textContent));
  document.querySelector('#cf-max').value = '250';
  await chrome.storage.local.remove('cf_devTier'); await sleep(200);
  ok('free again: limit CTA back', btn.classList.contains('cf-limit'));
  ok('free again: picker snapped to 150 (no 250)', ![...document.querySelectorAll('#cf-max option')].some(o => o.value === '250') && document.querySelector('#cf-max').value === '150');
  return out;
})()

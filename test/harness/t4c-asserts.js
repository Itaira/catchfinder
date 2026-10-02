// Task 4 part C: a failed scan counts nothing. Seed cf_scanQuota {used: 100}; stub fails rank.
(async () => {
  const out = { pass: [], fail: [] };
  const ok = (n, c) => (c ? out.pass : out.fail).push(n);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  window.__cfStubFail = true;
  document.querySelector('#cf-scan').click();
  for (let i = 0; i < 40 && !/Done|Stopped|Error/.test(document.querySelector('#cf-status').textContent); i++) await sleep(300);
  ok('scan errored: ' + document.querySelector('#cf-status').textContent, /Error/.test(document.querySelector('#cf-status').textContent));
  const q = (await chrome.storage.local.get('cf_scanQuota')).cf_scanQuota;
  ok('quota unchanged at 100', q && q.used === 100);
  ok('bar 100/250', document.querySelector('#cf-account .cf-acc-quota').textContent.replace(/\s+/g,'') === '100/250');
  return out;
})()

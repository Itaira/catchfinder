// Task 4 harness assertions — paste into javascript_tool. Returns {pass:[], fail:[]}
(async () => {
  const out = { pass: [], fail: [] };
  const ok = (n, c) => (c ? out.pass : out.fail).push(n);
  const opts = [...document.querySelectorAll('#cf-max option')].map(o => o.value).join(',');
  ok('free picker options 25,50,100,150: ' + opts, opts === '25,50,100,150');
  ok('default max 150', document.querySelector('#cf-max').value === '150');
  const bar = document.querySelector('#cf-account');
  ok('account bar exists', !!bar && bar.offsetHeight > 0);
  ok('bar shows Sign in + FREE', !!bar && /Sign in/.test(bar.textContent) && /FREE/.test(bar.textContent));
  const quotaTxt = bar ? (bar.querySelector('.cf-acc-quota') || {}).textContent || '' : '';
  ok('quota chip reads used/250: ' + quotaTxt.trim(), /\/250/.test(quotaTxt));
  return out;
})()

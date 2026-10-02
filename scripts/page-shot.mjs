// Full-page screenshot of a URL at a given viewport width (mobile emulation
// below 600 px). Used to check the site's responsive layout.
//   node scripts/page-shot.mjs <url> <width> <out.png>
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [url, widthArg, out] = process.argv.slice(2);
if (!url || !widthArg || !out) { console.error("usage: node scripts/page-shot.mjs <url> <width> <out.png>"); process.exit(2); }
const width = Number(widthArg), mobile = width < 600;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 9334;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), "cf-page-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
  `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, "about:blank"], { stdio: "ignore" });

let wsUrl;
for (let i = 0; i < 50 && !wsUrl; i++) {
  try { wsUrl = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl; } catch {}
  if (!wsUrl) await sleep(200);
}
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let id = 1; const pending = new Map();
ws.onmessage = (m) => { const msg = JSON.parse(m.data); pending.get(msg.id)?.(msg); pending.delete(msg.id); };
const send = (method, params = {}) => new Promise((res, rej) => { const i = id++; pending.set(i, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result))); ws.send(JSON.stringify({ id: i, method, params })); });

await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width, height: mobile ? 844 : 900, deviceScaleFactor: mobile ? 2 : 1, mobile });
await send("Page.navigate", { url });
for (let i = 0; i < 60; i++) {
  await sleep(250);
  const r = await send("Runtime.evaluate", { expression: "document.readyState === 'complete' && document.fonts.status === 'loaded'", returnByValue: true });
  if (r.result.value) break;
}
// lazy images: scroll through once
await send("Runtime.evaluate", { expression: "(async()=>{for(let y=0;y<document.body.scrollHeight;y+=500){scrollTo(0,y);await new Promise(r=>setTimeout(r,250));}scrollTo(0,0);})()", awaitPromise: true });
// wait until every image has finished loading (lazy ones included)
for (let i = 0; i < 40; i++) {
  const r = await send("Runtime.evaluate", { expression: "[...document.images].every(i => i.complete && i.naturalWidth > 0)", returnByValue: true });
  if (r.result.value) break;
  await sleep(250);
}
await sleep(300);
const metrics = await send("Runtime.evaluate", { expression: "JSON.stringify({h: document.documentElement.scrollHeight, overflowX: document.documentElement.scrollWidth > innerWidth, sw: document.documentElement.scrollWidth, w: innerWidth})", returnByValue: true });
const m = JSON.parse(metrics.result.value);
const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: m.h, scale: 1 } });
writeFileSync(out, Buffer.from(data, "base64"));
console.log(JSON.stringify({ out, width, height: m.h, horizontalOverflow: m.overflowX, scrollWidth: m.sw }));
ws.close();
const exited = new Promise((r) => chrome.once("exit", r));
chrome.kill("SIGKILL"); await Promise.race([exited, sleep(3000)]);
try { rmSync(profile, { recursive: true, force: true }); } catch {}
process.exit(0);

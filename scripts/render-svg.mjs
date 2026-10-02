// Rasterizes an SVG to a square PNG with a transparent background, using
// headless Chrome over the DevTools protocol (no image libraries needed).
//   node scripts/render-svg.mjs <in.svg> <size> <out.png> [<size> <out.png> ...]
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [svgPath, ...pairs] = process.argv.slice(2);
if (!svgPath || pairs.length < 2 || pairs.length % 2) { console.error("usage: node scripts/render-svg.mjs <in.svg> <size> <out.png> [...]"); process.exit(2); }
const svg = readFileSync(svgPath, "utf8");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 9335;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), "cf-svg-"));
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
await send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
for (let i = 0; i < pairs.length; i += 2) {
  const size = Number(pairs[i]), out = pairs[i + 1];
  await send("Emulation.setDeviceMetricsOverride", { width: size, height: size, deviceScaleFactor: 1, mobile: false });
  const html = `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`;
  await send("Page.navigate", { url: "data:text/html;base64," + Buffer.from(html).toString("base64") });
  await sleep(300);
  const { data } = await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: size, height: size, scale: 1 } });
  writeFileSync(out, Buffer.from(data, "base64"));
  console.log(`${out} ${size}x${size}`);
}
ws.close();
const exited = new Promise((r) => chrome.once("exit", r));
chrome.kill("SIGKILL"); await Promise.race([exited, sleep(3000)]);
try { rmSync(profile, { recursive: true, force: true }); } catch {}
process.exit(0);

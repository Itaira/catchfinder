// Renders store screenshots and site images from test/harness/showcase.html.
// Drives headless Chrome over the DevTools protocol (Node 22's built-in
// WebSocket, no dependencies): load each state, wait for the page's own
// `data-ready` flag (it runs a real scan in the stub), capture at 2x.
//
//   node scripts/screenshots.mjs        (serves the repo itself on :8766)
//
// Outputs: site/img/store-<state>.png (1280×800) and
//          site/img/panel-<state>.png (the 400-px panel only, at 2x = 800×1600).
// The panel floats 12 px in from the top/right edges at 100vh - 24 px tall, so
// the panel image is captured from a 824-px-tall viewport, clipped to the panel.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HTTP_PORT = 8766, CDP_PORT = 9333;
const STATES = ["results", "list", "catch", "chat", "pro", "signin"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn("python3", ["-m", "http.server", String(HTTP_PORT), "--bind", "127.0.0.1"], { cwd: ROOT, stdio: "ignore" });
const profile = mkdtempSync(join(tmpdir(), "cf-shots-"));
const chrome = spawn(CHROME, [
  "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
  `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`, "--window-size=1280,800", "about:blank"
], { stdio: "ignore" });
// Kill Chrome and wait for it to exit before deleting its profile (it keeps
// writing into it for a moment after the signal).
async function cleanup() {
  const exited = new Promise((r) => chrome.once("exit", r));
  try { chrome.kill("SIGKILL"); } catch {}
  await Promise.race([exited, sleep(3000)]);
  try { server.kill(); } catch {}
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}

async function pageTarget() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error("Chrome DevTools endpoint did not come up");
}

const ws = new WebSocket(await pageTarget());
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let nextId = 1;
const pending = new Map();
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
  ws.send(JSON.stringify({ id, method, params }));
});

await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
const tmp = mkdtempSync(join(tmpdir(), "cf-raw-"));
for (const state of STATES) {
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/test/harness/showcase.html?state=${state}` });
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) {        // up to 60 s (the stub scan takes ~8 s)
    await sleep(500);
    const r = await send("Runtime.evaluate", { expression: "document.body && document.body.dataset.ready === '1' && document.fonts.status === 'loaded'", returnByValue: true });
    ready = r.result.value === true;
  }
  if (!ready) throw new Error(`state ${state} never became ready`);
  await sleep(400); // let images/fonts paint
  const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  writeFileSync(join(tmp, `${state}.png`), Buffer.from(data, "base64"));
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 824, deviceScaleFactor: 2, mobile: false });
  await sleep(400);
  const panel = await send("Page.captureScreenshot", { format: "png", clip: { x: 1280 - 12 - 400, y: 12, width: 400, height: 800, scale: 1 } });
  writeFileSync(join(ROOT, "site", "img", `panel-${state}.png`), Buffer.from(panel.data, "base64"));
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
  console.log("captured", state);
}
ws.close();

execFileSync("python3", ["-c", `
import sys
from PIL import Image
tmp, root = sys.argv[1], sys.argv[2]
for s in ${JSON.stringify(STATES)}:
    im = Image.open(f"{tmp}/{s}.png").convert("RGB")           # 2560x1600
    im.resize((1280, 800), Image.LANCZOS).save(f"{root}/site/img/store-{s}.png", optimize=True)
    p = Image.open(f"{root}/site/img/panel-{s}.png").convert("RGB")
    p.save(f"{root}/site/img/panel-{s}.png", optimize=True)
    print(f"store-{s}.png 1280x800 · panel-{s}.png {p.size[0]}x{p.size[1]}")
`, tmp, ROOT], { stdio: "inherit" });
rmSync(tmp, { recursive: true, force: true });
await cleanup();
process.exit(0);

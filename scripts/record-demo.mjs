// Records the site's hero video from test/harness/showcase.html?state=demo:
// the real panel typing four searches, scanning and ranking each. Drives
// headless Chrome over the DevTools protocol (no dependencies besides ffmpeg),
// screencasts one full lap of the demo loop (the page marks lap boundaries in
// window.__laps, so the clip loops seamlessly), then encodes it.
//
//   node scripts/record-demo.mjs        (serves the repo itself on :8767)
//
// Outputs: site/img/demo.mp4 (600×1200 H.264, the panel only, ~1.5x) and
//          site/img/demo-poster.jpg (its first frame).
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HTTP_PORT = 8767, CDP_PORT = 9335;
// The panel is fixed 12 px from the top/right, 400 px wide, 100vh - 24 px tall:
// a 424×824 viewport puts a 400×800 panel at (12, 12).
const VW = 424, VH = 824, DPR = 1.5, PAD = 12;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn("python3", ["-m", "http.server", String(HTTP_PORT), "--bind", "127.0.0.1"], { cwd: ROOT, stdio: "ignore" });
const profile = mkdtempSync(join(tmpdir(), "cf-demo-"));
const chrome = spawn(CHROME, [
  "--headless=new", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
  `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`, `--window-size=${VW},${VH}`, "about:blank"
], { stdio: "ignore" });
const tmp = mkdtempSync(join(tmpdir(), "cf-frames-"));
async function cleanup() {
  const exited = new Promise((r) => chrome.once("exit", r));
  try { chrome.kill("SIGKILL"); } catch {}
  await Promise.race([exited, sleep(3000)]);
  try { server.kill(); } catch {}
  for (const d of [profile, tmp]) try { rmSync(d, { recursive: true, force: true }); } catch {}
}

async function pageTarget() {
  for (let i = 0; i < 50; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()).find((t) => t.type === "page");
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
const frames = []; // { ts (s, wall clock), data (base64 jpeg) }
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === "Page.screencastFrame") {
    frames.push({ ts: msg.params.metadata.timestamp, data: msg.params.data });
    ws.send(JSON.stringify({ id: nextId++, method: "Page.screencastFrameAck", params: { sessionId: msg.params.sessionId } }));
  }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;

try {
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: VW, height: VH, deviceScaleFactor: DPR, mobile: false });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true }); // blinking caret in the hunt box
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/test/harness/showcase.html?state=demo` });
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) {
    await sleep(500);
    ready = await evaluate("document.body && document.body.dataset.ready === '1' && document.fonts.status === 'loaded'");
  }
  if (!ready) throw new Error("demo never became ready");

  // Record from the start of lap 2 to the start of lap 3 (lap 1 warms caches).
  await send("Page.startScreencast", { format: "jpeg", quality: 92, everyNthFrame: 1, maxWidth: VW * DPR, maxHeight: VH * DPR });
  let laps = [];
  for (let i = 0; i < 240 && laps.length < 3; i++) { await sleep(500); laps = (await evaluate("window.__laps")) || []; }
  await sleep(300);
  await send("Page.stopScreencast");
  if (laps.length < 3) throw new Error("demo did not complete two laps");
  const [t0, t1] = [laps[1], laps[2]];

  // Frames inside [t0, t1), led by the last frame before t0 (what's on screen at t0).
  const before = frames.filter((f) => f.ts <= t0).pop();
  const clip = [...(before ? [{ ...before, ts: t0 }] : []), ...frames.filter((f) => f.ts > t0 && f.ts < t1)];
  if (clip.length < 30) throw new Error(`only ${clip.length} frames captured`);
  let list = "";
  clip.forEach((f, i) => {
    const name = `f${String(i).padStart(5, "0")}.jpg`;
    writeFileSync(join(tmp, name), Buffer.from(f.data, "base64"));
    const dur = ((clip[i + 1] ? clip[i + 1].ts : t1) - f.ts).toFixed(4);
    list += `file '${name}'\nduration ${dur}\n`;
  });
  list += `file 'f${String(clip.length - 1).padStart(5, "0")}.jpg'\n`; // concat demuxer quirk: repeat the last file
  writeFileSync(join(tmp, "list.txt"), list);
  console.log(`lap ${(t1 - t0).toFixed(2)} s, ${clip.length} frames`);

  // Crop proportionally (frames may come back below device pixels), then scale to 2:1.
  const crop = `crop=iw*${400 / VW}:ih*${800 / VH}:iw*${PAD / VW}:ih*${PAD / VH},scale=${400 * DPR}:${800 * DPR}:flags=lanczos`;
  const img = join(ROOT, "site", "img");
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(tmp, "list.txt"),
    "-vf", `${crop},fps=30,format=yuv420p`, "-c:v", "libx264", "-preset", "slow", "-crf", "26", "-tune", "animation",
    "-t", (t1 - t0).toFixed(3), "-movflags", "+faststart", "-an", join(img, "demo.mp4")], { stdio: "inherit" });
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", join(tmp, "f00000.jpg"), "-vf", crop, "-q:v", "4", join(img, "demo-poster.jpg")], { stdio: "inherit" });
  console.log("wrote site/img/demo.mp4 and site/img/demo-poster.jpg");
} finally {
  ws.close();
  await cleanup();
}
process.exit(0);

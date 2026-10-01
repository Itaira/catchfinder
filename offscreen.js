// Catch Finder — offscreen document script.
// Relays Gemini Nano requests from the service worker to CF_NANO (nano-core.js).
// Envelope: { target: "cf-offscreen", cmd: "status" | "generate" | "chat", payload }
// Reply:    { ok: true, result } | { ok: false, error }

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "cf-offscreen") return false;

  (async () => {
    if (msg.cmd === "status") return CF_NANO.status();
    if (msg.cmd === "generate") return CF_NANO.generate(msg.payload || {});
    if (msg.cmd === "chat") return CF_NANO.chat(msg.payload || {});
    throw new Error(`Unknown offscreen command "${msg.cmd}".`);
  })().then(
    (result) => sendResponse({ ok: true, result }),
    (e) => sendResponse({ ok: false, error: (e && e.message) || String(e) })
  );
  return true; // async sendResponse
});

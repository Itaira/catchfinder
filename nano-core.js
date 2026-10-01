// Catch Finder — Chrome built-in AI (Gemini Nano, Prompt API) core.
// Loaded in BOTH the offscreen document (offscreen.html) and the service
// worker (importScripts) so whichever context has the `LanguageModel` global
// can serve requests. Uses only APIs available in both (fetch, Blob, no DOM).
// API shape verified against developer.chrome.com/docs/ai/prompt-api and the
// webmachinelearning/prompt-api explainer (Sep 2026).

// eslint-disable-next-line no-unused-vars
const CF_NANO = (() => {

  // ---- JSON parse / repair ---------------------------------------------------
  // Small models sometimes wrap JSON in fences or add prose; be forgiving.
  function parseJsonLoose(text) {
    if (typeof text !== "string") throw new Error("Model returned no text.");
    let t = text.trim();
    const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) t = fence[1].trim();
    const attempts = [t];
    const a = t.indexOf("{"), b = t.lastIndexOf("}");
    if (a >= 0 && b > a) attempts.push(t.slice(a, b + 1));
    for (const s of attempts) {
      try { return JSON.parse(s); } catch (_) { /* next */ }
      // Trailing commas before } or ] are the most common defect.
      try { return JSON.parse(s.replace(/,\s*([}\]])/g, "$1")); } catch (_) { /* next */ }
    }
    throw new Error("The model returned malformed JSON. Try again.");
  }

  // ---- Availability ----------------------------------------------------------

  // Normalize current + legacy spellings to the contract's vocabulary.
  function normalizeAvailability(v) {
    switch (v) {
      case "available": case "readily": case "readily-available": return "available";
      case "downloadable": case "after-download": return "downloadable";
      case "downloading": return "downloading";
      default: return "unavailable";
    }
  }

  function supported() {
    return typeof LanguageModel !== "undefined" && LanguageModel && typeof LanguageModel.availability === "function";
  }

  async function availability(opts) {
    if (!supported()) return "unsupported";
    try {
      return normalizeAvailability(await LanguageModel.availability(opts || undefined));
    } catch (e) {
      // Some Chrome builds throw for unsupported option combos (e.g. image input).
      return "unavailable";
    }
  }

  // → { availability, detail?, image? }  (image: whether image input is usable)
  async function status() {
    if (!supported()) {
      return { availability: "unsupported", detail: "LanguageModel API not present (needs Chrome 138+ on desktop)." };
    }
    const text = await availability({ expectedInputs: [{ type: "text" }] });
    const out = { availability: text };
    if (text === "available") {
      out.image = (await availability({ expectedInputs: [{ type: "text" }, { type: "image" }] })) === "available";
    }
    return out;
  }

  function availabilityError(av, wantImages) {
    if (av === "unsupported") return "Chrome built-in AI isn't available in this browser (needs Chrome 138+ desktop). Pick Gemini or Claude in Settings.";
    if (av === "downloadable") return "Built-in model isn't downloaded yet — open Settings to download it.";
    if (av === "downloading") return "Built-in model is still downloading — open Settings to finish.";
    if (wantImages) return "Chrome built-in AI can't inspect photos on this device. Deep inspect needs Gemini or Claude — switch provider in Settings.";
    return "Chrome built-in AI isn't available on this device/browser. Pick Gemini or Claude in Settings.";
  }

  // ---- Generation -----------------------------------------------------------

  async function fetchBlob(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Photo fetch failed (HTTP ${res.status}).`);
    return await res.blob();
  }

  // parts: [{type:"text", text} | {type:"image", url}] → Prompt API content list.
  async function buildContent(parts) {
    const content = [];
    const texts = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n\n");
    if (texts) content.push({ type: "text", value: texts });
    let failed = 0;
    for (const p of parts) {
      if (p.type !== "image") continue;
      try { content.push({ type: "image", value: await fetchBlob(p.url) }); } catch (_) { failed++; }
    }
    if (failed && !content.some((c) => c.type === "image")) {
      throw new Error("Couldn't download the listing photos for the built-in model.");
    }
    return content;
  }

  function isQuotaError(e) {
    return e && (e.name === "QuotaExceededError" || /quota|context window|too (large|long)/i.test(e.message || ""));
  }

  async function generate({ system, parts, schema, kind }) {
    const wantImages = (parts || []).some((p) => p.type === "image");
    const expectedInputs = wantImages ? [{ type: "text" }, { type: "image" }] : [{ type: "text" }];

    let av = await availability({ expectedInputs });
    if (av !== "available") {
      // Distinguish "no image support" from "model not ready at all".
      if (wantImages && av === "unavailable") {
        const textAv = await availability({ expectedInputs: [{ type: "text" }] });
        if (textAv !== "available") av = textAv;
      }
      throw new Error(availabilityError(av, wantImages));
    }

    const content = await buildContent(parts || []);
    const messages = [{ role: "user", content }];
    // Tell the model about the JSON shape in-prompt too, so the fallback path
    // (no responseConstraint) still has a fighting chance.
    const jsonHint = `\n\nRespond with ONLY a JSON object matching this JSON Schema (no prose, no code fences):\n${JSON.stringify(schema)}`;
    if (content.length && content[0].type === "text") content[0].value += jsonHint;
    else content.unshift({ type: "text", value: jsonHint.trim() });

    // A fresh session per request: nothing to carry over between batches, and
    // it keeps each request well inside Nano's small context window.
    const session = await LanguageModel.create({
      expectedInputs,
      initialPrompts: [{ role: "system", content: system }]
    });
    try {
      let text;
      try {
        text = await session.prompt(messages, { responseConstraint: schema });
      } catch (e) {
        if (isQuotaError(e)) {
          throw new Error(kind === "inspect"
            ? "Too many/large photos for the built-in model's context — try Gemini or Claude for Deep inspect."
            : "This batch is too big for the built-in model's context window.");
        }
        // Constraint (schema) rejected → try unconstrained + repair.
        if (e.name === "NotSupportedError" || e.name === "TypeError" || /constraint|schema/i.test(e.message || "")) {
          text = await session.prompt(messages);
        } else {
          throw e;
        }
      }
      return parseJsonLoose(text);
    } finally {
      try { session.destroy(); } catch (_) { /* ignore */ }
    }
  }

  // ---- Chat (free text, multi-turn) ------------------------------------------
  // turns: [{ role: "user" | "assistant", text }] oldest first, last = the new
  // user question. Prior turns go into `initialPrompts` after the system
  // prompt; the last one is prompted. Photos (URLs) are attached to the
  // earliest user turn as Blobs, but only when image input is available on
  // this device — otherwise the chat is text-only (never an error).

  async function chat({ system, turns, images }) {
    const list = (turns || []).filter((t) => t && (t.role === "user" || t.role === "assistant") && t.text);
    if (!list.length || list[list.length - 1].role !== "user") {
      throw new Error("No question to answer — type a message first.");
    }

    // Image input is optional here: check it separately from text readiness.
    let av = await availability({ expectedInputs: [{ type: "text" }] });
    if (av !== "available") throw new Error(availabilityError(av, false));
    let wantImages = !!(images && images.length) &&
      (await availability({ expectedInputs: [{ type: "text" }, { type: "image" }] })) === "available";

    // Prompt API content for one turn; the first user turn may carry Blobs.
    const build = async (t, withImages) => {
      if (!withImages) return { role: t.role, content: t.text };
      const content = [{ type: "text", value: t.text }];
      for (const url of images) {
        try { content.push({ type: "image", value: await fetchBlob(url) }); } catch (_) { /* skip photo */ }
      }
      return { role: t.role, content: content.length > 1 ? content : t.text };
    };

    const run = async (history, withImages) => {
      const firstUser = history.findIndex((t) => t.role === "user");
      history = history.slice(firstUser); // never open on an assistant turn
      const msgs = [];
      for (let i = 0; i < history.length; i++) msgs.push(await build(history[i], withImages && i === 0));
      const hasBlob = msgs.some((m) => Array.isArray(m.content));
      const last = msgs.pop();
      const session = await LanguageModel.create({
        expectedInputs: hasBlob ? [{ type: "text" }, { type: "image" }] : [{ type: "text" }],
        initialPrompts: [{ role: "system", content: system }, ...msgs]
      });
      try {
        return await session.prompt(Array.isArray(last.content) ? [last] : last.content);
      } finally {
        try { session.destroy(); } catch (_) { /* ignore */ }
      }
    };

    try {
      return String(await run(list, wantImages)).trim();
    } catch (e) {
      if (!isQuotaError(e)) throw e;
      // Context overflow → retry with just the latest exchange, no photos.
      try {
        return String(await run(list.slice(-3), false)).trim();
      } catch (e2) {
        throw new Error(isQuotaError(e2)
          ? "This conversation is too long for the built-in model — clear the chat or switch to Gemini/Claude."
          : (e2.message || String(e2)));
      }
    }
  }

  return { parseJsonLoose, supported, availability, status, generate, chat };
})();

// Also expose the parser as a bare global for background.js (importScripts).
// eslint-disable-next-line no-unused-vars
const parseJsonLoose = CF_NANO.parseJsonLoose;

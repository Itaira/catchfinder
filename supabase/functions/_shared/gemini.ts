// Gemini REST client for the proxy — a port of background.js (callGemini /
// callGeminiText): structured output via responseJsonSchema, 5xx backoff,
// image inlining, SSE streaming. Provider failures surface as HttpError so
// the extension shows Google's message verbatim.
import { HttpError } from "./errors.ts";

export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
export const GEMINI_MODELS = { primary: "gemini-3.8-flash", fallback: "gemini-3.5-flash-lite" };
const RETRIES_5XX = 2;

export type Part = { type?: string; text?: string; url?: string };
export type Usage = { in: number; out: number; thinking: number };
type GeminiPart = { text?: string; thought?: boolean };
type GeminiResponse = {
  error?: { code?: number; message?: string };
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  usageMetadata?: Record<string, number>;
};

function apiKey(): string {
  const k = Deno.env.get("GEMINI_API_KEY");
  if (!k && Deno.env.get("GEMINI_STUB") !== "1") throw new HttpError(500, "Proxy is missing its Gemini key.");
  return k ?? "";
}
function usageOf(data: GeminiResponse): Usage {
  const u = data.usageMetadata || {};
  return { in: u.promptTokenCount || 0, out: u.candidatesTokenCount || 0, thinking: u.thoughtsTokenCount || 0 };
}
function isCapacity(e: unknown): boolean {
  return e instanceof HttpError && [429, 500, 503, 504].includes(e.status);
}

// Try each model in turn; capacity errors (overloaded / quota) move to the
// next rung, anything else is rethrown as-is.
export async function withLadder<T>(models: string[], run: (m: string) => Promise<T>): Promise<{ out: T; model: string; fallback: boolean }> {
  for (let i = 0; i < models.length; i++) {
    try { return { out: await run(models[i]), model: models[i], fallback: i > 0 }; }
    catch (e) {
      if (i === models.length - 1 || !isCapacity(e)) throw e;
      console.warn(`[cf] ${models[i]} ${(e as HttpError).status}; trying ${models[i + 1]}`);
    }
  }
  throw new HttpError(500, "no models");
}

const bytesToB64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };

// Only Facebook's CDN is fetched (the proxy must not be an open fetcher),
// and only up to MAX_IMAGE_BYTES per photo.
const IMAGE_HOST = /(^|\.)(fbcdn\.net|facebook\.com)$/i;
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
function allowedImageUrl(url: string): boolean {
  try { const u = new URL(url); return u.protocol === "https:" && IMAGE_HOST.test(u.hostname); } catch (_) { return false; }
}

// Neutral parts → Gemini parts. Images are URLs (fbcdn); we fetch and inline
// them. A dead, foreign or oversized photo URL is skipped, not an error.
export async function toGeminiParts(parts: Part[], fetchImpl: typeof fetch = fetch): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const p of parts || []) {
    if (p.type === "text" && typeof p.text === "string") out.push({ text: p.text });
    else if (p.type === "image" && typeof p.url === "string" && allowedImageUrl(p.url)) {
      let r: Response;
      try { r = await fetchImpl(p.url, { signal: AbortSignal.timeout(10000) }); } catch (_) { continue; }
      if (!r.ok) continue;
      const declared = Number(r.headers.get("content-length")) || 0;
      if (declared > MAX_IMAGE_BYTES) continue;
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (bytes.length > MAX_IMAGE_BYTES) continue;
      out.push({ inlineData: { mimeType: (r.headers.get("content-type") || "image/jpeg").split(";")[0], data: bytesToB64(bytes) } });
    }
  }
  return out;
}

async function post(url: string, body: unknown, fetchImpl: typeof fetch, backoffMs: number): Promise<Response> {
  let tries = 0;
  for (;;) {
    const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": apiKey() }, body: JSON.stringify(body) });
    if (res.status >= 500 && tries < RETRIES_5XX) { tries++; await new Promise((r) => setTimeout(r, backoffMs * 2 ** (tries - 1))); continue; }
    if (res.ok) return res;
    let msg = `HTTP ${res.status}`;
    try { msg = (await res.json())?.error?.message || msg; } catch (_) { /* ignore */ }
    throw new HttpError(res.status === 429 ? 429 : res.status >= 500 ? res.status : 502, "Gemini: " + msg);
  }
}

function textOf(cand: GeminiResponse["candidates"] extends (infer C)[] | undefined ? C : never): string {
  return (cand?.content?.parts || []).filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text as string).join("");
}

export async function generateJson(
  a: { model: string; system: string; parts: Part[]; schema: unknown; maxTokens: number; kind: string; backoffMs?: number },
  fetchImpl: typeof fetch = fetch
): Promise<{ result: unknown; model: string; usage: Usage }> {
  if (Deno.env.get("GEMINI_STUB") === "1") return { result: { results: [], stub: true }, model: a.model, usage: { in: 0, out: 0, thinking: 0 } };
  const body = {
    systemInstruction: { parts: [{ text: a.system }] },
    contents: [{ role: "user", parts: await toGeminiParts(a.parts, fetchImpl) }],
    generationConfig: {
      maxOutputTokens: a.maxTokens * 2, responseMimeType: "application/json", responseJsonSchema: a.schema,
      ...(a.kind === "rank" && /^gemini-3/.test(a.model) ? { thinkingConfig: { thinkingLevel: "low" } } : {})
    }
  };
  const res = await post(GEMINI_API_BASE + encodeURIComponent(a.model) + ":generateContent", body, fetchImpl, a.backoffMs ?? 1500);
  const data = (await res.json()) as GeminiResponse;
  if (data?.promptFeedback?.blockReason) throw new HttpError(502, `Gemini blocked the request (${data.promptFeedback.blockReason}).`);
  const cand = (data.candidates || [])[0];
  const text = textOf(cand);
  if (!text) throw new HttpError(502, "Gemini returned no text" + (cand?.finishReason && cand.finishReason !== "STOP" ? ` (${cand.finishReason})` : "") + ".");
  let result: unknown;
  try { result = JSON.parse(text); } catch (_) { throw new HttpError(502, "Gemini returned invalid JSON."); }
  return { result, model: a.model, usage: usageOf(data) };
}

export async function generateText(
  a: { model: string; system: string; contents: unknown[]; maxTokens: number; onDelta?: (t: string) => void; backoffMs?: number },
  fetchImpl: typeof fetch = fetch
): Promise<{ text: string; model: string; usage: Usage }> {
  if (Deno.env.get("GEMINI_STUB") === "1") { a.onDelta?.("Stub reply."); return { text: "Stub reply.", model: a.model, usage: { in: 0, out: 0, thinking: 0 } }; }
  const stream = typeof a.onDelta === "function";
  const url = GEMINI_API_BASE + encodeURIComponent(a.model) + (stream ? ":streamGenerateContent?alt=sse" : ":generateContent");
  const body = {
    systemInstruction: { parts: [{ text: a.system }] }, contents: a.contents,
    generationConfig: { maxOutputTokens: a.maxTokens * 2, ...(/^gemini-3/.test(a.model) ? { thinkingConfig: { thinkingLevel: "low" } } : {}) }
  };
  const res = await post(url, body, fetchImpl, a.backoffMs ?? 1500);
  const acc = { text: "", usage: { in: 0, out: 0, thinking: 0 } as Usage, saw: false, finish: "" };
  const take = (d: GeminiResponse) => {
    if (d.error) throw new HttpError(d.error.code && d.error.code >= 500 ? d.error.code : 502, "Gemini: " + (d.error.message || "error"));
    if (d.promptFeedback?.blockReason) throw new HttpError(502, `Gemini blocked the request (${d.promptFeedback.blockReason}).`);
    if (d.usageMetadata) acc.usage = usageOf(d);
    const c = (d.candidates || [])[0]; if (!c) return;
    acc.saw = true;
    const piece = textOf(c);
    if (piece) { acc.text += piece; a.onDelta?.(piece); }
    if (c.finishReason) acc.finish = c.finishReason;
  };
  if (!stream) take((await res.json()) as GeminiResponse);
  else {
    // Buffered SSE: fine for chat-sized replies; the function re-streams
    // deltas to the extension as take() fires. A reader loop is a later step.
    const txt = await res.text();
    for (const line of txt.split(/\r?\n/)) {
      const s = line.trim(); if (!s.startsWith("data:")) continue;
      let d: GeminiResponse; try { d = JSON.parse(s.slice(5).trim()); } catch (_) { continue; }
      take(d);
    }
  }
  if (!acc.saw) throw new HttpError(502, "Gemini returned no answer (empty candidates).");
  if (!acc.text) throw new HttpError(502, "Gemini returned no text" + (acc.finish && acc.finish !== "STOP" ? ` (${acc.finish})` : "") + ".");
  return { text: acc.text, model: a.model, usage: acc.usage };
}

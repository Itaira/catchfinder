// Pure handlers for the Pro proxy. index.ts files do auth + the Pro gate,
// then hand off here; tests call these directly with fakes.
import { HttpError, errorResponse } from "./errors.ts";
import { corsHeaders } from "./cors.ts";
import type { User } from "./auth.ts";
import { countRankListings, enforceDailyCap, meter, PRO_DAILY_LISTINGS, type DbClient } from "./usage.ts";
import { GEMINI_MODELS, generateJson, generateText, toGeminiParts, withLadder, type Part } from "./gemini.ts";

const MAX_TOKENS = 16000;
const MAX_IMAGES = 8;

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try { const j = await req.json(); if (!j || typeof j !== "object") throw 0; return j as Record<string, unknown>; }
  catch (_) { throw new HttpError(400, "Bad request body."); }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...corsHeaders() } });

export async function handleGenerateJson(
  req: Request,
  deps: { db: DbClient; user: User; gemini?: typeof generateJson; cap?: number; fetchImpl?: typeof fetch }
): Promise<Response> {
  try {
    const b = await readJson(req);
    const kind = String(b.kind || "rank");
    const parts = (Array.isArray(b.parts) ? b.parts : []) as Part[];
    if (parts.filter((p) => p.type === "image").length > MAX_IMAGES) throw new HttpError(400, "Too many images.");
    const listings = kind === "rank" ? countRankListings(parts) : 0;
    await enforceDailyCap(deps.db, deps.user.userId, listings, deps.cap ?? PRO_DAILY_LISTINGS);
    const gen = deps.gemini ?? generateJson;
    const { out, model } = await withLadder([GEMINI_MODELS.primary, GEMINI_MODELS.fallback], (m) =>
      gen({ model: m, system: String(b.system || ""), parts, schema: b.schema, maxTokens: Math.min(Number(b.maxTokens) || 4000, MAX_TOKENS), kind }, deps.fetchImpl));
    await meter(deps.db, deps.user.userId, { listings, requests: 1, tokensIn: out.usage.in, tokensOut: out.usage.out });
    return json({ result: out.result, model, usage: out.usage });
  } catch (e) { return errorResponse(e, corsHeaders()); }
}

export async function handleGenerateText(
  req: Request,
  deps: { db: DbClient; user: User; gemini?: typeof generateText; fetchImpl?: typeof fetch }
): Promise<Response> {
  try {
    const b = await readJson(req);
    const turns = (Array.isArray(b.turns) ? b.turns : []) as Array<{ role: string; text: string }>;
    const images = (Array.isArray(b.images) ? b.images : []).filter((u) => typeof u === "string").slice(0, MAX_IMAGES) as string[];
    const stream = b.stream === true;
    const maxTokens = Math.min(Number(b.maxTokens) || 1200, MAX_TOKENS);
    // Normalized turns → Gemini contents; photos ride on the earliest user turn.
    const contents: Array<{ role: string; parts: unknown[] }> = [];
    let attached = false;
    for (const t of turns) {
      if (t.role !== "user" && t.role !== "assistant") continue;
      const parts: unknown[] = [{ text: String(t.text || "") }];
      if (t.role === "user" && !attached && images.length) {
        parts.push(...await toGeminiParts(images.map((url) => ({ type: "image", url })), deps.fetchImpl));
        attached = true;
      }
      contents.push({ role: t.role === "assistant" ? "model" : "user", parts });
    }
    if (!contents.length) throw new HttpError(400, "No message.");
    const gen = deps.gemini ?? generateText;
    const run = (onDelta?: (t: string) => void) => withLadder([GEMINI_MODELS.primary, GEMINI_MODELS.fallback], (m) =>
      gen({ model: m, system: String(b.system || ""), contents, maxTokens, onDelta }, deps.fetchImpl));

    if (!stream) {
      const { out, model } = await run();
      await meter(deps.db, deps.user.userId, { requests: 1, tokensIn: out.usage.in, tokensOut: out.usage.out });
      return json({ text: out.text, sources: [], model, usage: out.usage });
    }
    const enc = new TextEncoder();
    const body = new ReadableStream({
      async start(ctrl) {
        const send = (o: unknown) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
        try {
          const { out, model } = await run((t) => send({ text: t }));
          send({ done: true, sources: [], model });
          await meter(deps.db, deps.user.userId, { requests: 1, tokensIn: out.usage.in, tokensOut: out.usage.out });
        } catch (e) {
          send({ error: { message: e instanceof HttpError ? e.message : "Internal error" } });
        } finally { ctrl.close(); }
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", ...corsHeaders() } });
  } catch (e) { return errorResponse(e, corsHeaders()); }
}

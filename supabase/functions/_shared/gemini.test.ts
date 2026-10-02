import { assertEquals, assertRejects } from "@std/assert";
import { generateJson, generateText, withLadder, toGeminiParts } from "./gemini.ts";
import { HttpError } from "./errors.ts";

Deno.env.set("GEMINI_API_KEY", "test-key"); // only ever sent as a header to the stubbed fetch
const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
const err = (status: number, message: string) => Promise.resolve(new Response(JSON.stringify({ error: { code: status, message } }), { status }));
type F = typeof fetch;

Deno.test("generateJson parses structured output + usage", async () => {
  const calls: string[] = [];
  const f = (url: string) => { calls.push(url); return ok({ candidates: [{ content: { parts: [{ text: '{"results":[{"i":0,"s":90}]}' }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 } }); };
  const out = await generateJson({ model: "gemini-3.8-flash", system: "s", parts: [{ type: "text", text: "x" }], schema: { type: "object" }, maxTokens: 100, kind: "rank" }, f as unknown as F);
  assertEquals(out.result, { results: [{ i: 0, s: 90 }] });
  assertEquals(out.usage, { in: 100, out: 20, thinking: 5 });
  assertEquals(calls[0].includes("gemini-3.8-flash:generateContent"), true);
});
Deno.test("blocked prompt → 502", async () => {
  const f = () => ok({ promptFeedback: { blockReason: "SAFETY" } });
  const e = await assertRejects(() => generateJson({ model: "m", system: "s", parts: [], schema: {}, maxTokens: 10, kind: "rank" }, f as unknown as F), HttpError);
  assertEquals(e.status, 502);
});
Deno.test("withLadder falls back on 503 then succeeds", async () => {
  const tried: string[] = [];
  const out = await withLadder(["a", "b"], (m) => { tried.push(m); if (m === "a") throw new HttpError(503, "overloaded"); return Promise.resolve("ok:" + m); });
  assertEquals(out, { out: "ok:b", model: "b", fallback: true });
  assertEquals(tried, ["a", "b"]);
});
Deno.test("withLadder rethrows non-capacity errors immediately", async () => {
  const e = await assertRejects(() => withLadder(["a", "b"], () => { throw new HttpError(400, "bad"); }), HttpError);
  assertEquals(e.status, 400);
});
Deno.test("generateText streams SSE deltas", async () => {
  const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"Fair "}]}}]}\n\ndata: {"candidates":[{"content":{"parts":[{"text":"price."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":3}}\n\n';
  const f = () => Promise.resolve(new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }));
  const deltas: string[] = [];
  const out = await generateText({ model: "m", system: "s", contents: [{ role: "user", parts: [{ text: "q" }] }], maxTokens: 50, onDelta: (t) => deltas.push(t) }, f as unknown as F);
  assertEquals(out.text, "Fair price."); assertEquals(deltas, ["Fair ", "price."]); assertEquals(out.usage.in, 10);
});
Deno.test("toGeminiParts inlines images as base64", async () => {
  const f = () => Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/jpeg" } }));
  const parts = await toGeminiParts([{ type: "text", text: "t" }, { type: "image", url: "https://scontent.fna.fbcdn.net/x.jpg" }], f as unknown as F);
  assertEquals(parts[0], { text: "t" });
  assertEquals(parts[1], { inlineData: { mimeType: "image/jpeg", data: "AQID" } });
});
Deno.test("5xx retried with backoff then surfaced", async () => {
  let n = 0;
  const f = () => { n++; return err(503, "The model is overloaded."); };
  const e = await assertRejects(() => generateJson({ model: "m", system: "s", parts: [], schema: {}, maxTokens: 10, kind: "rank", backoffMs: 1 }, f as unknown as F), HttpError);
  assertEquals(e.status, 503); assertEquals(n, 3);
});

// ---- review fix pass (#9): image fetches are limited to Facebook CDN hosts and capped in size
Deno.test("toGeminiParts ignores non-fbcdn hosts", async () => {
  let fetched = 0;
  const f = () => { fetched++; return Promise.resolve(new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } })); };
  const parts = await toGeminiParts([{ type: "image", url: "https://evil.example/x.png" }, { type: "image", url: "https://scontent.fna.fbcdn.net/v/t1/photo.jpg" }], f as unknown as F);
  assertEquals(fetched, 1); assertEquals(parts.length, 1);
});
Deno.test("toGeminiParts skips oversized images (content-length)", async () => {
  const f = () => Promise.resolve(new Response(new Uint8Array([1]), { headers: { "content-type": "image/jpeg", "content-length": String(20 * 1024 * 1024) } }));
  const parts = await toGeminiParts([{ type: "image", url: "https://scontent.fna.fbcdn.net/x.jpg" }], f as unknown as F);
  assertEquals(parts.length, 0);
});

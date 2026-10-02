import { assertEquals } from "@std/assert";
import { handleGenerateJson, handleGenerateText } from "./handlers.ts";
import { HttpError } from "./errors.ts";
import type { DbClient } from "./usage.ts";

const user = { userId: "u1", email: "a@b.c" };
function db(listings = 0) {
  const calls: unknown[] = [];
  const d: DbClient & { calls: unknown[] } = {
    calls, getProfile: () => Promise.resolve(null), updateProfile: () => Promise.resolve(),
    todayUsage: () => Promise.resolve({ listings, requests: 0 }),
    incrementUsage: (a) => { calls.push(a); return Promise.resolve(); }
  };
  return d;
}
const post = (body: unknown) => new Request("http://x/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const rankBody = { kind: "rank", system: "s", parts: [{ type: "text", text: "Listings (index|price|title):\n0|₪1|a\n1|₪2|b" }], schema: { type: "object" }, maxTokens: 100 };
// deno-lint-ignore no-explicit-any
type G = any;

Deno.test("json: proxies, meters listings + tokens, returns contract shape", async () => {
  const d = db(0);
  const gemini = () => Promise.resolve({ result: { results: [] }, model: "gemini-3.8-flash", usage: { in: 50, out: 5, thinking: 0 } });
  const res = await handleGenerateJson(post(rankBody), { db: d, user, gemini: gemini as G });
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { result: { results: [] }, model: "gemini-3.8-flash", usage: { in: 50, out: 5, thinking: 0 } });
  assertEquals(d.calls[0], { userId: "u1", day: new Date().toISOString().slice(0, 10), listings: 2, requests: 1, tokensIn: 50, tokensOut: 5 });
});
Deno.test("json: over the daily cap → 429 before calling Gemini", async () => {
  let called = 0;
  const res = await handleGenerateJson(post(rankBody), { db: db(4999), user, gemini: (() => { called++; }) as G, cap: 5000 });
  assertEquals(res.status, 429); assertEquals(called, 0);
  assertEquals((await res.json()).error.message, "Pro daily fair-use limit reached — try again tomorrow.");
});
Deno.test("json: inspect kind is not capped by listings", async () => {
  const gemini = () => Promise.resolve({ result: {}, model: "m", usage: { in: 1, out: 1, thinking: 0 } });
  const res = await handleGenerateJson(post({ ...rankBody, kind: "inspect" }), { db: db(5000), user, gemini: gemini as G, cap: 5000 });
  assertEquals(res.status, 200);
});
Deno.test("json: bad body → 400", async () => {
  const res = await handleGenerateJson(new Request("http://x/", { method: "POST", body: "nope" }), { db: db(), user, gemini: (() => {}) as G });
  assertEquals(res.status, 400);
});
Deno.test("json: provider 502 passes through", async () => {
  const res = await handleGenerateJson(post(rankBody), { db: db(), user, gemini: (() => { throw new HttpError(502, "Gemini: blocked"); }) as G });
  assertEquals(res.status, 502); assertEquals((await res.json()).error.message, "Gemini: blocked");
});
Deno.test("text: non-stream JSON", async () => {
  const gemini = () => Promise.resolve({ text: "Fair price.", model: "m", usage: { in: 1, out: 2, thinking: 0 } });
  const res = await handleGenerateText(post({ kind: "chat", system: "s", turns: [{ role: "user", text: "q" }], images: [], maxTokens: 100, stream: false }), { db: db(), user, gemini: gemini as G });
  // `model` is the ladder rung the proxy asked for, not whatever the stub echoes.
  assertEquals(await res.json(), { text: "Fair price.", sources: [], model: "gemini-3.8-flash", usage: { in: 1, out: 2, thinking: 0 } });
});
Deno.test("text: stream emits deltas then done", async () => {
  const gemini = (a: { onDelta?: (t: string) => void }) => { a.onDelta?.("Fair "); a.onDelta?.("price."); return Promise.resolve({ text: "Fair price.", model: "m", usage: { in: 1, out: 2, thinking: 0 } }); };
  const res = await handleGenerateText(post({ kind: "chat", system: "s", turns: [{ role: "user", text: "q" }], images: [], maxTokens: 100, stream: true }), { db: db(), user, gemini: gemini as G });
  assertEquals(res.headers.get("content-type"), "text/event-stream");
  assertEquals(await res.text(), 'data: {"text":"Fair "}\n\ndata: {"text":"price."}\n\ndata: {"done":true,"sources":[],"model":"gemini-3.8-flash"}\n\n');
});
Deno.test("text: turns map to Gemini roles, images attach to first user turn", async () => {
  let seen: unknown;
  const gemini = (a: { contents: unknown }) => { seen = a.contents; return Promise.resolve({ text: "x", model: "m", usage: { in: 0, out: 0, thinking: 0 } }); };
  const fetchImpl = () => Promise.resolve(new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } }));
  await handleGenerateText(post({ kind: "chat", system: "s", turns: [{ role: "user", text: "a" }, { role: "assistant", text: "b" }, { role: "user", text: "c" }], images: ["https://scontent.fna.fbcdn.net/1.jpg"], maxTokens: 10, stream: false }), { db: db(), user, gemini: gemini as G, fetchImpl: fetchImpl as G });
  const c = seen as Array<{ role: string; parts: unknown[] }>;
  assertEquals(c.map((x) => x.role), ["user", "model", "user"]);
  assertEquals(c[0].parts.length, 2);
});

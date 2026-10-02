import { assertEquals, assertRejects } from "@std/assert";
import { createPortalUrl, createTransactionUrl, findOrCreateCustomer, paddleClient, verifyPaddleSignature } from "./paddle.ts";
import { HttpError } from "./errors.ts";

const SECRET = "pdl_ntfset_test_secret";
async function sign(body: string, ts: number, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}:${body}`)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}
const NOW = 1_800_000_000;

Deno.test("signature: valid h1 passes", async () => {
  const body = '{"event_id":"evt_1"}';
  const header = `ts=${NOW};h1=${await sign(body, NOW)}`;
  assertEquals(await verifyPaddleSignature(body, header, SECRET, NOW), true);
});
Deno.test("signature: tampered body fails", async () => {
  const header = `ts=${NOW};h1=${await sign('{"event_id":"evt_1"}', NOW)}`;
  assertEquals(await verifyPaddleSignature('{"event_id":"evt_2"}', header, SECRET, NOW), false);
});
Deno.test("signature: wrong secret fails", async () => {
  const body = "{}";
  const header = `ts=${NOW};h1=${await sign(body, NOW, "other")}`;
  assertEquals(await verifyPaddleSignature(body, header, SECRET, NOW), false);
});
Deno.test("signature: stale timestamp (> 5 min) fails", async () => {
  const body = "{}";
  const old = NOW - 301;
  assertEquals(await verifyPaddleSignature(body, `ts=${old};h1=${await sign(body, old)}`, SECRET, NOW), false);
});
Deno.test("signature: any of several h1 (secret rotation) passes", async () => {
  const body = "{}";
  const header = `ts=${NOW};h1=${"0".repeat(64)};h1=${await sign(body, NOW)}`;
  assertEquals(await verifyPaddleSignature(body, header, SECRET, NOW), true);
});
Deno.test("signature: malformed / empty header fails", async () => {
  assertEquals(await verifyPaddleSignature("{}", "", SECRET, NOW), false);
  assertEquals(await verifyPaddleSignature("{}", "garbage", SECRET, NOW), false);
  assertEquals(await verifyPaddleSignature("{}", `ts=${NOW}`, SECRET, NOW), false);
  assertEquals(await verifyPaddleSignature("{}", `ts=${NOW};h1=${await sign("{}", NOW)}`, "", NOW), false);
});

type Call = { url: string; method: string; auth: string | null; body: unknown };
function fakeFetch(routes: Record<string, (body: unknown) => { status: number; json: unknown }>) {
  const calls: Call[] = [];
  const f = (input: string, init: RequestInit = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: input, method, auth: new Headers(init.headers).get("authorization"), body });
    const path = new URL(input).pathname + new URL(input).search;
    const key = Object.keys(routes).find((k) => `${method} ${path}`.startsWith(k));
    const r = key ? routes[key](body) : { status: 404, json: { error: { code: "not_found", detail: "no route" } } };
    return Promise.resolve(new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } }));
  };
  return { f: f as unknown as typeof fetch, calls };
}

Deno.test("client: sandbox base url + bearer key", async () => {
  const { f, calls } = fakeFetch({ "GET /customers": () => ({ status: 200, json: { data: [] } }) });
  await paddleClient({ apiKey: "pdl_sdbx_apikey_x", env: "sandbox", fetchImpl: f }).get("/customers?email=a%40b.c");
  assertEquals(calls[0].url, "https://sandbox-api.paddle.com/customers?email=a%40b.c");
  assertEquals(calls[0].auth, "Bearer pdl_sdbx_apikey_x");
});
Deno.test("client: production base url", async () => {
  const { f, calls } = fakeFetch({ "GET /customers": () => ({ status: 200, json: { data: [] } }) });
  await paddleClient({ apiKey: "k", env: "production", fetchImpl: f }).get("/customers");
  assertEquals(calls[0].url.startsWith("https://api.paddle.com/"), true);
});
Deno.test("client: Paddle error → 502 HttpError with detail", async () => {
  const { f } = fakeFetch({ "POST /transactions": () => ({ status: 400, json: { error: { code: "bad_request", detail: "price not found" } } }) });
  const e = await assertRejects(() => paddleClient({ apiKey: "k", env: "sandbox", fetchImpl: f }).post("/transactions", {}), HttpError);
  assertEquals(e.status, 502);
  assertEquals(e.message.includes("price not found"), true);
});

Deno.test("findOrCreateCustomer: existing customer by email is reused", async () => {
  const { f, calls } = fakeFetch({ "GET /customers?email=": () => ({ status: 200, json: { data: [{ id: "ctm_existing", email: "a@b.c" }] } }) });
  const id = await findOrCreateCustomer(paddleClient({ apiKey: "k", env: "sandbox", fetchImpl: f }), "a@b.c");
  assertEquals(id, "ctm_existing");
  assertEquals(calls.filter((c) => c.method === "POST").length, 0);
});
Deno.test("findOrCreateCustomer: creates when none found", async () => {
  const { f, calls } = fakeFetch({
    "GET /customers?email=": () => ({ status: 200, json: { data: [] } }),
    "POST /customers": () => ({ status: 201, json: { data: { id: "ctm_new" } } })
  });
  const id = await findOrCreateCustomer(paddleClient({ apiKey: "k", env: "sandbox", fetchImpl: f }), "a@b.c");
  assertEquals(id, "ctm_new");
  assertEquals(calls[1].body, { email: "a@b.c" });
});

// The checkout page comes from the account's Default payment link (Paddle >
// Checkout > Checkout configuration). A per-transaction `checkout.url`
// override needs a fully approved domain, so we never send one.
Deno.test("createTransactionUrl: posts price, customer, user id (no checkout override) → returns checkout url", async () => {
  const { f, calls } = fakeFetch({ "POST /transactions": () => ({ status: 201, json: { data: { id: "txn_1", checkout: { url: "https://site/checkout.html?_ptxn=txn_1" } } } }) });
  const url = await createTransactionUrl(paddleClient({ apiKey: "k", env: "sandbox", fetchImpl: f }), { priceId: "pri_1", customerId: "ctm_1", userId: "u1" });
  assertEquals(url, "https://site/checkout.html?_ptxn=txn_1");
  assertEquals(calls[0].body, { items: [{ price_id: "pri_1", quantity: 1 }], customer_id: "ctm_1", custom_data: { user_id: "u1" }, collection_mode: "automatic" });
});
Deno.test("createTransactionUrl: missing checkout url in response → 502", async () => {
  const { f } = fakeFetch({ "POST /transactions": () => ({ status: 201, json: { data: { id: "txn_1", checkout: { url: null } } } }) });
  const e = await assertRejects(() => createTransactionUrl(paddleClient({ apiKey: "k", env: "sandbox", fetchImpl: f }), { priceId: "p", customerId: "c", userId: "u" }), HttpError);
  assertEquals(e.status, 502);
});

Deno.test("createPortalUrl: posts subscription ids, returns overview url only", async () => {
  const { f, calls } = fakeFetch({ "POST /customers/ctm_1/portal-sessions": () => ({ status: 201, json: { data: { id: "cpls_1", customer_id: "ctm_1", urls: { general: { overview: "https://portal/overview" }, subscriptions: [] } } } }) });
  const url = await createPortalUrl(paddleClient({ apiKey: "k", env: "sandbox", fetchImpl: f }), "ctm_1", ["sub_1"]);
  assertEquals(url, "https://portal/overview");
  assertEquals(calls[0].body, { subscription_ids: ["sub_1"] });
});

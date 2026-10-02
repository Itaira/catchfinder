import { assertEquals, assertRejects } from "@std/assert";
import { accountPayload, createCheckoutUrl, portalUrl } from "./account.ts";
import { HttpError } from "./errors.ts";
import type { Profile } from "./profile.ts";
import type { PaddleClient } from "./paddle.ts";
import type { DbClient } from "./usage.ts";

const base: Profile = { id: "u1", email: "a@b.c", tier: "free", paddle_customer_id: null, paddle_subscription_id: null, subscription_status: null, current_period_end: null, billing_event_at: null };
const pro: Profile = { ...base, tier: "pro", paddle_customer_id: "ctm_1", paddle_subscription_id: "sub_1", subscription_status: "active", current_period_end: "2026-11-01T00:00:00Z" };
function fakeDb(p: Profile | null) {
  const updates: Array<[string, Partial<Profile>]> = [];
  const db: DbClient & { updates: typeof updates } = {
    updates,
    getProfile: () => Promise.resolve(p),
    updateProfile: (id, patch) => { updates.push([id, patch]); return Promise.resolve(); },
    incrementUsage: () => Promise.resolve(),
    todayUsage: () => Promise.resolve({ listings: 42, requests: 3 })
  };
  return db;
}
function fakePaddle(routes: Record<string, (body: unknown) => Record<string, unknown>>) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const hit = (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, body });
    const key = Object.keys(routes).find((k) => `${method} ${path}`.startsWith(k));
    if (!key) return Promise.reject(new HttpError(502, "no route " + method + " " + path));
    return Promise.resolve(routes[key](body));
  };
  const client: PaddleClient = { get: (p) => hit("GET", p), post: (p, b) => hit("POST", p, b) };
  return { client, calls };
}
const user = { userId: "u1", email: "a@b.c" };
const cfg = { priceId: "pri_1", checkoutUrl: "https://site/checkout.html" };
const txn = () => ({ data: { id: "txn_1", checkout: { url: "https://site/checkout.html?_ptxn=txn_1" } } });

Deno.test("accountPayload for active pro", async () => {
  assertEquals(await accountPayload(fakeDb(pro), "u1", 5000), { tier: "pro", subscription_status: "active", current_period_end: "2026-11-01T00:00:00Z", usage_today: { listings: 42, requests: 3 }, limits: { listings_per_day: 5000 } });
});
Deno.test("accountPayload: canceled pro reports free", async () => {
  assertEquals((await accountPayload(fakeDb({ ...pro, subscription_status: "canceled" }), "u1", 5000)).tier, "free");
});
Deno.test("checkout: known customer → transaction for that customer, user id in custom_data", async () => {
  const { client, calls } = fakePaddle({ "POST /transactions": txn });
  const known = { ...base, paddle_customer_id: "ctm_known" };
  const url = await createCheckoutUrl(client, fakeDb(known), user, known, cfg);
  assertEquals(url, "https://site/checkout.html?_ptxn=txn_1");
  assertEquals(calls.map((c) => c.method + " " + c.path), ["POST /transactions"]);
  const body = calls[0].body as { customer_id: string; custom_data: { user_id: string }; items: Array<{ price_id: string }> };
  assertEquals([body.customer_id, body.custom_data.user_id, body.items[0].price_id], ["ctm_known", "u1", "pri_1"]);
});
Deno.test("checkout: no customer yet → find-or-create by email and link it to the profile", async () => {
  const { client, calls } = fakePaddle({
    "GET /customers?email=": () => ({ data: [] }),
    "POST /customers": () => ({ data: { id: "ctm_new" } }),
    "POST /transactions": txn
  });
  const db = fakeDb(base);
  await createCheckoutUrl(client, db, user, base, cfg);
  assertEquals(db.updates, [["u1", { paddle_customer_id: "ctm_new" }]]);
  assertEquals((calls[2].body as { customer_id: string }).customer_id, "ctm_new");
});
Deno.test("checkout: already pro → 409, no Paddle call", async () => {
  const { client, calls } = fakePaddle({});
  const e = await assertRejects(() => createCheckoutUrl(client, fakeDb(pro), user, pro, cfg), HttpError);
  assertEquals([e.status, calls.length], [409, 0]);
});
Deno.test("checkout: missing config → 500; missing email → 400", async () => {
  const { client } = fakePaddle({});
  assertEquals((await assertRejects(() => createCheckoutUrl(client, fakeDb(base), user, base, { priceId: "", checkoutUrl: "x" }), HttpError)).status, 500);
  assertEquals((await assertRejects(() => createCheckoutUrl(client, fakeDb(base), user, base, { priceId: "p", checkoutUrl: "" }), HttpError)).status, 500);
  assertEquals((await assertRejects(() => createCheckoutUrl(client, fakeDb(base), { userId: "u1", email: "" }, base, cfg), HttpError)).status, 400);
});
Deno.test("portal: no customer → 404; with customer → overview url for that customer + subscription", async () => {
  const { client, calls } = fakePaddle({ "POST /customers/ctm_1/portal-sessions": () => ({ data: { urls: { general: { overview: "https://portal/x" } } } }) });
  assertEquals((await assertRejects(() => portalUrl(client, base), HttpError)).status, 404);
  assertEquals(await portalUrl(client, pro), "https://portal/x");
  assertEquals(calls[0].body, { subscription_ids: ["sub_1"] });
});

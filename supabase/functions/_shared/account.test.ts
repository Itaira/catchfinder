import { assertEquals, assertRejects } from "@std/assert";
import { accountPayload, createCheckoutUrl, portalUrl } from "./account.ts";
import { HttpError } from "./errors.ts";
import type { Profile } from "./profile.ts";
// deno-lint-ignore no-explicit-any
type Any = any;

const pro: Profile = { id: "u1", email: "a@b.c", tier: "pro", stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", subscription_status: "active", current_period_end: "2026-11-01T00:00:00Z" };
const db = (p: Profile | null) => ({ getProfile: () => Promise.resolve(p), incrementUsage: () => Promise.resolve(), todayUsage: () => Promise.resolve({ listings: 42, requests: 3 }), updateProfile: () => Promise.resolve() });

Deno.test("accountPayload for active pro", async () => {
  assertEquals(await accountPayload(db(pro), "u1", 5000), { tier: "pro", subscription_status: "active", current_period_end: "2026-11-01T00:00:00Z", usage_today: { listings: 42, requests: 3 }, limits: { listings_per_day: 5000 } });
});
Deno.test("accountPayload: canceled pro reports free", async () => {
  const p = await accountPayload(db({ ...pro, subscription_status: "canceled" }), "u1", 5000);
  assertEquals(p.tier, "free");
});
Deno.test("createCheckoutUrl reuses the customer and sets client_reference_id, no trial", async () => {
  let params: Record<string, unknown> = {};
  const stripe = { checkout: { sessions: { create: (p: Record<string, unknown>) => { params = p; return Promise.resolve({ url: "https://checkout/x" }); } } } };
  const url = await createCheckoutUrl(stripe as Any, db(pro), { userId: "u1", email: "a@b.c" }, pro, { success: "https://s", cancel: "https://c" }, "price_123");
  assertEquals(url, "https://checkout/x");
  assertEquals(params.customer, "cus_1"); assertEquals(params.customer_email, undefined);
  assertEquals(params.client_reference_id, "u1"); assertEquals(params.mode, "subscription");
  assertEquals((params.line_items as Array<{ price: string }>)[0].price, "price_123");
  assertEquals(params.subscription_data, undefined);
});
Deno.test("createCheckoutUrl without a customer uses customer_email", async () => {
  let params: Record<string, unknown> = {};
  const stripe = { checkout: { sessions: { create: (p: Record<string, unknown>) => { params = p; return Promise.resolve({ url: "u" }); } } } };
  await createCheckoutUrl(stripe as Any, db(null), { userId: "u1", email: "a@b.c" }, null, { success: "s", cancel: "c" }, "price_123");
  assertEquals(params.customer, undefined); assertEquals(params.customer_email, "a@b.c");
});
Deno.test("createCheckoutUrl without a price id → 500", async () => {
  const e = await assertRejects(() => createCheckoutUrl({} as Any, db(null), { userId: "u1", email: "" }, null, { success: "s", cancel: "c" }, ""), HttpError);
  assertEquals(e.status, 500);
});
Deno.test("portalUrl: no customer → 404; with customer → url", async () => {
  const stripe = { billingPortal: { sessions: { create: (p: { customer: string }) => Promise.resolve({ url: "https://portal/" + p.customer }) } } };
  const e = await assertRejects(() => portalUrl(stripe as Any, { ...pro, stripe_customer_id: null }, "r"), HttpError);
  assertEquals(e.status, 404);
  assertEquals(await portalUrl(stripe as Any, pro, "r"), "https://portal/cus_1");
});

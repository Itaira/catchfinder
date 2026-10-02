import { assertEquals } from "@std/assert";
import { applyStripeEvent, type WebhookDb } from "./webhook.ts";
import type { Profile } from "./profile.ts";

function memDb() {
  const profiles = new Map<string, Profile>([["u1", { id: "u1", email: "a@b.c", tier: "free", stripe_customer_id: null, stripe_subscription_id: null, subscription_status: null, current_period_end: null }]]);
  const seen = new Set<string>();
  const db: WebhookDb = {
    getProfile: (id) => Promise.resolve(profiles.get(id) ?? null),
    updateProfile: (id, patch) => { profiles.set(id, { ...profiles.get(id)!, ...patch }); return Promise.resolve(); },
    incrementUsage: () => Promise.resolve(), todayUsage: () => Promise.resolve({ listings: 0, requests: 0 }),
    recordEvent: (id) => { if (seen.has(id)) return Promise.resolve(false); seen.add(id); return Promise.resolve(true); },
    findProfileByCustomer: (c) => Promise.resolve([...profiles.values()].find((p) => p.stripe_customer_id === c) ?? null),
    findProfileBySubscription: (s) => Promise.resolve([...profiles.values()].find((p) => p.stripe_subscription_id === s) ?? null)
  };
  return { db, profiles };
}
const fx = (n: string) => JSON.parse(Deno.readTextFileSync(new URL(`./fixtures/stripe/${n}.json`, import.meta.url)));

Deno.test("checkout.completed links ids and turns pro; subscription.updated sets period end", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed"));
  assertEquals([profiles.get("u1")!.stripe_customer_id, profiles.get("u1")!.tier], ["cus_1", "pro"]);
  await applyStripeEvent(db, fx("subscription.updated.active"));
  const p = profiles.get("u1")!;
  assertEquals([p.tier, p.subscription_status, p.current_period_end], ["pro", "active", "2026-10-31T00:00:00.000Z"]);
});
Deno.test("subscription.deleted → free", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed")); await applyStripeEvent(db, fx("subscription.updated.active")); await applyStripeEvent(db, fx("subscription.deleted"));
  assertEquals(profiles.get("u1")!.tier, "free"); assertEquals(profiles.get("u1")!.subscription_status, "canceled");
});
Deno.test("duplicate event id is a no-op", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed")); await applyStripeEvent(db, fx("subscription.updated.active"));
  profiles.get("u1")!.tier = "free"; // tamper, then replay the same event
  const r = await applyStripeEvent(db, fx("subscription.updated.active"));
  assertEquals(r.applied, false); assertEquals(profiles.get("u1")!.tier, "free");
});
Deno.test("subscription.updated before checkout.completed is skipped, checkout still links", async () => {
  const { db, profiles } = memDb();
  const early = await applyStripeEvent(db, fx("subscription.updated.active"));
  assertEquals(early.applied, false);
  await applyStripeEvent(db, fx("checkout.completed"));
  assertEquals(profiles.get("u1")!.stripe_subscription_id, "sub_1");
  assertEquals(profiles.get("u1")!.tier, "pro");
});
Deno.test("payment_failed records past_due, keeps pro until Stripe says canceled", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed")); await applyStripeEvent(db, fx("subscription.updated.active"));
  await applyStripeEvent(db, fx("invoice.payment_failed"));
  assertEquals(profiles.get("u1")!.subscription_status, "past_due"); assertEquals(profiles.get("u1")!.tier, "pro");
});
Deno.test("unknown event types are acknowledged, not applied", async () => {
  const { db } = memDb();
  // deno-lint-ignore no-explicit-any
  assertEquals((await applyStripeEvent(db, { id: "evt_x", type: "charge.refunded", data: { object: {} } } as any)).applied, false);
});

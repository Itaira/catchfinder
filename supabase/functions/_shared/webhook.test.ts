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
    forgetEvent: (id) => { seen.delete(id); return Promise.resolve(); },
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

// ---- review fix pass ----
Deno.test("fix#4: checkout.completed with payment_status unpaid links ids but does not grant pro", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed.unpaid"));
  const p = profiles.get("u1")!;
  assertEquals([p.stripe_customer_id, p.stripe_subscription_id, p.tier], ["cus_1", "sub_1", "free"]);
});
Deno.test("fix#5: a failed apply does not consume the event id — Stripe's retry applies it", async () => {
  const { db, profiles } = memDb();
  let failOnce = true;
  const flaky: WebhookDb = { ...db, updateProfile: (id, patch) => { if (failOnce) { failOnce = false; return Promise.reject(new Error("db blip")); } return db.updateProfile(id, patch); } };
  let threw = false;
  try { await applyStripeEvent(flaky, fx("checkout.completed")); } catch (_) { threw = true; }
  assertEquals(threw, true);
  const r = await applyStripeEvent(flaky, fx("checkout.completed")); // retry
  assertEquals(r.applied, true); assertEquals(profiles.get("u1")!.tier, "pro");
});
Deno.test("fix#6: payment_failed after subscription.deleted does not re-promote", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed")); await applyStripeEvent(db, fx("subscription.updated.active"));
  await applyStripeEvent(db, fx("subscription.deleted"));
  await applyStripeEvent(db, fx("invoice.payment_failed"));
  assertEquals([profiles.get("u1")!.tier, profiles.get("u1")!.subscription_status], ["free", "canceled"]);
});
Deno.test("fix#7: an old subscription's deleted event does not downgrade a re-subscribed customer", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed")); await applyStripeEvent(db, fx("subscription.updated.active")); // sub_1
  await applyStripeEvent(db, fx("subscription.created.new")); // sub_2 on the same customer
  assertEquals(profiles.get("u1")!.stripe_subscription_id, "sub_2");
  const r = await applyStripeEvent(db, fx("subscription.deleted")); // sub_1 deleted, arrives late
  assertEquals(r.applied, false);
  assertEquals([profiles.get("u1")!.tier, profiles.get("u1")!.stripe_subscription_id], ["pro", "sub_2"]);
});

import { assertEquals, assertRejects } from "@std/assert";
import { applyPaddleEvent, type PaddleEvent, type WebhookDb } from "./webhook.ts";
import type { Profile } from "./profile.ts";

const blank = (id: string): Profile => ({
  id, email: "a@b.c", tier: "free", paddle_customer_id: null, paddle_subscription_id: null,
  subscription_status: null, current_period_end: null, billing_event_at: null
});
function memDb() {
  const profiles = new Map<string, Profile>([["u1", blank("u1")]]);
  const seen = new Set<string>();
  const db: WebhookDb = {
    getProfile: (id) => Promise.resolve(profiles.get(id) ?? null),
    updateProfile: (id, patch) => { profiles.set(id, { ...profiles.get(id)!, ...patch }); return Promise.resolve(); },
    incrementUsage: () => Promise.resolve(), todayUsage: () => Promise.resolve({ listings: 0, requests: 0 }),
    recordEvent: (id) => { if (seen.has(id)) return Promise.resolve(false); seen.add(id); return Promise.resolve(true); },
    forgetEvent: (id) => { seen.delete(id); return Promise.resolve(); },
    findProfileByCustomer: (c) => Promise.resolve([...profiles.values()].find((p) => p.paddle_customer_id === c) ?? null),
    findProfileBySubscription: (s) => Promise.resolve([...profiles.values()].find((p) => p.paddle_subscription_id === s) ?? null)
  };
  return { db, profiles, u1: () => profiles.get("u1")! };
}
const fx = (n: string): PaddleEvent => JSON.parse(Deno.readTextFileSync(new URL(`./fixtures/paddle/${n}.json`, import.meta.url)));

Deno.test("transaction.completed links customer + subscription and grants pro", async () => {
  const { db, u1 } = memDb();
  assertEquals((await applyPaddleEvent(db, fx("transaction.completed"))).applied, true);
  assertEquals([u1().paddle_customer_id, u1().paddle_subscription_id, u1().subscription_status, u1().tier], ["ctm_1", "sub_1", "active", "pro"]);
});
Deno.test("subscription.activated sets status and current period end", async () => {
  const { db, u1 } = memDb();
  await applyPaddleEvent(db, fx("transaction.completed"));
  await applyPaddleEvent(db, fx("subscription.activated"));
  assertEquals([u1().tier, u1().subscription_status, u1().current_period_end], ["pro", "active", "2026-11-02T10:00:00.000Z"]);
});
Deno.test("past_due keeps pro; canceled → free", async () => {
  const { db, u1 } = memDb();
  await applyPaddleEvent(db, fx("subscription.activated"));
  await applyPaddleEvent(db, fx("subscription.past_due"));
  assertEquals([u1().tier, u1().subscription_status], ["pro", "past_due"]);
  await applyPaddleEvent(db, fx("subscription.canceled"));
  assertEquals([u1().tier, u1().subscription_status], ["free", "canceled"]);
});
Deno.test("paused → free, resumed → pro", async () => {
  const { db, u1 } = memDb();
  await applyPaddleEvent(db, fx("subscription.activated"));
  await applyPaddleEvent(db, fx("subscription.paused"));
  assertEquals(u1().tier, "free");
  await applyPaddleEvent(db, fx("subscription.resumed"));
  assertEquals([u1().tier, u1().current_period_end], ["pro", "2026-11-12T09:00:00.000Z"]);
});
Deno.test("duplicate event id is a no-op", async () => {
  const { db, profiles, u1 } = memDb();
  await applyPaddleEvent(db, fx("subscription.activated"));
  profiles.set("u1", { ...u1(), tier: "free" }); // tamper, then replay the same event
  const r = await applyPaddleEvent(db, fx("subscription.activated"));
  assertEquals([r.applied, u1().tier], [false, "free"]);
});
Deno.test("out of order: a late past_due (occurred earlier) does not revive a canceled subscription", async () => {
  const { db, u1 } = memDb();
  await applyPaddleEvent(db, fx("subscription.activated"));
  await applyPaddleEvent(db, fx("subscription.canceled")); // occurred 2026-11-20
  const r = await applyPaddleEvent(db, fx("subscription.past_due")); // occurred 2026-11-02, delivered late
  assertEquals([r.applied, u1().tier, u1().subscription_status], [false, "free", "canceled"]);
});
Deno.test("subscription event before transaction.completed: found via custom_data.user_id; late transaction is skipped", async () => {
  const { db, u1 } = memDb();
  assertEquals((await applyPaddleEvent(db, fx("subscription.activated"))).applied, true);
  assertEquals([u1().tier, u1().paddle_subscription_id, u1().paddle_customer_id], ["pro", "sub_1", "ctm_1"]);
  const late = await applyPaddleEvent(db, fx("transaction.completed")); // occurred 1 s earlier
  assertEquals(late.applied, false);
  assertEquals(u1().current_period_end, "2026-11-02T10:00:00.000Z"); // not clobbered
});
Deno.test("re-subscribe: the old subscription's cancellation does not downgrade the new one", async () => {
  const { db, u1 } = memDb();
  await applyPaddleEvent(db, fx("subscription.activated")); // sub_1
  await applyPaddleEvent(db, fx("subscription.created.resubscribe")); // sub_2, 2026-11-10
  assertEquals(u1().paddle_subscription_id, "sub_2");
  const r = await applyPaddleEvent(db, fx("subscription.canceled")); // sub_1 ends 2026-11-20
  assertEquals([r.applied, u1().tier, u1().paddle_subscription_id], [false, "pro", "sub_2"]);
});
Deno.test("a failed apply releases the event id so Paddle's retry applies it", async () => {
  const { db, u1 } = memDb();
  let failOnce = true;
  const flaky: WebhookDb = { ...db, updateProfile: (id, patch) => { if (failOnce) { failOnce = false; return Promise.reject(new Error("db blip")); } return db.updateProfile(id, patch); } };
  await assertRejects(() => applyPaddleEvent(flaky, fx("transaction.completed")));
  assertEquals((await applyPaddleEvent(flaky, fx("transaction.completed"))).applied, true);
  assertEquals(u1().tier, "pro");
});
Deno.test("one-off transaction (no subscription) and unknown events are acknowledged, not applied", async () => {
  const { db, u1 } = memDb();
  assertEquals((await applyPaddleEvent(db, fx("transaction.completed.oneoff"))).applied, false);
  assertEquals((await applyPaddleEvent(db, { event_id: "evt_x", event_type: "customer.updated", occurred_at: "2026-10-02T00:00:00Z", data: {} })).applied, false);
  assertEquals(u1().tier, "free");
});
Deno.test("events for an unknown user/customer are acknowledged, not applied", async () => {
  const { db } = memDb();
  const ev = fx("subscription.activated");
  const r = await applyPaddleEvent(db, { ...ev, event_id: "evt_other", data: { ...ev.data, id: "sub_x", customer_id: "ctm_x", custom_data: { user_id: "nobody" } } });
  assertEquals(r.applied, false);
});

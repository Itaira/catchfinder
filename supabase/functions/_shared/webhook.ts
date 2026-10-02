import type { DbClient } from "./usage.ts";
import { PRO_STATUSES, type Profile } from "./profile.ts";

export interface WebhookDb extends DbClient {
  recordEvent(id: string): Promise<boolean>; // false when already seen
  forgetEvent(id: string): Promise<void>;    // undo recordEvent when applying failed (so Paddle's retry works)
  findProfileByCustomer(customerId: string): Promise<Profile | null>;
  findProfileBySubscription(subscriptionId: string): Promise<Profile | null>;
}

// Paddle Billing notification envelope (the parts we read).
export interface PaddleEvent {
  event_id: string;
  event_type: string;
  occurred_at: string;
  data: Record<string, unknown>;
}

type Result = { applied: boolean; reason?: string };
const tierFor = (status: string | null | undefined): "pro" | "free" => (PRO_STATUSES.has(status ?? "") ? "pro" : "free");
// Paddle doesn't guarantee delivery order: an event that happened before the
// last one we applied is stale. Equal timestamps apply (transaction.completed
// and subscription.activated can share a millisecond).
const isNewer = (occurredAt: string, last: string | null) => !last || Date.parse(occurredAt) >= Date.parse(last);
const userIdOf = (d: Record<string, unknown>) => ((d.custom_data as { user_id?: string } | null) || {}).user_id || "";

// Idempotent and order-tolerant: every event id is recorded once (and released
// again if applying throws, so the retry gets a real attempt); tier always
// derives from the subscription status Paddle reports.
export async function applyPaddleEvent(db: WebhookDb, event: PaddleEvent): Promise<Result> {
  if (!(await db.recordEvent(event.event_id))) return { applied: false, reason: "duplicate" };
  try {
    return await apply(db, event);
  } catch (e) {
    await db.forgetEvent(event.event_id).catch(() => {});
    throw e;
  }
}

async function apply(db: WebhookDb, event: PaddleEvent): Promise<Result> {
  const d = event.data || {};
  const occurredAt = event.occurred_at || new Date().toISOString();
  if (event.event_type === "transaction.completed") {
    const subId = d.subscription_id as string | null;
    const userId = userIdOf(d);
    if (!subId || !userId) return { applied: false, reason: "not a subscription purchase" };
    const p = await db.getProfile(userId);
    if (!p) { console.warn("[cf] transaction for unknown user", userId); return { applied: false, reason: "unknown user" }; }
    if (!isNewer(occurredAt, p.billing_event_at)) return { applied: false, reason: "stale" };
    // A completed transaction for a subscription = the period is paid.
    await db.updateProfile(p.id, {
      paddle_customer_id: (d.customer_id as string) || p.paddle_customer_id,
      paddle_subscription_id: subId,
      subscription_status: "active", tier: "pro", billing_event_at: occurredAt
    });
    return { applied: true };
  }
  if (event.event_type.startsWith("subscription.")) {
    const subId = d.id as string;
    const userId = userIdOf(d);
    const p = (await db.findProfileBySubscription(subId))
      ?? (userId ? await db.getProfile(userId) : null)
      ?? (await db.findProfileByCustomer(d.customer_id as string));
    if (!p) { console.warn("[cf] subscription event for unknown customer", d.customer_id); return { applied: false, reason: "unknown subscription" }; }
    // Re-subscribe safety: an older subscription's events never overwrite the
    // one on file; only a newly created subscription replaces it.
    if (p.paddle_subscription_id && p.paddle_subscription_id !== subId && event.event_type !== "subscription.created") {
      return { applied: false, reason: "stale subscription" };
    }
    if (!isNewer(occurredAt, p.billing_event_at)) return { applied: false, reason: "stale" };
    const status = d.status as string;
    const period = d.current_billing_period as { ends_at?: string } | null;
    await db.updateProfile(p.id, {
      paddle_subscription_id: subId,
      paddle_customer_id: (d.customer_id as string) || p.paddle_customer_id,
      subscription_status: status, tier: tierFor(status),
      current_period_end: period?.ends_at ?? null,
      billing_event_at: occurredAt
    });
    return { applied: true };
  }
  return { applied: false, reason: "ignored" };
}

import type Stripe from "stripe";
import type { DbClient } from "./usage.ts";
import { PRO_STATUSES, type Profile } from "./profile.ts";

export interface WebhookDb extends DbClient {
  recordEvent(id: string): Promise<boolean>; // false when already seen
  forgetEvent(id: string): Promise<void>;    // undo recordEvent when applying failed (so Stripe's retry works)
  findProfileByCustomer(customerId: string): Promise<Profile | null>;
  findProfileBySubscription(subscriptionId: string): Promise<Profile | null>;
}
const tierFor = (status: string | null | undefined): "pro" | "free" => (PRO_STATUSES.has(status ?? "") ? "pro" : "free");
const iso = (unix?: number | null) => (unix ? new Date(unix * 1000).toISOString() : null);

// Idempotent and order-tolerant: every event id is recorded once (and
// released again if applying it throws, so Stripe's retry gets a real
// attempt); tier is always derived from the subscription status Stripe
// reports, never from the order events happen to arrive in.
export async function applyStripeEvent(db: WebhookDb, event: Stripe.Event): Promise<{ applied: boolean; reason?: string }> {
  if (!(await db.recordEvent(event.id))) return { applied: false, reason: "duplicate" };
  try {
    return await apply(db, event);
  } catch (e) {
    await db.forgetEvent(event.id).catch(() => {});
    throw e;
  }
}

async function apply(db: WebhookDb, event: Stripe.Event): Promise<{ applied: boolean; reason?: string }> {
  const obj = event.data.object as unknown as Record<string, unknown>;
  switch (event.type) {
    case "checkout.session.completed": {
      const userId = obj.client_reference_id as string | null;
      if (!userId || obj.mode !== "subscription") { console.warn("[cf] checkout without client_reference_id", obj.id); return { applied: false, reason: "no user" }; }
      // Always link the ids. Grant Pro only when the first invoice is actually
      // paid; a delayed payment method leaves payment_status "unpaid" and the
      // customer.subscription.* events decide the status later.
      const paid = obj.payment_status === "paid";
      await db.updateProfile(userId, {
        stripe_customer_id: (obj.customer as string) || null,
        stripe_subscription_id: (obj.subscription as string) || null,
        ...(paid ? { subscription_status: "active", tier: "pro" } : {})
      });
      return { applied: true };
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const subId = obj.id as string;
      let p = await db.findProfileBySubscription(subId);
      if (!p) {
        // Fall back to the customer, but never let an older subscription's
        // event overwrite a newer one (re-subscribe while the old one ends).
        p = await db.findProfileByCustomer(obj.customer as string);
        if (p && p.stripe_subscription_id && p.stripe_subscription_id !== subId && event.type !== "customer.subscription.created") {
          return { applied: false, reason: "stale subscription" };
        }
      }
      if (!p) { console.warn("[cf] subscription event for unknown customer", obj.customer); return { applied: false, reason: "unknown subscription" }; }
      const status = obj.status as string;
      await db.updateProfile(p.id, { stripe_subscription_id: subId, subscription_status: status, tier: tierFor(status), current_period_end: iso(obj.current_period_end as number) });
      return { applied: true };
    }
    case "invoice.payment_failed": {
      const p = (await db.findProfileBySubscription(obj.subscription as string)) ?? (await db.findProfileByCustomer(obj.customer as string));
      if (!p) return { applied: false, reason: "unknown customer" };
      // Status only, and only from an active subscription: a late
      // payment_failed must never revive a canceled one. Tier is untouched.
      if (p.subscription_status !== "active") return { applied: false, reason: "not active" };
      await db.updateProfile(p.id, { subscription_status: "past_due" });
      return { applied: true };
    }
    default:
      return { applied: false, reason: "ignored" };
  }
}

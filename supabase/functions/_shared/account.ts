import type Stripe from "stripe";
import { HttpError } from "./errors.ts";
import { isProActive, type Profile } from "./profile.ts";
import { utcDay, type DbClient } from "./usage.ts";
import type { User } from "./auth.ts";

// What the extension's `accountSync` reads. `tier` is the effective tier
// (a canceled Pro profile reports "free").
export async function accountPayload(db: DbClient, userId: string, cap: number) {
  const p = await db.getProfile(userId);
  const usage = await db.todayUsage(userId, utcDay());
  return {
    tier: isProActive(p) ? "pro" : "free",
    subscription_status: p?.subscription_status ?? null,
    current_period_end: p?.current_period_end ?? null,
    usage_today: usage,
    limits: { listings_per_day: cap }
  };
}

// Stripe Checkout for the Pro subscription: billed at checkout, no trial.
// A returning customer is reused so Stripe doesn't create duplicates.
export async function createCheckoutUrl(
  stripe: Stripe, _db: DbClient, user: User, profile: Profile | null,
  urls: { success: string; cancel: string }, priceId = Deno.env.get("STRIPE_PRICE_ID") ?? ""
): Promise<string> {
  if (!priceId) throw new HttpError(500, "Billing is not configured.");
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "subscription",
    line_items: [{ price: priceId, quantity: 1 }],
    client_reference_id: user.userId,
    success_url: urls.success,
    cancel_url: urls.cancel,
    allow_promotion_codes: false
  };
  if (profile?.stripe_customer_id) params.customer = profile.stripe_customer_id;
  else params.customer_email = user.email || undefined;
  const session = await stripe.checkout.sessions.create(params);
  if (!session.url) throw new HttpError(502, "Stripe did not return a checkout URL.");
  return session.url;
}

export async function portalUrl(stripe: Stripe, profile: Profile | null, returnUrl: string): Promise<string> {
  if (!profile?.stripe_customer_id) throw new HttpError(404, "No subscription on this account yet.");
  const s = await stripe.billingPortal.sessions.create({ customer: profile.stripe_customer_id, return_url: returnUrl });
  return s.url;
}

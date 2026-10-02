import { HttpError } from "./errors.ts";
import { isProActive, type Profile } from "./profile.ts";
import { utcDay, type DbClient } from "./usage.ts";
import type { User } from "./auth.ts";
import { createPortalUrl, createTransactionUrl, findOrCreateCustomer, type PaddleClient } from "./paddle.ts";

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

// Paddle checkout for the Pro price ($4.99/month, billed at checkout). The
// customer is resolved server-side from the signed-in user (never from the
// request), linked to the profile right away, and the user id rides along in
// custom_data so every resulting webhook can be tied back to this account.
export async function createCheckoutUrl(
  paddle: PaddleClient, db: DbClient, user: User, profile: Profile | null,
  cfg: { priceId: string; checkoutUrl: string }
): Promise<string> {
  if (!cfg.priceId || !cfg.checkoutUrl) throw new HttpError(500, "Billing is not configured.");
  if (!user.email) throw new HttpError(400, "Your account has no email address.");
  if (isProActive(profile)) throw new HttpError(409, "You're already on Pro.");
  let customerId = profile?.paddle_customer_id || "";
  if (!customerId) {
    customerId = await findOrCreateCustomer(paddle, user.email);
    await db.updateProfile(user.userId, { paddle_customer_id: customerId });
  }
  return createTransactionUrl(paddle, { priceId: cfg.priceId, customerId, userId: user.userId, checkoutUrl: cfg.checkoutUrl });
}

export async function portalUrl(paddle: PaddleClient, profile: Profile | null): Promise<string> {
  if (!profile?.paddle_customer_id) throw new HttpError(404, "No subscription on this account yet.");
  return createPortalUrl(paddle, profile.paddle_customer_id, profile.paddle_subscription_id ? [profile.paddle_subscription_id] : []);
}

import { HttpError } from "./errors.ts";
export interface Profile {
  id: string; email: string; tier: "free" | "pro";
  paddle_customer_id: string | null; paddle_subscription_id: string | null;
  subscription_status: string | null; current_period_end: string | null;
  billing_event_at: string | null; // occurred_at of the last applied billing event
}
// Billing states that keep Pro on. past_due stays on while Paddle retries the payment.
export const PRO_STATUSES = new Set(["active", "past_due"]);
export function isProActive(p: Profile | null): boolean {
  return !!p && p.tier === "pro" && PRO_STATUSES.has(p.subscription_status ?? "");
}
export function requirePro(p: Profile | null): Profile {
  if (!isProActive(p)) throw new HttpError(402, "Your Pro subscription is inactive. Open your profile to manage it.");
  return p!;
}

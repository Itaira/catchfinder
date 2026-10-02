import { assertEquals, assertThrows } from "@std/assert";
import { requirePro, type Profile } from "./profile.ts";
import { HttpError } from "./errors.ts";
const base: Profile = { id: "u", email: "", tier: "pro", stripe_customer_id: null, stripe_subscription_id: null, subscription_status: "active", current_period_end: null };
Deno.test("active pro passes", () => { requirePro(base); });
Deno.test("past_due still passes", () => { requirePro({ ...base, subscription_status: "past_due" }); });
for (const status of ["canceled", "unpaid", "incomplete", "trialing", null]) {
  Deno.test(`status ${status} → 402`, () => {
    const e = assertThrows(() => requirePro({ ...base, subscription_status: status }), HttpError);
    assertEquals(e.status, 402);
  });
}
Deno.test("free tier → 402; null profile → 402", () => {
  assertEquals(assertThrows(() => requirePro({ ...base, tier: "free" }), HttpError).status, 402);
  assertEquals(assertThrows(() => requirePro(null), HttpError).status, 402);
});

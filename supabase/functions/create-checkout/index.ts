import { handleOptions, corsHeaders } from "../_shared/cors.ts";
import { errorResponse } from "../_shared/errors.ts";
import { requireUser } from "../_shared/auth.ts";
import { supabaseDb } from "../_shared/db.ts";
import { stripeClient } from "../_shared/stripe.ts";
import { createCheckoutUrl } from "../_shared/account.ts";

Deno.serve(async (req) => {
  const pre = handleOptions(req); if (pre) return pre;
  try {
    const user = await requireUser(req);
    const db = supabaseDb();
    const url = await createCheckoutUrl(stripeClient(), db, user, await db.getProfile(user.userId), {
      success: Deno.env.get("CHECKOUT_SUCCESS_URL") || "https://catchfinder.app/thanks",
      cancel: Deno.env.get("CHECKOUT_CANCEL_URL") || "https://catchfinder.app/cancel"
    });
    return new Response(JSON.stringify({ url }), { headers: { "content-type": "application/json", ...corsHeaders() } });
  } catch (e) { return errorResponse(e, corsHeaders()); }
});

import { handleOptions, corsHeaders } from "../_shared/cors.ts";
import { errorResponse } from "../_shared/errors.ts";
import { requireUser } from "../_shared/auth.ts";
import { supabaseDb } from "../_shared/db.ts";
import { paddleClient } from "../_shared/paddle.ts";
import { createCheckoutUrl } from "../_shared/account.ts";

Deno.serve(async (req) => {
  const pre = handleOptions(req); if (pre) return pre;
  try {
    const user = await requireUser(req);
    const db = supabaseDb();
    const url = await createCheckoutUrl(paddleClient(), db, user, await db.getProfile(user.userId), {
      priceId: Deno.env.get("PADDLE_PRICE_ID") ?? "",
      checkoutUrl: Deno.env.get("PADDLE_CHECKOUT_URL") ?? ""
    });
    return new Response(JSON.stringify({ url }), { headers: { "content-type": "application/json", ...corsHeaders() } });
  } catch (e) { return errorResponse(e, corsHeaders()); }
});

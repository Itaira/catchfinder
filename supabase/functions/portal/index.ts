import { handleOptions, corsHeaders } from "../_shared/cors.ts";
import { errorResponse } from "../_shared/errors.ts";
import { requireUser } from "../_shared/auth.ts";
import { supabaseDb } from "../_shared/db.ts";
import { stripeClient } from "../_shared/stripe.ts";
import { portalUrl } from "../_shared/account.ts";

Deno.serve(async (req) => {
  const pre = handleOptions(req); if (pre) return pre;
  try {
    const user = await requireUser(req);
    const db = supabaseDb();
    const url = await portalUrl(stripeClient(), await db.getProfile(user.userId), Deno.env.get("PORTAL_RETURN_URL") || "https://catchfinder.app/account");
    return new Response(JSON.stringify({ url }), { headers: { "content-type": "application/json", ...corsHeaders() } });
  } catch (e) { return errorResponse(e, corsHeaders()); }
});

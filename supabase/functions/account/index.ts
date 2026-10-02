import { handleOptions, corsHeaders } from "../_shared/cors.ts";
import { errorResponse } from "../_shared/errors.ts";
import { requireUser } from "../_shared/auth.ts";
import { supabaseDb } from "../_shared/db.ts";
import { accountPayload } from "../_shared/account.ts";
import { PRO_DAILY_LISTINGS } from "../_shared/usage.ts";

Deno.serve(async (req) => {
  const pre = handleOptions(req); if (pre) return pre;
  try {
    const user = await requireUser(req);
    const body = await accountPayload(supabaseDb(), user.userId, PRO_DAILY_LISTINGS);
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...corsHeaders() } });
  } catch (e) { return errorResponse(e, corsHeaders()); }
});

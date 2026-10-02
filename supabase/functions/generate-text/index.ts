import { handleOptions, corsHeaders } from "../_shared/cors.ts";
import { errorResponse } from "../_shared/errors.ts";
import { requireUser } from "../_shared/auth.ts";
import { requirePro } from "../_shared/profile.ts";
import { supabaseDb } from "../_shared/db.ts";
import { handleGenerateText } from "../_shared/handlers.ts";

Deno.serve(async (req) => {
  const pre = handleOptions(req); if (pre) return pre;
  try {
    const user = await requireUser(req);
    const db = supabaseDb();
    requirePro(await db.getProfile(user.userId));
    return await handleGenerateText(req, { db, user });
  } catch (e) { return errorResponse(e, corsHeaders()); }
});

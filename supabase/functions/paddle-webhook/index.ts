import { supabaseDb } from "../_shared/db.ts";
import { verifyPaddleSignature } from "../_shared/paddle.ts";
import { applyPaddleEvent, type PaddleEvent } from "../_shared/webhook.ts";

// Deployed with --no-verify-jwt: Paddle authenticates with Paddle-Signature.
// Paddle retries every non-2xx (3x over ~15 min in sandbox, ~3 days live) and
// treats >5 s as a failure, so: verify the raw body, apply (a few row writes),
// acknowledge. Only a 2xx marks an event delivered.
Deno.serve(async (req) => {
  const signature = req.headers.get("paddle-signature") ?? "";
  const raw = await req.text();
  if (!signature || !raw) return new Response("missing signature or body", { status: 400 });
  if (!(await verifyPaddleSignature(raw, signature, Deno.env.get("PADDLE_WEBHOOK_SECRET") ?? ""))) {
    console.warn("[cf] paddle webhook: signature check failed");
    return new Response("bad signature", { status: 401 });
  }
  try {
    const event = JSON.parse(raw) as PaddleEvent;
    const r = await applyPaddleEvent(supabaseDb(), event);
    console.log("[cf] paddle", event.event_type, event.event_id, JSON.stringify(r));
    return new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
  } catch (e) {
    console.error("[cf] paddle webhook failed", e);
    return new Response("error", { status: 500 }); // retried by Paddle
  }
});

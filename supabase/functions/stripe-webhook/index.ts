import { stripeClient, cryptoProvider } from "../_shared/stripe.ts";
import { supabaseDb } from "../_shared/db.ts";
import { applyStripeEvent } from "../_shared/webhook.ts";

// Deployed with --no-verify-jwt: Stripe authenticates with its signature.
Deno.serve(async (req) => {
  const sig = req.headers.get("stripe-signature");
  const secret = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
  if (!sig || !secret) return new Response("missing signature", { status: 400 });
  const raw = await req.text();
  let event;
  try { event = await stripeClient().webhooks.constructEventAsync(raw, sig, secret, undefined, cryptoProvider); }
  catch (e) { console.warn("[cf] bad webhook signature", e); return new Response("bad signature", { status: 400 }); }
  try {
    const r = await applyStripeEvent(supabaseDb(), event);
    return new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
  } catch (e) { console.error("[cf] webhook failed", e); return new Response("error", { status: 500 }); } // Stripe retries 5xx
});

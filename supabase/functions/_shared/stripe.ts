import Stripe from "stripe";
// Fetch-based client (no Node http) + SubtleCrypto for webhook signatures.
export function stripeClient(secret = Deno.env.get("STRIPE_SECRET_KEY") ?? ""): Stripe {
  return new Stripe(secret, { httpClient: Stripe.createFetchHttpClient() });
}
export const cryptoProvider = Stripe.createSubtleCryptoProvider();

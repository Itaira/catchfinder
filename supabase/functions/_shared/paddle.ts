// Paddle Billing REST client (no SDK — the surface we need is four calls and
// a signature check, and plain fetch keeps it testable under Deno).
// Docs: developer.paddle.com (Paddle Billing, API version 1).
import { HttpError } from "./errors.ts";

export type PaddleEnv = "sandbox" | "production";
export interface PaddleClient {
  get(path: string): Promise<Record<string, unknown>>;
  post(path: string, body: unknown): Promise<Record<string, unknown>>;
}

const BASE: Record<PaddleEnv, string> = {
  sandbox: "https://sandbox-api.paddle.com",
  production: "https://api.paddle.com"
};

export function paddleClient(opts: { apiKey?: string; env?: PaddleEnv; fetchImpl?: typeof fetch } = {}): PaddleClient {
  const apiKey = opts.apiKey ?? Deno.env.get("PADDLE_API_KEY") ?? "";
  const env: PaddleEnv = opts.env ?? (Deno.env.get("PADDLE_ENV") === "production" ? "production" : "sandbox");
  const fetchImpl = opts.fetchImpl ?? fetch;
  async function call(method: string, path: string, body?: unknown) {
    if (!apiKey) throw new HttpError(500, "Billing is not configured.");
    const res = await fetchImpl(BASE[env] + path, {
      method,
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json", "paddle-version": "1" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (!res.ok) {
      const err = (json.error || {}) as { code?: string; detail?: string };
      console.error("[cf] paddle", method, path, res.status, err.code, err.detail);
      throw new HttpError(502, `Billing provider error: ${err.detail || err.code || `HTTP ${res.status}`}`);
    }
    return json;
  }
  return { get: (p) => call("GET", p), post: (p, b) => call("POST", p, b) };
}

// The customer that owns the checkout. Reusing an existing Paddle customer
// keeps one customer per email (portal, invoices, re-subscribe).
export async function findOrCreateCustomer(paddle: PaddleClient, email: string): Promise<string> {
  const found = await paddle.get(`/customers?email=${encodeURIComponent(email)}`);
  const existing = ((found.data as Array<{ id: string }>) || [])[0];
  if (existing?.id) return existing.id;
  const created = await paddle.post("/customers", { email });
  const id = (created.data as { id?: string })?.id;
  if (!id) throw new HttpError(502, "Billing provider did not return a customer.");
  return id;
}

// A transaction for the Pro price. Paddle returns `checkout.url` = the
// account's Default payment link (our hosted checkout page) + `?_ptxn=<txn>`,
// where Paddle.js opens the overlay. We don't override the URL per
// transaction: that requires a fully approved domain, the default link
// doesn't. custom_data.user_id is copied onto the subscription Paddle
// creates, so the webhook can always tie events back to the Supabase user.
export async function createTransactionUrl(
  paddle: PaddleClient,
  a: { priceId: string; customerId: string; userId: string }
): Promise<string> {
  const res = await paddle.post("/transactions", {
    items: [{ price_id: a.priceId, quantity: 1 }],
    customer_id: a.customerId,
    custom_data: { user_id: a.userId },
    collection_mode: "automatic"
  });
  const url = ((res.data as { checkout?: { url?: string | null } })?.checkout?.url) || "";
  if (!/^https:\/\//.test(url)) throw new HttpError(502, "Billing provider did not return a checkout link (is the Default payment link set in Paddle?).");
  return url;
}

// One-time, short-lived portal link — mint a fresh one per click, return only the URL.
export async function createPortalUrl(paddle: PaddleClient, customerId: string, subscriptionIds: string[]): Promise<string> {
  const res = await paddle.post(`/customers/${encodeURIComponent(customerId)}/portal-sessions`, { subscription_ids: subscriptionIds });
  const url = ((res.data as { urls?: { general?: { overview?: string } } })?.urls?.general?.overview) || "";
  if (!/^https:\/\//.test(url)) throw new HttpError(502, "Billing provider did not return a portal link.");
  return url;
}

// Paddle-Signature: "ts=<unix>;h1=<hex hmac>[;h1=…]" over `${ts}:${rawBody}`
// with the destination's secret. Several h1 values appear during secret
// rotation; any match passes. Timestamps older than `toleranceSec` are
// rejected (retries are re-signed, so a tight window is safe).
export async function verifyPaddleSignature(
  rawBody: string, header: string, secret: string,
  nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300
): Promise<boolean> {
  if (!header || !secret) return false;
  let ts = 0;
  const sigs: string[] = [];
  for (const part of header.split(";")) {
    const [k, v] = part.split("=", 2).map((s) => (s || "").trim());
    if (k === "ts") ts = Number(v);
    else if (k === "h1" && /^[0-9a-f]{64}$/i.test(v)) sigs.push(v.toLowerCase());
  }
  if (!ts || !sigs.length || Math.abs(nowSec - ts) > toleranceSec) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}:${rawBody}`)));
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => timingSafeEqual(s, expected));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

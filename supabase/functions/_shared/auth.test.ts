import { assertEquals, assertRejects } from "@std/assert";
import { SignJWT } from "jose";
import { requireUser } from "./auth.ts";
import { HttpError } from "./errors.ts";

const SECRET = "super-secret-jwt-token-with-at-least-32-characters-long";
const key = new TextEncoder().encode(SECRET);
async function token(claims: Record<string, unknown>, exp = "1h", secret = key) {
  return await new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setExpirationTime(exp).sign(secret);
}
const req = (t?: string) => new Request("http://x/", { headers: t ? { authorization: "Bearer " + t } : {} });

Deno.test("valid token → userId + email", async () => {
  const u = await requireUser(req(await token({ sub: "u1", email: "a@b.c", role: "authenticated" })), SECRET);
  assertEquals(u, { userId: "u1", email: "a@b.c" });
});
Deno.test("missing header → 401", async () => {
  const e = await assertRejects(() => requireUser(req(), SECRET), HttpError);
  assertEquals(e.status, 401);
});
Deno.test("expired → 401", async () => {
  const t = await token({ sub: "u1" }, "-1s");
  const e = await assertRejects(() => requireUser(req(t), SECRET), HttpError);
  assertEquals(e.status, 401);
});
Deno.test("wrong secret → 401", async () => {
  const other = new TextEncoder().encode("another-secret-that-is-also-at-least-32-chars");
  const t = await token({ sub: "u1" }, "1h", other);
  const e = await assertRejects(() => requireUser(req(t), SECRET), HttpError);
  assertEquals(e.status, 401);
});
Deno.test("anon role (no sub) → 401", async () => {
  const t = await token({ role: "anon" });
  const e = await assertRejects(() => requireUser(req(t), SECRET), HttpError);
  assertEquals(e.status, 401);
});

// Supabase now injects SUPABASE_JWKS (ES256 key + legacy oct key) instead of
// SUPABASE_JWT_SECRET; requireUser must verify either token type from it.
import { exportJWK, generateKeyPair } from "jose";
const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
Deno.test("JWKS: HS256 token verified via the oct key", async () => {
  const jwks = JSON.stringify({ keys: [{ kty: "oct", k: b64url(SECRET) }] });
  const t = await token({ sub: "u2", email: "x@y.z", role: "authenticated" });
  assertEquals(await requireUser(req(t), "", jwks), { userId: "u2", email: "x@y.z" });
});
Deno.test("JWKS: ES256 token verified via the EC key", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const pub = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const jwks = JSON.stringify({ keys: [pub, { kty: "oct", k: b64url(SECRET) }] });
  const t = await new SignJWT({ sub: "u3", role: "authenticated" }).setProtectedHeader({ alg: "ES256", kid: "k1" }).setExpirationTime("1h").sign(privateKey);
  assertEquals((await requireUser(req(t), "", jwks)).userId, "u3");
});
Deno.test("JWKS: wrong HS256 secret in JWKS → 401", async () => {
  const jwks = JSON.stringify({ keys: [{ kty: "oct", k: b64url("another-secret-that-is-also-at-least-32-chars") }] });
  const t = await token({ sub: "u2" });
  const e = await assertRejects(() => requireUser(req(t), "", jwks), HttpError);
  assertEquals(e.status, 401);
});

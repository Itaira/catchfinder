import { createLocalJWKSet, decodeProtectedHeader, importJWK, jwtVerify, type JWK, type KeyLike } from "jose";
import { HttpError } from "./errors.ts";

export interface User { userId: string; email: string }

const DENIED = () => new HttpError(401, "Sign in to use Catch Finder Cloud.");

// Supabase injects SUPABASE_JWKS into functions: the project's ES256 signing
// key(s) plus the legacy HS256 secret as an `oct` key. Access tokens may be
// either type, so pick the key by the token's alg. `secret` (HS256) is the
// fallback for environments that still set SUPABASE_JWT_SECRET.
async function keyFor(token: string, secret: string, jwksJson: string): Promise<KeyLike | Uint8Array | ((h: { alg?: string; kid?: string }) => Promise<KeyLike>)> {
  const { alg } = decodeProtectedHeader(token);
  const keys: JWK[] = (() => { try { return JSON.parse(jwksJson || "{}").keys || []; } catch (_) { return []; } })();
  if (alg === "HS256") {
    const oct = keys.find((k) => k.kty === "oct" && typeof k.k === "string");
    if (oct) return (await importJWK(oct, "HS256")) as KeyLike | Uint8Array;
    if (secret) return new TextEncoder().encode(secret);
    throw DENIED();
  }
  const asym = keys.filter((k) => k.kty !== "oct");
  if (!asym.length) throw DENIED();
  return createLocalJWKSet({ keys: asym }) as unknown as (h: { alg?: string; kid?: string }) => Promise<KeyLike>;
}

// Verifies the Supabase access token → { userId, email }, else 401.
export async function requireUser(
  req: Request,
  secret = Deno.env.get("SUPABASE_JWT_SECRET") ?? "",
  jwksJson = Deno.env.get("SUPABASE_JWKS") ?? ""
): Promise<User> {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "");
  if (!m) throw DENIED();
  try {
    const key = await keyFor(m[1], secret, jwksJson);
    // deno-lint-ignore no-explicit-any
    const { payload } = await jwtVerify(m[1], key as any);
    if (!payload.sub || payload.role === "anon") throw new Error("no subject");
    return { userId: String(payload.sub), email: typeof payload.email === "string" ? payload.email : "" };
  } catch (_) {
    throw DENIED();
  }
}

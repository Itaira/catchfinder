import { jwtVerify } from "jose";
import { HttpError } from "./errors.ts";

export interface User { userId: string; email: string }

// Verifies the Supabase access token (HS256 with the project JWT secret).
export async function requireUser(req: Request, secret = Deno.env.get("SUPABASE_JWT_SECRET") ?? ""): Promise<User> {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "");
  if (!m) throw new HttpError(401, "Sign in to use Catch Finder Cloud.");
  try {
    const { payload } = await jwtVerify(m[1], new TextEncoder().encode(secret));
    if (!payload.sub || payload.role === "anon") throw new Error("no subject");
    return { userId: String(payload.sub), email: typeof payload.email === "string" ? payload.email : "" };
  } catch (_) {
    throw new HttpError(401, "Sign in to use Catch Finder Cloud.");
  }
}

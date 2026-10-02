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

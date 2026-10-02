# Backend: Google sign-in, Pro proxy, billing — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Pro real: Google sign-in from the extension (PKCE via `chrome.identity`), a Supabase Edge Function proxy that serves the extension's existing `cloud` contract with our Gemini key and a 5,000 listings/day cap, and Stripe billing ($4.99/mo, no trial) that flips `profiles.tier`.

**Architecture:** One Supabase project. Postgres holds `profiles` / `usage_daily` / `stripe_events` (RLS on; functions use the service role). Edge Functions (`supabase/functions/*`, Deno/TypeScript) share `_shared/` modules written with explicit dependency injection so every handler is unit-testable with `deno test` and stubbed `fetch`. The extension's worker talks to GoTrue REST directly (no `supabase-js`): PKCE sign-in, refresh, logout; `cloudRequest` paths move from `/v1/*` to the function names.

**Tech Stack:** Supabase CLI 2.x + Docker (local stack), Deno (tests), Stripe (`npm:stripe` in Deno), `jose` for JWT verification, node 22 for extension tests, existing stub harness for UI checks.

**Spec:** `docs/superpowers/specs/2026-10-01-backend-auth-proxy-billing-design.md`

## Global Constraints

- Price **$4.99/month, no trial**; tier = `pro` iff `subscription_status ∈ {active, past_due}`; `profiles.tier` is written only by the webhook (and the local dev toggle).
- Pro cap **5,000 rank listings per UTC day**, enforced in `generate-json` for `kind: "rank"`; chat/inspect count 1 request each.
- Extension ↔ proxy contract is the one SP1 implements: `POST /generate-json` `{ kind, system, parts, schema, maxTokens }` → `{ result, model, usage }`; `POST /generate-text` `{ kind, system, turns, images, maxTokens, stream }` → `{ text, sources, model, usage }` or SSE `data: {"text"}` … `data: {"done":true,"sources","model"}`; errors `{ error: { message } }` with 401/402/429/5xx.
- Auth: PKCE `code_challenge_method=s256`; refresh when `expiresAt − now < 5 min`; refresh failure clears `token` + `refreshToken` but keeps `tier`.
- Secrets never enter the repo: functions read `Deno.env`; the extension commits only `SUPABASE_URL` and the anon key.
- Deno tests: `deno test --allow-env --allow-net=127.0.0.1 supabase/functions` must pass; node tests: `./test/run-all.sh` must pass.
- No `supabase-js` in `background.js`; no new build step.
- All user-facing copy from spec §5 verbatim.

## Review Focus

1. **A paying user whose refresh token is rejected mid-scan** — must get "session expired", keep their PRO tier flag locally, and sign in again without losing the subscription; pinned in Task 8 (refresh failure clears tokens, keeps tier).
2. **Webhook events arriving out of order or twice** (`subscription.updated` before `checkout.session.completed`, or Stripe retries) — tier must end up correct and side effects must not duplicate; pinned in Task 7 (idempotency table + status-driven tier).
3. **A rank request whose first part isn't the listings block** (future prompt changes) — the cap must count 0 rather than throw; pinned in Task 3 (`countRankListings` tolerant parsing).
4. **Gemini returns 200 with no candidates / blocked prompt through the proxy** — the extension must see a readable 502, not a hang; pinned in Task 5.
5. **Checkout completed by a user who already has a Stripe customer** (re-subscribe after cancel) — must reuse the customer and not create duplicates; pinned in Task 6/7 (customer reuse + unique `stripe_customer_id`).

---

### Task 0: Branch, tooling, Supabase project skeleton

**Files:**
- Create: `supabase/config.toml` (via `supabase init`), `supabase/functions/deno.json`, `supabase/.env.local.example`, `.gitignore` additions

- [ ] **Step 1: Branch and tools**

```bash
cd /Users/itai/claude-projects/catch-finder
git checkout -b backend-auth-billing
command -v deno >/dev/null || brew install deno
deno --version
```
Expected: `deno 2.x`.

- [ ] **Step 2: Init Supabase**

```bash
supabase init --with-intellij-settings=false --with-vscode-settings=false
printf '\nsupabase/.env.local\nsupabase/.temp/\n' >> .gitignore
```
Expected: `supabase/config.toml` exists.

- [ ] **Step 3: Deno config + env example**

`supabase/functions/deno.json`:
```json
{
  "imports": {
    "jose": "npm:jose@^5.9.6",
    "stripe": "npm:stripe@^17.7.0",
    "@supabase/supabase-js": "npm:@supabase/supabase-js@^2.49.1",
    "@std/assert": "jsr:@std/assert@^1.0.10"
  },
  "lint": { "rules": { "tags": ["recommended"] } }
}
```

`supabase/.env.local.example`:
```
GEMINI_API_KEY=replace-me
GEMINI_STUB=1
STRIPE_SECRET_KEY=sk_test_replace
STRIPE_WEBHOOK_SECRET=whsec_replace
STRIPE_PRICE_ID=price_replace
ALLOWED_ORIGIN=*
PRO_DAILY_LISTINGS=5000
```
(`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWT_SECRET` are injected automatically by `supabase functions serve` / the platform.)

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "chore(backend): supabase skeleton, deno config

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 1: Database migration

**Files:**
- Create: `supabase/migrations/20261001000000_profiles_usage.sql`
- Test: `scripts/db-test.sh` (psql assertions against the local stack)

**Interfaces:**
- Produces tables `profiles`, `usage_daily`, `stripe_events`; function `increment_usage(p_user_id uuid, p_day date, p_listings int, p_requests int, p_tokens_in bigint, p_tokens_out bigint)`; trigger creating a profile per new auth user.

- [ ] **Step 1: Write the test script (fails: tables missing)**

`scripts/db-test.sh`:
```bash
#!/bin/sh
# Asserts the migration against the local stack. Run after `supabase start`.
set -e
cd "$(dirname "$0")/.."
DB="postgresql://postgres:postgres@127.0.0.1:54322/postgres"
q() { psql "$DB" -tAc "$1"; }
UID1=$(q "insert into auth.users (id, email, instance_id, aud, role) values (gen_random_uuid(), 'db-test@example.com', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated') returning id")
[ "$(q "select tier from public.profiles where id='$UID1'")" = "free" ] || { echo "FAIL profile trigger"; exit 1; }
q "select public.increment_usage('$UID1', current_date, 120, 1, 5000, 900)" >/dev/null
q "select public.increment_usage('$UID1', current_date, 30, 1, 1000, 100)" >/dev/null
[ "$(q "select listings||','||requests||','||tokens_in||','||tokens_out from public.usage_daily where user_id='$UID1' and day=current_date")" = "150,2,6000,1000" ] || { echo "FAIL increment_usage"; exit 1; }
# RLS: anon role sees nothing
[ "$(q "set role anon; select count(*) from public.profiles; reset role")" = "0" ] || { echo "FAIL rls anon"; exit 1; }
q "insert into public.stripe_events (id) values ('evt_1')" >/dev/null
q "insert into public.stripe_events (id) values ('evt_1') on conflict do nothing" >/dev/null
[ "$(q "select count(*) from public.stripe_events where id='evt_1'")" = "1" ] || { echo "FAIL stripe_events pk"; exit 1; }
q "delete from auth.users where id='$UID1'" >/dev/null
echo "db tests pass"
```

- [ ] **Step 2: Start the stack and run it — expect failure**

```bash
chmod +x scripts/db-test.sh
supabase start >/tmp/sb-start.log 2>&1; tail -3 /tmp/sb-start.log
command -v psql >/dev/null || brew install libpq && brew link --force libpq
./scripts/db-test.sh
```
Expected: `FAIL profile trigger` (or psql error: relation public.profiles does not exist).

- [ ] **Step 3: Write the migration**

`supabase/migrations/20261001000000_profiles_usage.sql`:
```sql
-- Catch Finder Pro: profiles (tier/billing), daily usage, webhook idempotency.
create type public.tier as enum ('free', 'pro');

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  tier public.tier not null default 'free',
  stripe_customer_id text unique,
  stripe_subscription_id text unique,
  subscription_status text,
  current_period_end timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.usage_daily (
  user_id uuid not null references public.profiles(id) on delete cascade,
  day date not null,
  listings int not null default 0,
  requests int not null default 0,
  tokens_in bigint not null default 0,
  tokens_out bigint not null default 0,
  primary key (user_id, day)
);

create table public.stripe_events (
  id text primary key,
  received_at timestamptz not null default now()
);

alter table public.profiles enable row level security;
alter table public.usage_daily enable row level security;
alter table public.stripe_events enable row level security;

create policy "own profile" on public.profiles for select using (auth.uid() = id);
create policy "own usage" on public.usage_daily for select using (auth.uid() = user_id);
-- no insert/update/delete policies: only the service role (functions) writes.

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email)
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.increment_usage(
  p_user_id uuid, p_day date, p_listings int, p_requests int, p_tokens_in bigint, p_tokens_out bigint
) returns void language sql security definer set search_path = public as $$
  insert into public.usage_daily (user_id, day, listings, requests, tokens_in, tokens_out)
  values (p_user_id, p_day, p_listings, p_requests, p_tokens_in, p_tokens_out)
  on conflict (user_id, day) do update set
    listings = usage_daily.listings + excluded.listings,
    requests = usage_daily.requests + excluded.requests,
    tokens_in = usage_daily.tokens_in + excluded.tokens_in,
    tokens_out = usage_daily.tokens_out + excluded.tokens_out;
$$;

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
create trigger profiles_touch before update on public.profiles
  for each row execute function public.touch_updated_at();
```

- [ ] **Step 4: Apply and test — expect pass**

```bash
supabase db reset >/tmp/sb-reset.log 2>&1; tail -2 /tmp/sb-reset.log
./scripts/db-test.sh
```
Expected: `db tests pass`.

- [ ] **Step 5: Commit**

```bash
git add supabase/migrations scripts/db-test.sh && git commit -m "feat(db): profiles, usage_daily, stripe_events, increment_usage, RLS

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 2: `_shared`: errors, CORS, JWT auth

**Files:**
- Create: `supabase/functions/_shared/errors.ts`, `_shared/cors.ts`, `_shared/auth.ts`
- Test: `supabase/functions/_shared/auth.test.ts`

**Interfaces:**
- `HttpError(status: number, message: string)`; `errorResponse(e, cors)` → `Response` with `{ error: { message } }` (unknown errors → 500 "Internal error", logged).
- `corsHeaders(origin?: string)` → `{ "access-control-allow-origin", "...-headers", "...-methods" }`; `handleOptions(req)` → 204 Response or null.
- `requireUser(req: Request, secret = Deno.env.get("SUPABASE_JWT_SECRET")!)` → `Promise<{ userId: string; email: string }>`; throws `HttpError(401, "Sign in to use Catch Finder Cloud.")`.

- [ ] **Step 1: Write the failing test**

`supabase/functions/_shared/auth.test.ts`:
```ts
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
  const e = await assertRejects(() => requireUser(req(await token({ sub: "u1" }, "-1s")), SECRET), HttpError);
  assertEquals(e.status, 401);
});
Deno.test("wrong secret → 401", async () => {
  const other = new TextEncoder().encode("another-secret-that-is-also-at-least-32-chars");
  const e = await assertRejects(() => requireUser(req(await token({ sub: "u1" }, "1h", other)), SECRET), HttpError);
  assertEquals(e.status, 401);
});
Deno.test("anon role (no sub) → 401", async () => {
  const e = await assertRejects(() => requireUser(req(await token({ role: "anon" })), SECRET), HttpError);
  assertEquals(e.status, 401);
});
```

- [ ] **Step 2: Run — expect failure**

`cd supabase/functions && deno test --allow-env _shared/auth.test.ts` → module not found `./auth.ts`.

- [ ] **Step 3: Implement**

`_shared/errors.ts`:
```ts
// Typed HTTP errors → { error: { message } } responses (the shape the
// extension's cloudRequest() reads).
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export function errorResponse(e: unknown, headers: HeadersInit = {}): Response {
  const err = e instanceof HttpError ? e : new HttpError(500, "Internal error");
  if (!(e instanceof HttpError)) console.error("[cf] unhandled", e);
  return new Response(JSON.stringify({ error: { message: err.message } }), {
    status: err.status,
    headers: { "content-type": "application/json", ...headers }
  });
}
```

`_shared/cors.ts`:
```ts
// The extension's service worker calls us from chrome-extension://<id>;
// ALLOWED_ORIGIN pins it in production, "*" in local dev.
export function corsHeaders(origin = Deno.env.get("ALLOWED_ORIGIN") || "*"): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
    "access-control-allow-methods": "GET, POST, OPTIONS"
  };
}
export function handleOptions(req: Request): Response | null {
  return req.method === "OPTIONS" ? new Response(null, { status: 204, headers: corsHeaders() }) : null;
}
```

`_shared/auth.ts`:
```ts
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
```

- [ ] **Step 4: Run — expect 5 passing**

`deno test --allow-env _shared/auth.test.ts` → `ok | 5 passed`.

- [ ] **Step 5: Commit**

```bash
git add supabase/functions && git commit -m "feat(functions): shared errors, CORS, JWT auth

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 3: `_shared`: profile, Pro gate, usage metering, rank counting

**Files:**
- Create: `_shared/db.ts`, `_shared/profile.ts`, `_shared/usage.ts`
- Test: `_shared/profile.test.ts`, `_shared/usage.test.ts`

**Interfaces:**
- `db.ts`: `type Db = { from(table): { select/upsert... } }` is **not** abstracted — instead `profile.ts`/`usage.ts` take a minimal `DbClient` interface: `{ getProfile(userId): Promise<Profile|null>; incrementUsage(args): Promise<void>; todayUsage(userId, day): Promise<{listings, requests}> }`. `db.ts` exports `supabaseDb()` implementing it with `@supabase/supabase-js` (service role) — used by handlers; tests pass an in-memory fake.
- `Profile = { id, email, tier: "free"|"pro", stripe_customer_id, stripe_subscription_id, subscription_status, current_period_end }`.
- `requirePro(profile: Profile|null)` throws `HttpError(402, "Your Pro subscription is inactive. Open your profile to manage it.")` unless `tier === "pro"` and `subscription_status ∈ {active, past_due}`.
- `countRankListings(parts)` → number of `index|price|title` lines in the first text part (0 if absent).
- `enforceDailyCap(db, userId, listings, cap = PRO_DAILY_LISTINGS)` throws `HttpError(429, "Pro daily fair-use limit reached — try again tomorrow.")` when `today.listings + listings > cap`.
- `utcDay(d = new Date())` → `YYYY-MM-DD`.

- [ ] **Step 1: Failing tests**

`_shared/profile.test.ts`:
```ts
import { assertEquals, assertThrows } from "@std/assert";
import { requirePro, type Profile } from "./profile.ts";
import { HttpError } from "./errors.ts";
const base: Profile = { id: "u", email: "", tier: "pro", stripe_customer_id: null, stripe_subscription_id: null, subscription_status: "active", current_period_end: null };
Deno.test("active pro passes", () => { requirePro(base); });
Deno.test("past_due still passes", () => { requirePro({ ...base, subscription_status: "past_due" }); });
for (const status of ["canceled", "unpaid", "incomplete", "trialing", null]) {
  Deno.test(`status ${status} → 402`, () => {
    const e = assertThrows(() => requirePro({ ...base, subscription_status: status }), HttpError);
    assertEquals(e.status, 402);
  });
}
Deno.test("free tier → 402; null profile → 402", () => {
  assertEquals(assertThrows(() => requirePro({ ...base, tier: "free" }), HttpError).status, 402);
  assertEquals(assertThrows(() => requirePro(null), HttpError).status, 402);
});
```

`_shared/usage.test.ts`:
```ts
import { assertEquals, assertRejects } from "@std/assert";
import { countRankListings, enforceDailyCap, utcDay, type DbClient } from "./usage.ts";
import { HttpError } from "./errors.ts";

function fakeDb(listings: number): DbClient {
  return {
    getProfile: () => Promise.resolve(null),
    incrementUsage: () => Promise.resolve(),
    todayUsage: () => Promise.resolve({ listings, requests: 0 })
  };
}
Deno.test("utcDay", () => { assertEquals(utcDay(new Date("2026-10-01T23:30:00Z")), "2026-10-01"); });
Deno.test("countRankListings counts index|price|title lines", () => {
  const parts = [{ type: "text", text: "Listings (index|price|title):\n0|₪10|Chair\n1|₪20|Table\n2|?|(no title)" }];
  assertEquals(countRankListings(parts), 3);
});
Deno.test("countRankListings tolerates missing/odd parts", () => {
  assertEquals(countRankListings([]), 0);
  assertEquals(countRankListings([{ type: "image", url: "x" }]), 0);
  assertEquals(countRankListings([{ type: "text", text: "no listings here" }]), 0);
  assertEquals(countRankListings(undefined as unknown as []), 0);
});
Deno.test("cap: under passes, over → 429", async () => {
  await enforceDailyCap(fakeDb(4900), "u", 100, 5000);
  const e = await assertRejects(() => enforceDailyCap(fakeDb(4901), "u", 100, 5000), HttpError);
  assertEquals(e.status, 429);
});
```

- [ ] **Step 2: Run — expect failure** (`deno test --allow-env _shared/` → module not found).

- [ ] **Step 3: Implement**

`_shared/profile.ts`:
```ts
import { HttpError } from "./errors.ts";
export interface Profile {
  id: string; email: string; tier: "free" | "pro";
  stripe_customer_id: string | null; stripe_subscription_id: string | null;
  subscription_status: string | null; current_period_end: string | null;
}
export const PRO_STATUSES = new Set(["active", "past_due"]);
export function isProActive(p: Profile | null): boolean {
  return !!p && p.tier === "pro" && PRO_STATUSES.has(p.subscription_status ?? "");
}
export function requirePro(p: Profile | null): Profile {
  if (!isProActive(p)) throw new HttpError(402, "Your Pro subscription is inactive. Open your profile to manage it.");
  return p!;
}
```

`_shared/usage.ts`:
```ts
import { HttpError } from "./errors.ts";
import type { Profile } from "./profile.ts";

export interface DbClient {
  getProfile(userId: string): Promise<Profile | null>;
  incrementUsage(a: { userId: string; day: string; listings: number; requests: number; tokensIn: number; tokensOut: number }): Promise<void>;
  todayUsage(userId: string, day: string): Promise<{ listings: number; requests: number }>;
}
export const PRO_DAILY_LISTINGS = Number(Deno.env.get("PRO_DAILY_LISTINGS")) || 5000;

export function utcDay(d = new Date()): string { return d.toISOString().slice(0, 10); }

// The worker sends rank batches as "Listings (index|price|title):\n0|₪10|Chair\n…".
// Count lines shaped like `<int>|…|…`; anything else counts 0 (never throws).
export function countRankListings(parts: Array<{ type?: string; text?: string }> | undefined): number {
  const first = (parts || []).find((p) => p && p.type === "text" && typeof p.text === "string");
  if (!first) return 0;
  return first.text!.split("\n").filter((l) => /^\d+\|/.test(l.trim())).length;
}

export async function enforceDailyCap(db: DbClient, userId: string, listings: number, cap = PRO_DAILY_LISTINGS): Promise<void> {
  if (listings <= 0) return;
  const today = await db.todayUsage(userId, utcDay());
  if (today.listings + listings > cap) throw new HttpError(429, "Pro daily fair-use limit reached — try again tomorrow.");
}

export async function meter(db: DbClient, userId: string, a: { listings?: number; requests?: number; tokensIn?: number; tokensOut?: number }): Promise<void> {
  try {
    await db.incrementUsage({ userId, day: utcDay(), listings: a.listings || 0, requests: a.requests ?? 1, tokensIn: a.tokensIn || 0, tokensOut: a.tokensOut || 0 });
  } catch (e) { console.error("[cf] meter failed", e); } // never fail a request over bookkeeping
}
```

`_shared/db.ts`:
```ts
import { createClient } from "@supabase/supabase-js";
import type { DbClient } from "./usage.ts";
import type { Profile } from "./profile.ts";

// Service-role client: bypasses RLS, used only inside functions.
export function supabaseDb(): DbClient & { raw: ReturnType<typeof createClient> } {
  const raw = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  return {
    raw,
    async getProfile(userId) {
      const { data, error } = await raw.from("profiles").select("*").eq("id", userId).maybeSingle();
      if (error) throw error;
      return (data as Profile | null) ?? null;
    },
    async incrementUsage(a) {
      const { error } = await raw.rpc("increment_usage", { p_user_id: a.userId, p_day: a.day, p_listings: a.listings, p_requests: a.requests, p_tokens_in: a.tokensIn, p_tokens_out: a.tokensOut });
      if (error) throw error;
    },
    async todayUsage(userId, day) {
      const { data, error } = await raw.from("usage_daily").select("listings, requests").eq("user_id", userId).eq("day", day).maybeSingle();
      if (error) throw error;
      return { listings: data?.listings ?? 0, requests: data?.requests ?? 0 };
    }
  };
}
```

- [ ] **Step 4: Run — expect pass** (`deno test --allow-env _shared/` → all passed).

- [ ] **Step 5: Commit** — `git add supabase/functions && git commit -m "feat(functions): profile gate, usage metering, rank counting"` (with the attribution trailer).

---

### Task 4: `_shared/gemini.ts` — provider client (port of the worker)

**Files:**
- Create: `_shared/gemini.ts`
- Test: `_shared/gemini.test.ts`

**Interfaces:**
- `generateJson({ model, system, parts, schema, maxTokens, kind }, fetchImpl = fetch)` → `{ result: unknown, model, usage: { in, out, thinking } }`.
- `generateText({ model, system, contents, maxTokens, onDelta? }, fetchImpl)` → `{ text, model, usage }` (streams via `streamGenerateContent?alt=sse` when `onDelta`).
- `withLadder(models: string[], run)` → tries each on status 429/500/503/504.
- `GEMINI_MODELS = { primary: "gemini-3.8-flash", fallback: "gemini-3.5-flash-lite" }`; key from `GEMINI_API_KEY`; `GEMINI_STUB=1` → canned replies (for local smoke).
- `toGeminiParts(parts, fetchImpl)` → converts `{type:"text"}` / `{type:"image", url}` to Gemini parts, inlining fetched image bytes as base64 (`inlineData`).
- Errors: `HttpError(502, "Gemini: <message>")` for provider failures; blocked prompt / empty candidates → 502 with the reason.

- [ ] **Step 1: Failing test**

`_shared/gemini.test.ts`:
```ts
import { assertEquals, assertRejects } from "@std/assert";
import { generateJson, generateText, withLadder, toGeminiParts } from "./gemini.ts";
import { HttpError } from "./errors.ts";

const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
const err = (status: number, message: string) => Promise.resolve(new Response(JSON.stringify({ error: { code: status, message } }), { status }));

Deno.test("generateJson parses structured output + usage", async () => {
  const calls: string[] = [];
  const f = (url: string) => { calls.push(url); return ok({ candidates: [{ content: { parts: [{ text: '{"results":[{"i":0,"s":90}]}' }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 } }); };
  const out = await generateJson({ model: "gemini-3.8-flash", system: "s", parts: [{ type: "text", text: "x" }], schema: { type: "object" }, maxTokens: 100, kind: "rank" }, f as unknown as typeof fetch);
  assertEquals(out.result, { results: [{ i: 0, s: 90 }] });
  assertEquals(out.usage, { in: 100, out: 20, thinking: 5 });
  assertEquals(calls[0].includes("gemini-3.8-flash:generateContent"), true);
});
Deno.test("blocked prompt → 502", async () => {
  const f = () => ok({ promptFeedback: { blockReason: "SAFETY" } });
  const e = await assertRejects(() => generateJson({ model: "m", system: "s", parts: [], schema: {}, maxTokens: 10, kind: "rank" }, f as unknown as typeof fetch), HttpError);
  assertEquals(e.status, 502);
});
Deno.test("withLadder falls back on 503 then succeeds", async () => {
  const tried: string[] = [];
  const out = await withLadder(["a", "b"], (m) => { tried.push(m); if (m === "a") throw new HttpError(503, "overloaded"); return Promise.resolve("ok:" + m); });
  assertEquals(out, { out: "ok:b", model: "b", fallback: true });
  assertEquals(tried, ["a", "b"]);
});
Deno.test("withLadder rethrows non-capacity errors immediately", async () => {
  const e = await assertRejects(() => withLadder(["a", "b"], () => { throw new HttpError(400, "bad"); }), HttpError);
  assertEquals(e.status, 400);
});
Deno.test("generateText streams SSE deltas", async () => {
  const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"Fair "}]}}]}\n\ndata: {"candidates":[{"content":{"parts":[{"text":"price."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":3}}\n\n';
  const f = () => Promise.resolve(new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }));
  const deltas: string[] = [];
  const out = await generateText({ model: "m", system: "s", contents: [{ role: "user", parts: [{ text: "q" }] }], maxTokens: 50, onDelta: (t) => deltas.push(t) }, f as unknown as typeof fetch);
  assertEquals(out.text, "Fair price."); assertEquals(deltas, ["Fair ", "price."]); assertEquals(out.usage.in, 10);
});
Deno.test("toGeminiParts inlines images as base64", async () => {
  const f = () => Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/jpeg" } }));
  const parts = await toGeminiParts([{ type: "text", text: "t" }, { type: "image", url: "https://img/x.jpg" }], f as unknown as typeof fetch);
  assertEquals(parts[0], { text: "t" });
  assertEquals(parts[1], { inlineData: { mimeType: "image/jpeg", data: "AQID" } });
});
Deno.test("5xx retried with backoff then 502", async () => {
  let n = 0;
  const f = () => { n++; return err(503, "The model is overloaded."); };
  const e = await assertRejects(() => generateJson({ model: "m", system: "s", parts: [], schema: {}, maxTokens: 10, kind: "rank", backoffMs: 1 }, f as unknown as typeof fetch), HttpError);
  assertEquals(e.status, 503); assertEquals(n, 3);
});
```

- [ ] **Step 2: Run — expect failure** (module not found).

- [ ] **Step 3: Implement `_shared/gemini.ts`**

```ts
// Gemini REST client for the proxy — a port of background.js (callGemini /
// callGeminiText): structured output via responseJsonSchema, 5xx backoff,
// image inlining, SSE streaming. Provider failures surface as HttpError so
// the extension shows Google's message verbatim.
import { HttpError } from "./errors.ts";

export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
export const GEMINI_MODELS = { primary: "gemini-3.8-flash", fallback: "gemini-3.5-flash-lite" };
const RETRIES_5XX = 2;

type Part = { type?: string; text?: string; url?: string };
export type Usage = { in: number; out: number; thinking: number };

function apiKey(): string {
  const k = Deno.env.get("GEMINI_API_KEY");
  if (!k && Deno.env.get("GEMINI_STUB") !== "1") throw new HttpError(500, "Proxy is missing its Gemini key.");
  return k ?? "";
}
function usageOf(data: { usageMetadata?: Record<string, number> }): Usage {
  const u = data.usageMetadata || {};
  return { in: u.promptTokenCount || 0, out: u.candidatesTokenCount || 0, thinking: u.thoughtsTokenCount || 0 };
}
function isCapacity(e: unknown): boolean {
  return e instanceof HttpError && [429, 500, 503, 504].includes(e.status);
}
export async function withLadder<T>(models: string[], run: (m: string) => Promise<T>): Promise<{ out: T; model: string; fallback: boolean }> {
  for (let i = 0; i < models.length; i++) {
    try { return { out: await run(models[i]), model: models[i], fallback: i > 0 }; }
    catch (e) { if (i === models.length - 1 || !isCapacity(e)) throw e; console.warn(`[cf] ${models[i]} ${(e as HttpError).status}; trying ${models[i + 1]}`); }
  }
  throw new HttpError(500, "no models");
}

const bytesToB64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };

export async function toGeminiParts(parts: Part[], fetchImpl: typeof fetch = fetch): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const p of parts || []) {
    if (p.type === "text" && typeof p.text === "string") out.push({ text: p.text });
    else if (p.type === "image" && typeof p.url === "string" && /^https:\/\//.test(p.url)) {
      const r = await fetchImpl(p.url);
      if (!r.ok) continue; // a dead photo URL is not an error
      out.push({ inlineData: { mimeType: (r.headers.get("content-type") || "image/jpeg").split(";")[0], data: bytesToB64(new Uint8Array(await r.arrayBuffer())) } });
    }
  }
  return out;
}

async function post(url: string, body: unknown, fetchImpl: typeof fetch, backoffMs: number): Promise<Response> {
  let tries = 0;
  for (;;) {
    const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": apiKey() }, body: JSON.stringify(body) });
    if (res.status >= 500 && tries < RETRIES_5XX) { tries++; await new Promise((r) => setTimeout(r, backoffMs * 2 ** (tries - 1))); continue; }
    if (res.ok) return res;
    let msg = `HTTP ${res.status}`;
    try { msg = (await res.json())?.error?.message || msg; } catch (_) { /* ignore */ }
    throw new HttpError(res.status === 429 ? 429 : res.status >= 500 ? res.status : 502, "Gemini: " + msg);
  }
}

export async function generateJson(a: { model: string; system: string; parts: Part[]; schema: unknown; maxTokens: number; kind: string; backoffMs?: number }, fetchImpl: typeof fetch = fetch) {
  if (Deno.env.get("GEMINI_STUB") === "1") return { result: { results: [], stub: true }, model: a.model, usage: { in: 0, out: 0, thinking: 0 } };
  const body = {
    systemInstruction: { parts: [{ text: a.system }] },
    contents: [{ role: "user", parts: await toGeminiParts(a.parts, fetchImpl) }],
    generationConfig: { maxOutputTokens: a.maxTokens * 2, responseMimeType: "application/json", responseJsonSchema: a.schema,
      ...(a.kind === "rank" && /^gemini-3/.test(a.model) ? { thinkingConfig: { thinkingLevel: "low" } } : {}) }
  };
  const res = await post(GEMINI_API_BASE + encodeURIComponent(a.model) + ":generateContent", body, fetchImpl, a.backoffMs ?? 1500);
  const data = await res.json();
  if (data?.promptFeedback?.blockReason) throw new HttpError(502, `Gemini blocked the request (${data.promptFeedback.blockReason}).`);
  const cand = (data.candidates || [])[0];
  const text = (cand?.content?.parts || []).filter((p: { text?: string; thought?: boolean }) => typeof p.text === "string" && !p.thought).map((p: { text: string }) => p.text).join("");
  if (!text) throw new HttpError(502, "Gemini returned no text" + (cand?.finishReason && cand.finishReason !== "STOP" ? ` (${cand.finishReason})` : "") + ".");
  let result: unknown;
  try { result = JSON.parse(text); } catch (_) { throw new HttpError(502, "Gemini returned invalid JSON."); }
  return { result, model: a.model, usage: usageOf(data) };
}

export async function generateText(a: { model: string; system: string; contents: unknown[]; maxTokens: number; onDelta?: (t: string) => void; backoffMs?: number }, fetchImpl: typeof fetch = fetch) {
  if (Deno.env.get("GEMINI_STUB") === "1") { a.onDelta?.("Stub reply."); return { text: "Stub reply.", model: a.model, usage: { in: 0, out: 0, thinking: 0 } }; }
  const stream = typeof a.onDelta === "function";
  const url = GEMINI_API_BASE + encodeURIComponent(a.model) + (stream ? ":streamGenerateContent?alt=sse" : ":generateContent");
  const body = { systemInstruction: { parts: [{ text: a.system }] }, contents: a.contents,
    generationConfig: { maxOutputTokens: a.maxTokens * 2, ...(/^gemini-3/.test(a.model) ? { thinkingConfig: { thinkingLevel: "low" } } : {}) } };
  const res = await post(url, body, fetchImpl, a.backoffMs ?? 1500);
  const acc = { text: "", usage: { in: 0, out: 0, thinking: 0 }, saw: false, finish: "" };
  const take = (data: Record<string, unknown>) => {
    const d = data as { error?: { code?: number; message?: string }; promptFeedback?: { blockReason?: string }; candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> }; finishReason?: string }>; usageMetadata?: Record<string, number> };
    if (d.error) throw new HttpError(d.error.code && d.error.code >= 500 ? d.error.code : 502, "Gemini: " + (d.error.message || "error"));
    if (d.promptFeedback?.blockReason) throw new HttpError(502, `Gemini blocked the request (${d.promptFeedback.blockReason}).`);
    if (d.usageMetadata) acc.usage = usageOf(d);
    const c = (d.candidates || [])[0]; if (!c) return;
    acc.saw = true;
    const piece = (c.content?.parts || []).filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("");
    if (piece) { acc.text += piece; a.onDelta?.(piece); }
    if (c.finishReason) acc.finish = c.finishReason;
  };
  if (!stream) take(await res.json());
  else {
    const txt = await res.text();
    for (const line of txt.split(/\r?\n/)) { const s = line.trim(); if (!s.startsWith("data:")) continue; try { take(JSON.parse(s.slice(5).trim())); } catch (e) { if (e instanceof HttpError) throw e; } }
  }
  if (!acc.saw) throw new HttpError(502, "Gemini returned no answer (empty candidates).");
  if (!acc.text) throw new HttpError(502, "Gemini returned no text" + (acc.finish && acc.finish !== "STOP" ? ` (${acc.finish})` : "") + ".");
  return { text: acc.text, model: a.model, usage: acc.usage };
}
```
(Note: `res.text()` buffers the SSE body; the function's own response streams it back as deltas arrive from `onDelta`, which is enough for perceived streaming at these reply sizes. A reader-based loop is a later optimization.)

- [ ] **Step 4: Run — expect 7 passing** (`deno test --allow-env _shared/gemini.test.ts`).

- [ ] **Step 5: Commit** — `feat(functions): gemini client with ladder, backoff, inlining, SSE`.

---

### Task 5: `generate-json` and `generate-text` functions

**Files:**
- Create: `supabase/functions/generate-json/index.ts`, `supabase/functions/generate-text/index.ts`, `_shared/handlers.ts` (pure handlers), `_shared/handlers.test.ts`, `scripts/smoke-cloud.sh`

**Interfaces:**
- `handleGenerateJson(req, deps: { db: DbClient; user: User; gemini: typeof generateJson; cap?: number })` → `Response`.
- `handleGenerateText(req, deps: { db; user; gemini: typeof generateText })` → `Response` (JSON or `text/event-stream`).
- `index.ts` files: `Deno.serve` → OPTIONS → `requireUser` → `db.getProfile` → `requirePro` → handler → `errorResponse` on throw, CORS headers on every response.

- [ ] **Step 1: Failing tests**

`_shared/handlers.test.ts`:
```ts
import { assertEquals } from "@std/assert";
import { handleGenerateJson, handleGenerateText } from "./handlers.ts";
import type { DbClient } from "./usage.ts";

const user = { userId: "u1", email: "a@b.c" };
function db(listings = 0) {
  const calls: unknown[] = [];
  const d: DbClient & { calls: unknown[] } = {
    calls, getProfile: () => Promise.resolve(null), todayUsage: () => Promise.resolve({ listings, requests: 0 }),
    incrementUsage: (a) => { calls.push(a); return Promise.resolve(); }
  };
  return d;
}
const post = (body: unknown) => new Request("http://x/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const rankBody = { kind: "rank", system: "s", parts: [{ type: "text", text: "Listings (index|price|title):\n0|₪1|a\n1|₪2|b" }], schema: { type: "object" }, maxTokens: 100 };

Deno.test("json: proxies, meters listings + tokens, returns contract shape", async () => {
  const d = db(0);
  const gemini = () => Promise.resolve({ result: { results: [] }, model: "gemini-3.8-flash", usage: { in: 50, out: 5, thinking: 0 } });
  const res = await handleGenerateJson(post(rankBody), { db: d, user, gemini: gemini as never });
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { result: { results: [] }, model: "gemini-3.8-flash", usage: { in: 50, out: 5, thinking: 0 } });
  assertEquals(d.calls[0], { userId: "u1", day: new Date().toISOString().slice(0, 10), listings: 2, requests: 1, tokensIn: 50, tokensOut: 5 });
});
Deno.test("json: over the daily cap → 429 before calling Gemini", async () => {
  let called = 0;
  const res = await handleGenerateJson(post(rankBody), { db: db(4999), user, gemini: (() => { called++; }) as never, cap: 5000 });
  assertEquals(res.status, 429); assertEquals(called, 0);
  assertEquals((await res.json()).error.message, "Pro daily fair-use limit reached — try again tomorrow.");
});
Deno.test("json: inspect kind is not capped by listings", async () => {
  const gemini = () => Promise.resolve({ result: {}, model: "m", usage: { in: 1, out: 1, thinking: 0 } });
  const res = await handleGenerateJson(post({ ...rankBody, kind: "inspect" }), { db: db(5000), user, gemini: gemini as never, cap: 5000 });
  assertEquals(res.status, 200);
});
Deno.test("json: bad body → 400", async () => {
  const res = await handleGenerateJson(new Request("http://x/", { method: "POST", body: "nope" }), { db: db(), user, gemini: (() => {}) as never });
  assertEquals(res.status, 400);
});
Deno.test("json: provider 502 passes through", async () => {
  const { HttpError } = await import("./errors.ts");
  const res = await handleGenerateJson(post(rankBody), { db: db(), user, gemini: (() => { throw new HttpError(502, "Gemini: blocked"); }) as never });
  assertEquals(res.status, 502); assertEquals((await res.json()).error.message, "Gemini: blocked");
});
Deno.test("text: non-stream JSON", async () => {
  const gemini = () => Promise.resolve({ text: "Fair price.", model: "m", usage: { in: 1, out: 2, thinking: 0 } });
  const res = await handleGenerateText(post({ kind: "chat", system: "s", turns: [{ role: "user", text: "q" }], images: [], maxTokens: 100, stream: false }), { db: db(), user, gemini: gemini as never });
  assertEquals(await res.json(), { text: "Fair price.", sources: [], model: "m", usage: { in: 1, out: 2, thinking: 0 } });
});
Deno.test("text: stream emits deltas then done", async () => {
  const gemini = (a: { onDelta?: (t: string) => void }) => { a.onDelta?.("Fair "); a.onDelta?.("price."); return Promise.resolve({ text: "Fair price.", model: "m", usage: { in: 1, out: 2, thinking: 0 } }); };
  const res = await handleGenerateText(post({ kind: "chat", system: "s", turns: [{ role: "user", text: "q" }], images: [], maxTokens: 100, stream: true }), { db: db(), user, gemini: gemini as never });
  assertEquals(res.headers.get("content-type"), "text/event-stream");
  const body = await res.text();
  assertEquals(body, 'data: {"text":"Fair "}\n\ndata: {"text":"price."}\n\ndata: {"done":true,"sources":[],"model":"m"}\n\n');
});
Deno.test("text: turns map to Gemini roles, images attach to first user turn", async () => {
  let seen: unknown;
  const gemini = (a: { contents: unknown }) => { seen = a.contents; return Promise.resolve({ text: "x", model: "m", usage: { in: 0, out: 0, thinking: 0 } }); };
  await handleGenerateText(post({ kind: "chat", system: "s", turns: [{ role: "user", text: "a" }, { role: "assistant", text: "b" }, { role: "user", text: "c" }], images: ["https://img/1.jpg"], maxTokens: 10, stream: false }), { db: db(), user, gemini: gemini as never, fetchImpl: (() => Promise.resolve(new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } }))) as never });
  const c = seen as Array<{ role: string; parts: unknown[] }>;
  assertEquals(c.map((x) => x.role), ["user", "model", "user"]);
  assertEquals(c[0].parts.length, 2); // text + inlined image
});
```

- [ ] **Step 2: Run — expect failure** (module not found).

- [ ] **Step 3: Implement `_shared/handlers.ts`**

```ts
import { HttpError, errorResponse } from "./errors.ts";
import { corsHeaders } from "./cors.ts";
import type { User } from "./auth.ts";
import { countRankListings, enforceDailyCap, meter, PRO_DAILY_LISTINGS, type DbClient } from "./usage.ts";
import { GEMINI_MODELS, generateJson, generateText, toGeminiParts, withLadder } from "./gemini.ts";

const MAX_TOKENS = 16000;
const MAX_IMAGES = 8;

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try { const j = await req.json(); if (!j || typeof j !== "object") throw 0; return j as Record<string, unknown>; }
  catch (_) { throw new HttpError(400, "Bad request body."); }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...corsHeaders() } });

export async function handleGenerateJson(req: Request, deps: { db: DbClient; user: User; gemini?: typeof generateJson; cap?: number; fetchImpl?: typeof fetch }): Promise<Response> {
  try {
    const b = await readJson(req);
    const kind = String(b.kind || "rank");
    const parts = Array.isArray(b.parts) ? b.parts as Array<{ type?: string; text?: string; url?: string }> : [];
    if (parts.filter((p) => p.type === "image").length > MAX_IMAGES) throw new HttpError(400, "Too many images.");
    const listings = kind === "rank" ? countRankListings(parts) : 0;
    await enforceDailyCap(deps.db, deps.user.userId, listings, deps.cap ?? PRO_DAILY_LISTINGS);
    const gen = deps.gemini ?? generateJson;
    const { out, model } = await withLadder([GEMINI_MODELS.primary, GEMINI_MODELS.fallback], (m) =>
      gen({ model: m, system: String(b.system || ""), parts, schema: b.schema, maxTokens: Math.min(Number(b.maxTokens) || 4000, MAX_TOKENS), kind }, deps.fetchImpl));
    await meter(deps.db, deps.user.userId, { listings, requests: 1, tokensIn: out.usage.in, tokensOut: out.usage.out });
    return json({ result: out.result, model, usage: out.usage });
  } catch (e) { return errorResponse(e, corsHeaders()); }
}

export async function handleGenerateText(req: Request, deps: { db: DbClient; user: User; gemini?: typeof generateText; fetchImpl?: typeof fetch }): Promise<Response> {
  try {
    const b = await readJson(req);
    const turns = (Array.isArray(b.turns) ? b.turns : []) as Array<{ role: string; text: string }>;
    const images = (Array.isArray(b.images) ? b.images : []).filter((u) => typeof u === "string").slice(0, MAX_IMAGES) as string[];
    const stream = b.stream === true;
    const maxTokens = Math.min(Number(b.maxTokens) || 1200, MAX_TOKENS);
    // Normalized turns → Gemini contents; photos ride on the earliest user turn.
    const contents: Array<{ role: string; parts: unknown[] }> = [];
    let attached = false;
    for (const t of turns) {
      if (t.role !== "user" && t.role !== "assistant") continue;
      const parts: unknown[] = [{ text: String(t.text || "") }];
      if (t.role === "user" && !attached && images.length) { parts.push(...await toGeminiParts(images.map((url) => ({ type: "image", url })), deps.fetchImpl)); attached = true; }
      contents.push({ role: t.role === "assistant" ? "model" : "user", parts });
    }
    if (!contents.length) throw new HttpError(400, "No message.");
    const gen = deps.gemini ?? generateText;
    const run = (onDelta?: (t: string) => void) => withLadder([GEMINI_MODELS.primary, GEMINI_MODELS.fallback], (m) =>
      gen({ model: m, system: String(b.system || ""), contents, maxTokens, onDelta }, deps.fetchImpl));

    if (!stream) {
      const { out, model } = await run();
      await meter(deps.db, deps.user.userId, { requests: 1, tokensIn: out.usage.in, tokensOut: out.usage.out });
      return json({ text: out.text, sources: [], model, usage: out.usage });
    }
    const enc = new TextEncoder();
    const body = new ReadableStream({
      async start(ctrl) {
        const send = (o: unknown) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
        try {
          const { out, model } = await run((t) => send({ text: t }));
          send({ done: true, sources: [], model });
          await meter(deps.db, deps.user.userId, { requests: 1, tokensIn: out.usage.in, tokensOut: out.usage.out });
        } catch (e) {
          send({ error: { message: e instanceof HttpError ? e.message : "Internal error" } });
        } finally { ctrl.close(); }
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", ...corsHeaders() } });
  } catch (e) { return errorResponse(e, corsHeaders()); }
}
```

`generate-json/index.ts`:
```ts
import { handleOptions, corsHeaders } from "../_shared/cors.ts";
import { errorResponse } from "../_shared/errors.ts";
import { requireUser } from "../_shared/auth.ts";
import { requirePro } from "../_shared/profile.ts";
import { supabaseDb } from "../_shared/db.ts";
import { handleGenerateJson } from "../_shared/handlers.ts";

Deno.serve(async (req) => {
  const pre = handleOptions(req); if (pre) return pre;
  try {
    const user = await requireUser(req);
    const db = supabaseDb();
    requirePro(await db.getProfile(user.userId));
    return await handleGenerateJson(req, { db, user });
  } catch (e) { return errorResponse(e, corsHeaders()); }
});
```
`generate-text/index.ts`: identical with `handleGenerateText`.

`scripts/smoke-cloud.sh` (local stack; signs a JWT with the local secret, promotes the test user to Pro, calls both functions with `GEMINI_STUB=1`):
```bash
#!/bin/sh
set -e
cd "$(dirname "$0")/.."
DB="postgresql://postgres:postgres@127.0.0.1:54322/postgres"
SECRET="super-secret-jwt-token-with-at-least-32-characters-long"
UID1=$(psql "$DB" -tAc "insert into auth.users (id,email,instance_id,aud,role) values (gen_random_uuid(),'smoke@example.com','00000000-0000-0000-0000-000000000000','authenticated','authenticated') on conflict do nothing returning id")
[ -n "$UID1" ] || UID1=$(psql "$DB" -tAc "select id from auth.users where email='smoke@example.com'")
psql "$DB" -tAc "update public.profiles set tier='pro', subscription_status='active' where id='$UID1'" >/dev/null
JWT=$(deno eval "import { SignJWT } from 'npm:jose@5'; console.log(await new SignJWT({ sub: '$UID1', email: 'smoke@example.com', role: 'authenticated' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(new TextEncoder().encode('$SECRET')))")
ANON=$(supabase status -o env | grep ANON_KEY | cut -d= -f2 | tr -d '"')
H="-H authorization:Bearer\ $JWT -H apikey:$ANON -H content-type:application/json"
echo "--- generate-json"; curl -s -X POST http://127.0.0.1:54321/functions/v1/generate-json -H "authorization: Bearer $JWT" -H "apikey: $ANON" -H "content-type: application/json" -d '{"kind":"rank","system":"s","parts":[{"type":"text","text":"Listings (index|price|title):\n0|₪1|a"}],"schema":{"type":"object"},"maxTokens":100}'; echo
echo "--- generate-text (stream)"; curl -s -N -X POST http://127.0.0.1:54321/functions/v1/generate-text -H "authorization: Bearer $JWT" -H "apikey: $ANON" -H "content-type: application/json" -d '{"kind":"chat","system":"s","turns":[{"role":"user","text":"hi"}],"images":[],"maxTokens":100,"stream":true}'; echo
echo "--- usage row"; psql "$DB" -tAc "select listings, requests from public.usage_daily where user_id='$UID1'"
```

- [ ] **Step 4: Run tests — expect pass**; then local smoke:

```bash
cd supabase/functions && deno test --allow-env --allow-net=127.0.0.1 . && cd ../..
cp supabase/.env.local.example supabase/.env.local
(supabase functions serve --env-file supabase/.env.local >/tmp/sb-fn.log 2>&1 &) ; sleep 6
chmod +x scripts/smoke-cloud.sh && ./scripts/smoke-cloud.sh
```
Expected: `{"result":{"results":[],"stub":true},...}`, then `data: {"text":"Stub reply."}` + `data: {"done":true,...}`, then `1 | 2` (one listing, two requests).

- [ ] **Step 5: Commit** — `feat(functions): generate-json / generate-text proxy with cap, metering, SSE`.

---

### Task 6: `account`, `create-checkout`, `portal`

**Files:**
- Create: `_shared/stripe.ts`, `_shared/account.ts`, `supabase/functions/account/index.ts`, `create-checkout/index.ts`, `portal/index.ts`
- Test: `_shared/account.test.ts`

**Interfaces:**
- `accountPayload(db, userId)` → `{ tier, subscription_status, current_period_end, usage_today: { listings, requests }, limits: { listings_per_day } }` (tier is `pro` only when `isProActive`).
- `stripeClient(secret = env)` → Stripe instance with fetch http client + SubtleCrypto provider.
- `createCheckoutUrl(stripe, db, user, profile, urls: { success, cancel })` → `string` (reuses `profile.stripe_customer_id`; otherwise `customer_email`; `client_reference_id = userId`; `mode: "subscription"`, `line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }]`, `allow_promotion_codes: false`).
- `portalUrl(stripe, profile, returnUrl)` → string; 404 `HttpError` when no customer.
- `DbClient` gains `updateProfile(userId, patch)` (added to `db.ts` and the test fakes).

- [ ] **Step 1: Failing test**

`_shared/account.test.ts`:
```ts
import { assertEquals, assertRejects } from "@std/assert";
import { accountPayload, createCheckoutUrl, portalUrl } from "./account.ts";
import { HttpError } from "./errors.ts";
import type { Profile } from "./profile.ts";

const pro: Profile = { id: "u1", email: "a@b.c", tier: "pro", stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", subscription_status: "active", current_period_end: "2026-11-01T00:00:00Z" };
const db = (p: Profile | null) => ({ getProfile: () => Promise.resolve(p), incrementUsage: () => Promise.resolve(), todayUsage: () => Promise.resolve({ listings: 42, requests: 3 }), updateProfile: () => Promise.resolve() });

Deno.test("accountPayload for active pro", async () => {
  assertEquals(await accountPayload(db(pro), "u1", 5000), { tier: "pro", subscription_status: "active", current_period_end: "2026-11-01T00:00:00Z", usage_today: { listings: 42, requests: 3 }, limits: { listings_per_day: 5000 } });
});
Deno.test("accountPayload: canceled pro reports free", async () => {
  const p = await accountPayload(db({ ...pro, subscription_status: "canceled" }), "u1", 5000);
  assertEquals(p.tier, "free");
});
Deno.test("createCheckoutUrl reuses the customer and sets client_reference_id", async () => {
  let params: Record<string, unknown> = {};
  const stripe = { checkout: { sessions: { create: (p: Record<string, unknown>) => { params = p; return Promise.resolve({ url: "https://checkout/x" }); } } } };
  const url = await createCheckoutUrl(stripe as never, db(pro), { userId: "u1", email: "a@b.c" }, pro, { success: "https://s", cancel: "https://c" }, "price_123");
  assertEquals(url, "https://checkout/x");
  assertEquals(params.customer, "cus_1"); assertEquals(params.customer_email, undefined);
  assertEquals(params.client_reference_id, "u1"); assertEquals(params.mode, "subscription");
  assertEquals((params.line_items as Array<{ price: string }>)[0].price, "price_123");
  assertEquals("subscription_data" in params && (params.subscription_data as { trial_period_days?: number }).trial_period_days, undefined);
});
Deno.test("createCheckoutUrl without a customer uses customer_email", async () => {
  let params: Record<string, unknown> = {};
  const stripe = { checkout: { sessions: { create: (p: Record<string, unknown>) => { params = p; return Promise.resolve({ url: "u" }); } } } };
  await createCheckoutUrl(stripe as never, db(null), { userId: "u1", email: "a@b.c" }, null, { success: "s", cancel: "c" }, "price_123");
  assertEquals(params.customer, undefined); assertEquals(params.customer_email, "a@b.c");
});
Deno.test("portalUrl: no customer → 404", async () => {
  const e = await assertRejects(() => portalUrl({ billingPortal: { sessions: { create: () => Promise.resolve({ url: "p" }) } } } as never, { ...pro, stripe_customer_id: null }, "r"), HttpError);
  assertEquals(e.status, 404);
});
```

- [ ] **Step 2: Run — expect failure.**

- [ ] **Step 3: Implement**

Add to `usage.ts` `DbClient`: `updateProfile(userId: string, patch: Partial<Profile>): Promise<void>;` and to `db.ts`:
```ts
    async updateProfile(userId, patch) {
      const { error } = await raw.from("profiles").update(patch).eq("id", userId);
      if (error) throw error;
    },
```
(Update the fakes in `usage.test.ts` / `handlers.test.ts` with `updateProfile: () => Promise.resolve()`.)

`_shared/stripe.ts`:
```ts
import Stripe from "stripe";
export function stripeClient(secret = Deno.env.get("STRIPE_SECRET_KEY") ?? ""): Stripe {
  return new Stripe(secret, { apiVersion: "2024-12-18.acacia", httpClient: Stripe.createFetchHttpClient() });
}
export const cryptoProvider = Stripe.createSubtleCryptoProvider();
```

`_shared/account.ts`:
```ts
import type Stripe from "stripe";
import { HttpError } from "./errors.ts";
import { isProActive, type Profile } from "./profile.ts";
import { utcDay, type DbClient } from "./usage.ts";
import type { User } from "./auth.ts";

export async function accountPayload(db: DbClient, userId: string, cap: number) {
  const p = await db.getProfile(userId);
  const usage = await db.todayUsage(userId, utcDay());
  return {
    tier: isProActive(p) ? "pro" : "free",
    subscription_status: p?.subscription_status ?? null,
    current_period_end: p?.current_period_end ?? null,
    usage_today: usage,
    limits: { listings_per_day: cap }
  };
}

export async function createCheckoutUrl(stripe: Stripe, _db: DbClient, user: User, profile: Profile | null, urls: { success: string; cancel: string }, priceId = Deno.env.get("STRIPE_PRICE_ID") ?? ""): Promise<string> {
  if (!priceId) throw new HttpError(500, "Billing is not configured.");
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "subscription",
    line_items: [{ price: priceId, quantity: 1 }],
    client_reference_id: user.userId,
    success_url: urls.success,
    cancel_url: urls.cancel,
    allow_promotion_codes: false
  };
  if (profile?.stripe_customer_id) params.customer = profile.stripe_customer_id;
  else params.customer_email = user.email || undefined;
  const session = await stripe.checkout.sessions.create(params);
  if (!session.url) throw new HttpError(502, "Stripe did not return a checkout URL.");
  return session.url;
}

export async function portalUrl(stripe: Stripe, profile: Profile | null, returnUrl: string): Promise<string> {
  if (!profile?.stripe_customer_id) throw new HttpError(404, "No subscription on this account yet.");
  const s = await stripe.billingPortal.sessions.create({ customer: profile.stripe_customer_id, return_url: returnUrl });
  return s.url;
}
```

`account/index.ts`:
```ts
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
    return new Response(JSON.stringify(await accountPayload(supabaseDb(), user.userId, PRO_DAILY_LISTINGS)), { headers: { "content-type": "application/json", ...corsHeaders() } });
  } catch (e) { return errorResponse(e, corsHeaders()); }
});
```

`create-checkout/index.ts` (success/cancel pages are static HTML in a Supabase Storage public bucket `pages/` — Task 9 adds them; until then the URLs point at `https://catchfinder.app/thanks` and `/cancel` placeholders read from env `CHECKOUT_SUCCESS_URL` / `CHECKOUT_CANCEL_URL`):
```ts
import { handleOptions, corsHeaders } from "../_shared/cors.ts";
import { errorResponse } from "../_shared/errors.ts";
import { requireUser } from "../_shared/auth.ts";
import { supabaseDb } from "../_shared/db.ts";
import { stripeClient } from "../_shared/stripe.ts";
import { createCheckoutUrl } from "../_shared/account.ts";
Deno.serve(async (req) => {
  const pre = handleOptions(req); if (pre) return pre;
  try {
    const user = await requireUser(req);
    const db = supabaseDb();
    const url = await createCheckoutUrl(stripeClient(), db, user, await db.getProfile(user.userId), {
      success: Deno.env.get("CHECKOUT_SUCCESS_URL") || "https://catchfinder.app/thanks",
      cancel: Deno.env.get("CHECKOUT_CANCEL_URL") || "https://catchfinder.app/cancel"
    });
    return new Response(JSON.stringify({ url }), { headers: { "content-type": "application/json", ...corsHeaders() } });
  } catch (e) { return errorResponse(e, corsHeaders()); }
});
```

`portal/index.ts`: same shape calling `portalUrl(stripeClient(), profile, Deno.env.get("PORTAL_RETURN_URL") || "https://catchfinder.app/account")`.

- [ ] **Step 4: Run all Deno tests — expect pass.** Add `CHECKOUT_SUCCESS_URL`, `CHECKOUT_CANCEL_URL`, `PORTAL_RETURN_URL` to `.env.local.example`.

- [ ] **Step 5: Commit** — `feat(functions): account, create-checkout, portal`.

---

### Task 7: `stripe-webhook`

**Files:**
- Create: `_shared/webhook.ts`, `supabase/functions/stripe-webhook/index.ts`, `_shared/fixtures/stripe/*.json`
- Test: `_shared/webhook.test.ts`

**Interfaces:**
- `applyStripeEvent(db: WebhookDb, event: Stripe.Event)` → `{ applied: boolean; reason?: string }` — pure, idempotent via `db.recordEvent(id)` (returns false if seen).
- `WebhookDb = DbClient & { recordEvent(id): Promise<boolean>; findProfileByCustomer(cus): Promise<Profile|null>; findProfileBySubscription(sub): Promise<Profile|null> }` (added to `db.ts`).
- Tier rule: `tier = status ∈ {active, past_due} ? "pro" : "free"`.

- [ ] **Step 1: Fixtures + failing test**

Fixtures (minimal, hand-written, matching Stripe's shapes):

`_shared/fixtures/stripe/checkout.completed.json`:
```json
{ "id": "evt_cs_1", "type": "checkout.session.completed", "data": { "object": { "id": "cs_1", "client_reference_id": "u1", "customer": "cus_1", "subscription": "sub_1", "mode": "subscription" } } }
```
`subscription.updated.active.json`:
```json
{ "id": "evt_sub_1", "type": "customer.subscription.updated", "data": { "object": { "id": "sub_1", "customer": "cus_1", "status": "active", "current_period_end": 1793404800 } } }
```
`subscription.deleted.json`:
```json
{ "id": "evt_sub_2", "type": "customer.subscription.deleted", "data": { "object": { "id": "sub_1", "customer": "cus_1", "status": "canceled", "current_period_end": 1793404800 } } }
```
`invoice.payment_failed.json`:
```json
{ "id": "evt_inv_1", "type": "invoice.payment_failed", "data": { "object": { "id": "in_1", "customer": "cus_1", "subscription": "sub_1" } } }
```

`_shared/webhook.test.ts`:
```ts
import { assertEquals } from "@std/assert";
import { applyStripeEvent, type WebhookDb } from "./webhook.ts";
import type { Profile } from "./profile.ts";

function memDb() {
  const profiles = new Map<string, Profile>([["u1", { id: "u1", email: "a@b.c", tier: "free", stripe_customer_id: null, stripe_subscription_id: null, subscription_status: null, current_period_end: null }]]);
  const seen = new Set<string>();
  const db: WebhookDb = {
    getProfile: (id) => Promise.resolve(profiles.get(id) ?? null),
    updateProfile: (id, patch) => { profiles.set(id, { ...profiles.get(id)!, ...patch }); return Promise.resolve(); },
    incrementUsage: () => Promise.resolve(), todayUsage: () => Promise.resolve({ listings: 0, requests: 0 }),
    recordEvent: (id) => { if (seen.has(id)) return Promise.resolve(false); seen.add(id); return Promise.resolve(true); },
    findProfileByCustomer: (c) => Promise.resolve([...profiles.values()].find((p) => p.stripe_customer_id === c) ?? null),
    findProfileBySubscription: (s) => Promise.resolve([...profiles.values()].find((p) => p.stripe_subscription_id === s) ?? null)
  };
  return { db, profiles };
}
const fx = (n: string) => JSON.parse(Deno.readTextFileSync(new URL(`./fixtures/stripe/${n}.json`, import.meta.url)));

Deno.test("checkout.completed links ids; subscription.updated active → pro", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed"));
  assertEquals(profiles.get("u1")!.stripe_customer_id, "cus_1");
  await applyStripeEvent(db, fx("subscription.updated.active"));
  const p = profiles.get("u1")!;
  assertEquals([p.tier, p.subscription_status, p.current_period_end], ["pro", "active", "2026-10-30T00:00:00.000Z"]);
});
Deno.test("subscription.deleted → free", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed")); await applyStripeEvent(db, fx("subscription.updated.active")); await applyStripeEvent(db, fx("subscription.deleted"));
  assertEquals(profiles.get("u1")!.tier, "free"); assertEquals(profiles.get("u1")!.subscription_status, "canceled");
});
Deno.test("duplicate event id is a no-op", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed")); await applyStripeEvent(db, fx("subscription.updated.active"));
  profiles.get("u1")!.tier = "free"; // tamper, then replay the same event
  const r = await applyStripeEvent(db, fx("subscription.updated.active"));
  assertEquals(r.applied, false); assertEquals(profiles.get("u1")!.tier, "free");
});
Deno.test("subscription.updated before checkout.completed still resolves via customer later", async () => {
  const { db, profiles } = memDb();
  const early = await applyStripeEvent(db, fx("subscription.updated.active")); // nobody has cus_1 yet
  assertEquals(early.applied, false);
  await applyStripeEvent(db, fx("checkout.completed")); // links ids and pulls status from the session? no — it marks pro when subscription present
  assertEquals(profiles.get("u1")!.stripe_subscription_id, "sub_1");
});
Deno.test("payment_failed records status, keeps tier until Stripe says canceled", async () => {
  const { db, profiles } = memDb();
  await applyStripeEvent(db, fx("checkout.completed")); await applyStripeEvent(db, fx("subscription.updated.active"));
  await applyStripeEvent(db, fx("invoice.payment_failed"));
  assertEquals(profiles.get("u1")!.subscription_status, "past_due"); assertEquals(profiles.get("u1")!.tier, "pro");
});
Deno.test("unknown event types are acknowledged, not applied", async () => {
  const { db } = memDb();
  assertEquals((await applyStripeEvent(db, { id: "evt_x", type: "charge.refunded", data: { object: {} } } as never)).applied, false);
});
```

- [ ] **Step 2: Run — expect failure.**

- [ ] **Step 3: Implement**

`_shared/webhook.ts`:
```ts
import type Stripe from "stripe";
import type { DbClient } from "./usage.ts";
import type { Profile } from "./profile.ts";
import { PRO_STATUSES } from "./profile.ts";

export interface WebhookDb extends DbClient {
  recordEvent(id: string): Promise<boolean>; // false when already seen
  findProfileByCustomer(customerId: string): Promise<Profile | null>;
  findProfileBySubscription(subscriptionId: string): Promise<Profile | null>;
}
const tierFor = (status: string | null | undefined) => (PRO_STATUSES.has(status ?? "") ? "pro" : "free") as "pro" | "free";
const iso = (unix?: number | null) => (unix ? new Date(unix * 1000).toISOString() : null);

// Idempotent, order-tolerant: every event is keyed by id; tier always derives
// from the subscription status Stripe reports, never from event order.
export async function applyStripeEvent(db: WebhookDb, event: Stripe.Event): Promise<{ applied: boolean; reason?: string }> {
  if (!(await db.recordEvent(event.id))) return { applied: false, reason: "duplicate" };
  const obj = event.data.object as Record<string, unknown>;
  switch (event.type) {
    case "checkout.session.completed": {
      const userId = obj.client_reference_id as string | null;
      if (!userId || obj.mode !== "subscription") return { applied: false, reason: "no user" };
      await db.updateProfile(userId, {
        stripe_customer_id: (obj.customer as string) || null,
        stripe_subscription_id: (obj.subscription as string) || null,
        // Checkout completing means the first invoice was paid.
        subscription_status: "active", tier: "pro"
      });
      return { applied: true };
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const p = (await db.findProfileBySubscription(obj.id as string)) ?? (await db.findProfileByCustomer(obj.customer as string));
      if (!p) return { applied: false, reason: "unknown subscription" };
      const status = obj.status as string;
      await db.updateProfile(p.id, { stripe_subscription_id: obj.id as string, subscription_status: status, tier: tierFor(status), current_period_end: iso(obj.current_period_end as number) });
      return { applied: true };
    }
    case "invoice.payment_failed": {
      const p = (await db.findProfileBySubscription(obj.subscription as string)) ?? (await db.findProfileByCustomer(obj.customer as string));
      if (!p) return { applied: false, reason: "unknown customer" };
      await db.updateProfile(p.id, { subscription_status: "past_due", tier: tierFor("past_due") });
      return { applied: true };
    }
    default:
      return { applied: false, reason: "ignored" };
  }
}
```

Add to `db.ts` (`supabaseDb()` return type becomes `WebhookDb & { raw }`):
```ts
    async recordEvent(id) {
      const { error } = await raw.from("stripe_events").insert({ id });
      if (!error) return true;
      if (error.code === "23505") return false; // unique violation = duplicate
      throw error;
    },
    async findProfileByCustomer(c) { const { data, error } = await raw.from("profiles").select("*").eq("stripe_customer_id", c).maybeSingle(); if (error) throw error; return (data as Profile | null) ?? null; },
    async findProfileBySubscription(s) { const { data, error } = await raw.from("profiles").select("*").eq("stripe_subscription_id", s).maybeSingle(); if (error) throw error; return (data as Profile | null) ?? null; },
```

`stripe-webhook/index.ts`:
```ts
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
```

- [ ] **Step 4: Run all Deno tests — expect pass.** Then, if the Stripe CLI is installed (`brew install stripe/stripe-cli/stripe` — optional), `stripe listen --forward-to http://127.0.0.1:54321/functions/v1/stripe-webhook` + `stripe trigger checkout.session.completed` and check `stripe_events` has a row. Record in the commit body whether this ran.

- [ ] **Step 5: Commit** — `feat(functions): stripe webhook (idempotent, status-driven tier)`.

---

### Task 8: Extension worker — PKCE sign-in, refresh, sign-out, account sync, cloud paths

**Files:**
- Modify: `manifest.json` (`identity`, `alarms`, host permission, `key`), `background.js`
- Create: `auth-core.js` (pure helpers, importScripts'd), `test/auth-core.test.js`, `test/worker-auth.test.js`

**Interfaces:**
- `auth-core.js` global `CF_AUTH`: `randomVerifier()`, `challengeFor(verifier)` (async, Web Crypto), `authorizeUrl({ supabaseUrl, redirect, challenge })`, `parseRedirect(url)` → `{ code } | { error } | { cancelled: true }`, `needsRefresh(expiresAt, now, skewMs = 5*60*1000)`.
- `background.js`: `SUPABASE_URL`, `SUPABASE_ANON_KEY` constants; `signIn()`, `signOut()`, `ensureFreshToken()`, `syncAccount()`; one-shot commands `signIn`, `signOut`, `accountSync`, `checkout`, `portal`; alarm `cf-account-sync` every 15 min; `cloudRequest` paths `/generate-json` / `/generate-text`; `apiBase` default `${SUPABASE_URL}/functions/v1`; cloud errors logged via `recordError`, cloud 429 via `recordUsage({status:429})`.
- `cf_account` gains `refreshToken`.

- [ ] **Step 1: Generate the manifest key (once) and failing tests**

```bash
cd /Users/itai/claude-projects/catch-finder
openssl genrsa 2048 2>/dev/null | openssl pkcs8 -topk8 -nocrypt -out /private/tmp/claude-501/-Users-itai-claude-projects-catch-finder/b735a9c7-ec1d-4d7c-ba71-790c124dd313/scratchpad/cf-ext-key.pem
openssl rsa -in /private/tmp/claude-501/-Users-itai-claude-projects-catch-finder/b735a9c7-ec1d-4d7c-ba71-790c124dd313/scratchpad/cf-ext-key.pem -pubout -outform DER 2>/dev/null | base64 | tr -d '\n' > /private/tmp/claude-501/-Users-itai-claude-projects-catch-finder/b735a9c7-ec1d-4d7c-ba71-790c124dd313/scratchpad/cf-ext-key.pub.b64
# Extension ID = first 32 bytes of sha256(DER public key), mapped a..p
openssl rsa -in .../cf-ext-key.pem -pubout -outform DER 2>/dev/null | shasum -a 256 | head -c 32 | tr '0-9a-f' 'a-p'; echo
```
The **public** key goes in `manifest.json` as `"key"`; the private PEM is NOT committed (it's only needed if you ever want to upload a CRX yourself; the Web Store generates its own key, and the pinned public key keeps the unpacked ID equal to the store ID only if you upload the PEM there — document both paths in `docs/backend.md`).

`test/auth-core.test.js`:
```js
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const ctx = { console, crypto: require("crypto").webcrypto, TextEncoder, URL, URLSearchParams, btoa, atob };
ctx.globalThis = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, "auth-core.js"), "utf8"), ctx, { filename: "auth-core.js" });
(async () => {
  const A = ctx.CF_AUTH; const checks = {};
  const v = A.randomVerifier();
  checks["verifier 43..128 url-safe chars"] = /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
  checks["two verifiers differ"] = A.randomVerifier() !== v;
  const ch = await A.challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
  checks["challenge = base64url(sha256) (RFC 7636 vector)"] = ch === "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
  const url = new URL(A.authorizeUrl({ supabaseUrl: "https://p.supabase.co", redirect: "https://abc.chromiumapp.org/", challenge: "C" }));
  checks["authorize url"] = url.origin + url.pathname === "https://p.supabase.co/auth/v1/authorize" && url.searchParams.get("provider") === "google" && url.searchParams.get("redirect_to") === "https://abc.chromiumapp.org/" && url.searchParams.get("code_challenge") === "C" && url.searchParams.get("code_challenge_method") === "s256";
  checks["parse code"] = A.parseRedirect("https://abc.chromiumapp.org/?code=xyz").code === "xyz";
  checks["parse error"] = A.parseRedirect("https://abc.chromiumapp.org/?error=access_denied&error_description=User+denied").error === "User denied";
  checks["parse cancel"] = A.parseRedirect(undefined).cancelled === true;
  checks["needsRefresh: fresh → false"] = A.needsRefresh(Date.now() + 60 * 60 * 1000) === false;
  checks["needsRefresh: <5 min → true"] = A.needsRefresh(Date.now() + 4 * 60 * 1000) === true;
  checks["needsRefresh: missing → true"] = A.needsRefresh(0) === true;
  let fail = 0; for (const [k, ok] of Object.entries(checks)) { console.log((ok ? "PASS " : "FAIL ") + k); if (!ok) fail++; }
  process.exit(fail ? 1 : 0);
})();
```

`test/worker-auth.test.js` (loads `background.js` + `auth-core.js` in the vm with stubbed `chrome.identity`, `chrome.alarms`, storage and fetch):
```js
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
function makeCtx(store, fetchImpl, identity) {
  const ctx = {
    console, setTimeout, clearTimeout, URL, URLSearchParams, TextEncoder, TextDecoder, Blob, Intl, Date, btoa, atob,
    crypto: require("crypto").webcrypto, importScripts() {}, CF_NANO: {}, parseJsonLoose: JSON.parse, fetch: fetchImpl,
    chrome: {
      runtime: { onConnect: { addListener() {} }, onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, id: "abcdefghijklmnopabcdefghijklmnop" },
      identity: { getRedirectURL: () => "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/", launchWebAuthFlow: identity },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      tabs: { create: () => Promise.resolve({}) },
      storage: { local: {
        get: async (k) => { if (Array.isArray(k)) { const o = {}; for (const key of k) if (key in store) o[key] = store[key]; return o; }
                            if (typeof k === "string") return k in store ? { [k]: store[k] } : {}; const o = { ...k }; for (const key in k) if (key in store) o[key] = store[key]; return o; },
        set: async (o) => Object.assign(store, o), remove: async (k) => { delete store[k]; } } }
    }
  };
  ctx.self = ctx; ctx.globalThis = ctx; vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(root, "auth-core.js"), "utf8"), ctx, { filename: "auth-core.js" });
  vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), ctx, { filename: "background.js" });
  return ctx;
}
(async () => {
  const checks = {}; const reqs = [];
  const fetchOk = async (url, init) => {
    reqs.push({ url, init });
    if (url.includes("/auth/v1/token?grant_type=pkce")) return { ok: true, status: 200, json: async () => ({ access_token: "AT", refresh_token: "RT", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { email: "a@b.c", user_metadata: { full_name: "Ada", avatar_url: "https://img/a.png" } } }) };
    if (url.includes("/auth/v1/token?grant_type=refresh_token")) return { ok: true, status: 200, json: async () => ({ access_token: "AT2", refresh_token: "RT2", expires_at: Math.floor(Date.now() / 1000) + 3600 }) };
    if (url.endsWith("/functions/v1/account")) return { ok: true, status: 200, json: async () => ({ tier: "pro", subscription_status: "active" }) };
    if (url.endsWith("/auth/v1/logout")) return { ok: true, status: 204, json: async () => ({}) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  // sign in
  let store = {};
  let c = makeCtx(store, fetchOk, async ({ url }) => { const u = new URL(url); checks["launchWebAuthFlow gets a PKCE authorize url"] = u.pathname === "/auth/v1/authorize" && !!u.searchParams.get("code_challenge"); return u.searchParams.get("redirect_to") + "?code=CODE"; });
  const acc = await c.signIn();
  checks["pkce exchange sends code + verifier with apikey"] = reqs.some((r) => r.url.includes("grant_type=pkce") && r.init.headers.apikey && JSON.parse(r.init.body).auth_code === "CODE" && JSON.parse(r.init.body).code_verifier.length >= 43);
  checks["cf_account written with tokens + identity + tier"] = store.cf_account && store.cf_account.token === "AT" && store.cf_account.refreshToken === "RT" && store.cf_account.email === "a@b.c" && store.cf_account.name === "Ada" && store.cf_account.tier === "pro" && acc.tier === "pro";
  // refresh when near expiry
  store.cf_account.expiresAt = Date.now() + 60 * 1000; reqs.length = 0;
  const t = await c.ensureFreshToken();
  checks["refreshes when <5 min left"] = t === "AT2" && store.cf_account.token === "AT2" && store.cf_account.refreshToken === "RT2";
  reqs.length = 0; await c.ensureFreshToken();
  checks["no refresh when fresh"] = !reqs.some((r) => r.url.includes("refresh_token"));
  // concurrent refresh → one request
  store.cf_account.expiresAt = Date.now() + 1000; reqs.length = 0;
  await Promise.all([c.ensureFreshToken(), c.ensureFreshToken(), c.ensureFreshToken()]);
  checks["concurrent refresh shares one request"] = reqs.filter((r) => r.url.includes("refresh_token")).length === 1;
  // refresh rejected → tokens cleared, tier kept
  const fetchBad = async (url, init) => url.includes("refresh_token") ? { ok: false, status: 401, json: async () => ({ error: "invalid_grant" }) } : fetchOk(url, init);
  store = { cf_account: { tier: "pro", token: "old", refreshToken: "bad", expiresAt: Date.now() - 1, email: "a@b.c" } };
  c = makeCtx(store, fetchBad, async () => "");
  let msg = ""; try { await c.ensureFreshToken(); } catch (e) { msg = e.message; }
  checks["rejected refresh clears tokens, keeps tier, says sign in"] = store.cf_account.token === "" && store.cf_account.refreshToken === "" && store.cf_account.tier === "pro" && /sign in again/i.test(msg);
  // network error → keep token, no throw
  store = { cf_account: { tier: "pro", token: "keep", refreshToken: "r", expiresAt: Date.now() - 1 } };
  c = makeCtx(store, async (url) => { if (url.includes("refresh_token")) throw new TypeError("Failed to fetch"); return fetchOk(url, {}); }, async () => "");
  checks["network error keeps the token"] = (await c.ensureFreshToken()) === "keep" && store.cf_account.token === "keep";
  // sign out
  store = { cf_account: { tier: "pro", token: "AT", refreshToken: "RT", expiresAt: Date.now() + 1e6 } }; reqs.length = 0;
  c = makeCtx(store, fetchOk, async () => ""); await c.signOut();
  checks["signOut posts logout and clears cf_account"] = reqs.some((r) => r.url.endsWith("/auth/v1/logout")) && !store.cf_account;
  // cloud paths + default base
  store = { cf_account: { tier: "pro", token: "AT", refreshToken: "RT", expiresAt: Date.now() + 1e6 } }; reqs.length = 0;
  c = makeCtx(store, async (url, init) => { reqs.push({ url, init }); return { ok: true, status: 200, json: async () => ({ result: {} }) }; }, async () => "");
  await c.generateJSON(await c.loadConfig(), { system: "s", userText: "x", schema: {}, maxTokens: 10, kind: "rank" });
  checks["cloud json path = <SUPABASE_URL>/functions/v1/generate-json"] = reqs[0].url === c.SUPABASE_URL + "/functions/v1/generate-json";
  // cancelled sign-in is silent
  c = makeCtx({}, fetchOk, async () => undefined);
  checks["cancelled sign-in resolves null"] = (await c.signIn()) === null;
  let fail = 0; for (const [k, ok] of Object.entries(checks)) { console.log((ok ? "PASS " : "FAIL ") + k); if (!ok) fail++; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message); process.exit(1); });
```

- [ ] **Step 2: Run both — expect failure** (`auth-core.js` missing; `signIn` not defined).

- [ ] **Step 3: Implement**

`auth-core.js`:
```js
// Catch Finder — PKCE helpers for Google sign-in through Supabase Auth.
// Pure (Web Crypto only); loaded into the service worker via importScripts.
// eslint-disable-next-line no-unused-vars
const CF_AUTH = (() => {
  const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  function randomVerifier() {
    const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
    return b64url(bytes); // 43 chars, unreserved charset
  }
  async function challengeFor(verifier) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return b64url(new Uint8Array(digest));
  }
  function authorizeUrl({ supabaseUrl, redirect, challenge }) {
    const u = new URL(supabaseUrl.replace(/\/+$/, "") + "/auth/v1/authorize");
    u.searchParams.set("provider", "google");
    u.searchParams.set("redirect_to", redirect);
    u.searchParams.set("code_challenge", challenge);
    u.searchParams.set("code_challenge_method", "s256");
    return u.toString();
  }
  // launchWebAuthFlow resolves undefined when the user closes the popup.
  function parseRedirect(url) {
    if (!url) return { cancelled: true };
    const u = new URL(url);
    const code = u.searchParams.get("code");
    if (code) return { code };
    const err = u.searchParams.get("error_description") || u.searchParams.get("error");
    return err ? { error: err } : { cancelled: true };
  }
  function needsRefresh(expiresAt, now = Date.now(), skewMs = 5 * 60 * 1000) {
    return !(Number(expiresAt) > 0) || Number(expiresAt) - now < skewMs;
  }
  return { randomVerifier, challengeFor, authorizeUrl, parseRedirect, needsRefresh };
})();
globalThis.CF_AUTH = CF_AUTH;
```

`manifest.json`: `importScripts` order is handled in `background.js` (`importScripts("nano-core.js", "auth-core.js")`); add `"identity"`, `"alarms"` to `permissions`; add `"https://*.supabase.co/*"` to `host_permissions`; add `"key": "<public key b64>"`.

`background.js` additions (after the config section):
```js
// ---- Supabase project (public values) --------------------------------------
const SUPABASE_URL = "https://REPLACE-PROJECT-REF.supabase.co"; // set in Task 10 from the owner's project
const SUPABASE_ANON_KEY = "REPLACE-ANON-KEY";
const AUTH_HEADERS = { "content-type": "application/json", apikey: SUPABASE_ANON_KEY };
const ACCOUNT_ALARM = "cf-account-sync";

// ---- Account: sign-in (PKCE), refresh, sign-out, sync --------------------------

async function readAccount() {
  const { cf_account } = await chrome.storage.local.get("cf_account");
  return cf_account && typeof cf_account === "object" ? cf_account : null;
}
async function writeAccount(patch) {
  const cur = (await readAccount()) || { tier: "free" };
  const next = { ...cur, ...patch, updatedAt: Date.now() };
  await chrome.storage.local.set({ cf_account: next });
  return next;
}

// Google sign-in through Supabase Auth with PKCE. → account | null (cancelled)
async function signIn() {
  const verifier = CF_AUTH.randomVerifier();
  const challenge = await CF_AUTH.challengeFor(verifier);
  const redirect = chrome.identity.getRedirectURL();
  const url = CF_AUTH.authorizeUrl({ supabaseUrl: SUPABASE_URL, redirect, challenge });
  let returned;
  try { returned = await chrome.identity.launchWebAuthFlow({ url, interactive: true }); }
  catch (e) { if (/cancel|closed/i.test(e.message || "")) return null; throw new Error("Sign-in failed: " + (e.message || e)); }
  const parsed = CF_AUTH.parseRedirect(returned);
  if (parsed.cancelled) return null;
  if (parsed.error) throw new Error("Sign-in failed: " + parsed.error);
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=pkce`, { method: "POST", headers: AUTH_HEADERS, body: JSON.stringify({ auth_code: parsed.code, code_verifier: verifier }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error("Sign-in failed: " + (data.error_description || data.msg || data.error || `HTTP ${res.status}`));
  const u = data.user || {}; const meta = u.user_metadata || {};
  await writeAccount({
    token: data.access_token, refreshToken: data.refresh_token || "", expiresAt: (data.expires_at ? data.expires_at * 1000 : Date.now() + (data.expires_in || 3600) * 1000),
    email: u.email || "", name: meta.full_name || meta.name || "", avatar: meta.avatar_url || meta.picture || ""
  });
  return syncAccount();
}

// Refresh 5 min before expiry; one in-flight refresh shared by all callers.
let refreshing = null;
async function ensureFreshToken() {
  const acc = await readAccount();
  if (!acc || !acc.token) return "";
  if (!CF_AUTH.needsRefresh(acc.expiresAt)) return acc.token;
  if (!acc.refreshToken) return acc.token;
  if (!refreshing) {
    refreshing = (async () => {
      let res;
      try { res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, { method: "POST", headers: AUTH_HEADERS, body: JSON.stringify({ refresh_token: acc.refreshToken }) }); }
      catch (_) { return acc.token; } // network: keep what we have, let the request fail normally
      if (!res.ok) {
        // Session is gone: drop the tokens, keep the tier so the UI says "sign in again".
        await writeAccount({ token: "", refreshToken: "" });
        throw Object.assign(new Error("Your Pro session expired — sign in again."), { status: 401 });
      }
      const d = await res.json();
      const next = await writeAccount({ token: d.access_token, refreshToken: d.refresh_token || acc.refreshToken, expiresAt: d.expires_at ? d.expires_at * 1000 : Date.now() + (d.expires_in || 3600) * 1000 });
      return next.token;
    })().finally(() => { refreshing = null; });
  }
  return refreshing;
}

async function signOut() {
  const acc = await readAccount();
  if (acc && acc.token) { try { await fetch(`${SUPABASE_URL}/auth/v1/logout`, { method: "POST", headers: { ...AUTH_HEADERS, authorization: "Bearer " + acc.token } }); } catch (_) { /* best effort */ } }
  await chrome.storage.local.remove("cf_account");
}

// Pull tier/status from the backend (`account` function). → account
async function syncAccount() {
  const token = await ensureFreshToken();
  if (!token) return readAccount();
  const cfg = await loadConfig();
  const res = await fetch(`${cfg.apiBase}/account`, { headers: { ...AUTH_HEADERS, authorization: "Bearer " + token } });
  if (res.status === 401) { await writeAccount({ token: "", refreshToken: "" }); return readAccount(); }
  if (!res.ok) return readAccount();
  const a = await res.json();
  return writeAccount({ tier: a.tier === "pro" ? "pro" : "free", subscriptionStatus: a.subscription_status || "", currentPeriodEnd: a.current_period_end || "", usageToday: a.usage_today || null });
}

// Checkout / portal: the function returns a URL; open it in a tab.
async function openBillingPage(path) {
  const token = await ensureFreshToken();
  if (!token) throw new Error("Sign in first.");
  const cfg = await loadConfig();
  const res = await fetch(`${cfg.apiBase}/${path}`, { method: "POST", headers: { ...AUTH_HEADERS, authorization: "Bearer " + token } });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.url) throw new Error((d.error && d.error.message) || `Could not open billing (HTTP ${res.status}).`);
  await chrome.tabs.create({ url: d.url });
  return { ok: true };
}

chrome.runtime.onInstalled.addListener(() => chrome.alarms.create(ACCOUNT_ALARM, { periodInMinutes: 15 }));
chrome.runtime.onStartup.addListener(() => chrome.alarms.create(ACCOUNT_ALARM, { periodInMinutes: 15 }));
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ACCOUNT_ALARM) syncAccount().catch(() => {}); });
```

Changes to existing code:
- `importScripts("nano-core.js");` → `importScripts("nano-core.js", "auth-core.js");`
- `loadConfig()`: `apiBase` default `${SUPABASE_URL}/functions/v1` (replace `CF_API_BASE`; delete the constant).
- `cloudRequest`: take the token from `await ensureFreshToken()` instead of `cfg.cloudToken` (callers pass `token` still — change `callCloudJSON/Text` to call `ensureFreshToken()` and ignore the passed token when empty); paths: `/v1/generate-json` → `/generate-json`, `/v1/generate-text` → `/generate-text`; add `apikey: SUPABASE_ANON_KEY` header; on every non-OK: `recordError({ provider: "cloud", model: "cloud", kind: body.kind, status: res.status, endpoint: path, detail })`; on 429 `recordUsage({ provider: "cloud", model: "cloud", kind: body.kind, status: 429 })`.
- `generateText` cloud branch / `generateJSON` cloud branch unchanged otherwise.
- One-shot message handler: add
```js
  if (msg.cmd === "signIn") { signIn().then((a) => sendResponse({ ok: true, account: a }), (e) => sendResponse({ ok: false, error: e.message || String(e) })); return true; }
  if (msg.cmd === "signOut") { signOut().then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: e.message })); return true; }
  if (msg.cmd === "accountSync") { syncAccount().then((a) => sendResponse({ ok: true, account: a }), (e) => sendResponse({ ok: false, error: e.message })); return true; }
  if (msg.cmd === "checkout") { openBillingPage("create-checkout").then(sendResponse, (e) => sendResponse({ ok: false, error: e.message })); return true; }
  if (msg.cmd === "portal") { openBillingPage("portal").then(sendResponse, (e) => sendResponse({ ok: false, error: e.message })); return true; }
```
- Update `test/cloud-provider.test.js`: stub `chrome.identity`/`alarms`/`onInstalled`/`onStartup`, load `auth-core.js` first, `cf_apiBase` stays overridable, expected paths `/generate-json` and `/generate-text`, `fetch` stub ignores the `apikey` header.

- [ ] **Step 4: Run — expect pass** (`node test/auth-core.test.js`, `node test/worker-auth.test.js`, `./test/run-all.sh`).

- [ ] **Step 5: Commit** — `feat(worker): PKCE Google sign-in, token refresh, sign-out, account sync, cloud paths`.

---

### Task 9: Extension UI — profile buttons, usage label, docs/backend.md

**Files:**
- Modify: `content.js` (profile view handlers, `PROVIDER_NAMES.cloud`), `tiers.js` (`account()` passes through `subscriptionStatus`, `currentPeriodEnd`)
- Create: `docs/backend.md`
- Test: harness (stub `chrome.runtime.sendMessage` for `signIn`/`checkout`/`portal`/`signOut`)

- [ ] **Step 1: Harness assertions first** (`.harness/t9-asserts.js`): sign-in button calls `sendMessage({cmd:"signIn"})` and the bar shows the returned name; Upgrade calls `checkout`; Pro profile's Manage subscription calls `portal`; Sign out calls `signOut` and bar returns to "Sign in"; a failed sign-in shows "Sign-in failed: …" in the status line; "Refresh status" link calls `accountSync`. Run → fails (buttons disabled / coming-soon).

- [ ] **Step 2: Implement**

`content.js` profile view: replace the disabled buttons/"coming soon" copy:
```js
    const call = (cmd) => new Promise((resolve) => chrome.runtime.sendMessage({ cmd }, (r) => resolve(r || { ok: false, error: "No response from the extension." })));
    const busy = (btn, on) => { btn.disabled = on; btn.classList.toggle("cf-busy", on); };
    const si = root.querySelector(".cf-profile-signin");
    if (si) si.onclick = async () => {
      busy(si, true); setStatus("Opening Google sign-in…", true);
      const r = await call("signIn");
      busy(si, false);
      if (!r.ok) setStatus(r.error); else if (!r.account) setStatus("Account"); else { setStatus(`Signed in as ${r.account.email}`); showProfile(); }
    };
    const up = root.querySelector(".cf-profile-upgrade");
    if (up) up.onclick = async () => { busy(up, true); const r = await call("checkout"); busy(up, false); if (!r.ok) setStatus(r.error); else setStatus("Checkout opened in a new tab — come back here when you're done."); };
    const mg = root.querySelector(".cf-profile-manage");
    if (mg) mg.onclick = async () => { busy(mg, true); const r = await call("portal"); busy(mg, false); if (!r.ok) setStatus(r.error); };
    const rs = root.querySelector(".cf-profile-refresh");
    if (rs) rs.onclick = async (e) => { e.preventDefault(); const r = await call("accountSync"); setStatus(r.ok ? "Status refreshed." : r.error); };
    const so = root.querySelector(".cf-profile-signout");
    if (so) so.onclick = async () => { await call("signOut"); showProfile(); };
```
Markup: signed-in Free → `<button class="cf-profile-btn cf-profile-primary cf-profile-upgrade">Upgrade to Pro — $4.99 / month</button>` + `<a href="#" class="cf-profile-refresh cf-profile-note">Already paid? Refresh status</a>`; Pro → `<button class="cf-profile-btn cf-profile-manage">Manage subscription</button>` and a line `Renews <date>` when `currentPeriodEnd` is set; signed-out pitch keeps the Sign in button, note becomes "Pro is $4.99 / month. Cancel anytime." `PROVIDER_NAMES.cloud = "Catch Finder Cloud"` in the usage tab. `tiers.js` `normalize()` keeps `refreshToken`, `subscriptionStatus`, `currentPeriodEnd`, `usageToday` fields.

- [ ] **Step 3: `docs/backend.md`** — sections: Architecture (diagram: extension → GoTrue / functions → Gemini, Stripe → webhook → profiles); **Owner setup checklist** (Supabase project → copy URL + anon key into `background.js`; Google Cloud OAuth client (Web application) with redirect `https://<ref>.supabase.co/auth/v1/callback` → Supabase Auth → Google provider; Supabase Auth → Redirect URLs add `https://<extension-id>.chromiumapp.org/*`; Stripe product "Catch Finder Pro" $4.99/month → price id; Stripe webhook endpoint `https://<ref>.supabase.co/functions/v1/stripe-webhook` with the 5 event types → signing secret; `supabase login`, `supabase link --project-ref`, `supabase db push`, `supabase secrets set …`, `supabase functions deploy --no-verify-jwt stripe-webhook` + `supabase functions deploy` for the rest); Extension ID + redirect URL + how the pinned `key` works (and the store-upload PEM note); Secrets table; Local development (`supabase start`, `functions serve --env-file`, `scripts/smoke-cloud.sh`, `scripts/db-test.sh`, `deno test`); Data retained per user and what the proxy receives (feeds SP3's privacy policy).

- [ ] **Step 4: Run harness + suites — expect pass**; commit `feat(ui): sign-in, upgrade, portal, sign-out wired; backend docs`.

---

### Task 10: Docs sweep + owner hand-off

**Files:**
- Modify: `docs/main.md` (architecture row `supabase/`, tiers paragraph: Pro is live once deployed), `docs/providers.md` (cloud auth + paths), `docs/tiers-and-ads.md` (sign-in/upgrade flows, `sessionExpired` now driven by refresh), `docs/usage.md` (cloud label), `README` section in `docs/main.md` Setup: "Pro: sign in from the panel".

- [ ] **Step 1: Apply the doc edits; run `./test/run-all.sh` and `deno test` once more.**
- [ ] **Step 2: Commit** — `docs: backend, cloud auth, pro flows`.
- [ ] **Step 3: Hand-off message** listing exactly what the owner must do (the checklist in `docs/backend.md`) before the first real sign-in, and which values to paste where (`SUPABASE_URL`, anon key).

---

## Self-review notes

- Spec §1 → Task 8 (+ manifest), §2 → Task 1, §3 → Tasks 2–7, §4 → Tasks 8–9, §5 → copy in Tasks 2/3/5/8, §6 → every task's tests + `scripts/*.sh`, §7 → `docs/backend.md` (Task 9) and the hand-off (Task 10), §8 → Tasks 9–10.
- Names consistent across tasks: `HttpError`, `errorResponse`, `corsHeaders`, `handleOptions`, `requireUser`, `requirePro`, `isProActive`, `PRO_STATUSES`, `DbClient` (+`updateProfile`), `WebhookDb`, `supabaseDb`, `countRankListings`, `enforceDailyCap`, `meter`, `utcDay`, `PRO_DAILY_LISTINGS`, `generateJson`, `generateText`, `withLadder`, `toGeminiParts`, `GEMINI_MODELS`, `handleGenerateJson`, `handleGenerateText`, `accountPayload`, `createCheckoutUrl`, `portalUrl`, `stripeClient`, `cryptoProvider`, `applyStripeEvent`; worker: `CF_AUTH.*`, `signIn`, `signOut`, `ensureFreshToken`, `syncAccount`, `openBillingPage`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`.
- Review Focus 1 → Task 8 test "rejected refresh clears tokens, keeps tier"; 2 → Task 7 duplicate/out-of-order tests; 3 → Task 3 tolerant counting; 4 → Task 4 "blocked prompt → 502" + Task 5 "provider 502 passes through"; 5 → Task 6 customer reuse + Task 1 unique constraint.
- Known plan limitation (ledger when executing): `generateText` buffers Gemini's SSE before re-streaming; acceptable for chat-sized replies, noted in Task 4.

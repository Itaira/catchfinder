#!/bin/sh
# Local end-to-end: signs a JWT with the local secret, promotes a test user
# to Pro, calls both proxy functions (GEMINI_STUB=1), prints the usage row.
# Needs: supabase start + supabase functions serve --env-file supabase/.env.local
set -e
cd "$(dirname "$0")/.."
DB="postgresql://postgres:postgres@127.0.0.1:55322/postgres"
API="http://127.0.0.1:55321"
SECRET=$(supabase status -o env 2>/dev/null | grep '^JWT_SECRET' | cut -d= -f2 | tr -d '"')
q() { psql "$DB" -qtAc "$1"; }
UID1=$(q "select id from auth.users where email='smoke@example.com'")
[ -n "$UID1" ] || UID1=$(q "insert into auth.users (id,email,instance_id,aud,role) values (gen_random_uuid(),'smoke@example.com','00000000-0000-0000-0000-000000000000','authenticated','authenticated') returning id")
q "update public.profiles set tier='pro', subscription_status='active' where id='$UID1'" >/dev/null
q "delete from public.usage_daily where user_id='$UID1'" >/dev/null
JWT=$(deno eval "import { SignJWT } from 'npm:jose@5'; console.log(await new SignJWT({ sub: '$UID1', email: 'smoke@example.com', role: 'authenticated' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(new TextEncoder().encode('$SECRET')))" 2>/dev/null)
ANON=$(supabase status -o env 2>/dev/null | grep '^ANON_KEY' | cut -d= -f2 | tr -d '"')
echo "--- generate-json"
curl -s -X POST "$API/functions/v1/generate-json" -H "authorization: Bearer $JWT" -H "apikey: $ANON" -H "content-type: application/json" \
  -d '{"kind":"rank","system":"s","parts":[{"type":"text","text":"Listings (index|price|title):\n0|₪1|a"}],"schema":{"type":"object"},"maxTokens":100}'; echo
echo "--- generate-text (stream)"
curl -s -N -X POST "$API/functions/v1/generate-text" -H "authorization: Bearer $JWT" -H "apikey: $ANON" -H "content-type: application/json" \
  -d '{"kind":"chat","system":"s","turns":[{"role":"user","text":"hi"}],"images":[],"maxTokens":100,"stream":true}'; echo
echo "--- free user → 402"
q "update public.profiles set tier='free' where id='$UID1'" >/dev/null
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$API/functions/v1/generate-json" -H "authorization: Bearer $JWT" -H "apikey: $ANON" -H "content-type: application/json" -d '{"kind":"rank","system":"s","parts":[],"schema":{},"maxTokens":10}'
q "update public.profiles set tier='pro' where id='$UID1'" >/dev/null
echo "--- no token → 401"
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$API/functions/v1/generate-json" -H "apikey: $ANON" -H "content-type: application/json" -d '{}'
echo "--- usage row (listings, requests)"
q "select listings||' '||requests from public.usage_daily where user_id='$UID1'"

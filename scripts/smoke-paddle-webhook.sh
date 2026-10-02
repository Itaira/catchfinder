#!/bin/sh
# Local end-to-end for paddle-webhook: signs Paddle events with the local
# secret (supabase/.env.local PADDLE_WEBHOOK_SECRET), posts them to the served
# function and checks the profile. Needs: supabase start + functions serve.
set -e
cd "$(dirname "$0")/.."
DB="postgresql://postgres:postgres@127.0.0.1:55322/postgres"
URL="http://127.0.0.1:55321/functions/v1/paddle-webhook"
SECRET=$(grep '^PADDLE_WEBHOOK_SECRET=' supabase/.env.local | cut -d= -f2-)
q() { psql "$DB" -qtAc "$1"; }
UID1=$(q "select id from auth.users where email='paddle-smoke@example.com'")
[ -n "$UID1" ] || UID1=$(q "insert into auth.users (id,email,instance_id,aud,role) values (gen_random_uuid(),'paddle-smoke@example.com','00000000-0000-0000-0000-000000000000','authenticated','authenticated') returning id")
q "update public.profiles set tier='free', subscription_status=null, paddle_customer_id=null, paddle_subscription_id=null, billing_event_at=null where id='$UID1'; delete from public.webhook_events where id like 'evt_smoke_%'" >/dev/null
post() { # $1 = body, $2 = secret
  TS=$(date +%s)
  SIG=$(printf '%s:%s' "$TS" "$1" | openssl dgst -sha256 -hmac "$2" | sed 's/^.* //')
  curl -s -o /dev/null -w "%{http_code}" -X POST "$URL" -H "content-type: application/json" -H "paddle-signature: ts=$TS;h1=$SIG" --data-raw "$1"
}
NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
TXN="{\"event_id\":\"evt_smoke_txn\",\"event_type\":\"transaction.completed\",\"occurred_at\":\"$NOW\",\"data\":{\"id\":\"txn_smoke\",\"status\":\"completed\",\"customer_id\":\"ctm_smoke\",\"subscription_id\":\"sub_smoke\",\"custom_data\":{\"user_id\":\"$UID1\"}}}"
echo "forged signature → $(post "$TXN" wrong-secret) (expect 401)"
echo "tier after forged: $(q "select tier from public.profiles where id='$UID1'") (expect free)"
echo "signed transaction.completed → $(post "$TXN" "$SECRET") (expect 200)"
echo "tier/sub: $(q "select tier||' '||paddle_subscription_id||' '||subscription_status from public.profiles where id='$UID1'") (expect pro sub_smoke active)"
echo "replay same event → $(post "$TXN" "$SECRET") (expect 200, no-op)"
LATER=$(date -u -v+1M +%Y-%m-%dT%H:%M:%S.000Z 2>/dev/null || date -u -d '+1 min' +%Y-%m-%dT%H:%M:%S.000Z)
CAN="{\"event_id\":\"evt_smoke_can\",\"event_type\":\"subscription.canceled\",\"occurred_at\":\"$LATER\",\"data\":{\"id\":\"sub_smoke\",\"status\":\"canceled\",\"customer_id\":\"ctm_smoke\",\"custom_data\":{\"user_id\":\"$UID1\"},\"current_billing_period\":null}}"
echo "signed subscription.canceled → $(post "$CAN" "$SECRET") (expect 200)"
echo "tier after cancel: $(q "select tier||' '||subscription_status from public.profiles where id='$UID1'") (expect free canceled)"
echo "ledger rows: $(q "select count(*) from public.webhook_events where id like 'evt_smoke_%'") (expect 2)"

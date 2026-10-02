#!/bin/sh
# Asserts the migration against the local stack. Run after `supabase start`.
set -e
cd "$(dirname "$0")/.."
DB="postgresql://postgres:postgres@127.0.0.1:55322/postgres"
q() { psql "$DB" -qtAc "$1"; }
q "delete from auth.users where email='db-test@example.com'; delete from public.webhook_events where id='evt_1'" >/dev/null # leftovers from an earlier run
UID1=$(q "insert into auth.users (id, email, instance_id, aud, role) values (gen_random_uuid(), 'db-test@example.com', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated') returning id")
[ "$(q "select tier from public.profiles where id='$UID1'")" = "free" ] || { echo "FAIL profile trigger"; exit 1; }
for col in paddle_customer_id paddle_subscription_id billing_event_at; do
  [ "$(q "select count(*) from information_schema.columns where table_schema='public' and table_name='profiles' and column_name='$col'")" = "1" ] || { echo "FAIL profiles.$col missing"; exit 1; }
done
[ "$(q "select count(*) from information_schema.columns where table_schema='public' and table_name='profiles' and column_name like 'stripe_%'")" = "0" ] || { echo "FAIL stripe_* columns still present"; exit 1; }
q "select public.increment_usage('$UID1', current_date, 120, 1, 5000, 900)" >/dev/null
q "select public.increment_usage('$UID1', current_date, 30, 1, 1000, 100)" >/dev/null
[ "$(q "select listings||','||requests||','||tokens_in||','||tokens_out from public.usage_daily where user_id='$UID1' and day=current_date")" = "150,2,6000,1000" ] || { echo "FAIL increment_usage"; exit 1; }
OTHER=$(q "select gen_random_uuid()")
[ "$(q "set role authenticated; set request.jwt.claim.sub='$OTHER'; set request.jwt.claims='{\"sub\":\"$OTHER\",\"role\":\"authenticated\"}'; select count(*) from public.profiles; reset role" | tail -1)" = "0" ] || { echo "FAIL rls: other user can see rows"; exit 1; }
[ "$(q "set role authenticated; set request.jwt.claim.sub='$UID1'; set request.jwt.claims='{\"sub\":\"$UID1\",\"role\":\"authenticated\"}'; select count(*) from public.profiles; reset role" | tail -1)" = "1" ] || { echo "FAIL rls: owner cannot see own row"; exit 1; }
for role in anon authenticated; do
  [ "$(q "select has_function_privilege('$role', 'public.increment_usage(uuid,date,int,int,bigint,bigint)', 'execute')")" = "f" ] || { echo "FAIL $role can execute increment_usage"; exit 1; }
done
[ "$(q "select has_function_privilege('service_role', 'public.increment_usage(uuid,date,int,int,bigint,bigint)', 'execute')")" = "t" ] || { echo "FAIL service_role cannot execute increment_usage"; exit 1; }
q "insert into public.webhook_events (id) values ('evt_1')" >/dev/null
q "insert into public.webhook_events (id) values ('evt_1') on conflict do nothing" >/dev/null
[ "$(q "select count(*) from public.webhook_events where id='evt_1'")" = "1" ] || { echo "FAIL webhook_events pk"; exit 1; }
q "delete from auth.users where id='$UID1'; delete from public.webhook_events where id='evt_1'" >/dev/null
echo "db tests pass"

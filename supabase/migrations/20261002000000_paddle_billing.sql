-- Billing provider moved from Stripe to Paddle (Stripe doesn't onboard
-- Israeli sellers). No production data existed yet, so this is a rename.
alter table public.profiles rename column stripe_customer_id to paddle_customer_id;
alter table public.profiles rename column stripe_subscription_id to paddle_subscription_id;
alter table public.profiles rename constraint profiles_stripe_customer_id_key to profiles_paddle_customer_id_key;
alter table public.profiles rename constraint profiles_stripe_subscription_id_key to profiles_paddle_subscription_id_key;

-- occurred_at of the last billing event applied to this profile. Paddle does
-- not guarantee delivery order; older events than this are ignored.
alter table public.profiles add column billing_event_at timestamptz;

-- Idempotency ledger for any provider's webhook event ids.
alter table public.stripe_events rename to webhook_events;
alter table public.webhook_events rename constraint stripe_events_pkey to webhook_events_pkey;

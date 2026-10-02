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

-- Grants: signed-in users may read their own rows (RLS above); functions use
-- the service role, which bypasses RLS. anon gets nothing.
grant usage on schema public to authenticated, service_role;
grant select on public.profiles, public.usage_daily to authenticated;
grant all on public.profiles, public.usage_daily, public.stripe_events to service_role;
-- security definer: only the service role (functions) may call it. Postgres
-- grants EXECUTE to PUBLIC by default, which would expose it via PostgREST.
revoke execute on function public.increment_usage(uuid, date, int, int, bigint, bigint) from public, anon, authenticated;
grant execute on function public.increment_usage(uuid, date, int, int, bigint, bigint) to service_role;

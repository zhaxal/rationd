-- Add Web Push subscriptions and scheduled rest-timer alert rows for lock-screen PWA notifications.

create table public.push_subscription (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  endpoint text not null,
  p256dh text not null,
  auth text not null,
  user_agent text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index push_subscription_user_endpoint_uidx on public.push_subscription (user_id, endpoint);
create index push_subscription_user_idx on public.push_subscription (user_id);
alter table public.push_subscription enable row level security;

create table public.rest_timer_schedule (
  user_id text primary key not null references public."user"(id) on delete cascade,
  timer_id text not null,
  fire_at timestamptz not null,
  total_seconds integer not null,
  status text not null default 'scheduled',
  external_job_id text,
  updated_at timestamptz not null default now()
);

create index rest_timer_schedule_status_fire_idx on public.rest_timer_schedule (status, fire_at);
alter table public.rest_timer_schedule enable row level security;

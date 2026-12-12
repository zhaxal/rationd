-- Initial rationd + better-auth PostgreSQL schema for AWS Amplify Gen 3.
-- All database access is server-side via @aws-amplifygen3/db-js (amplify_admin),
-- so RLS is enabled on every public table with no grants to anon or authenticated.

create table public."user" (
  id text primary key not null,
  name text not null,
  email text not null unique,
  "emailVerified" boolean not null default false,
  image text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  api_key text not null unique,
  daily_calories integer,
  daily_protein double precision,
  daily_carbs double precision,
  daily_fat double precision,
  daily_fiber double precision,
  daily_sugar double precision,
  daily_sodium double precision,
  weight_unit text not null default 'kg',
  timezone text not null default 'UTC',
  sex text,
  birth_year integer,
  height_cm double precision
);

create table public.session (
  id text primary key not null,
  "expiresAt" timestamptz not null,
  token text not null unique,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "ipAddress" text,
  "userAgent" text,
  "userId" text not null references public."user"(id) on delete cascade
);

create index session_user_id_idx on public.session ("userId");

create table public.account (
  id text primary key not null,
  "accountId" text not null,
  "providerId" text not null,
  "userId" text not null references public."user"(id) on delete cascade,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  scope text,
  password text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);

create index account_user_id_idx on public.account ("userId");

create table public.verification (
  id text primary key not null,
  identifier text not null,
  value text not null,
  "expiresAt" timestamptz not null,
  "createdAt" timestamptz default now(),
  "updatedAt" timestamptz default now()
);

create table public.product (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  name text not null,
  brand text,
  barcode text,
  basis text not null default '100g',
  calories double precision not null,
  protein double precision not null default 0,
  carbs double precision not null default 0,
  fat double precision not null default 0,
  fiber double precision not null default 0,
  sugar double precision not null default 0,
  sodium double precision not null default 0,
  serving_size double precision,
  serving_unit text,
  source text not null default 'manual',
  created_at text not null,
  updated_at text not null
);

create unique index product_user_barcode_uidx on public.product (user_id, barcode);
create index product_user_name_idx on public.product (user_id, name);

create table public.meal_template (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  name text not null,
  items text not null,
  created_at text not null
);

create index meal_template_user_idx on public.meal_template (user_id);

create table public.weight_log (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  weight double precision not null,
  unit text not null default 'kg',
  logged_at text not null,
  created_at text not null
);

create index weight_log_user_logged_idx on public.weight_log (user_id, logged_at);

create table public.favorite (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  name text not null,
  calories integer not null,
  protein double precision not null default 0,
  carbs double precision not null default 0,
  fat double precision not null default 0,
  fiber double precision not null default 0,
  sugar double precision not null default 0,
  sodium double precision not null default 0,
  meal_type text,
  created_at text not null
);

create index favorite_user_idx on public.favorite (user_id);

create table public.food_entry (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  name text not null,
  calories integer not null,
  protein double precision not null default 0,
  carbs double precision not null default 0,
  fat double precision not null default 0,
  fiber double precision not null default 0,
  sugar double precision not null default 0,
  sodium double precision not null default 0,
  meal_type text not null,
  product_id text,
  quantity double precision,
  quantity_unit text,
  source text not null default 'ui',
  consumed_at text not null,
  created_at text not null
);

create index food_entry_user_consumed_idx on public.food_entry (user_id, consumed_at);

create table public.workout (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  date text not null,
  title text not null default 'Workout',
  raw_note text not null,
  notes text,
  source text not null default 'ui',
  created_at text not null,
  updated_at text not null
);

create index workout_user_date_idx on public.workout (user_id, date);

create table public.exercise (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  name text not null,
  normalized text not null,
  muscle_group text,
  created_at text not null,
  updated_at text not null
);

create unique index exercise_user_normalized_uidx on public.exercise (user_id, normalized);
create index exercise_user_name_idx on public.exercise (user_id, name);

create table public.workout_exercise (
  id text primary key not null,
  workout_id text not null references public.workout(id) on delete cascade,
  exercise_id text not null references public.exercise(id) on delete cascade,
  sort_order integer not null default 0,
  notes text
);

create index workout_exercise_workout_idx on public.workout_exercise (workout_id);
create index workout_exercise_exercise_idx on public.workout_exercise (exercise_id);

create table public.workout_set (
  id text primary key not null,
  workout_exercise_id text not null references public.workout_exercise(id) on delete cascade,
  set_number integer not null,
  weight double precision not null,
  unit text not null default 'kg',
  reps integer not null,
  is_warmup integer not null default 0,
  is_bodyweight integer not null default 0,
  rpe double precision,
  notes text,
  created_at text not null
);

create index workout_set_workout_exercise_idx on public.workout_set (workout_exercise_id);

-- Enable RLS on every public table; no grants to anon or authenticated.
alter table public."user" enable row level security;
alter table public.session enable row level security;
alter table public.account enable row level security;
alter table public.verification enable row level security;
alter table public.product enable row level security;
alter table public.meal_template enable row level security;
alter table public.weight_log enable row level security;
alter table public.favorite enable row level security;
alter table public.food_entry enable row level security;
alter table public.workout enable row level security;
alter table public.exercise enable row level security;
alter table public.workout_exercise enable row level security;
alter table public.workout_set enable row level security;

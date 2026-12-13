-- Add per-user BYOK AI provider settings table.

create table public.ai_settings (
  user_id text primary key not null references public."user"(id) on delete cascade,
  provider text not null default 'gemini',
  model text not null default 'gemini-2.5-flash',
  base_url text,
  api_key_enc text not null,
  key_hint text not null,
  updated_at timestamptz not null default now()
);

alter table public.ai_settings enable row level security;

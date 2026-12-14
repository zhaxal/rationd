-- Add durable AI chat runs and staged binary image attachments for PWA backgrounding resilience.

create table public.ai_attachment (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  media_type text not null,
  filename text,
  byte_size integer not null,
  data_base64 text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index ai_attachment_user_created_idx on public.ai_attachment (user_id, created_at desc);
create index ai_attachment_expires_idx on public.ai_attachment (expires_at);
alter table public.ai_attachment enable row level security;

create table public.ai_chat_run (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  status text not null default 'running',
  "current_date" text,
  request_messages_json text not null,
  response_message_json text,
  mutated_scopes_json text not null default '[]',
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index ai_chat_run_user_updated_idx on public.ai_chat_run (user_id, updated_at desc);
alter table public.ai_chat_run enable row level security;

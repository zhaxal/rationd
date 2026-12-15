-- Persist canonical AI chat messages per user so PWA backgrounding, reloads, and multi-device sessions share one server-authoritative thread.

create table public.ai_chat_message (
  id text primary key not null,
  user_id text not null references public."user"(id) on delete cascade,
  role text not null,
  parts_json text not null,
  run_id text,
  seq integer not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index ai_chat_message_user_seq_idx on public.ai_chat_message (user_id, seq);
create index ai_chat_message_user_run_idx on public.ai_chat_message (user_id, run_id);
alter table public.ai_chat_message enable row level security;

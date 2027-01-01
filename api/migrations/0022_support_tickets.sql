-- Versimo app: support tickets a person writes and follows. Only the person who wrote one can read it.
-- Run after 0021 with: psql "$DATABASE_URL" -f migrations/0022_support_tickets.sql

begin;

create table if not exists support_tickets (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users (id) on delete cascade,
  project_id  uuid references projects (id) on delete set null,
  topic       text not null check (topic in ('question', 'problem', 'payment', 'legal', 'security', 'contract', 'person')),
  message     text not null check (char_length(message) between 1 and 2000),
  state       text not null default 'open' check (state in ('open', 'answered', 'closed')),
  answer      text check (answer is null or char_length(answer) between 1 and 4000),
  created_at  timestamptz not null default now(),
  due_at      timestamptz not null,
  answered_at timestamptz,
  closed_at   timestamptz,
  -- A ticket can be closed with or without an answer.
  check ((state = 'closed') = (closed_at is not null)),
  check (state <> 'open' or answered_at is null),
  check (state <> 'answered' or answered_at is not null)
);

create index if not exists support_tickets_user on support_tickets (user_id, created_at desc);
create index if not exists support_tickets_project on support_tickets (project_id) where project_id is not null;
create index if not exists support_tickets_closed on support_tickets (closed_at) where closed_at is not null;

commit;

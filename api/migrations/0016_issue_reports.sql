-- Versimo app: reports left in the issue chat on versimo.dev.
-- Run with: psql "$DATABASE_URL" -f migrations/0016_issue_reports.sql

begin;

-- sender is a keyed hash of the network a report came from, cleared once the rate limit window has passed.
create table if not exists issue_reports (
  id         uuid primary key default gen_random_uuid(),
  app        text not null,
  client     text,
  page       text not null,
  message    text not null check (length(message) between 1 and 2000),
  sender     text,
  created_at timestamptz not null default now()
);

create index if not exists issue_reports_created on issue_reports (created_at);
create index if not exists issue_reports_sender on issue_reports (sender, created_at) where sender is not null;

commit;

-- Versimo app: requests for archived history, answered within the plan response time.
-- Run after 0006 with: psql "$DATABASE_URL" -f migrations/0007_archive_requests.sql

begin;

create table if not exists archive_requests (
  id           uuid primary key default gen_random_uuid(),
  project_id   uuid not null references projects (id) on delete cascade,
  requested_by uuid references users (id) on delete set null,
  from_day     date not null,
  to_day       date not null,
  created_at   timestamptz not null default now(),
  due_at       timestamptz not null,
  status       text not null default 'open' check (status in ('open', 'done')),
  check (from_day <= to_day)
);

create index if not exists archive_requests_project on archive_requests (project_id, created_at desc);

commit;

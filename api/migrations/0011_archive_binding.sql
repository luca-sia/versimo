-- Versimo app: the archive identity this database's moved history belongs to,
-- and the history rows already moved into it, recorded with their deletion.
-- Run after 0010 with: psql "$DATABASE_URL" -f migrations/0011_archive_binding.sql

begin;

create table if not exists archive_binding (
  id         boolean primary key default true check (id),
  archive_id text not null,
  bound_at   timestamptz not null default now()
);

create table if not exists archived_history (
  project_id uuid not null references projects (id) on delete cascade,
  history_id text not null,
  day        text not null check (day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  primary key (project_id, history_id)
);

create index if not exists archived_history_day on archived_history (project_id, day);

commit;

-- Versimo app: one module registry record per project, served per user.
-- Run after 0008 with: psql "$DATABASE_URL" -f migrations/0009_registries.sql

begin;

create table if not exists registries (
  project_id uuid primary key references projects (id) on delete cascade,
  record     jsonb not null,
  updated_at timestamptz not null default now()
);

commit;

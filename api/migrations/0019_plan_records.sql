-- Versimo app: plan records. One registry shaped record per plan (plan-free, plan-starter and so on) in each project,
-- served to an app holding the read key at /api/records/<read key>/plan-<plan id>.json.
-- A save writes the same 'registry' history line as a registry save, so history needs no change.
-- Run after 0018 with: psql "$DATABASE_URL" -f migrations/0019_plan_records.sql

begin;

create table if not exists plan_records (
  project_id uuid not null references projects (id) on delete cascade,
  plan       text not null check (plan ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  record     jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (project_id, plan)
);

commit;

-- Versimo app: the archive identity this database's moved history belongs to,
-- and the history rows already moved into it, recorded with their deletion.
-- Also the projects deleted or erased, so their archive files can be removed.
-- Run after 0014 with: psql "$DATABASE_URL" -f migrations/0015_archive_binding.sql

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

create table if not exists erased_projects (
  project_id uuid primary key,
  erased_at  timestamptz not null default now()
);

create or replace function record_erased_project() returns trigger language plpgsql as $$
begin
  insert into erased_projects (project_id) values (old.id) on conflict do nothing;
  return old;
end
$$;

-- A trigger, so every way of deleting a project is recorded, older releases included.
drop trigger if exists projects_erased on projects;
create trigger projects_erased after delete on projects
for each row execute function record_erased_project();

commit;

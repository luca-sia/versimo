-- Versimo app: the archive identity this database's moved history belongs to.
-- Run after 0010 with: psql "$DATABASE_URL" -f migrations/0011_archive_binding.sql

begin;

create table if not exists archive_binding (
  id         boolean primary key default true check (id),
  archive_id text not null,
  bound_at   timestamptz not null default now()
);

commit;

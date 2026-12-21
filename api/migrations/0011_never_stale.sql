-- Versimo app: a module can be marked never stale, for kill switches and long-lived modules.
-- Run after 0010 with: psql "$DATABASE_URL" -f migrations/0011_never_stale.sql

begin;

alter table modules add column if not exists never_stale boolean not null default false;
alter table modules add column if not exists never_stale_reason text
  check (never_stale_reason is null or length(never_stale_reason) between 1 and 200);

commit;

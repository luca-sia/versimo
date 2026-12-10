-- Versimo app: who made each change and how, for the history.
-- Run after 0005 with: psql "$DATABASE_URL" -f migrations/0006_history_actor.sql

begin;

alter table history add column if not exists actor_kind text not null default 'deploy'
  check (actor_kind in ('app', 'cli', 'mcp', 'deploy', 'github'));
alter table history add column if not exists actor_client text
  check (actor_client ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$');

update history set actor_kind = 'app' where actor_kind = 'deploy' and by_user is not null;
update history set actor_kind = 'github' where actor_kind = 'deploy' and by_user is null and by_name = 'GitHub';

commit;

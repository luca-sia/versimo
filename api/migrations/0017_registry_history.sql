-- Versimo app: a registry save writes a history line.
-- history.action also allows 'registry', and history.detail keeps the change fields and the pins that changed.
-- A registry line is not a module slot, so the slot timestamp trigger skips it.
-- Run after 0016 with: psql "$DATABASE_URL" -f migrations/0017_registry_history.sql

begin;

alter table history drop constraint if exists history_action_check;
alter table history add constraint history_action_check
  check (action in ('create', 'draft', 'promote', 'rollback', 'rollout', 'patch', 'registry'));

alter table history add column if not exists detail jsonb;

create or replace function record_slot_timestamps() returns trigger language plpgsql as $$
begin
  if new.action = 'registry' then
    return new;
  end if;
  if new.action <> 'rollout' and new.to_version is not null then
    insert into slot_timestamps (project_id, module, kind, version, at)
    values (new.project_id, new.module, 'served', new.to_version, new.at)
    on conflict (project_id, module, kind, version) do update set at = excluded.at;
  end if;
  if new.action = 'promote' and new.from_version is not null then
    insert into slot_timestamps (project_id, module, kind, version, at)
    values (new.project_id, new.module, 'promoted', new.from_version, new.at)
    on conflict (project_id, module, kind, version) do update set at = excluded.at;
  end if;
  insert into slot_timestamps (project_id, module, kind, version, at)
  values (new.project_id, new.module, 'first', '', new.at)
  on conflict (project_id, module, kind, version) do nothing;
  return new;
end
$$;

commit;

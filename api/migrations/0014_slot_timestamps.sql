-- Versimo app: slot and version timestamps kept after history rows move to the archive.
-- A trigger writes them, so a release that does not know this table still dates its rows.
-- Run after 0010 with: psql "$DATABASE_URL" -f migrations/0014_slot_timestamps.sql

begin;

create table if not exists slot_timestamps (
  project_id uuid not null references projects (id) on delete cascade,
  module     text not null,
  kind       text not null check (kind in ('served', 'promoted', 'first')),
  version    text not null default '',
  at         timestamptz not null,
  primary key (project_id, module, kind, version)
);

create or replace function record_slot_timestamps() returns trigger language plpgsql as $$
begin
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

-- Created before the backfill: it holds back new history rows until this commits.
drop trigger if exists history_slot_timestamps on history;
create trigger history_slot_timestamps after insert on history
for each row execute function record_slot_timestamps();

insert into slot_timestamps (project_id, module, kind, version, at)
select distinct on (project_id, module, to_version)
  project_id, module, 'served', to_version, at
from history
where action <> 'rollout' and to_version is not null
order by project_id, module, to_version, id desc
on conflict (project_id, module, kind, version) do update set at = excluded.at;

insert into slot_timestamps (project_id, module, kind, version, at)
select distinct on (project_id, module, from_version)
  project_id, module, 'promoted', from_version, at
from history
where action = 'promote' and from_version is not null
order by project_id, module, from_version, id desc
on conflict (project_id, module, kind, version) do update set at = excluded.at;

insert into slot_timestamps (project_id, module, kind, version, at)
select distinct on (project_id, module)
  project_id, module, 'first', '', at
from history
order by project_id, module, id asc
on conflict (project_id, module, kind, version) do nothing;

commit;

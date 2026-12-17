-- Versimo app: slot and version timestamps kept after history rows move to the archive.
-- Run after 0009 with: psql "$DATABASE_URL" -f migrations/0010_slot_timestamps.sql

begin;

create table if not exists slot_timestamps (
  project_id uuid not null references projects (id) on delete cascade,
  module     text not null,
  kind       text not null check (kind in ('served', 'promoted', 'first')),
  version    text not null default '',
  at         timestamptz not null,
  primary key (project_id, module, kind, version)
);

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

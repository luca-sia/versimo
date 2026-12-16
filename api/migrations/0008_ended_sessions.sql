-- Versimo app: account sessions that ended at the issuer, so their Versimo sessions are refused.
-- Run after 0007 with: psql "$DATABASE_URL" -f migrations/0008_ended_sessions.sql

begin;

create table if not exists ended_sessions (
  jti      text primary key,
  sid      text not null,
  ended_at timestamptz not null default now()
);

create index if not exists ended_sessions_sid on ended_sessions (sid);

commit;

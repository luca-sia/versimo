-- Versimo app: account data tokens already acted on, so a replayed token is refused.
-- Run after 0009 with: psql "$DATABASE_URL" -f migrations/0010_account_data_tokens.sql

begin;

create table if not exists account_data_tokens (
  jti     text primary key,
  used_at timestamptz not null default now()
);

commit;

-- Versimo app: free basic AI credits (V5).
-- Run with: psql "$DATABASE_URL" -f migrations/0013_ai_credits.sql

begin;

-- Credits each person used in a calendar month (UTC).
create table if not exists ai_credits (
  owner_id uuid not null references users (id) on delete cascade,
  month date not null,
  used integer not null check (used >= 0),
  primary key (owner_id, month)
);

-- What everybody's free calls cost in a day, in the provider's units, for the daily cap. Not tied to a
-- person, so erasing one keeps it.
create table if not exists ai_credit_days (
  day date primary key,
  units integer not null check (units >= 0)
);

commit;

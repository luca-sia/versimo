-- Versimo app: the inbox where staff answer support tickets, and which tickets Lucaversia has been told of.
-- Run after 0022 with: psql "$DATABASE_URL" -f migrations/0023_support_inbox.sql

begin;

-- Never shown to the customer. It empties when the staff member is erased, and the answer stays.
alter table support_tickets add column if not exists answered_by uuid references users (id) on delete set null;
alter table support_tickets add column if not exists notified_at timestamptz;
-- Holds back a notice that is being sent or has just failed.
alter table support_tickets add column if not exists notify_after timestamptz;
alter table support_tickets add column if not exists notify_tries integer not null default 0;
-- Set when Lucaversia will never take the notice.
alter table support_tickets add column if not exists notify_refused boolean not null default false;

create index if not exists support_tickets_inbox on support_tickets (due_at) where state = 'open';

commit;

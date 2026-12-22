-- Versimo app: which issue chat reports have been sent on to Lucaversia.
-- Run with: psql "$DATABASE_URL" -f migrations/0018_issue_report_forwarding.sql

begin;

-- forward_after holds back a report that is being sent or has just failed.
alter table issue_reports add column if not exists forwarded_at timestamptz;
alter table issue_reports add column if not exists forward_after timestamptz;
alter table issue_reports add column if not exists forward_tries integer not null default 0;
-- Set when Lucaversia will never take the report.
alter table issue_reports add column if not exists forward_refused boolean not null default false;

create index if not exists issue_reports_unsent on issue_reports (created_at) where forwarded_at is null and not forward_refused;

commit;

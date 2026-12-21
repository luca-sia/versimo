-- Versimo app: a project can post its releases and rollbacks to Slack (V8).
-- Run after 0011 with: psql "$DATABASE_URL" -f migrations/0012_slack_alerts.sql

begin;

-- The Slack incoming webhook URL, sealed like the PostHog key.
alter table projects add column if not exists slack_webhook text;

commit;

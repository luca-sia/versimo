-- Versimo app: AI review on the customer's own Anthropic key (V5).
-- Run after 0004 with: psql "$DATABASE_URL" -f migrations/0005_ai.sql

begin;

alter table projects add column if not exists ai_quality text check (ai_quality in ('fast', 'balanced', 'best'));
-- The person's Anthropic API key, sealed with AES-GCM under a key derived from SESSION_SECRET.
alter table projects add column if not exists ai_key text;

commit;

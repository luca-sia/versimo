-- Versimo app: AI review instructions. Up to 4,000 characters of the team's own text per project, sent first with every AI review.
-- Plain text, not sealed: it is guidance, not a credential. Null means none saved.
-- Run after 0019 with: psql "$DATABASE_URL" -f migrations/0020_ai_instructions.sql

begin;

alter table projects add column if not exists ai_instructions text check (ai_instructions is null or char_length(ai_instructions) <= 4000);

commit;

-- Versimo app: the memory of AI reviews. Short lessons a team taught, private to one project.
-- No code, diffs or comment text is kept here. Lessons are readable only through their project.
-- Run after 0020 with: psql "$DATABASE_URL" -f migrations/0021_review_memory.sql

begin;

create schema if not exists review;

create table if not exists review.lessons (
  id            uuid primary key default gen_random_uuid(),
  project_id    uuid not null references public.projects (id) on delete cascade,
  -- Where it applies. Only 'repo' is written today. Versimo's own defaults belong to no project, so they never live here.
  layer         text not null default 'repo' check (layer in ('repo', 'team')),
  -- The language or tool it is about, when it is only about one.
  stack         text check (stack is null or char_length(stack) between 1 and 40),
  kind          text not null check (kind in ('false-alarm', 'convention', 'fact')),
  body          text not null check (char_length(body) between 1 and 300),
  -- The folder or file it is about. Null means the whole repository.
  path          text check (path is null or char_length(path) between 1 and 200),
  status        text not null check (status in ('held', 'live', 'replaced', 'refused')),
  -- The lesson this one takes the place of once it is live.
  replaces      uuid references review.lessons (id) on delete set null,
  -- The review comment that taught it. Null when the owner typed it in.
  source_id     bigint,
  source_url    text,
  taught_by     text,
  -- Whether the repository was private at that moment. Null when the owner typed it in.
  taught_private boolean,
  approved_by   text,
  created_at    timestamptz not null default now(),
  -- When it was replaced or refused. The row is deleted 90 days later.
  ended_at      timestamptz,
  check ((status in ('replaced', 'refused')) = (ended_at is not null)),
  -- GitHub sends an event again when it got no answer, so one comment teaches once.
  unique (project_id, source_id)
);

create index if not exists lessons_project on review.lessons (project_id, status);
create index if not exists lessons_ended on review.lessons (ended_at) where ended_at is not null;

create table if not exists review.settings (
  project_id uuid primary key references public.projects (id) on delete cascade,
  -- Whose replies teach: everyone who can push, admins only, or the people named.
  teach      text not null default 'push' check (teach in ('push', 'admin', 'named')),
  teachers   text[] not null default '{}',
  -- Kinds the owner answered A to: they go live without asking.
  auto_kinds text[] not null default '{}' check (auto_kinds <@ array['false-alarm', 'convention', 'fact'])
);

commit;

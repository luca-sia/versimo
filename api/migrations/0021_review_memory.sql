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
  -- GitHub's id of the repository it is about, and whether that was private then. A name can be used again and a
  -- project can be linked to another repository, but the id stays. Null when no repository was linked.
  repo_id       bigint,
  repo_private  boolean,
  approved_by   text,
  created_at    timestamptz not null default now(),
  -- When it was replaced or refused. The row is deleted 90 days later.
  ended_at      timestamptz,
  check ((status in ('replaced', 'refused')) = (ended_at is not null)),
  -- GitHub sends an event again when it got no answer, so one comment teaches once.
  check ((repo_id is null) = (repo_private is null)),
  unique (project_id, source_id)
);

create index if not exists lessons_project on review.lessons (project_id, status);
create index if not exists lessons_ended on review.lessons (ended_at) where ended_at is not null;

-- The replies already sent to a model, so one that GitHub delivers again is not paid for twice. Only GitHub's id of
-- the reply is kept, for 90 days.
create table if not exists review.answers (
  project_id uuid not null references public.projects (id) on delete cascade,
  source_id  bigint not null,
  read_at    timestamptz not null default now(),
  primary key (project_id, source_id)
);

create index if not exists answers_read on review.answers (read_at);

create table if not exists review.settings (
  project_id uuid primary key references public.projects (id) on delete cascade,
  -- Whose replies teach: everyone who can push, admins only, the people named, or nobody until the owner chooses,
  -- because each reply is sent to the AI provider on the owner's key or credits.
  teach      text not null default 'off' check (teach in ('push', 'admin', 'named', 'off')),
  teachers   jsonb not null default '[]' check (jsonb_typeof(teachers) = 'array'),
  -- Kinds the owner answered A to: they go live without asking.
  auto_kinds jsonb not null default '[]' check (auto_kinds <@ '["false-alarm", "convention", "fact"]')
);

-- The database itself keeps projects apart: a transaction sees one project's rows, the one it named in
-- review.project, and none when it named none. Forced, so it also binds the role that owns the tables.
alter table review.lessons enable row level security;
alter table review.lessons force row level security;
alter table review.answers enable row level security;
alter table review.answers force row level security;
alter table review.settings enable row level security;
alter table review.settings force row level security;

drop policy if exists own_project on review.lessons;
create policy own_project on review.lessons
  using (project_id = nullif(current_setting('review.project', true), '')::uuid);
drop policy if exists own_project on review.answers;
create policy own_project on review.answers
  using (project_id = nullif(current_setting('review.project', true), '')::uuid);
drop policy if exists own_project on review.settings;
create policy own_project on review.settings
  using (project_id = nullif(current_setting('review.project', true), '')::uuid);

-- The clean-up reaches every project, but only rows that are past their 90 days.
drop policy if exists clean_up on review.lessons;
create policy clean_up on review.lessons for delete
  using (current_setting('review.clean_up', true) = 'on' and ended_at <= now() - interval '90 days');
drop policy if exists clean_up_read on review.lessons;
create policy clean_up_read on review.lessons for select
  using (current_setting('review.clean_up', true) = 'on' and ended_at <= now() - interval '90 days');
drop policy if exists clean_up on review.answers;
create policy clean_up on review.answers for delete
  using (current_setting('review.clean_up', true) = 'on' and read_at <= now() - interval '90 days');
drop policy if exists clean_up_read on review.answers;
create policy clean_up_read on review.answers for select
  using (current_setting('review.clean_up', true) = 'on' and read_at <= now() - interval '90 days');

commit;

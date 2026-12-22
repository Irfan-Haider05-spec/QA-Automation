-- Test cases (packages/shared/src/test-case.ts): tests a team writes as data on the platform and
-- approves before they run. draft: never runs; advisory: runs, doesn't fail the gate; blocking:
-- fails the gate; retired: kept, never runs. Changing what a case does makes a new revision, a draft.
create table test_cases (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  number integer not null check (number > 0),
  revision integer not null default 1 check (revision > 0),
  state text not null default 'draft' check (state in ('draft', 'advisory', 'blocking', 'retired')),
  kind text not null check (kind in ('api', 'browser', 'database', 'manual')),
  title text not null check (length(title) between 1 and 150),
  spec jsonb not null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_by uuid references users(id) on delete set null,
  updated_at timestamptz not null default now(),
  -- Who last moved it between states, when and why
  reviewed_by uuid references users(id) on delete set null,
  reviewed_at timestamptz,
  review_note text check (review_note is null or length(review_note) between 1 and 1000),
  unique (project_id, number),
  -- A person's steps can't fail a gate
  check (kind <> 'manual' or state <> 'blocking')
);
-- Results and acceptance criteria name a case by its title
create unique index test_cases_title on test_cases (project_id, lower(title)) where state <> 'retired';

alter table test_cases enable row level security;
create policy org_isolation on test_cases using (org_id = app_org()) with check (org_id = app_org());
grant select, insert, update, delete on test_cases to qa_app;

-- A result says which case and revision it is of, and why a case was skipped or failed
alter table run_cases
  add column case_id uuid references test_cases(id) on delete set null,
  add column case_revision integer,
  add column reason text check (reason is null or length(reason) <= 500);
create index run_cases_case on run_cases (case_id, created_at desc) where case_id is not null;

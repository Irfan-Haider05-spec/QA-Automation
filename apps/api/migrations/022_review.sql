-- The team's review of findings (packages/shared/src/review.ts):
-- * issues.verdict: a person's judgement of an issue (a real problem, a false positive, or not
--   applicable). The verdicts measure how accurate each check is.
-- * check_settings: per project, checks made blocking or advisory on the dashboard. Without a
--   row a check follows its tier (beta checks are advisory). A repository's qa.config.ts can
--   still choose otherwise.
alter table issues
  add column verdict text check (verdict in ('confirmed', 'false_positive', 'not_applicable')),
  add column verdict_reason text check (verdict_reason is null or length(verdict_reason) between 1 and 1000),
  add column verdict_by uuid references users(id) on delete set null,
  add column verdict_at timestamptz;
alter table issues add constraint issues_verdict_dated check ((verdict is null) = (verdict_at is null));
-- A false positive or a "not applicable" always says why
alter table issues add constraint issues_verdict_reason check (verdict is null or verdict = 'confirmed' or verdict_reason is not null);
create index issues_project_review on issues (project_id, plugin, verdict);

create table check_settings (
  org_id uuid not null references orgs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  plugin text not null check (length(plugin) between 1 and 100),
  gate text not null check (gate in ('blocking', 'advisory')),
  updated_by uuid references users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (project_id, plugin)
);

alter table check_settings enable row level security;
create policy org_isolation on check_settings using (org_id = app_org()) with check (org_id = app_org());
grant select, insert, update, delete on check_settings to qa_app;

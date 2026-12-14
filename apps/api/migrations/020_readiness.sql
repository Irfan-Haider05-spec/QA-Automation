-- Production readiness: which items a run exercised and which items a finding is about
-- (packages/shared/src/readiness.ts has the items), and the team's own confirmations for
-- items no outside tool can test.
alter table plugin_results add column readiness jsonb;
alter table findings add column readiness text[];
create index findings_readiness on findings using gin (readiness) where readiness is not null;

-- One mark per project and item. "done" is only for items VeriQ cannot test itself (the API
-- refuses it for VeriQ-checked items); "not_applicable" for any item, with a reason.
create table readiness_marks (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  item text not null check (item ~ '^[a-z0-9-]{1,50}$'),
  state text not null check (state in ('done', 'not_applicable')),
  note text not null check (length(note) between 1 and 1000),
  evidence_url text check (evidence_url is null or (length(evidence_url) <= 500 and evidence_url ~ '^https://')),
  marked_by uuid references users(id) on delete set null,
  marked_at timestamptz not null default now(),
  -- A confirmation is re-asked after this; not applicable never expires
  expires_at timestamptz,
  check ((state = 'done') = (expires_at is not null))
);
create unique index readiness_marks_item on readiness_marks (project_id, item);

alter table readiness_marks enable row level security;
create policy org_isolation on readiness_marks using (org_id = app_org()) with check (org_id = app_org());
grant select, insert, update, delete on readiness_marks to qa_app;

-- App Map: names and types in the answers of GET routes (never values)
alter table plugin_results add column answers jsonb;

-- A test case that the Test Designer wrote. It stays so when a person changes it.
alter table test_cases add column by_ai boolean not null default false;

-- The Test Designer's work: one job per request, done part by part (an API module's routes, or a
-- page) with one AI call each. A server takes one part at a time, so jobs of several projects
-- take turns, and a restart loses at most the part it was on.
create table design_jobs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- queued: a part is waiting; running: a server is on it; stopped: can go on where it was
  status text not null default 'queued' check (status in ('queued', 'running', 'stopped', 'cancelled', 'done')),
  -- What the team wrote must work
  notes text check (notes is null or length(notes) between 1 and 2000),
  parts jsonb not null,
  done integer not null default 0 check (done >= 0),
  added integer not null default 0,
  -- Cases the AI wrote and VeriQ refused, and parts without a usable answer: [{ title | part, why }]
  left_out jsonb not null default '[]',
  error text check (error is null or length(error) <= 500),
  -- The server working on it: a stale one is replaced, and can't write any more
  claim uuid,
  heartbeat_at timestamptz
);
create unique index design_jobs_active on design_jobs (project_id) where status in ('queued', 'running');
create index design_jobs_project on design_jobs (project_id, created_at desc);
create index design_jobs_queue on design_jobs (updated_at) where status in ('queued', 'running');
alter table design_jobs enable row level security;
create policy org_isolation on design_jobs using (org_id = app_org()) with check (org_id = app_org());
grant select, insert, update, delete on design_jobs to qa_app;

create function qa_claim_design_job() returns table (id uuid, org_id uuid, claim uuid)
  language sql security definer set search_path = public as $$
  update design_jobs d set status = 'running', claim = gen_random_uuid(), heartbeat_at = now()
  where d.id = (
    select j.id from design_jobs j where j.status = 'queued' or (j.status = 'running' and j.heartbeat_at < now() - interval '2 minutes')
    order by j.updated_at limit 1 for update skip locked
  )
  returning d.id, d.org_id, d.claim
$$;
revoke all on function qa_claim_design_job() from public;
grant execute on function qa_claim_design_job() to qa_app;

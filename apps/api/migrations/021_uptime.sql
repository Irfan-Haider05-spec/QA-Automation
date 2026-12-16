-- Uptime monitoring: VeriQ's server checks each monitored environment every minute (or as set),
-- keeps every check for 90 days, and opens an incident after two failed checks in a row.
-- Only a verified environment is monitored: its URLs share the host its owner proved.

create table uptime_monitors (
  environment_id   uuid primary key references environments(id) on delete cascade,
  org_id           uuid not null references orgs(id) on delete cascade,
  project_id       uuid not null references projects(id) on delete cascade,
  enabled          boolean not null default true,
  -- Appended to the environment's API URL (or its first dashboard's): a health route ideally
  -- (Postgres regexes allow at most 255 repetitions: the length is checked on its own)
  path             text not null default '/' check (length(path) <= 301 and path ~ '^/[A-Za-z0-9._~!$&''()*+,;=:@%/?-]*$'),
  interval_seconds int not null default 60 check (interval_seconds between 60 and 3600),
  slow_ms          int not null default 2000 check (slow_ms between 100 and 30000),
  target_percent   numeric(6,3) not null default 99.9 check (target_percent between 50 and 100),
  next_check_at    timestamptz not null default now(),
  last_checked_at  timestamptz,
  last_outcome     text check (last_outcome in ('up', 'slow', 'down', 'error')),
  last_reason      text check (last_reason is null or length(last_reason) <= 300),
  -- Failed checks in a row: an incident opens at 2
  failures         int not null default 0,
  created_by       uuid references users(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index uptime_monitors_due on uptime_monitors (next_check_at) where enabled;
create index uptime_monitors_project on uptime_monitors (project_id);

-- One row per check. up: answered 2xx/3xx in time; slow: answered, over slow_ms; down: 5xx,
-- timeout or no connection; error: answered 4xx (usually a wrong path), counted as neither.
create table uptime_samples (
  id               bigint generated always as identity primary key,
  org_id           uuid not null references orgs(id) on delete cascade,
  environment_id   uuid not null references environments(id) on delete cascade,
  at               timestamptz not null default now(),
  outcome          text not null check (outcome in ('up', 'slow', 'down', 'error')),
  status           int,
  ms               int,
  reason           text check (reason is null or length(reason) <= 300)
);
create index uptime_samples_env_at on uptime_samples (environment_id, at desc);

create table uptime_incidents (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references orgs(id) on delete cascade,
  environment_id   uuid not null references environments(id) on delete cascade,
  started_at       timestamptz not null,
  ended_at         timestamptz,
  cause            text not null check (length(cause) between 1 and 300)
);
create index uptime_incidents_env on uptime_incidents (environment_id, started_at desc);
create unique index uptime_incidents_open on uptime_incidents (environment_id) where ended_at is null;

alter table uptime_monitors enable row level security;
alter table uptime_samples enable row level security;
alter table uptime_incidents enable row level security;
create policy org_isolation on uptime_monitors using (org_id = app_org()) with check (org_id = app_org());
create policy org_isolation on uptime_samples using (org_id = app_org()) with check (org_id = app_org());
create policy org_isolation on uptime_incidents using (org_id = app_org()) with check (org_id = app_org());
grant select, insert, update, delete on uptime_monitors, uptime_incidents to qa_app;
grant select, insert, delete on uptime_samples to qa_app;

-- The monitor: take due checks across orgs and move each one's next check forward, so several
-- API instances never check one environment twice
create function qa_claim_uptime(p_limit int) returns table (environment_id uuid, org_id uuid)
  language sql security definer set search_path = public as $$
    update uptime_monitors m set next_check_at = now() + make_interval(secs => m.interval_seconds)
    where m.environment_id in (
      select q.environment_id from uptime_monitors q where q.enabled and q.next_check_at <= now()
      order by q.next_check_at limit p_limit
      for update skip locked
    )
    returning m.environment_id, m.org_id
  $$;

-- Checks older than the retention, in batches
create function qa_prune_uptime(p_days int, p_limit int) returns int
  language sql security definer set search_path = public as $$
    with gone as (
      delete from uptime_samples where id in (select id from uptime_samples where at < now() - make_interval(days => p_days) limit p_limit) returning 1
    )
    select count(*)::int from gone
  $$;

revoke all on function qa_claim_uptime(int), qa_prune_uptime(int, int) from public;
grant execute on function qa_claim_uptime(int), qa_prune_uptime(int, int) to qa_app;

-- Notifications for incidents
alter table notification_channels drop constraint notification_channels_events_valid;
alter table notification_channels add constraint notification_channels_events_valid check (
  cardinality(events) > 0 and events <@ array['run.failed', 'run.recovered', 'run.env_error', 'issue.regression', 'job.error', 'uptime.down', 'uptime.up']::text[]
);

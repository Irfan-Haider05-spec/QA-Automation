-- What an organization decided about AI. No row: AI is off.
create table ai_settings (
  org_id uuid primary key references orgs(id) on delete cascade,
  enabled boolean not null default false,
  monthly_budget_usd integer not null check (monthly_budget_usd between 0 and 5000),
  model text not null check (length(model) between 1 and 100),
  -- The organization's own API key, encrypted in the vault; the hint is its last 4 characters
  key_blob text,
  key_hint text,
  key_set_at timestamptz,
  enabled_by uuid references users(id) on delete set null,
  enabled_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table ai_settings enable row level security;
create policy org_isolation on ai_settings using (org_id = app_org()) with check (org_id = app_org());

-- Every call to an AI provider: why, what was sent (after redaction), what came back, what it cost.
create table ai_calls (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs(id) on delete cascade,
  project_id uuid references projects(id) on delete set null,
  user_id uuid references users(id) on delete set null,
  purpose text not null check (length(purpose) between 1 and 60),
  model text not null,
  key_source text not null check (key_source in ('org', 'platform')),
  status text not null default 'pending' check (status in ('pending', 'done', 'failed', 'unknown')),
  error text check (error is null or length(error) <= 500),
  -- Millionths of a dollar. While pending or unknown: the most the call can cost.
  cost_micros bigint not null check (cost_micros >= 0),
  input_tokens integer,
  output_tokens integer,
  redactions jsonb not null default '{}',
  sent jsonb,
  answer text,
  request_id text,
  duration_ms integer,
  created_at timestamptz not null default now()
);
create index ai_calls_month on ai_calls (org_id, created_at desc);
create index ai_calls_platform on ai_calls (created_at) where key_source = 'platform';
create index ai_calls_text on ai_calls (created_at) where sent is not null or answer is not null;
alter table ai_calls enable row level security;
create policy org_isolation on ai_calls using (org_id = app_org()) with check (org_id = app_org());
-- The app writes a call's outcome, but can't change what the log says was sent, nor delete a call
revoke update, delete on ai_calls from qa_app;
grant update (status, error, cost_micros, input_tokens, output_tokens, answer, request_id, duration_ms) on ai_calls to qa_app;

-- This month's spending on the server's own key, by all organizations together
create function qa_ai_platform_spend() returns bigint
  language sql stable security definer set search_path = public as $$
  select coalesce(sum(cost_micros), 0)::bigint from ai_calls
  where key_source = 'platform' and created_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'
$$;
-- Deletes the texts of old calls, in batches; the calls and their cost stay
create function qa_purge_ai_texts(p_days int, p_limit int) returns integer
  language sql security definer set search_path = public as $$
  with old as (
    select id from ai_calls where (sent is not null or answer is not null) and created_at < now() - make_interval(days => p_days)
    order by created_at limit p_limit for update skip locked
  ), done as (update ai_calls c set sent = null, answer = null from old where c.id = old.id returning 1)
  select count(*)::int from done
$$;
revoke all on function qa_ai_platform_spend() from public;
revoke all on function qa_purge_ai_texts(int, int) from public;
grant execute on function qa_ai_platform_spend() to qa_app;
grant execute on function qa_purge_ai_texts(int, int) to qa_app;

-- VeriQ brings its own AI: organizations no longer choose a model, a budget or a key.
-- Turning AI on now also records who receives the texts ("own" or a host name). When the server
-- moves to another provider, the organization has to agree again.
alter table ai_settings
  drop column monthly_budget_usd, drop column model,
  drop column key_blob, drop column key_hint, drop column key_set_at,
  add column receiver text check (length(receiver) between 1 and 255);
-- Everyone who agreed, agreed to another provider
update ai_settings set enabled = false, enabled_by = null, enabled_at = null;

drop function qa_ai_platform_spend();
drop index ai_calls_platform;
alter table ai_calls drop column key_source;
create index ai_calls_spend on ai_calls (created_at) where cost_micros > 0;

-- This month's spending by all organizations together, in millionths of a dollar
create function qa_ai_spend() returns bigint
  language sql stable security definer set search_path = public as $$
  select coalesce(sum(cost_micros), 0)::bigint from ai_calls
  where cost_micros > 0 and created_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'
$$;
revoke all on function qa_ai_spend() from public;
grant execute on function qa_ai_spend() to qa_app;

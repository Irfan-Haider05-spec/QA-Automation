-- Setup problems are not code issues. A test account that couldn't log in or a request that
-- got no answer (findings of category "env") now makes a run "couldn't test the environment"
-- (env_error) and opens no issue. This brings earlier runs in line.

-- 1. A run that failed only because of setup problems couldn't test the environment.
--    Severity ranks: critical 1 … info 5; a finding blocks at or above the run's gate level.
update runs r set
  status = 'env_error',
  blocking = 0,
  env_error = (
    select left(string_agg(distinct f.title, '; '), 1000) from findings f
    where f.run_id = r.id and f.category = 'env' and not f.known
      and array_position(array['critical','high','medium','low','info'], f.severity) <= array_position(array['critical','high','medium','low','info'], r.gate_fail_on)
  )
where r.status = 'failed'
  and exists (
    select 1 from findings f where f.run_id = r.id and f.category = 'env' and not f.known
      and array_position(array['critical','high','medium','low','info'], f.severity) <= array_position(array['critical','high','medium','low','info'], r.gate_fail_on))
  and not exists (
    select 1 from findings f where f.run_id = r.id and f.category <> 'env' and not f.known
      and coalesce((f.evidence -> 'veriq' ->> 'flaky')::boolean, false) = false
      and array_position(array['critical','high','medium','low','info'], f.severity) <= array_position(array['critical','high','medium','low','info'], r.gate_fail_on))
  and not exists (select 1 from plugin_results p where p.run_id = r.id and p.status = 'errored');

-- 2. Issues opened for setup problems go, unless a person has worked on one (a comment, an
--    assignee, an accepted/ignored decision or a sync to an issue tracker): those stay as they are.
--    Their findings stay on the runs (issue_id becomes null).
--    The runs that first saw them count that many fewer new issues.
with gone as (
  delete from issues i
  where i.category = 'env' and i.status in ('open', 'fixed') and i.assignee_id is null
    and not exists (select 1 from issue_comments c where c.issue_id = i.id)
    and not exists (select 1 from issue_sync_jobs s where s.issue_id = i.id)
  returning i.first_seen_run_id
)
update runs r set new_issues = greatest(0, r.new_issues - (select count(*) from gone g where g.first_seen_run_id = r.id))
where r.id in (select first_seen_run_id from gone);

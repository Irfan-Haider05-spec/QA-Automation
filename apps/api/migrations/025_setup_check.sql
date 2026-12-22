-- Check setup (Environments tab): the server's own checks of an environment are kept with it, and
-- its login check is a hosted job of the 'setup-check' suite whose result is kept on the job.
-- Such a job stores no run: it isn't a test of the code.
alter table run_jobs drop constraint run_jobs_suite_check;
alter table run_jobs add constraint run_jobs_suite_check check (suite in ('staging', 'nightly', 'setup-check'));
alter table run_jobs add column check_result jsonb;

alter table environments
  add column setup_check jsonb,
  add column setup_checked_at timestamptz;

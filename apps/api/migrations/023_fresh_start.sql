-- A fresh start: a project counts its runs from a moment on. Runs before it stay stored and can
-- be shown, but the run list, the status ribbon, trends, readiness and reports count from then.
-- Open issues found before it are archived; a later run that finds one opens it again.
alter table projects
  add column counted_from timestamptz,
  add column counted_from_note text check (counted_from_note is null or length(counted_from_note) between 1 and 500),
  add column counted_from_by uuid references users(id) on delete set null;

alter table issues drop constraint issues_status_check;
alter table issues add constraint issues_status_check check (status in ('open', 'known', 'ignored', 'fixed', 'archived'));

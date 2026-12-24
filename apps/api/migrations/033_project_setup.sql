-- The setup wizard: the repository, branch and apps picked for a project (ProjectSetup in packages/shared/src/setup.ts)
alter table projects add column setup jsonb;

-- The rules the Test Designer worked from, with where each comes from: [{ part, rule, from, code? }]
alter table design_jobs add column rules jsonb not null default '[]';

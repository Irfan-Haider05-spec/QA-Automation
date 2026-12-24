-- Closing an issue looks up every run that found it (see ingest.ts)
create index findings_issue on findings (issue_id) where issue_id is not null;

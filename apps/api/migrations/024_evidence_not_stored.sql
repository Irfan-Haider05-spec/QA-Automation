-- A server without evidence storage (no ARTIFACT_BUCKET) keeps no screenshots. That is a setting,
-- not a failed upload: hosted runs on such a server are marked 'not_stored' instead of 'failed'.
alter table runs drop constraint runs_evidence_status_check;
alter table runs add constraint runs_evidence_status_check check (evidence_status in ('pending', 'complete', 'failed', 'not_stored'));

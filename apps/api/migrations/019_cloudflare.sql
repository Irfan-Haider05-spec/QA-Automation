-- A project's Cloudflare API token, so its CI runs can let their own runner through Cloudflare's
-- bot protection for the run. Encrypted in the vault like test-account passwords; only the
-- project's CI key reads it, and the dashboard shows only where it works.
alter table projects
  add column cloudflare_token_blob text,
  add column cloudflare_zones text[],
  add column cloudflare_set_at timestamptz;

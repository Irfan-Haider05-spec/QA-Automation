-- GitHub App connections: a developer installs the VeriQ GitHub App on their account and
-- links that installation to an organization; a project can then be connected to one of
-- its repositories (VeriQ opens a setup pull request and sets the CI secret).

-- Installations an organization may use. Ownership is proven at link time: the linking
-- user's own GitHub token must list the installation.
create table github_installations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs(id) on delete cascade,
  installation_id bigint not null check (installation_id > 0),
  account_login text not null check (length(account_login) between 1 and 100),
  account_type text not null check (account_type in ('User', 'Organization')),
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (org_id, installation_id)
);

alter table github_installations enable row level security;
create policy org_isolation on github_installations using (org_id = app_org()) with check (org_id = app_org());
grant select, insert, update, delete on github_installations to qa_app;

-- One-time link transactions (state hash only; the plaintext state goes to GitHub and back).
-- The callback runs before an organization is known, so rows belong to the user who started
-- them: created in their organization, readable and consumable only by that same user.
create table github_transactions (
  state_hash text primary key,
  org_id uuid not null references orgs(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  expires_at timestamptz not null default now() + interval '10 minutes'
);
alter table github_transactions enable row level security;
create policy own_transactions on github_transactions using (user_id = app_user()) with check (user_id = app_user() and org_id = app_org());
grant select, insert, delete on github_transactions to qa_app;

-- The repository a project is connected to, and the setup pull request VeriQ opened.
alter table projects
  add column github_repo text check (github_repo is null or github_repo ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
  add column github_installation_id bigint,
  add column github_pr_url text check (github_pr_url is null or length(github_pr_url) <= 500),
  add column github_connected_at timestamptz,
  -- The API key VeriQ created for the repository's CI secret (revoked on reconnect/disconnect)
  add column github_api_key_id uuid references api_keys(id) on delete set null;

-- GitHub webhooks carry no organization: when an installation is deleted on GitHub, this
-- narrow SECURITY DEFINER function (bypasses RLS, like qa_resolve_api_key) removes it from
-- every organization and clears project links that used it. Returns how many links it removed.
create or replace function qa_github_installation_removed(p_installation_id bigint)
  returns integer
  language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  update projects set github_installation_id = null where github_installation_id = p_installation_id;
  delete from github_installations where installation_id = p_installation_id;
  get diagnostics n = row_count;
  return n;
end
$$;
revoke all on function qa_github_installation_removed(bigint) from public;
grant execute on function qa_github_installation_removed(bigint) to qa_app;

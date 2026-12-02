/**
 * "Connect GitHub repo": install the VeriQ GitHub App once, pick a repository, and VeriQ sets
 * the CI secret and variable and opens a pull request with the two files shown on this tab.
 * Hidden when the server has no GitHub App configured (the copy-paste setup still works).
 */
import { useEffect, useState } from "react";
import { api } from "../../api/client";
import { keys, useAction, useGitHub, useGitHubConnection, useGitHubRepos } from "../../api/queries";
import type { Environment, GitHubConnectResult, Project } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { Button, Confirm, ErrorAlert, Field, When, useToast } from "../../components/ui";

const PLACEHOLDER_ACTION = /^your-org\//;

export function ConnectGitHub({ project, env, branch, actionRef }: { project: Project; env: Environment | null; branch: string; actionRef: string }) {
  const { orgId, role } = useCurrentOrg();
  const toast = useToast();
  const manage = role === "owner" || role === "admin";
  const status = useGitHub(orgId);
  const connection = useGitHubConnection(orgId, project.id, !!status.data?.enabled);
  const installations = status.data?.installations ?? [];
  const [installationId, setInstallationId] = useState<number | null>(null);
  const [repo, setRepo] = useState("");
  const [again, setAgain] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [result, setResult] = useState<GitHubConnectResult | null>(null);
  const chosen = installationId ?? installations[0]?.installationId ?? null;
  const repos = useGitHubRepos(orgId, manage ? chosen : null);
  useEffect(() => { setRepo(""); }, [chosen]);

  const start = useAction((mode: "install" | "link") =>
    api<{ installUrl: string; authorizeUrl: string }>("POST", `/orgs/${orgId}/github/start`, { projectId: project.id }).then((r) => { location.assign(mode === "install" ? r.installUrl : r.authorizeUrl); }));
  const connect = useAction(
    () => api<GitHubConnectResult>("POST", `/orgs/${orgId}/projects/${project.id}/github/connect`, { installationId: chosen, repo, environmentId: env?.id ?? null, stagingBranch: branch.trim() || "staging", actionRef: actionRef.trim() }),
    [keys.githubConnection(orgId, project.id), keys.apiKeys(orgId, project.id), keys.project(orgId, project.id)],
  );
  const disconnect = useAction(() => api("DELETE", `/orgs/${orgId}/projects/${project.id}/github`), [keys.githubConnection(orgId, project.id), keys.apiKeys(orgId, project.id)]);

  if (status.isLoading || !status.data?.enabled) return null;
  const current = connection.data;
  const placeholder = PLACEHOLDER_ACTION.test(actionRef.trim());

  return (
    <section className="panel" aria-labelledby="gh-h" data-testid="connect-github">
      <div className="panel-head"><h2 id="gh-h">Connect GitHub repo</h2></div>
      <div className="panel-body" style={{ display: "grid", gap: 14 }}>
        {result ? (
          <div className="alert ok" role="status">
            {result.pullRequestUrl ? (
              <>Secret{env?.apiBaseUrl ? " and variable" : ""} set on <b>{result.repo}</b>. <a href={result.pullRequestUrl} target="_blank" rel="noreferrer">Review and merge the setup pull request</a> to turn the checks on.</>
            ) : (
              <><b>{result.repo}</b> already has {result.skipped.join(" and ")}, so no pull request was needed. The secret{env?.apiBaseUrl ? " and variable were" : " was"} updated.</>
            )}
          </div>
        ) : null}

        {current && !again ? (
          <>
            <p>
              Connected to <b className="mono">{current.repo}</b> <span className="muted small">(<When at={current.connectedAt} />)</span>.{" "}
              {current.pullRequestUrl ? <a href={current.pullRequestUrl} target="_blank" rel="noreferrer">Setup pull request</a> : "The repository already had VeriQ's files."}
              {current.installationId === null && <span className="muted"> The VeriQ app was removed from this account on GitHub: connect again to keep the secret up to date.</span>}
            </p>
            {manage && (
              <div className="btn-row">
                <Button size="sm" onClick={() => { setAgain(true); setResult(null); }}>Connect again</Button>
                <Button size="sm" variant="danger" onClick={() => setDisconnecting(true)}>Disconnect</Button>
              </div>
            )}
          </>
        ) : !manage ? (
          <p className="muted">An owner or admin can connect this project to a GitHub repository in one step.</p>
        ) : (
          <>
            <p className="muted">
              VeriQ creates the API key, saves it as the repository secret <code>QA_PLATFORM_API_KEY</code>
              {env?.apiBaseUrl && <>, sets <code>QA_STAGING_URL</code></>} and opens a pull request with the two files below. You review and merge; there is nothing to copy.
            </p>
            {!installations.length ? (
              <div className="btn-row">
                <Button variant="primary" busy={start.isPending && start.variables === "install"} onClick={() => start.mutate("install")}>Install VeriQ on GitHub</Button>
                <Button busy={start.isPending && start.variables === "link"} onClick={() => start.mutate("link")}>Link an existing installation</Button>
              </div>
            ) : (
              <form className="form" onSubmit={async (e) => { e.preventDefault(); const r = await connect.mutateAsync(undefined).catch(() => null); if (r) { setResult(r); setAgain(false); toast(r.pullRequestUrl ? "Setup pull request opened" : "Repository updated"); } }}>
                <div className="form-grid">
                  <Field label="GitHub account">
                    {(id) => (
                      <select id={id} className="input" value={chosen ?? ""} onChange={(e) => setInstallationId(Number(e.target.value))}>
                        {installations.map((i) => <option key={i.installationId} value={i.installationId}>{i.account}{i.accountType === "Organization" ? " (organization)" : ""}</option>)}
                      </select>
                    )}
                  </Field>
                  <Field label="Repository" hint={repos.data && !repos.data.length ? "No repositories are shared with VeriQ on this account. Add them in the app's settings on GitHub." : undefined}>
                    {(id) => (
                      <select id={id} className="input" value={repo} onChange={(e) => setRepo(e.target.value)} required disabled={repos.isLoading}>
                        <option value="">{repos.isLoading ? "Loading repositories…" : "Choose a repository"}</option>
                        {(repos.data ?? []).map((r) => <option key={r.fullName} value={r.fullName} disabled={r.archived}>{r.fullName}{r.archived ? " (archived)" : r.private ? "" : " (public)"}</option>)}
                      </select>
                    )}
                  </Field>
                </div>
                <ErrorAlert error={repos.error} />
                {placeholder && <p className="muted small">Set <b>GitHub Action</b> above to where your organization hosts the VeriQ action first.</p>}
                <ErrorAlert error={connect.error} />
                <div className="btn-row">
                  <Button variant="primary" type="submit" busy={connect.isPending} disabled={!repo || placeholder}>Open setup pull request</Button>
                  <Button type="button" onClick={() => start.mutate("install")} busy={start.isPending}>Add a GitHub account</Button>
                  {again && <Button type="button" onClick={() => setAgain(false)}>Cancel</Button>}
                </div>
              </form>
            )}
            <ErrorAlert error={start.error} />
          </>
        )}
        <ErrorAlert error={connection.error} />
      </div>
      {disconnecting && current && (
        <Confirm
          title={`Disconnect ${current.repo}?`}
          body="The repository's API key is revoked, so its QA checks stop reporting here. The workflow and config files stay in the repository."
          action="Disconnect"
          onConfirm={async () => { await disconnect.mutateAsync(undefined); setResult(null); toast("GitHub repository disconnected"); }}
          onClose={() => setDisconnecting(false)}
        />
      )}
    </section>
  );
}

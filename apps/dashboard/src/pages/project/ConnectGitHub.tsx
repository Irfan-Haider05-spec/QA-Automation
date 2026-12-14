/**
 * "Connect GitHub repo": install the VeriQ GitHub App once, pick a repository, and VeriQ sets
 * the CI secret and variable and opens a pull request with the two files shown on this tab.
 * Owners and admins also manage the linked GitHub accounts here: add one, link an existing
 * installation, open it on GitHub, or remove it from VeriQ.
 * Hidden when the server has no GitHub App configured (the copy-paste setup still works).
 */
import { useEffect, useState } from "react";
import { api } from "../../api/client";
import { keys, useAction, useGitHub, useGitHubConnection, useGitHubRepos } from "../../api/queries";
import type { Environment, GitHubConnectResult, GitHubInstallation, Project } from "../../api/types";
import type { AppInGitHub } from "../../lib/ci";
import { useCurrentOrg } from "../../lib/org";
import { Button, Confirm, ErrorAlert, Field, When, useToast } from "../../components/ui";

/** environments, deployChecks: frontend projects only (one environment per dashboard host; deployChecks null while invalid) */
/** runnerLabels: the staging/nightly jobs' own runner ("" = GitHub's runners, null while invalid) */
/** app: the app isn't hosted and runs in GitHub (undefined = hosted; null while its settings are invalid) */
export function ConnectGitHub({ project, env, environments, branch, deployChecks, runnerLabels = "", app }: { project: Project; env: Environment | null; environments?: Environment[]; branch: string; deployChecks?: string | null; runnerLabels?: string | null; app?: AppInGitHub | null }) {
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
  const [removing, setRemoving] = useState<GitHubInstallation | null>(null);
  const [result, setResult] = useState<GitHubConnectResult | null>(null);
  // Update VeriQ's files when the repository already has older ones (in the pull request, reviewed before merging)
  const [replaceExisting, setReplaceExisting] = useState(true);
  // The picked account, if it is still linked; otherwise the first one
  const chosen = installations.some((i) => i.installationId === installationId) ? installationId : installations[0]?.installationId ?? null;
  const repos = useGitHubRepos(orgId, manage ? chosen : null);
  useEffect(() => { setRepo(""); }, [chosen]);

  const start = useAction((mode: "install" | "link") =>
    api<{ installUrl: string; authorizeUrl: string }>("POST", `/orgs/${orgId}/github/start`, { projectId: project.id }).then((r) => { location.assign(mode === "install" ? r.installUrl : r.authorizeUrl); }));
  const frontend = deployChecks !== undefined;
  // A frontend's staging URLs go into qa.config.ts; only an API project gets QA_STAGING_URL
  const variable = !!env?.apiBaseUrl && !frontend && app === undefined;
  const connect = useAction(
    () => api<GitHubConnectResult>("POST", `/orgs/${orgId}/projects/${project.id}/github/connect`, {
      installationId: chosen, repo, environmentId: env?.id ?? null, stagingBranch: branch.trim() || "staging",
      ...(frontend && environments?.length ? { environmentIds: environments.map((e) => e.id) } : {}),
      ...(frontend && deployChecks ? { deployChecks } : {}),
      ...(runnerLabels && app === undefined ? { runnerLabels } : {}),
      ...(app ? { app } : {}),
      ...(app && frontend ? { deployChecks: undefined } : {}),
      replaceExisting,
    }),
    [keys.githubConnection(orgId, project.id), keys.apiKeys(orgId, project.id), keys.project(orgId, project.id)],
  );
  const disconnect = useAction(() => api("DELETE", `/orgs/${orgId}/projects/${project.id}/github`), [keys.githubConnection(orgId, project.id), keys.apiKeys(orgId, project.id)]);
  const remove = useAction((i: GitHubInstallation) => api("DELETE", `/orgs/${orgId}/github/installations/${i.installationId}`), [keys.github(orgId), keys.githubConnection(orgId, project.id)]);

  if (status.isLoading || !status.data?.enabled) return null;
  const current = connection.data;
  const web = status.data.githubUrl;
  const onGitHub = (i: GitHubInstallation) =>
    i.accountType === "Organization" ? `${web}/organizations/${encodeURIComponent(i.account)}/settings/installations/${i.installationId}` : `${web}/settings/installations/${i.installationId}`;

  return (
    <section className="panel" aria-labelledby="gh-h" data-testid="connect-github">
      <div className="panel-head"><h2 id="gh-h">Connect GitHub repo</h2></div>
      <div className="panel-body" style={{ display: "grid", gap: 14 }}>
        {result ? (
          <div className="alert ok" role="status">
            {result.pullRequestUrl ? (
              <>Secret{variable ? " and variable" : ""} set on <b>{result.repo}</b>.{result.updated?.length ? <> The pull request also updates your current {result.updated.join(" and ")} to VeriQ's latest version.</> : null} <a href={result.pullRequestUrl} target="_blank" rel="noreferrer">Review and merge the setup pull request</a> into <b className="mono">{result.baseBranch}</b> to turn the checks on.</>
            ) : (
              <><b>{result.repo}</b> already has {result.skipped.join(" and ")}{replaceExisting ? ", already up to date" : ", kept as they are"}, so no pull request was needed. The secret{variable ? " and variable were" : " was"} updated.</>
            )}
          </div>
        ) : null}

        {current && !again ? (
          <>
            <p>
              Connected to <b className="mono">{current.repo}</b> <span className="muted small">(<When at={current.connectedAt} />)</span>.{" "}
              {current.pullRequestUrl ? <a href={current.pullRequestUrl} target="_blank" rel="noreferrer">Setup pull request</a> : "The repository already had VeriQ's files."}
              {current.installationId === null && <span className="muted"> The GitHub account it was connected through is no longer linked. Link it again, then connect again to keep the secret up to date.</span>}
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
              {variable && <>, sets <code>QA_STAGING_URL</code></>} and opens a pull request with the two files below into <b className="mono">{branch.trim() || "staging"}</b> (or the default branch if the repository has no such branch). You review and merge; there is nothing to copy.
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
                <label className="check">
                  <input type="checkbox" checked={replaceExisting} onChange={(e) => setReplaceExisting(e.target.checked)} />
                  <span>Update VeriQ's files if the repository already has them <span className="muted small">(the workflow and qa.config.ts; you see the changes in the pull request before merging)</span></span>
                </label>
                <ErrorAlert error={repos.error} />
                <ErrorAlert error={connect.error} />
                <div className="btn-row">
                  <Button variant="primary" type="submit" busy={connect.isPending} disabled={!repo || app === null || (app === undefined && (deployChecks === null || runnerLabels === null))}>Open setup pull request</Button>
                  {again && <Button type="button" onClick={() => setAgain(false)}>Cancel</Button>}
                </div>
              </form>
            )}
          </>
        )}
        <ErrorAlert error={connection.error} />

        {manage && installations.length > 0 && (
          <div aria-labelledby="gh-acc-h" style={{ display: "grid", gap: 10, borderTop: "1px solid var(--rule)", paddingTop: 14 }}>
            <h3 id="gh-acc-h" style={{ margin: 0, fontSize: 15 }}>Linked GitHub accounts</h3>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Account</th><th>Linked</th><th><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {installations.map((i) => (
                    <tr key={i.installationId}>
                      <td><b>{i.account}</b>{i.accountType === "Organization" && <span className="muted small"> organization</span>}</td>
                      <td className="nowrap"><When at={i.createdAt} /></td>
                      <td style={{ textAlign: "right" }}>
                        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
                          <a className="btn sm" href={onGitHub(i)} target="_blank" rel="noreferrer" aria-label={`Manage ${i.account} on GitHub`}>Manage on GitHub</a>
                          <Button size="sm" variant="danger" onClick={() => setRemoving(i)} aria-label={`Remove ${i.account}`}>Remove</Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="btn-row">
              <Button size="sm" busy={start.isPending && start.variables === "install"} onClick={() => start.mutate("install")}>Add a GitHub account</Button>
              <Button size="sm" busy={start.isPending && start.variables === "link"} onClick={() => start.mutate("link")}>Link an existing installation</Button>
            </div>
            <p className="muted small">
              GitHub links the accounts you are signed in to there: for another personal account, sign in to GitHub as that account first.
              An organization can be added by any of its owners. Change which repositories VeriQ can see with <b>Manage on GitHub</b>.
            </p>
          </div>
        )}
        <ErrorAlert error={start.error} />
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
      {removing && (
        <Confirm
          title={`Remove ${removing.account} from VeriQ?`}
          body={`Projects connected through it keep their files and their current key, but VeriQ can no longer update them until the account is linked again. VeriQ stays installed on GitHub: to take away its access there too, uninstall it with "Manage on GitHub".`}
          action="Remove"
          onConfirm={async () => { await remove.mutateAsync(removing); toast(`${removing.account} removed`); }}
          onClose={() => setRemoving(null)}
        />
      )}
    </section>
  );
}

import { useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { Link, useOutletContext, useParams } from "react-router-dom";
import { keys, useApiKeys, useDeployments, useEnvironments, useGitHub } from "../../api/queries";
import { api, PLATFORM_URL } from "../../api/client";
import type { Credential, Project } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { configTs, DEFAULT_DEPLOY_CHECKS, DEPLOY_CHECKS_RE, RUNNER_LABELS_RE, isFrontend, workflowYaml } from "../../lib/ci";
import { Button, Empty, ErrorAlert, Field, Input, Loading, RunStatusLabel, When } from "../../components/ui";
import { ConnectGitHub } from "./ConnectGitHub";
import { CloudflareCard } from "./CloudflareCard";

/** A generated file: shown in full, with copy and download */
function FileBlock({ name, content, label }: { name: string; content: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const download = () => {
    const url = URL.createObjectURL(new Blob([content], { type: "text/plain" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: name.split("/").pop()! });
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <section className="panel" aria-label={label}>
      <div className="panel-head">
        <h3 className="mono" style={{ fontSize: 14 }}>{name}</h3>
        <div className="btn-row">
          <Button size="sm" onClick={async () => { try { await navigator.clipboard.writeText(content); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard blocked */ } }}>{copied ? "Copied" : "Copy"}</Button>
          <Button size="sm" onClick={download}>Download</Button>
        </div>
      </div>
      {/* tabIndex: the box scrolls, so keyboard users must be able to reach it */}
      <pre className="code file" data-testid={`file-${name}`} tabIndex={0} aria-label={`Contents of ${name}`}>{content}</pre>
    </section>
  );
}

function Deployments() {
  const { orgId } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const q = useDeployments(orgId, projectId);
  const base = `/o/${orgId}/projects/${projectId}`;
  return (
    <section className="panel" aria-labelledby="dep-h">
      <div className="panel-head"><h2 id="dep-h">Recent deployments</h2></div>
      {q.isLoading ? <Loading /> : q.error ? <div className="panel-body"><ErrorAlert error={q.error} /></div> : !q.data!.length ? (
        <Empty title="No deployments reported yet">The staging job reports each deploy before testing it, so you can see which version broke what.</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Version</th><th>Environment</th><th>Reported</th><th>Check</th></tr></thead>
            <tbody>
              {q.data!.map((d) => (
                <tr key={d.id} data-testid="deployment-row">
                  <td><span className="mono">{d.version ?? d.sha?.slice(0, 8) ?? "Unnamed"}</span>{d.ref && <span className="muted small"> · {d.ref}</span>}</td>
                  <td>{d.environmentName ?? <span className="muted">None</span>}</td>
                  <td className="nowrap"><When at={d.createdAt} /></td>
                  <td>{d.lastRun ? <Link to={`${base}/runs/${d.lastRun.id}`}><RunStatusLabel status={d.lastRun.status} /></Link> : <span className="muted">Not tested yet</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function CiTab() {
  const project = useOutletContext<Project>();
  const { orgId, can } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const envs = useEnvironments(orgId, projectId);
  const keysQ = useApiKeys(orgId, projectId, can("apiKeys.manage"));
  // null = not chosen yet (pick the first environment); "" = the user chose pull requests only
  const [picked, setPicked] = useState<string | null>(null);
  const [branch, setBranch] = useState("staging");
  const [deployChecks, setDeployChecks] = useState(DEFAULT_DEPLOY_CHECKS);
  const frontend = isFrontend(project.stack);
  const checksValid = DEPLOY_CHECKS_RE.test(deployChecks.trim());
  // Empty: GitHub's runners. Labels: your own runner with a fixed IP the site's bot protection allows
  const [runner, setRunner] = useState("");
  const runnerValid = !runner.trim() || RUNNER_LABELS_RE.test(runner);
  const github = useGitHub(orgId);
  // Frontend: one environment per dashboard host, all tested (by default every one with dashboards)
  const [pickedMany, setPickedMany] = useState<string[] | null>(null);
  const envId = picked ?? envs.data?.[0]?.id ?? "";
  const setEnvId = (v: string) => setPicked(v);
  const selected = frontend
    ? (envs.data ?? []).filter((e) => (pickedMany ? pickedMany.includes(e.id) : e.webApps.length > 0))
    : (envs.data ?? []).filter((e) => e.id === envId);
  const env = selected[0] ?? null;
  const toggle = (id: string, on: boolean) => setPickedMany((cur) => {
    const now = cur ?? selected.map((e) => e.id);
    return on ? [...now, id] : now.filter((x) => x !== id);
  });
  // Test-account names of every selected environment, for the generated config
  const credQueries = useQueries({
    queries: selected.map((e) => ({
      queryKey: keys.creds(orgId, projectId, e.id),
      queryFn: () => api<{ credentials: Credential[] }>("GET", `/orgs/${orgId}/projects/${projectId}/environments/${e.id}/credentials`).then((r) => r.credentials),
    })),
  });
  const credsKey = credQueries.map((q) => q.dataUpdatedAt).join(",");
  const activeKeys = (keysQ.data ?? []).filter((k) => !k.revokedAt);
  const platformAccounts = activeKeys.some((k) => k.scopes.includes("credentials:read"));
  const base = `/o/${orgId}/projects/${projectId}`;

  const selectedIds = selected.map((e) => e.id).join(",");
  const workflow = useMemo(
    () => workflowYaml({
      platformUrl: PLATFORM_URL, environmentId: env?.id ?? null, environmentIds: frontend ? selected.map((e) => e.id) : undefined,
      stagingBranch: branch.trim() || "staging", platformAccounts, frontend, deployChecks: checksValid ? deployChecks : DEFAULT_DEPLOY_CHECKS,
      runnerLabels: runnerValid ? runner : "",
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedIds, branch, platformAccounts, frontend, deployChecks, checksValid, runner, runnerValid],
  );
  const config = useMemo(
    () => configTs({
      projectName: project.name, stack: project.stack,
      accounts: selected.flatMap((e, i) => (credQueries[i]?.data ?? []).map((c) => ({ name: c.name, role: c.role, environmentId: e.id }))),
      webApps: frontend ? selected.flatMap((e) => e.webApps.map((w) => ({ ...w, environmentId: e.id }))) : undefined,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [project.name, project.stack, selectedIds, credsKey, frontend],
  );
  const bare = frontend ? selected.filter((e) => !e.webApps.length) : [];

  if (envs.isLoading) return <Loading />;
  if (envs.error) return <ErrorAlert error={envs.error} />;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 16 }}>
      <section className="panel" aria-labelledby="ci-h">
        <div className="panel-head"><h2 id="ci-h">Run the QA agent in GitHub Actions</h2></div>
        <div className="panel-body" style={{ display: "grid", gap: 14 }}>
          <p className="muted">Every pull request gets a comment and a "QA gate" check; every staging deploy is tested and recorded here.</p>
          <div className="form-grid">
            {frontend ? (
              <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
                <legend style={{ padding: 0 }}>Staging environments</legend>
                {envs.data!.map((e) => (
                  <label key={e.id} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <input type="checkbox" checked={selected.some((x) => x.id === e.id)} onChange={(ev) => toggle(e.id, ev.target.checked)} />
                    <span>{e.name}{e.webApps.length ? <span className="muted small"> · {e.webApps.map((w) => w.name).join(", ")}</span> : <span className="muted small"> · no dashboards</span>}</span>
                  </label>
                ))}
                <span className="hint">One per dashboard host; each gets its own staging job. None = pull-request checks only.</span>
              </fieldset>
            ) : (
              <Field label="Staging environment" hint="Leave empty for pull-request checks only">
                {(id) => (
                  <select id={id} className="input" value={envId} onChange={(e) => setEnvId(e.target.value)}>
                    <option value="">None (pull requests only)</option>
                    {envs.data!.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                  </select>
                )}
              </Field>
            )}
            <Field label="Branch that deploys to staging" hint="A push to it runs the staging check. The setup pull request opens into it.">{(id) => <Input id={id} value={branch} onChange={(e) => setBranch(e.target.value)} disabled={!env} />}</Field>
            {frontend && (
              <Field
                label="Deploy checks to wait for"
                hint="The check your host adds to each commit while it deploys staging, e.g. Cloudflare's “Workers Builds: <worker>”, Vercel or Netlify. * matches anything; separate several with commas. Each environment waits only for its own: a check named after another environment (e.g. …-business) is skipped by the other environments' jobs."
                error={checksValid ? undefined : "Use letters, digits, spaces and : * ? . , / ( ) @ + # - only"}
              >
                {(id) => <Input id={id} value={deployChecks} onChange={(e) => setDeployChecks(e.target.value)} disabled={!env} />}
              </Field>
            )}
            <Field
              label="Runner for staging and nightly"
              hint="Empty: GitHub's runners (the usual choice; with Cloudflare, use Cloudflare bot protection below). For other bot protection, run these jobs on your own runner with a fixed IP that you allow: give its labels, e.g. self-hosted, veriq. Pull request checks stay on GitHub's runners."
              error={runnerValid ? undefined : "Up to 5 labels, comma-separated: letters, digits, _ . or -"}
            >
              {(id) => <Input id={id} value={runner} placeholder="GitHub's runners" onChange={(e) => setRunner(e.target.value)} disabled={!env} />}
            </Field>
          </div>
          {bare.length > 0 && (
            <div className="alert" role="alert">
              Add the staging dashboards to <b>{bare.map((e) => e.name).join(" and ")}</b> on the <Link to={`${base}/environments`}>Environments</Link> tab (web apps: URL, login page, test account), or untick {bare.length > 1 ? "them" : "it"}. The staging job opens them in a browser.
            </div>
          )}
          {!envs.data!.length && <p className="muted small">No environments yet. <Link to={`${base}/environments`}>Add staging</Link> to also test deploys.</p>}
        </div>
      </section>
      <ConnectGitHub project={project} env={env} environments={frontend ? selected : undefined} branch={branch} deployChecks={frontend ? (checksValid ? deployChecks.trim() : null) : undefined} runnerLabels={runnerValid ? runner.trim() : null} />
      <CloudflareCard project={project} />
      <section className="panel" aria-labelledby="ci-manual-h">
        <div className="panel-head"><h2 id="ci-manual-h">{github.data?.enabled ? "Or set it up by hand" : "Set it up"}</h2></div>
        <div className="panel-body" style={{ display: "grid", gap: 14 }}>
          <ol className="steps">
            <li>
              {activeKeys.length ? <>Use an API key from <Link to={`${base}/api-keys`}>API keys</Link> ({activeKeys.length} active).</> : <><Link to={`${base}/api-keys`}>Create an API key</Link> for this project.</>}{" "}
              Add it to the repository as the secret <code>QA_PLATFORM_API_KEY</code> (Settings → Secrets and variables → Actions).
            </li>
            {env && !frontend && <li>Add the repository variable <code>QA_STAGING_URL</code>{env.apiBaseUrl && <> = <code>{env.apiBaseUrl}</code></>}.</li>}
            <li>Commit the two files below to the repository.</li>
          </ol>
          {!platformAccounts && env && (
            <div className="alert">
              Test accounts are read from CI env vars (see the config file). To use the accounts stored on this project instead, an owner or admin can create a key that can read test-account passwords.
            </div>
          )}
        </div>
      </section>
      <FileBlock name=".github/workflows/qa.yml" content={workflow} label="Workflow file" />
      <FileBlock name="qa.config.ts" content={config} label="Config file" />
      <Deployments />
    </div>
  );
}

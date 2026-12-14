/**
 * "Fill in from your repository": VeriQ reads the repository through the GitHub App and suggests
 * the setup of an app that isn't hosted yet (framework, commands, port, databases, variables),
 * each value with the file it came from. Nothing is changed until the team uses the settings.
 */
import { useEffect, useState } from "react";
import { api } from "../../api/client";
import { keys, useAction, useGitHub, useGitHubConnection, useGitHubRepos } from "../../api/queries";
import type { Project } from "../../api/types";
import type { DetectedApp } from "../../lib/ci";
import { useCurrentOrg } from "../../lib/org";
import { Button, ErrorAlert, Field, Input, useToast } from "../../components/ui";
import { STACKS } from "../Projects";

interface Detected { repo: string; ref: string; apps: DetectedApp[]; notes: string[] }

const LANGUAGE: Record<DetectedApp["language"], string> = { node: "Node.js", python: "Python", php: "PHP" };
const stackLabel = (s: string) => STACKS.find(([v]) => v === s)?.[1] ?? s;

/** One found value and where it came from */
function Found({ label, value, from }: { label: string; value: string | undefined; from?: string }) {
  if (!value) return null;
  return (
    <div className="detect-row">
      <dt>{label}</dt>
      <dd><code>{value}</code>{from && <span className="muted small"> from {from}</span>}</dd>
    </div>
  );
}

export function DetectSetup({ project, onUse }: { project: Project; onUse: (app: DetectedApp) => void }) {
  const { orgId, role } = useCurrentOrg();
  const toast = useToast();
  const manage = role === "owner" || role === "admin";
  const status = useGitHub(orgId);
  const connection = useGitHubConnection(orgId, project.id, manage && !!status.data?.enabled);
  const installations = status.data?.installations ?? [];
  const [installationId, setInstallationId] = useState<number | null>(null);
  const chosen = installations.some((i) => i.installationId === installationId) ? installationId
    : (connection.data?.installationId && installations.some((i) => i.installationId === connection.data!.installationId) ? connection.data.installationId : installations[0]?.installationId ?? null);
  const repos = useGitHubRepos(orgId, manage ? chosen : null);
  const [repo, setRepo] = useState("");
  const [ref, setRef] = useState("");
  const [result, setResult] = useState<Detected | null>(null);
  const [pick, setPick] = useState(0);
  const [setStack, setSetStack] = useState(true);
  // The connected repository first, when this account can reach it
  useEffect(() => {
    const connected = connection.data?.repo;
    setRepo(connected && repos.data?.some((r) => r.fullName === connected) ? connected : "");
  }, [chosen, repos.data, connection.data?.repo]);

  const detect = useAction(() => api<Detected>("POST", `/orgs/${orgId}/projects/${project.id}/github/detect`, { installationId: chosen, repo, ...(ref.trim() ? { ref: ref.trim() } : {}) }));
  const saveStack = useAction((stack: string) => api("PATCH", `/orgs/${orgId}/projects/${project.id}`, { stack }), [keys.project(orgId, project.id), keys.projects(orgId)]);

  if (!manage || !status.data?.enabled || !installations.length) return null;
  const app = result?.apps[pick] ?? null;
  const ev = app?.evidence ?? {};
  const stackDiffers = !!app && app.stack !== "other" && app.stack !== project.stack;

  const use = async () => {
    if (!app || !result) return;
    if (stackDiffers && setStack) await saveStack.mutateAsync(app.stack);
    onUse(app);
    toast(`Filled in from ${result.repo}: check the settings above`);
  };

  return (
    <section className="panel" aria-labelledby="detect-h">
      <div className="panel-head"><h2 id="detect-h">Fill in from your repository</h2></div>
      <div className="panel-body" style={{ display: "grid", gap: 14 }}>
        <p className="muted">VeriQ reads the repository's code (nothing is changed) and suggests how to install, migrate, seed and start the app, its port and its databases. Node.js, Python and PHP.</p>
        <form className="form" onSubmit={async (e) => { e.preventDefault(); setResult(null); setPick(0); const r = await detect.mutateAsync(undefined).catch(() => null); if (r) setResult(r); }}>
          <div className="form-grid">
            {installations.length > 1 && (
              <Field label="GitHub account">
                {(id) => (
                  <select id={id} className="input" value={chosen ?? ""} onChange={(e) => { setInstallationId(Number(e.target.value)); setResult(null); }}>
                    {installations.map((i) => <option key={i.installationId} value={i.installationId}>{i.account}</option>)}
                  </select>
                )}
              </Field>
            )}
            <Field label="Repository to read">
              {(id) => (
                <select id={id} className="input" value={repo} onChange={(e) => { setRepo(e.target.value); setResult(null); }} required disabled={repos.isLoading}>
                  <option value="">{repos.isLoading ? "Loading repositories…" : "Choose a repository"}</option>
                  {(repos.data ?? []).filter((r) => !r.archived).map((r) => <option key={r.fullName} value={r.fullName}>{r.fullName}</option>)}
                </select>
              )}
            </Field>
            <Field label="Branch" hint="Optional. Empty: the repository's default branch.">{(id) => <Input id={id} value={ref} placeholder="Default branch" onChange={(e) => setRef(e.target.value)} />}</Field>
          </div>
          <ErrorAlert error={repos.error} />
          <ErrorAlert error={detect.error} />
          <div className="btn-row"><Button type="submit" busy={detect.isPending} disabled={!repo}>Read the repository</Button></div>
        </form>

        {result && (
          <div data-testid="detect-result" style={{ display: "grid", gap: 12 }}>
            {!result.apps.length ? (
              <div className="alert" role="status">No app VeriQ can start was found in <b>{result.repo}</b> ({result.ref}). Fill in the settings below by hand.</div>
            ) : (
              <>
                {result.apps.length > 1 && (
                  <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
                    <legend style={{ padding: 0 }}>Apps found in {result.repo}: the setup runs one of them</legend>
                    {result.apps.map((a, i) => (
                      <label key={a.dir} className="check">
                        <input type="radio" name="detected-app" checked={pick === i} onChange={() => setPick(i)} />
                        <span>{a.name} <span className="muted small">· {a.framework} {a.kind} in {a.dir === "." ? "the root" : a.dir}</span></span>
                      </label>
                    ))}
                  </fieldset>
                )}
                {app && (
                  <dl className="detect-list" aria-label={`What VeriQ found for ${app.name}`}>
                    <Found label="App" value={`${app.framework} ${app.kind} (${LANGUAGE[app.language]})`} from={ev.framework} />
                    <Found label="Folder" value={app.dir === "." ? undefined : app.dir} />
                    <Found label="Install" value={app.install} from={ev.install} />
                    <Found label="Build" value={app.build} from={ev.build} />
                    <Found label="Migration" value={app.migrate} from={ev.migrate} />
                    <Found label="Seed" value={app.seed} from={ev.seed} />
                    <Found label="Start" value={app.start} from={ev.start} />
                    <Found label="Port" value={String(app.port)} from={ev.port ?? "the framework's default"} />
                    <Found label="Ready path" value={app.readyPath} from={ev.readyPath} />
                    <Found label="Login page" value={app.loginPath} from={ev.loginPath} />
                    <Found label="Databases" value={app.databases.join(", ")} from={app.databases.map((d) => ev[`db:${d}`]).filter(Boolean).join("; ")} />
                    <Found label="Variables" value={Object.keys(app.env).join(", ")} from={app.envFile} />
                  </dl>
                )}
                {app && app.secretHints.length > 0 && (
                  <p className="small">Its {app.envFile} also names keys of outside services: <span className="mono">{app.secretHints.join(", ")}</span>. They are added as secrets your app needs: give them test values in GitHub, never live ones.</p>
                )}
                {app?.loginPath && <p className="small">The environment's dashboard on http://127.0.0.1:{app.port} should use the login page <code>{app.loginPath}</code> (Environments tab).</p>}
                {stackDiffers && (
                  <label className="check">
                    <input type="checkbox" checked={setStack} onChange={(e) => setSetStack(e.target.checked)} />
                    <span>Also change this project's stack from {stackLabel(project.stack)} to {stackLabel(app!.stack)}</span>
                  </label>
                )}
              </>
            )}
            {[...result.notes, ...(app?.notes ?? [])].length > 0 && (
              <ul className="detect-notes" aria-label="Check these">
                {[...result.notes, ...(app?.notes ?? [])].map((n) => <li key={n}>{n}</li>)}
              </ul>
            )}
            <ErrorAlert error={saveStack.error} />
            {app && <div className="btn-row"><Button variant="primary" busy={saveStack.isPending} onClick={use}>Use these settings</Button></div>}
          </div>
        )}
      </div>
    </section>
  );
}

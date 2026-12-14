import { useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { Link, useOutletContext, useParams } from "react-router-dom";
import { keys, useApiKeys, useDeployments, useEnvironments, useGitHub } from "../../api/queries";
import { api, PLATFORM_URL } from "../../api/client";
import type { Credential, Project } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { APP_DATABASES, APP_LANGUAGES, appProblem, configTs, DEFAULT_DEPLOY_CHECKS, DEPLOY_CHECKS_RE, isLoopbackUrl, RUNNER_LABELS_RE, isFrontend, workflowYaml, type AppDatabase, type AppInGitHub, type AppLanguage, type DetectedApp } from "../../lib/ci";
import { Button, Empty, ErrorAlert, Field, Input, Loading, RunStatusLabel, When } from "../../components/ui";
import { ConnectGitHub } from "./ConnectGitHub";
import { CloudflareCard } from "./CloudflareCard";
import { DetectSetup } from "./DetectSetup";

const LANGUAGE_LABEL: Record<AppLanguage, string> = { node: "Node.js", python: "Python 3.12", php: "PHP 8.3" };

/** "KEY=value" lines; blank lines and # comments are skipped. null: a line that isn't KEY=value */
function parseEnv(text: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at < 1) return null;
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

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
  // Where the app runs for tests: on a server (staging, free hosting) or started in GitHub (not hosted yet). null = from the environment
  const [modePicked, setMode] = useState<"hosted" | "github" | null>(null);
  const [branchTyped, setBranch] = useState<string | null>(null);
  const [appForm, setAppForm] = useState({ language: "node" as AppLanguage, start: "", port: "", build: "", migrate: "", seed: "", install: "", dir: "", readyPath: "", secrets: "", env: "" });
  const [databases, setDatabases] = useState<AppDatabase[]>([]);
  const [deployChecks, setDeployChecks] = useState(DEFAULT_DEPLOY_CHECKS);
  const frontend = isFrontend(project.stack);
  const checksValid = DEPLOY_CHECKS_RE.test(deployChecks.trim());
  // Empty: GitHub's runners. Labels: your own runner with a fixed IP the site's bot protection allows
  const [runner, setRunner] = useState("");
  const runnerValid = !runner.trim() || RUNNER_LABELS_RE.test(runner);
  const github = useGitHub(orgId);
  // Frontend: one environment per dashboard host, all tested (by default every one with dashboards)
  const [pickedMany, setPickedMany] = useState<string[] | null>(null);
  const urlsOf = (e: { apiBaseUrl: string | null; webApps: Array<{ baseUrl: string }> }) => [e.apiBaseUrl, ...e.webApps.map((w) => w.baseUrl)].filter(Boolean) as string[];
  const local = (e: { apiBaseUrl: string | null; webApps: Array<{ baseUrl: string }> }) => urlsOf(e).some((u) => isLoopbackUrl(u));
  // An environment on 127.0.0.1 means the app runs in GitHub: start there and pick it
  const mode = modePicked ?? ((envs.data ?? []).some(local) ? "github" : "hosted");
  const inGitHub = mode === "github";
  const branch = branchTyped ?? (inGitHub ? "main" : "staging");
  const envId = picked ?? (inGitHub ? (envs.data ?? []).find(local)?.id : undefined) ?? envs.data?.[0]?.id ?? "";
  const setEnvId = (v: string) => setPicked(v);
  const selected = frontend && !inGitHub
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
  // The app in GitHub: its port comes from the environment's 127.0.0.1 URL when there is one
  const envUrl = env ? (frontend ? env.webApps[0]?.baseUrl : env.apiBaseUrl) : null;
  const envPort = envUrl && isLoopbackUrl(envUrl) ? Number(new URL(envUrl).port || 80) : null;
  const defaults = frontend
    ? { start: "npx vite preview --host 127.0.0.1 --port " + (envPort ?? 4173), build: "npm run build" }
    : { start: "npm start", build: "" };
  const appEnv = parseEnv(appForm.env);
  const appSettings: AppInGitHub = {
    ...(appForm.language !== "node" ? { language: appForm.language } : {}),
    start: (appForm.start || defaults.start).trim(), port: Number(appForm.port || envPort || (frontend ? 4173 : 3000)),
    build: (appForm.build || defaults.build).trim() || undefined, migrate: appForm.migrate.trim() || undefined, seed: appForm.seed.trim() || undefined, install: appForm.install.trim() || undefined,
    dir: appForm.dir.trim() || undefined, readyPath: appForm.readyPath.trim() || undefined,
    databases: databases.length ? databases : undefined,
    secrets: appForm.secrets.split(",").map((x) => x.trim()).filter(Boolean),
    ...(appEnv && Object.keys(appEnv).length ? { env: appEnv } : {}),
  };
  if (!appSettings.secrets!.length) delete appSettings.secrets;
  const appError = !inGitHub ? null : appEnv === null ? "Environment variables: one KEY=value per line" : appProblem(appSettings);
  /** The detected setup fills the form; the team checks it before opening the pull request */
  const useDetected = (a: DetectedApp) => {
    setMode("github");
    setAppForm({
      language: a.language, start: a.start, port: String(a.port), build: a.build ?? "", migrate: a.migrate ?? "", seed: a.seed ?? "", install: a.install ?? "",
      dir: a.dir === "." ? "" : a.dir, readyPath: a.readyPath === "/" ? "" : a.readyPath, secrets: a.secretHints.join(", "),
      env: Object.entries(a.env).map(([k, v]) => `${k}=${v}`).join("\n"),
    });
    // MySQL and MariaDB share a port: keep the first
    setDatabases(a.databases.filter((d, i, all) => !(d === "mariadb" && all.includes("mysql")) && all.indexOf(d) === i));
  };
  // The environment must point into GitHub's runner, on the app's port
  const envAway = inGitHub && env ? urlsOf(env).find((u) => !isLoopbackUrl(u)) : undefined;
  const portMismatch = inGitHub && !envAway && envPort !== null && !frontend && envPort !== appSettings.port;
  const workflow = useMemo(
    () => {
      if (appError) return `# Fix the setting above first: ${appError}\n`;
      return workflowYaml({
        platformUrl: PLATFORM_URL, environmentId: env?.id ?? null, environmentIds: frontend ? selected.map((e) => e.id) : undefined,
        stagingBranch: branch.trim() || (inGitHub ? "main" : "staging"), platformAccounts, frontend, deployChecks: checksValid ? deployChecks : DEFAULT_DEPLOY_CHECKS,
        runnerLabels: runnerValid ? runner : "", app: inGitHub ? appSettings : undefined,
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedIds, branch, platformAccounts, frontend, deployChecks, checksValid, runner, runnerValid, inGitHub, JSON.stringify(appSettings), appError],
  );
  const config = useMemo(
    () => configTs({
      projectName: project.name, stack: project.stack,
      accounts: selected.flatMap((e, i) => (credQueries[i]?.data ?? []).map((c) => ({ name: c.name, role: c.role, environmentId: e.id }))),
      webApps: frontend ? selected.flatMap((e) => e.webApps.map((w) => ({ ...w, environmentId: e.id }))) : undefined,
      appInGitHub: inGitHub,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [project.name, project.stack, selectedIds, credsKey, frontend, inGitHub],
  );
  const bare = frontend ? selected.filter((e) => !e.webApps.length) : [];
  const setApp = (k: keyof typeof appForm) => (e: { target: { value: string } }) => setAppForm({ ...appForm, [k]: e.target.value });

  if (envs.isLoading) return <Loading />;
  if (envs.error) return <ErrorAlert error={envs.error} />;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 16 }}>
      <section className="panel" aria-labelledby="ci-h">
        <div className="panel-head"><h2 id="ci-h">Run the QA agent in GitHub Actions</h2></div>
        <div className="panel-body" style={{ display: "grid", gap: 14 }}>
          <p className="muted">Every pull request gets a comment and a "QA gate" check; every run is recorded here.</p>
          <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend style={{ padding: 0 }}>Where does your app run for tests?</legend>
            <label className="check"><input type="radio" name="where" checked={!inGitHub} onChange={() => setMode("hosted")} /><span>On a server: your staging, or free hosting such as Vercel, Netlify or Render <span className="muted small">(tested after each deploy)</span></span></label>
            <label className="check"><input type="radio" name="where" checked={inGitHub} onChange={() => setMode("github")} /><span>Not hosted yet: start it in GitHub for each test <span className="muted small">(no server, domain or verification; every pull request is tested running)</span></span></label>
          </fieldset>
          <div className="form-grid">
            {frontend && !inGitHub ? (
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
              <Field label={inGitHub ? "Environment" : "Staging environment"} hint={inGitHub ? `Its URL${frontend ? "s" : ""} on http://127.0.0.1 and its test accounts. ${frontend ? "" : "None: no test accounts, so only checks without a login run."}` : "Leave empty for pull-request checks only"}>
                {(id) => (
                  <select id={id} className="input" value={envId} onChange={(e) => setEnvId(e.target.value)}>
                    <option value="">{inGitHub ? "None" : "None (pull requests only)"}</option>
                    {envs.data!.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                  </select>
                )}
              </Field>
            )}
            {inGitHub ? (
              <Field label="Branch to test on every push" hint="Pull requests are tested too. The setup pull request opens into it.">{(id) => <Input id={id} value={branch} onChange={(e) => setBranch(e.target.value)} />}</Field>
            ) : (
              <Field label="Branch that deploys to staging" hint="A push to it runs the staging check. The setup pull request opens into it.">{(id) => <Input id={id} value={branch} onChange={(e) => setBranch(e.target.value)} disabled={!env} />}</Field>
            )}
            {inGitHub && (
              <>
                <Field label="Language" hint={appForm.language === "node" ? "Node.js is already on GitHub's runner." : "Set up before your commands run."}>
                  {(id) => (
                    <select id={id} className="input" value={appForm.language} onChange={(e) => setAppForm({ ...appForm, language: e.target.value as AppLanguage })}>
                      {APP_LANGUAGES.map((l) => <option key={l} value={l}>{LANGUAGE_LABEL[l]}</option>)}
                    </select>
                  )}
                </Field>
                <Field label="Start command" hint={frontend ? "Serves the built dashboards and keeps running." : "Starts your API and keeps running. It gets PORT and, for each database below, its URL (DATABASE_URL…)."}>
                  {(id) => <Input id={id} value={appForm.start || defaults.start} onChange={setApp("start")} />}
                </Field>
                <Field label="Port" hint={envPort ? `From ${env!.name}'s URL.` : "The port it listens on."}>
                  {(id) => <Input id={id} inputMode="numeric" value={appForm.port || String(envPort ?? (frontend ? 4173 : 3000))} onChange={setApp("port")} />}
                </Field>
                <Field label="Build command" hint="Optional. Runs before the start.">{(id) => <Input id={id} value={appForm.build || defaults.build} placeholder="None" onChange={setApp("build")} />}</Field>
                <Field label="Migration command" hint="Optional. Creates the tables in the fresh database, after the build and before the seed.">{(id) => <Input id={id} value={appForm.migrate} placeholder="e.g. npx prisma migrate deploy" onChange={setApp("migrate")} />}</Field>
                <Field label="Seed command" hint="Optional. Fills the fresh database before the start; create the environment's test accounts here.">{(id) => <Input id={id} value={appForm.seed} placeholder="e.g. npm run seed" onChange={setApp("seed")} />}</Field>
                <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
                  <legend style={{ padding: 0 }}>Databases</legend>
                  {(Object.keys(APP_DATABASES) as AppDatabase[]).map((d) => (
                    <label key={d} className="check">
                      <input type="checkbox" checked={databases.includes(d)} onChange={(e) => setDatabases(e.target.checked ? [...databases, d] : databases.filter((x) => x !== d))} />
                      <span>{APP_DATABASES[d].label} <span className="muted small mono">{Object.keys(APP_DATABASES[d].env).join(", ")}</span></span>
                    </label>
                  ))}
                  <span className="hint">A fresh, empty one for every run, so tests may create and change data.</span>
                </fieldset>
                <Field label="Secrets your app needs" hint="Optional. Names of repository secrets (comma-separated, e.g. JWT_SECRET, STRIPE_TEST_KEY); the app gets each as an environment variable. Use test keys, never live ones.">
                  {(id) => <Input id={id} value={appForm.secrets} placeholder="None" onChange={setApp("secrets")} />}
                </Field>
                <Field label="Environment variables" hint="Optional. Plain values, one KEY=value per line, e.g. DB_HOST=127.0.0.1 for frameworks that don't read DATABASE_URL. Yours win over the database ones. Never put real keys here: use secrets.">
                  {(id) => <textarea id={id} className="input mono" rows={Math.min(8, Math.max(2, appForm.env.split("\n").length))} value={appForm.env} placeholder="None" onChange={setApp("env")} />}
                </Field>
                <Field label="Install command" hint="Optional. Empty: from your lockfile (npm ci, yarn or pnpm). Python and PHP apps need one, e.g. pip install -r requirements.txt or composer install.">{(id) => <Input id={id} value={appForm.install} placeholder="From the lockfile" onChange={setApp("install")} />}</Field>
                <Field label="App folder" hint="Optional. Where the app is in the repository.">{(id) => <Input id={id} value={appForm.dir} placeholder="The repository root" onChange={setApp("dir")} />}</Field>
                <Field label="Ready path" hint="Optional. VeriQ waits until it answers.">{(id) => <Input id={id} value={appForm.readyPath} placeholder="/" onChange={setApp("readyPath")} />}</Field>
              </>
            )}
            {frontend && !inGitHub && (
              <Field
                label="Deploy checks to wait for"
                hint="The check your host adds to each commit while it deploys staging, e.g. Cloudflare's “Workers Builds: <worker>”, Vercel or Netlify. * matches anything; separate several with commas. Each environment waits only for its own: a check named after another environment (e.g. …-business) is skipped by the other environments' jobs."
                error={checksValid ? undefined : "Use letters, digits, spaces and : * ? . , / ( ) @ + # - only"}
              >
                {(id) => <Input id={id} value={deployChecks} onChange={(e) => setDeployChecks(e.target.value)} disabled={!env} />}
              </Field>
            )}
            {!inGitHub && <Field
              label="Runner for staging and nightly"
              hint="Empty: GitHub's runners (the usual choice; with Cloudflare, use Cloudflare bot protection below). For other bot protection, run these jobs on your own runner with a fixed IP that you allow: give its labels, e.g. self-hosted, veriq. Pull request checks stay on GitHub's runners."
              error={runnerValid ? undefined : "Up to 5 labels, comma-separated: letters, digits, _ . or -"}
            >
              {(id) => <Input id={id} value={runner} placeholder="GitHub's runners" onChange={(e) => setRunner(e.target.value)} disabled={!env} />}
            </Field>}
          </div>
          {appError && <div className="alert" role="alert">{appError}</div>}
          {envAway && (
            <div className="alert" role="alert">
              <b>{env!.name}</b> points to {envAway}. When the app runs in GitHub, its URL is http://127.0.0.1:{appSettings.port}{frontend ? " (one per dashboard)" : ""}: use an environment with that URL, or add one on the <Link to={`${base}/environments`}>Environments</Link> tab.
            </div>
          )}
          {portMismatch && <div className="alert" role="alert"><b>{env!.name}</b> uses port {envPort}, but the app is started on port {appSettings.port}. Make them the same.</div>}
          {inGitHub && frontend && !env && <div className="alert" role="alert">Pick the environment with your dashboards on http://127.0.0.1:{appSettings.port}, or add one on the <Link to={`${base}/environments`}>Environments</Link> tab.</div>}
          {bare.length > 0 && (
            <div className="alert" role="alert">
              Add the staging dashboards to <b>{bare.map((e) => e.name).join(" and ")}</b> on the <Link to={`${base}/environments`}>Environments</Link> tab (web apps: URL, login page, test account), or untick {bare.length > 1 ? "them" : "it"}. The staging job opens them in a browser.
            </div>
          )}
          {!envs.data!.length && <p className="muted small">No environments yet: pull requests still get the checks that read the code. <Link to={`${base}/environments`}>Add an environment</Link> with your staging or free-hosting URL, or with http://127.0.0.1:&lt;port&gt; if the app isn't hosted, to test the running app with its test accounts.</p>}
        </div>
      </section>
      {inGitHub && <DetectSetup project={project} onUse={useDetected} />}
      <ConnectGitHub project={project} env={env} environments={frontend ? selected : undefined} branch={branch} deployChecks={frontend ? (checksValid ? deployChecks.trim() : null) : undefined} runnerLabels={runnerValid ? runner.trim() : null}
        app={inGitHub ? (appError || envAway || portMismatch || (frontend && !env) ? null : appSettings) : undefined} />
      {!inGitHub && <CloudflareCard project={project} />}
      <section className="panel" aria-labelledby="ci-manual-h">
        <div className="panel-head"><h2 id="ci-manual-h">{github.data?.enabled ? "Or set it up by hand" : "Set it up"}</h2></div>
        <div className="panel-body" style={{ display: "grid", gap: 14 }}>
          <ol className="steps">
            <li>
              {activeKeys.length ? <>Use an API key from <Link to={`${base}/api-keys`}>API keys</Link> ({activeKeys.length} active).</> : <><Link to={`${base}/api-keys`}>Create an API key</Link> for this project.</>}{" "}
              Add it to the repository as the secret <code>QA_PLATFORM_API_KEY</code> (Settings → Secrets and variables → Actions).
            </li>
            {env && !frontend && !inGitHub && <li>Add the repository variable <code>QA_STAGING_URL</code>{env.apiBaseUrl && <> = <code>{env.apiBaseUrl}</code></>}.</li>}
            {inGitHub && appSettings.secrets?.length ? <li>Add your app's secrets to the repository: {appSettings.secrets.map((n, i) => <span key={n}>{i ? ", " : ""}<code>{n}</code></span>)}.</li> : null}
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

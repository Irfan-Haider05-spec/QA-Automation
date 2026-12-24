/**
 * The setup wizard: from a GitHub repository to the first run on one page. Pick the repository
 * (VeriQ reads its branch, apps, login pages and roles), give each app's address (opened at once),
 * the test accounts, and open the pull request; then the page follows it to the first run. It can
 * be left and continued: where it stands is read from the project. Everything can also be done,
 * and changed later, on the project's own tabs.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../api/client";
import { keys, useAction, useClients, useCredentials, useEnvironments, useGitHub, useGitHubRepos, useProject, useProjects, useSetup } from "../api/queries";
import type { Environment, GitHubConnectResult, Project, ProjectSetupState, SetupRow } from "../api/types";
import { accountName, appName, tenantPair, DEFAULT_DEPLOY_CHECKS, DEPLOY_CHECKS_RE, isFrontend, type DetectedApp, type SetupApp } from "../lib/ci";
import { plural } from "../lib/format";
import { useCurrentOrg } from "../lib/org";
import { Button, ErrorAlert, Field, Input, Loading, RunStatusLabel, useToast } from "../components/ui";
import { NotFoundPage } from "./NotFound";
import { VerifyPanel } from "./project/VerifyDomain";
import { SetupCheckPanel } from "./project/SetupCheck";
import { STACKS } from "./Projects";

type FoundApp = DetectedApp & { publicDir?: string; roles: string[] };
interface Detected { repo: string; ref: string; defaultBranch: string; branches: string[]; apps: FoundApp[]; deployChecks: string | null; notes: string[] }

const TITLES = ["Repository", "Address", "Test accounts", "Pull request"];

/** One step: open, done (with what was chosen) or still to come */
function Step({ n, at, done, children }: { n: number; at: number; done?: ReactNode; children: ReactNode }) {
  const state = n < at ? "done" : n === at ? "now" : "later";
  return (
    <li className={`panel wizard-step ${state}`} aria-current={state === "now" ? "step" : undefined}>
      <div className="panel-head">
        <h2><span className="onb-mark" aria-hidden="true">{state === "done" ? "✓" : n}</span>{TITLES[n - 1]}{state === "done" && <span className="sr-only"> (done)</span>}</h2>
        {state === "done" && <div className="small muted wizard-chosen">{done}</div>}
      </div>
      {state === "now" && <div className="panel-body wizard-body">{children}</div>}
    </li>
  );
}

// ─── 1. Repository ───────────────────────────────────────────────────────────

function RepositoryStep() {
  const { orgId, scoped } = useCurrentOrg();
  const nav = useNavigate(), [params] = useSearchParams();
  const github = useGitHub(orgId), clients = useClients(orgId).data ?? [], projects = useProjects(orgId).data ?? [];
  const installations = github.data?.installations ?? [];
  const [account, setAccount] = useState<number | null>(null);
  const installationId = account ?? installations[0]?.installationId ?? null;
  const repos = useGitHubRepos(orgId, installationId);
  const [repo, setRepo] = useState("");
  const [found, setFound] = useState<Detected | null>(null);
  /** "web" for the repository's dashboards, else the folder of one backend */
  const [target, setTarget] = useState("");
  const [skipped, setSkipped] = useState<string[]>([]);
  const [f, setF] = useState({ name: "", clientId: params.get("client") ?? "", stack: "node-express" });

  const start = useAction((mode: "install" | "link") =>
    api<{ installUrl: string; authorizeUrl: string }>("POST", `/orgs/${orgId}/github/start`, {}).then((r) => { location.assign(mode === "install" ? r.installUrl : r.authorizeUrl); }));
  const detect = useAction((v: { repo: string; ref?: string }) => api<Detected>("POST", `/orgs/${orgId}/github/detect`, { installationId, ...v }));
  const read = async (r: string, ref?: string) => {
    setFound(null);
    if (!r) return;
    const d = await detect.mutateAsync({ repo: r, ...(ref ? { ref } : {}) }).catch(() => null);
    if (!d) return;
    const back = d.apps.find((a) => a.kind === "backend"), web = d.apps.filter((a) => a.kind === "frontend");
    setFound(d); setSkipped([]);
    setTarget(web.length ? "web" : back?.dir ?? ".");
    setF((x) => ({ ...x, stack: back?.stack ?? "other", ...(ref ? {} : { name: r.split("/")[1] }) }));
  };

  const web = found?.apps.filter((a) => a.kind === "frontend") ?? [], backends = found?.apps.filter((a) => a.kind === "backend") ?? [];
  const chosen = target === "web" ? web.filter((a) => !skipped.includes(a.dir)).slice(0, 5) : backends.filter((a) => a.dir === target);
  const stack = target === "web" ? "web-frontend" : chosen[0] && chosen[0].stack !== "other" ? chosen[0].stack : f.stack;
  const create = useAction(async () => {
    const taken: string[] = [];
    const apps: SetupApp[] = chosen.map((a) => {
      const name = appName(a.dir, taken); taken.push(name);
      return { dir: a.dir, name, framework: a.framework, roles: a.roles, ...(a.kind === "frontend" ? { loginPath: a.loginPath, publicDir: a.publicDir } : { healthPath: a.readyPath }) };
    });
    // Nothing recognised: the root of the repository, filled in by hand
    if (!apps.length) apps.push({ dir: ".", name: "app", framework: "", roles: [] });
    return api<{ project: Project }>("POST", `/orgs/${orgId}/projects`, {
      name: f.name.trim(), clientId: f.clientId || null, stack, repoUrl: `${github.data!.githubUrl}/${found!.repo}`,
      setup: { installationId, repo: found!.repo, branch: found!.ref, apps, ...(found!.deployChecks ? { deployChecks: found!.deployChecks } : {}) },
    });
  }, [keys.projects(orgId), keys.clients(orgId)]);

  if (github.isLoading) return <Loading />;
  if (!installations.length) {
    return (
      <>
        <p>Install VeriQ on the GitHub account that has the repository. You choose which repositories it can see, and it changes code only through pull requests you merge.</p>
        <div className="btn-row">
          <Button variant="primary" busy={start.isPending && start.variables === "install"} onClick={() => start.mutate("install")}>Install VeriQ on GitHub</Button>
          <Button busy={start.isPending && start.variables === "link"} onClick={() => start.mutate("link")}>Link an existing installation</Button>
        </div>
        <ErrorAlert error={start.error} />
      </>
    );
  }
  const other = found && projects.find((p) => p.githubRepo?.toLowerCase() === found.repo.toLowerCase());
  return (
    <form className="form" onSubmit={async (e) => { e.preventDefault(); const r = await create.mutateAsync(undefined).catch(() => null); if (r) nav(`/o/${orgId}/projects/${r.project.id}/setup`, { replace: true }); }}>
      <div className="form-grid">
        {installations.length > 1 && (
          <Field label="GitHub account">
            {(id) => (
              <select id={id} className="input" value={installationId ?? ""} onChange={(e) => { setAccount(Number(e.target.value)); setRepo(""); setFound(null); }}>
                {installations.map((i) => <option key={i.installationId} value={i.installationId}>{i.account}</option>)}
              </select>
            )}
          </Field>
        )}
        <Field label="Repository" hint={<>Not in the list? <button type="button" className="linklike" onClick={() => start.mutate("install")}>Choose what VeriQ can see on GitHub</button></>}>
          {(id) => (
            <select id={id} className="input" value={repo} required disabled={repos.isLoading || detect.isPending} onChange={(e) => { setRepo(e.target.value); void read(e.target.value); }}>
              <option value="">{repos.isLoading ? "Loading repositories…" : "Choose a repository"}</option>
              {(repos.data ?? []).map((r) => <option key={r.fullName} value={r.fullName} disabled={r.archived}>{r.fullName}{r.archived ? " (archived)" : ""}</option>)}
            </select>
          )}
        </Field>
        {found && (
          <Field label="Branch that deploys to staging" hint="VeriQ tests each push to it, and the pull request goes into it.">
            {(id) => (
              <select id={id} className="input" value={found.ref} onChange={(e) => void read(found.repo, e.target.value)}>
                {(found.branches.includes(found.ref) ? found.branches : [found.ref, ...found.branches]).map((b) => <option key={b}>{b}</option>)}
              </select>
            )}
          </Field>
        )}
      </div>
      <ErrorAlert error={repos.error ?? detect.error ?? start.error} />
      {detect.isPending && <Loading label="Reading the repository…" />}
      {found && (
        <>
          {other && <div className="alert warn">The project <Link to={`/o/${orgId}/projects/${other.id}`}>{other.name}</Link> is already connected to this repository. A repository holds one VeriQ setup: finishing this one replaces it.</div>}
          {found.apps.length ? (
            <fieldset className="wizard-apps">
              <legend>What to test</legend>
              {web.length > 0 && (
                <div>
                  {backends.length > 0 && <label className="check"><input type="radio" name="target" checked={target === "web"} onChange={() => setTarget("web")} /><span>{web.length > 1 ? "The dashboards" : "The dashboard"}</span></label>}
                  {target === "web" && web.map((a) => (
                    <label key={a.dir} className={backends.length ? "check nested" : "check"}>
                      <input type="checkbox" checked={!skipped.includes(a.dir)} onChange={(e) => setSkipped(e.target.checked ? skipped.filter((d) => d !== a.dir) : [...skipped, a.dir])} />
                      <span>{a.dir === "." ? found.repo.split("/")[1] : a.dir} <span className="muted small">{a.framework}{a.loginPath ? `, login page ${a.loginPath}` : ""}</span></span>
                    </label>
                  ))}
                </div>
              )}
              {backends.map((a) => (
                <label key={a.dir} className="check">
                  <input type="radio" name="target" checked={target === a.dir} onChange={() => setTarget(a.dir)} />
                  <span>{a.dir === "." ? found.repo.split("/")[1] : a.dir} <span className="muted small">{a.framework} API</span></span>
                </label>
              ))}
              {web.length > 0 && backends.length > 0 && <p className="hint">A project tests either the API or the dashboards.</p>}
            </fieldset>
          ) : <div className="alert warn">VeriQ didn't recognise an app in this branch. Pick another branch, or choose the stack yourself.</div>}
          <div className="form-grid">
            <Field label="Project name">{(id) => <Input id={id} value={f.name} required maxLength={120} onChange={(e) => setF({ ...f, name: e.target.value })} />}</Field>
            <Field label="Client" hint="Give a frontend and its backend the same client.">
              {(id) => (
                <select id={id} className="input" value={f.clientId} required={scoped} onChange={(e) => setF({ ...f, clientId: e.target.value })}>
                  <option value="" disabled={scoped}>{scoped ? "Choose a client" : "No client"}</option>
                  {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              )}
            </Field>
            {target !== "web" && (!chosen[0] || chosen[0].stack === "other") && (
              <Field label="Stack">{(id) => <select id={id} className="input" value={f.stack} onChange={(e) => setF({ ...f, stack: e.target.value })}>{STACKS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>}</Field>
            )}
          </div>
          <ErrorAlert error={create.error} />
          <div className="btn-row"><Button variant="primary" type="submit" busy={create.isPending} disabled={!!found.apps.length && !chosen.length}>Create project and continue</Button></div>
        </>
      )}
    </form>
  );
}

// ─── 2. Address ──────────────────────────────────────────────────────────────

function AddressStep({ project, apps }: { project: Project; apps: SetupApp[] }) {
  const { orgId } = useCurrentOrg();
  const frontend = isFrontend(project.stack);
  const [f, setF] = useState<Record<string, { url: string; loginPath: string }>>(() => Object.fromEntries(apps.map((a) => [a.dir, { url: "", loginPath: a.loginPath ?? "/login" }])));
  const [checks, setChecks] = useState<SetupRow[]>([]);
  const set = (dir: string, v: Partial<{ url: string; loginPath: string }>) => { setF({ ...f, [dir]: { ...f[dir], ...v } }); setChecks([]); };
  const save = useAction((anyway: boolean) => api<{ saved: boolean; checks: SetupRow[] }>("POST", `/orgs/${orgId}/projects/${project.id}/setup/addresses`, {
    anyway, addresses: apps.map((a) => ({ dir: a.dir, url: f[a.dir].url.trim(), ...(frontend ? { loginPath: f[a.dir].loginPath.trim() } : {}) })),
  }), [keys.wizard(orgId, project.id), keys.envs(orgId, project.id), keys.project(orgId, project.id)]);
  const send = async (anyway: boolean) => { setChecks([]); const r = await save.mutateAsync(anyway).catch(() => null); if (r && !r.saved) setChecks(r.checks); };
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); void send(false); }}>
      <p>Where is staging? VeriQ opens each address once to see that it answers.</p>
      {apps.map((a) => {
        const c = checks.find((x) => x.id === a.dir);
        return (
          <div key={a.dir} className="wizard-address">
            <div className="where">
              <Field label={frontend ? `Address of ${a.name}` : "API address"} hint={frontend ? undefined : "Without the route prefix, e.g. https://api-staging.example.com"}>
                {(id) => <Input id={id} type="url" required placeholder={frontend ? `https://staging-${a.name}.example.com` : "https://api-staging.example.com"} value={f[a.dir].url} onChange={(e) => set(a.dir, { url: e.target.value })} />}
              </Field>
              {frontend && <Field label={`Login page of ${a.name}`}>{(id) => <Input id={id} required value={f[a.dir].loginPath} onChange={(e) => set(a.dir, { loginPath: e.target.value })} />}</Field>}
            </div>
            {c && (
              <div className={`alert ${c.status === "fail" ? "error" : c.status === "warn" ? "warn" : "ok"}`} role={c.status === "fail" ? "alert" : undefined}>
                {c.detail}{c.fix && <> {c.fix}</>}
              </div>
            )}
          </div>
        );
      })}
      <ErrorAlert error={save.error} />
      {save.isPending && <p className="small muted" role="status">Opening {apps.length > 1 ? "the addresses" : "the address"}. A server that sleeps when idle can take over a minute.</p>}
      <div className="btn-row">
        <Button variant="primary" type="submit" busy={save.isPending}>Check and continue</Button>
        {checks.some((c) => c.status === "fail") && <Button type="button" onClick={() => void send(true)}>Save anyway</Button>}
      </div>
      <p className="small muted">Not hosted anywhere yet? VeriQ can start the app inside GitHub for each test: <Link to={`/o/${orgId}/projects/${project.id}/ci`}>set that up in CI setup</Link>.</p>
    </form>
  );
}

// ─── 3. Test accounts ────────────────────────────────────────────────────────

interface AccountRow { id: number; identifier: string; secret: string; role: string; device: string }
let rowId = 0;
const newRow = (): AccountRow => ({ id: ++rowId, identifier: "", secret: "", role: "", device: "" });
const filled = (r: AccountRow) => !!(r.identifier || r.secret || r.role || r.device);
/** What each account of an API is for; the order they are asked in */
const API_ACCOUNTS = ["a customer, e.g. a merchant", "same role, but another customer", "an admin"];

function Accounts({ project, env, roles, onChange }: { project: Project; env: Environment; roles: string[]; onChange: (env: string, v: { saved: number; unsaved: boolean }) => void }) {
  const { orgId } = useCurrentOrg();
  const nav = useNavigate();
  const base = `/orgs/${orgId}/projects/${project.id}/environments/${env.id}`;
  const q = useCredentials(orgId, project.id, env.id);
  const have = q.data ?? [], apiOnly = !env.webApps.length;
  // An API starts with two: comparing two customers is its most telling check
  const [starter, setStarter] = useState(() => apiOnly ? [newRow(), newRow()] : [newRow()]);
  const [added, setAdded] = useState<AccountRow[]>([]);
  const [rows, setRows] = have.length ? [added, setAdded] : [starter, setStarter];
  const unsaved = rows.some(filled);
  useEffect(() => { onChange(env.id, { saved: have.length, unsaved }); }, [env.id, have.length, unsaved]);

  const refresh = [keys.creds(orgId, project.id, env.id), keys.envs(orgId, project.id), keys.setup(orgId, project.id, env.id)];
  const loginAs = useAction((v: { app?: string; account: string }) => api("PATCH", base, { webApps: env.webApps.map((a) => (!v.app || a.name === v.app ? { ...a, account: v.account } : a)) }), refresh);
  const save = useAction(async () => {
    const names = have.map((c) => c.name);
    let error: unknown;
    const left: AccountRow[] = [];
    for (const r of rows.filter(filled)) {
      if (error) { left.push(r); continue; }
      const name = accountName(r.role, names);
      try {
        await api("POST", `${base}/credentials`, { name, role: r.role.trim(), identifier: r.identifier.trim(), secret: r.secret, device: r.device.trim() || null });
        names.push(name);
      } catch (e) { error = e; left.push(r); }
    }
    if (!have.length && names.length && !apiOnly) {
      // The first account is the one the dashboards log in with, until another is picked
      await api("PATCH", base, { webApps: env.webApps.map((a) => ({ ...a, account: names[0] })) });
      // Proven domain: try the login now, once. Its result shows below
      if (env.verifiedAt) await api("POST", `${base}/setup-check`).catch(() => {});
    }
    // What was saved is in the list now; a row that was refused stays to be corrected
    setStarter(left.length ? left : apiOnly ? [newRow(), newRow()] : [newRow()]); setAdded(left);
    return { error };
  }, refresh);
  const remove = useAction(async (c: { id: string; name: string }) => {
    await api("DELETE", `${base}/credentials/${c.id}`);
    const other = have.find((x) => x.id !== c.id);
    if (other && env.webApps.some((a) => a.account === c.name)) await api("PATCH", base, { webApps: env.webApps.map((a) => (a.account === c.name ? { ...a, account: other.name } : a)) });
  }, refresh);
  const set = (id: number, v: Partial<AccountRow>) => setRows(rows.map((r) => (r.id === id ? { ...r, ...v } : r)));
  const listId = `roles-${env.id}`;
  const row = (r: AccountRow, i: number) => {
    const n = have.length + i, needed = filled(r) || (!unsaved && i === 0);
    return (
      <fieldset key={r.id} className="wizard-account">
        <legend>Account {n + 1}{apiOnly && API_ACCOUNTS[n] && <span className="muted">: {API_ACCOUNTS[n]}</span>}</legend>
        <div className="form-grid">
          <Field label="Login email or phone">{(id) => <Input id={id} required={needed} maxLength={254} autoComplete="off" value={r.identifier} onChange={(e) => set(r.id, { identifier: e.target.value })} />}</Field>
          <Field label="Password">{(id) => <Input id={id} type="password" required={needed} autoComplete="new-password" value={r.secret} onChange={(e) => set(r.id, { secret: e.target.value })} />}</Field>
          <Field label="Role in your app">{(id) => <Input id={id} required={needed} maxLength={60} list={listId} value={r.role} onChange={(e) => set(r.id, { role: e.target.value })} />}</Field>
          {apiOnly && <Field label="Device (optional)">{(id) => <Input id={id} maxLength={40} value={r.device} onChange={(e) => set(r.id, { device: e.target.value })} />}</Field>}
        </div>
        {(have.length > 0 || rows.length > 1) && <button type="button" className="linklike" aria-label={`Remove account ${n + 1}`} onClick={() => setRows(rows.filter((x) => x.id !== r.id))}>Remove</button>}
      </fieldset>
    );
  };
  return (
    <section className="wizard-accounts" id={`accounts-${env.id}`} aria-label={`Accounts for ${env.name}`}>
      <h3>{env.webApps.map((a) => a.name).join(", ") || "API"} <span className="muted small">{env.domain}</span></h3>
      {apiOnly && (
        <>
          <p>VeriQ logs in to the API itself, without a browser, and calls its routes with each account: does a role reach only what it may, and can one customer read another's data?</p>
          <p className="small muted">Accounts saved for your frontend's project aren't used here. Give this one accounts of its own: if your app allows one login at a time, two projects sharing an account sign each other out.</p>
        </>
      )}
      {(roles.length > 0 || apiOnly) && (
        <ul className="wizard-hints small muted">
          {roles.length > 0 && <li>Roles in your code: {roles.join(", ")}</li>}
          {apiOnly && <li>Device: only if your login request sends one, e.g. <code>admin</code> or <code>merchant</code></li>}
        </ul>
      )}
      {have.map((c) => (
        <p key={c.id} className="small">
          <span className="status passed">Saved</span> {c.identifier} <span className="muted">{c.role}{c.device ? `, device ${c.device}` : ""}</span>{" "}
          <button type="button" className="linklike" disabled={remove.isPending} aria-label={`Remove ${c.identifier}`} onClick={() => remove.mutate(c)}>Remove</button>
        </p>
      ))}
      {have.length > 1 && env.webApps.map((a) => (
        <Field key={a.name} label={`${a.name} logs in as`}>
          {(id) => <select id={id} className="input" value={a.account ?? ""} disabled={loginAs.isPending} onChange={(e) => loginAs.mutate({ app: a.name, account: e.target.value })}>{have.map((c) => <option key={c.id} value={c.name}>{c.identifier} ({c.role})</option>)}</select>}
        </Field>
      ))}
      {apiOnly && have.length > 0 && !tenantPair(have) && <div className="alert warn">Two accounts with the same role, from two different customers, let VeriQ check that one can't read the other's data. Add the second one.</div>}
      {q.isLoading ? <Loading /> : (
        <form className="form" autoComplete="off" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
          <datalist id={listId}>{roles.map((r) => <option key={r} value={r} />)}</datalist>
          {rows.map(row)}
          <ErrorAlert error={save.error ?? save.data?.error} />
          <div className="btn-row">
            {rows.length > 0 && <Button type="submit" variant="primary" busy={save.isPending}>{rows.length > 1 ? "Save accounts" : "Save account"}</Button>}
            <Button type="button" onClick={() => setRows([...rows, newRow()])}>Add another account</Button>
          </div>
        </form>
      )}
      <ErrorAlert error={q.error ?? remove.error ?? loginAs.error} />
      {have.length > 0 && !apiOnly && (env.verifiedAt
        ? <SetupCheckPanel env={env} onEdit={() => nav(`/o/${orgId}/projects/${project.id}/environments`)} />
        : <details><summary>Try the login now</summary><p className="small muted">VeriQ logs in only to a site you have proven is yours. Otherwise the first run after the merge logs in, and says so if it can't.</p><VerifyPanel env={env} /></details>)}
    </section>
  );
}

// ─── 4. Pull request ─────────────────────────────────────────────────────────

function PullRequestStep({ project, state, envs }: { project: Project; state: ProjectSetupState; envs: Environment[] }) {
  const { orgId } = useCurrentOrg();
  const { setup } = state, frontend = isFrontend(project.stack);
  const provable = frontend ? setup.apps.filter((a) => a.publicDir && !envs.find((e) => e.id === a.environmentId)?.verifiedAt) : [];
  const [proof, setProof] = useState(true);
  const [checks, setChecks] = useState(setup.deployChecks ?? DEFAULT_DEPLOY_CHECKS);
  const valid = DEPLOY_CHECKS_RE.test(checks.trim());
  const open = useAction(() => api<GitHubConnectResult>("POST", `/orgs/${orgId}/projects/${project.id}/github/connect`, {
    installationId: setup.installationId, repo: setup.repo, stagingBranch: setup.branch, environmentId: envs[0]?.id ?? null,
    ...(frontend ? { environmentIds: envs.map((e) => e.id), deployChecks: checks.trim(), verificationFiles: proof && provable.length > 0 } : {}),
  }), [keys.wizard(orgId, project.id), keys.githubConnection(orgId, project.id), keys.apiKeys(orgId, project.id), keys.project(orgId, project.id)]);
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); open.mutate(undefined); }}>
      <p>VeriQ opens a pull request into <b className="mono">{setup.branch}</b> of <b className="mono">{setup.repo}</b> with its workflow and <code>qa.config.ts</code>, and stores its key as a repository secret. Nothing changes until you merge.</p>
      {provable.length > 0 && (
        <label className="check">
          <input type="checkbox" checked={proof} onChange={(e) => setProof(e.target.checked)} />
          <span>Also prove the {provable.length > 1 ? "domains are" : "domain is"} yours <span className="muted small">adds a small public file to {provable.map((a) => a.publicDir).join(" and ")}, so VeriQ may start runs itself (Run now, schedules)</span></span>
        </label>
      )}
      {frontend && (
        <details>
          <summary>Which deploy to wait for</summary>
          <Field label="Deploy checks to wait for" hint="After a push, VeriQ waits for the checks with this name on the commit before it tests. * matches anything." error={valid ? undefined : "Letters, digits, spaces and : * ? . , / ( ) @ + # - only"}>
            {(id) => <Input id={id} required value={checks} onChange={(e) => setChecks(e.target.value)} />}
          </Field>
        </details>
      )}
      <ErrorAlert error={open.error} />
      <div className="btn-row"><Button variant="primary" type="submit" busy={open.isPending} disabled={frontend && !valid}>Open setup pull request</Button></div>
    </form>
  );
}

// ─── After it: up to the first run ───────────────────────────────────────────

/** A run normally arrives within this time of the merge; after it, the GitHub job's log is the place to look */
const LATE_MS = 15 * 60_000;

function Progress({ project, state, envs }: { project: Project; state: ProjectSetupState; envs: Environment[] }) {
  const { orgId } = useCurrentOrg();
  const nav = useNavigate(), toast = useToast();
  const github = useGitHub(orgId).data?.githubUrl;
  const { runs, setup } = state, c = state.connection!;
  const merged = c.pullRequest === "merged" || runs.length > 0;
  const first = envs.length ? envs.map((e) => ({ env: e, run: runs.find((r) => r.environmentId === e.id) })) : [];
  const all = first.length > 0 && first.every((x) => x.run);
  const base = `/o/${orgId}/projects/${project.id}`;
  // When this page first saw the merge: the wait for the first run counts from there
  const [since, setSince] = useState<number | null>(null);
  useEffect(() => { if (merged) setSince((s) => s ?? Date.now()); }, [merged]);
  const late = merged && !all && since !== null && Date.now() - since > LATE_MS;

  // The proof is live once the merge is deployed: look for it now and then while the page is open
  const waiting = envs.filter((e) => !e.verifiedAt && setup.apps.some((a) => a.environmentId === e.id && a.publicDir));
  const verify = useAction((id: string) => api("POST", `/orgs/${orgId}/projects/${project.id}/environments/${id}/verify`), [keys.envs(orgId, project.id)]);
  const ids = waiting.map((e) => e.id).join();
  useEffect(() => {
    if (!merged || !ids) return;
    const look = () => { for (const id of ids.split(",")) verify.mutateAsync(id).catch(() => {}); };
    look();
    const t = setInterval(look, 60_000);
    return () => clearInterval(t);
    // verify is stable in what it does; only the merge and the open domains matter
  }, [merged, ids]);
  const finish = useAction(() => api("DELETE", `/orgs/${orgId}/projects/${project.id}/setup`), [keys.project(orgId, project.id), keys.projects(orgId)]);

  const row = (done: boolean, title: string, detail: ReactNode, warn = false) => (
    <li className={done ? "done" : "next"}>
      <span className="onb-mark" aria-hidden="true">{done ? "✓" : ""}</span>
      <div><span className="onb-title">{title}</span><span className="sr-only">{done ? " (done)" : " (waiting)"}</span><div className={warn ? "small alert warn" : "small muted"}>{detail}</div></div>
    </li>
  );
  const pr = c.pullRequestUrl && <a href={c.pullRequestUrl} target="_blank" rel="noreferrer">pull request</a>;
  return (
    <section className="panel" aria-labelledby="progress-h" data-testid="setup-progress">
      <div className="panel-head"><h2 id="progress-h">{all ? "Setup is complete" : "Waiting for the first run"}</h2></div>
      <ul className="onb-list" aria-live="polite">
        {c.pullRequest === "closed" && !merged
          ? row(false, "The pull request was closed without merging", <>Reopen the {pr} on GitHub and merge it, or connect the repository again in <Link to={`${base}/ci`}>CI setup</Link>.</>, true)
          : row(merged, merged ? "Pull request merged" : "Merge the pull request", merged ? <>VeriQ is on <b className="mono">{setup.branch}</b> of {c.repo}.</> : <>Review the {pr} and merge it on GitHub. This page notices by itself.</>)}
        {first.map(({ env, run }) => (
          <li key={env.id} className={run ? "done" : ""}>
            <span className="onb-mark" aria-hidden="true">{run ? "✓" : ""}</span>
            <div>
              <span className="onb-title">First run on {env.name}</span>
              <div className="small muted">
                {!run ? (merged ? "The merge started it in GitHub; it takes a few minutes." : "Starts with the merge.")
                  : <><RunStatusLabel status={run.status} /> {run.status === "env_error" ? `${run.envError} ` : run.issues ? `${plural(run.issues, "problem")} found. ` : "No problems found. "}<Link to={`${base}/runs/${run.id}`}>Open the run</Link></>}
              </div>
            </div>
          </li>
        ))}
        {setup.apps.some((a) => a.publicDir) && row(!waiting.length, waiting.length ? "Domain proof" : "Domain verified",
          waiting.length ? <>{waiting.map((e) => e.domain).join(" and ")}: checked every minute once the merge is deployed. Runs from GitHub don't need it. <Link to={`${base}/environments`}>Verify another way</Link></> : "VeriQ may start runs itself: Run now and schedules work.")}
      </ul>
      <div className="panel-body wizard-body">
        {late && <div className="alert warn">No result yet. The job's log on GitHub says why: <a href={`${github}/${c.repo}/actions/workflows/qa.yml`} target="_blank" rel="noreferrer">open the QA workflow</a>. If it waits for a deploy, check the name under <b>Deploy checks to wait for</b> in <Link to={`${base}/ci`}>CI setup</Link>.</div>}
        <div className="btn-row">
          <Button variant={all ? "primary" : undefined} busy={finish.isPending} onClick={async () => { if (await finish.mutateAsync(undefined).then(() => true).catch(() => false)) { toast("Setup finished"); nav(`${base}/${all ? "issues" : "runs"}`); } }}>{all ? "See the issues" : "Go to the project"}</Button>
          <Link className="btn" to={`/o/${orgId}/projects/new${project.clientId ? `?client=${project.clientId}` : ""}`}>Set up another repository</Link>
        </div>
        <ErrorAlert error={finish.error} />
      </div>
    </section>
  );
}

// ─── The page ────────────────────────────────────────────────────────────────

function ProjectSetupPage({ projectId }: { projectId: string }) {
  const { orgId } = useCurrentOrg();
  const project = useProject(orgId, projectId), setup = useSetup(orgId, projectId), envs = useEnvironments(orgId, projectId);
  const [accountsDone, setAccountsDone] = useState(false);
  const [accounts, setAccounts] = useState<Record<string, { saved: number; unsaved: boolean }>>({});
  const error = project.error ?? setup.error ?? envs.error;
  if (error instanceof ApiError && error.status === 404) return <NotFoundPage what="setup" />;
  if (error) return <div className="page"><ErrorAlert error={error} /></div>;
  if (!project.data || !setup.data || !envs.data) return <Loading />;
  const p = project.data, s = setup.data, apps = s.setup.apps;
  const mine = envs.data.filter((e) => apps.some((a) => a.environmentId === e.id));
  const missing = apps.filter((a) => !mine.some((e) => e.id === a.environmentId));
  const at = s.connection ? 5 : missing.length ? 2 : !accountsDone ? 3 : 4;
  return (
    <div className="page">
      <Head title={`Set up ${p.name}`} sub="You can leave this page and come back; the project keeps where you are." to={`/o/${orgId}/projects/${p.id}`} link={p.name} />
      <ol className="wizard" aria-label="Setup steps">
        <Step n={1} at={at} done={<><span className="mono">{s.setup.repo}</span>, branch <span className="mono">{s.setup.branch}</span></>}>{null}</Step>
        <Step n={2} at={at} done={mine.map((e) => e.domain).join(", ")}><AddressStep key={missing.map((a) => a.dir).join()} project={p} apps={missing} /></Step>
        <Step n={3} at={at} done={at < 5 && <button type="button" className="linklike" onClick={() => setAccountsDone(false)}>Change</button>}>
          <p>Accounts on staging that VeriQ may log in with, as many as you like. Passwords are encrypted and never shown again.</p>
          {mine.map((e) => <Accounts key={e.id} project={p} env={e} roles={[...new Set(apps.filter((a) => a.environmentId === e.id).flatMap((a) => a.roles))]} onChange={(id, v) => setAccounts((x) => ({ ...x, [id]: v }))} />)}
          <div className="btn-row">{mine.some((e) => accounts[e.id]?.unsaved)
            ? <><Button disabled>Continue</Button><span className="small muted">Save the accounts you typed first, or clear them.</span></>
            : mine.every((e) => accounts[e.id]?.saved)
            ? <Button variant="primary" onClick={() => setAccountsDone(true)}>Continue</Button>
            : <><Button onClick={() => setAccountsDone(true)}>Continue without {mine.some((e) => accounts[e.id]?.saved) ? "the others" : "an account"}</Button><span className="small muted">VeriQ then sees only what a visitor sees.</span></>}</div>
        </Step>
        <Step n={4} at={at} done={s.connection?.pullRequestUrl ? <a href={s.connection.pullRequestUrl} target="_blank" rel="noreferrer">Open it on GitHub</a> : "The repository was already up to date"}><PullRequestStep project={p} state={s} envs={mine} /></Step>
      </ol>
      {s.connection && <Progress project={p} state={s} envs={mine} />}
    </div>
  );
}

const Head = ({ title, sub, to, link }: { title: string; sub: ReactNode; to: string; link: string }) => (
  <div>
    <div className="crumbs"><Link to={to}>{link}</Link></div>
    <div className="page-head"><div><h1>{title}</h1><p className="sub">{sub}</p></div></div>
  </div>
);

export function SetupPage() {
  const { orgId, role } = useCurrentOrg();
  const { projectId } = useParams();
  const github = useGitHub(orgId);
  if (role !== "owner" && role !== "admin") return <div className="page"><p>An owner or admin sets up a project from its repository.</p></div>;
  if (projectId) return <ProjectSetupPage key={projectId} projectId={projectId} />;
  const byHand = <Link to={`/o/${orgId}/projects?new=1`}>Set it up by hand</Link>;
  return (
    <div className="page">
      <Head title="New project" sub={<>Pick the repository and VeriQ fills in what it can. {byHand} instead.</>} to={`/o/${orgId}/projects`} link="Projects" />
      {github.data && !github.data.enabled ? <div className="alert">This VeriQ server isn't connected to GitHub. {byHand}.</div> : (
        <ol className="wizard" aria-label="Setup steps">
          <Step n={1} at={1}><RepositoryStep /></Step>
          {[2, 3, 4].map((n) => <Step key={n} n={n} at={1}>{null}</Step>)}
        </ol>
      )}
    </div>
  );
}

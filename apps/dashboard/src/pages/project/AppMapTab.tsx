/**
 * App map: what VeriQ knows about the project, in one place: where it runs, the API's routes and
 * who may call them, each dashboard's pages, the roles and their test accounts, the checks that
 * ran, and what VeriQ doesn't know yet. The same map downloads as JSON, the input for planning tests.
 */
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type { AppMap, CodeRule } from "@qa/shared";
import { api } from "../../api/client";
import { useCurrentOrg } from "../../lib/org";
import { ErrorAlert, Input, Loading, When } from "../../components/ui";

const ACCESS_LABEL = { public: "Anyone", login: "Any logged-in user", roles: "Only some roles" } as const;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function download(map: AppMap) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(map, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${map.project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project"}-app-map.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Routes({ api: a }: { api: NonNullable<AppMap["api"]> }) {
  const [text, setText] = useState("");
  const [access, setAccess] = useState<"" | keyof typeof ACCESS_LABEL>("");
  const shown = useMemo(() => {
    const t = text.trim().toLowerCase();
    return a.routes.filter((r) => (!access || r.access === access) && (!t || `${r.method} ${r.path} ${r.module} ${r.roles.join(" ")}`.toLowerCase().includes(t)));
  }, [a.routes, text, access]);
  return (
    <section className="panel" aria-labelledby="am-api">
      <div className="panel-head">
        <div>
          <h2 id="am-api" style={{ margin: 0 }}>API routes</h2>
          <p className="small muted" style={{ margin: 0 }}>
            From the run from CI of <When at={a.from.uploadedAt} />{a.from.commit && <> (commit <span className="mono">{a.from.commit.slice(0, 7)}</span>)</>}: {plural(a.counts.public, "route")} open to anyone,
            {" "}{plural(a.counts.login, "route")} for any logged-in user, {plural(a.counts.roles, "route")} for some roles only. Login: <span className="mono">{a.login.path}</span>.
          </p>
        </div>
        <div className="btn-row">
          <label className="sr-only" htmlFor="am-q">Find a route</label>
          <Input id="am-q" value={text} onChange={(e) => setText(e.target.value)} placeholder="Find a route, module or role" style={{ width: 240 }} />
          <label className="sr-only" htmlFor="am-access">Who may call</label>
          <select id="am-access" className="input" style={{ width: "auto" }} value={access} onChange={(e) => setAccess(e.target.value as typeof access)}>
            <option value="">Everyone</option>
            {Object.entries(ACCESS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </div>
      </div>
      <div className="table-wrap">
        <table className="table" aria-label="API routes">
          <thead><tr><th>Route</th><th>Module</th><th>Who may call it</th></tr></thead>
          <tbody>
            {shown.slice(0, 500).map((r) => (
              <tr key={`${r.method} ${r.path}`}>
                <td>
                  <span className="mono">{r.method} {r.path}</span>{r.multipart && <> <span className="tag">file upload</span></>}
                  {(r.fields || r.answer || r.rules) && (
                    <details className="small">
                      <summary>{r.fields || r.answer ? "Fields" : ""}{r.rules && `${r.fields || r.answer ? " and " : ""}${plural(r.rules.length, "rule")}`}</summary>
                      {r.fields && <p>Takes: {r.fields.map((f) => `${f.name} (${f.type}${f.required ? ", required" : ""})`).join(", ")}</p>}
                      {r.answer && <p>Answers with: {r.answer.map((f) => `${f.path} (${f.type})`).join(", ")}</p>}
                      {r.rules && <CodeRules rules={r.rules} />}
                    </details>
                  )}
                </td>
                <td>{r.module}</td>
                <td>{r.access === "roles" ? <>Roles: {r.roles.join(", ")}</> : ACCESS_LABEL[r.access]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {shown.length > 500 && <p className="small muted panel-body" style={{ margin: 0 }}>Showing 500 of {shown.length}. Find a route to narrow it, or download the map.</p>}
      {!shown.length && <p className="small muted panel-body" style={{ margin: 0 }}>No route matches.</p>}
    </section>
  );
}

/** What the code refuses, and where it says so */
function CodeRules({ rules }: { rules: CodeRule[] }) {
  return <><p>Its code refuses:</p><ul className="bullets">{rules.map((r, i) => <li key={i}><code>{r.when}</code>{(r.status || r.says) && <>: {r.status}{r.status && r.says && " "}{r.says && `"${r.says}"`}</>} <span className="muted mono">{r.at}</span></li>)}</ul></>;
}

export function AppMapTab() {
  const { orgId } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const q = useQuery({ queryKey: ["org", orgId, "project", projectId, "app-map"], queryFn: () => api<AppMap>("GET", `/orgs/${orgId}/projects/${projectId}/app-map`) });
  const base = `/o/${orgId}/projects/${projectId}`;
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorAlert error={q.error} />;
  const m = q.data!;
  const pages = m.dashboards.reduce((n, d) => n + d.pages.length, 0);
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 16 }}>
      <section className="panel" aria-labelledby="am-h">
        <div className="panel-head">
          <div>
            <h2 id="am-h" style={{ margin: 0 }}>App map</h2>
            <p className="small muted" style={{ margin: 0 }}>
              What VeriQ knows about {m.project.name}, from its environments, the route list sent by CI and the pages its checks visited in counted runs of the last 30 days.
              Test plans start from this map; the JSON is the same map, for tools.
            </p>
          </div>
          <button type="button" className="btn" onClick={() => download(m)}>Download JSON</button>
        </div>
        <div className="panel-body">
          <p style={{ margin: 0 }} data-testid="app-map-summary">
            {plural(m.environments.length, "environment")} · {m.api ? plural(m.api.counts.total, "API route") : "API routes not known"} · {plural(m.dashboards.length, "dashboard")} · {plural(pages, "page")} seen · {plural(m.roles.length, "role")} · {plural(m.checks.length, "check")} run
          </p>
        </div>
      </section>

      <section className="panel" aria-labelledby="am-gaps">
        <div className="panel-head"><h2 id="am-gaps" style={{ margin: 0 }}>What VeriQ doesn't know yet</h2></div>
        <div className="panel-body">
          {!m.gaps.length ? <p className="small" style={{ margin: 0 }}>Nothing missing: the map covers every part VeriQ looks at.</p> : (
            <ul className="setup-rows" data-testid="app-map-gaps">
              {m.gaps.map((g) => (
                <li key={g.id} className="setup-row" data-testid={`gap-${g.id}`}>
                  <span className="status setup-warn">To add</span>
                  <div><b>{g.text}</b><p className="small">{g.fix}</p></div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {m.api && <Routes api={m.api} />}

      {m.dashboards.map((d) => (
        <section key={d.name} className="panel" aria-labelledby={`am-d-${d.name}`} data-testid={`app-map-dashboard-${d.name}`}>
          <div className="panel-head">
            <div>
              <h2 id={`am-d-${d.name}`} style={{ margin: 0 }}>Dashboard: {d.name}</h2>
              <p className="small muted" style={{ margin: 0 }}>Login at <span className="mono">{d.loginPath}</span>{d.account ? <> as {d.account}</> : " with the first test account"} · {plural(d.pages.length, "page")} seen</p>
            </div>
          </div>
          {d.pages.length ? (
            <div className="table-wrap">
              <table className="table" aria-label={`Pages of ${d.name}`}>
                <thead><tr><th>Page</th><th>Last answer</th><th>Last seen</th></tr></thead>
                <tbody>
                  {d.pages.map((p) => (
                    <tr key={p.path}>
                      <td>
                        <span className="mono">{p.path}{p.template !== p.path && <span className="muted"> ({p.template})</span>}</span>
                        {(p.labels || p.rules) && (
                          <details className="small">
                            <summary>What it shows</summary>
                            {(["headings", "buttons", "fields", "columns"] as const).map((k) => (p.labels?.[k].length ?? 0) > 0 && <p key={k}>{k[0].toUpperCase() + k.slice(1)}: {p.labels![k].join(", ")}</p>)}
                            {p.rules && <CodeRules rules={p.rules} />}
                          </details>
                        )}
                      </td>
                      <td>{p.status ?? "—"}</td>
                      <td className="small"><When at={p.lastSeen} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="small muted panel-body" style={{ margin: 0 }}>No pages seen yet. <Link to={`${base}/runs`}>Run the checks</Link> once and they show here.</p>}
        </section>
      ))}

      <section className="panel" aria-labelledby="am-roles">
        <div className="panel-head"><h2 id="am-roles" style={{ margin: 0 }}>Roles and test accounts</h2></div>
        {m.roles.length ? (
          <div className="table-wrap">
            <table className="table" aria-label="Roles">
              <thead><tr><th>Role</th><th>Test accounts</th><th>Routes only for it</th></tr></thead>
              <tbody>
                {m.roles.map((r) => (
                  <tr key={r.role}>
                    <td><b>{r.role}</b></td>
                    <td>{r.accounts.length ? r.accounts.map((a) => `${a.name} (${a.environment})`).join(", ") : <span className="muted">None</span>}</td>
                    <td>{r.routes}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="small muted panel-body" style={{ margin: 0 }}>No roles known yet: add test accounts on <Link to={`${base}/environments`}>Environments</Link>.</p>}
      </section>

      <section className="panel" aria-labelledby="am-checks">
        <div className="panel-head"><h2 id="am-checks" style={{ margin: 0 }}>Checks that ran</h2></div>
        {m.checks.length ? (
          <div className="table-wrap">
            <table className="table" aria-label="Checks that ran">
              <thead><tr><th>Check</th><th>Last result</th><th>Last run</th></tr></thead>
              <tbody>
                {m.checks.map((c) => (
                  <tr key={c.plugin}>
                    <td>{c.name} <span className="muted small mono">{c.plugin}</span></td>
                    <td><span className={`status ${c.lastStatus}`}>{c.lastStatus[0].toUpperCase() + c.lastStatus.slice(1)}</span></td>
                    <td className="small"><When at={c.lastRunAt} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="small muted panel-body" style={{ margin: 0 }}>No counted run in the last 30 days.</p>}
      </section>
    </div>
  );
}

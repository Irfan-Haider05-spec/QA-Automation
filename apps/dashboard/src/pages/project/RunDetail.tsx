import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useRun } from "../../api/queries";
import type { Finding, Severity } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { ErrorAlert, IssueStatusLabel, Loading, RunStatusLabel, SeverityLabel, When } from "../../components/ui";
import { fmtDate, fmtDuration } from "../../lib/format";
import { gitLinks } from "../../lib/ci";
import { Trigger } from "./RunsTab";
import { NotFoundPage } from "../NotFound";
import { ApiError } from "../../api/client";
import { checkInfo } from "@qa/shared";
import { Linked } from "../../components/ReportView";

const SEVS: Severity[] = ["critical", "high", "medium", "low", "info"];

const PLUGIN_LABEL = { passed: "Passed", failed: "Failed", skipped: "Skipped", errored: "Errored" } as const;

/** How the check that found a problem works, in plain words */
export function FoundBy({ plugin }: { plugin: string }) {
  const c = checkInfo(plugin);
  return (
    <div className="found-by">
      <h3>How it was found</h3>
      <p className="small"><b>{c.name}</b> <span className="muted">({c.kind === "source" ? "reads the code" : "tests the deployed app"})</span>. {c.how}</p>
    </div>
  );
}

const httpUrl = (u: unknown): string | null => (typeof u === "string" && /^https?:\/\//i.test(u) ? u : null);
const lines = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : []);

/** A finding's evidence, in the order a developer uses it: where, how to see it, how to fix it, then the raw material */
export function Evidence({ e, screenshot }: { e: Record<string, any> | null; screenshot?: { name: string; downloadUrl: string } | null }) {
  if (!e) return null;
  const elements: Array<{ selector: string; html?: string; page?: string }> = Array.isArray(e.elements) ? e.elements : [];
  const url = httpUrl(e.url);
  const steps = lines(e.steps), errors = lines(e.console), requests = lines(e.requests);
  const docs = httpUrl(e.docsUrl);
  const where = Boolean(e.app || url || e.account || e.browser || (Array.isArray(e.pages) && e.pages.length));
  return (
    <div style={{ display: "grid", gap: 10 }} data-testid="evidence">
      {where && (
        <div data-testid="evidence-where">
          <h3>Where</h3>
          <dl className="kv">
            {e.app && <><dt>App</dt><dd>{String(e.app)}</dd></>}
            {url ? <><dt>Page</dt><dd className="mono"><a href={url} target="_blank" rel="noreferrer">{url}</a></dd></> : e.url ? <><dt>Page</dt><dd className="mono">{String(e.url)}</dd></> : null}
            {e.account && <><dt>Logged in as</dt><dd>{String(e.account)}</dd></>}
            {e.browser && <><dt>Browser</dt><dd>{String(e.browser)}</dd></>}
          </dl>
          {Array.isArray(e.pages) && e.pages.length > 0 && (
            <p className="small">On {e.pages.length} page{e.pages.length === 1 ? "" : "s"}: <span className="mono">{e.pages.slice(0, 12).join(", ")}{e.pages.length > 12 ? " …" : ""}</span></p>
          )}
          {elements.map((el, i) => (
            <div key={i} className="small" style={{ marginTop: 6 }}>
              <div>Element{el.page ? <> on <span className="mono">{el.page}</span></> : null}: <span className="mono">{el.selector}</span></div>
              {el.html && <pre className="code" tabIndex={0} aria-label="Element markup">{el.html}</pre>}
            </div>
          ))}
        </div>
      )}
      {steps.length > 0 && (
        <div data-testid="evidence-steps"><h3>Steps to reproduce</h3><ol className="small steps">{steps.map((s, i) => <li key={i}><Linked text={s} /></li>)}</ol></div>
      )}
      {e.veriq?.remediation && <div data-testid="evidence-fix"><h3>How to fix</h3><p className="small" style={{ whiteSpace: "pre-line" }}><Linked text={e.veriq.remediation} /></p></div>}
      {errors.length > 0 && (
        <div data-testid="evidence-console"><h3>Browser errors</h3><pre className="code" tabIndex={0} aria-label="Browser errors">{errors.join("\n")}</pre></div>
      )}
      {requests.length > 0 && (
        <div data-testid="evidence-requests"><h3>Failed requests</h3><pre className="code" tabIndex={0} aria-label="Failed requests">{requests.join("\n")}</pre></div>
      )}
      {(e.image || screenshot) && (
        <div data-testid="evidence-screenshot">
          <h3>Screenshot</h3>
          {screenshot
            ? <p className="small"><a href={screenshot.downloadUrl} target="_blank" rel="noreferrer">Open the screenshot</a> <span className="muted">({screenshot.name})</span></p>
            : <p className="small muted">Saved with the run's report ({String(e.image)}): in the CI report artifact for a run from CI. It opens here when the VeriQ server has evidence storage (ARTIFACT_BUCKET).</p>}
        </div>
      )}
      <dl className="kv">
        {e.veriq?.confidence && <><dt>Confidence</dt><dd>{e.veriq.confidence}</dd></>}
        {Array.isArray(e.veriq?.cwe) && e.veriq.cwe.length > 0 && <><dt>Standards</dt><dd>{e.veriq.cwe.join(", ")}</dd></>}
        {e.veriq?.flaky && <><dt>Stability</dt><dd>Flaky — excluded from the gate</dd></>}
        {e.veriq?.advisory && <><dt>Gate</dt><dd>Advisory — the check is in beta or made advisory; reported, not counted</dd></>}
        {e.status !== undefined && <><dt>Status</dt><dd>{String(e.status)}</dd></>}
        {e.file && <><dt>Source</dt><dd className="mono">{e.file}{e.line ? `:${e.line}` : ""}</dd></>}
        {docs && <><dt>Reference</dt><dd><a href={docs} target="_blank" rel="noreferrer">Read about this rule</a></dd></>}
      </dl>
      {e.curl && <pre className="code" tabIndex={0} aria-label="Reproduce with curl">{e.curl}</pre>}
      {e.responseSnippet && <pre className="code" tabIndex={0} aria-label="Response">{e.responseSnippet}</pre>}
      {e.log && <pre className="code" tabIndex={0} aria-label="Log">{e.log}</pre>}
    </div>
  );
}

function FindingRow({ f, issueHref }: { f: Finding; issueHref: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <tr className="clickable" onClick={() => setOpen((v) => !v)}>
        <td className={`edge ${f.severity}`}><span /></td>
        <td><SeverityLabel s={f.severity} /></td>
        <td>
          <button className="btn ghost sm" style={{ padding: 0, height: "auto", fontWeight: 600, textAlign: "left", whiteSpace: "normal" }} onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }} aria-expanded={open}>
            {f.title}
          </button>
          <div className="mono muted small">{f.target}</div>
        </td>
        <td className="muted small nowrap" title={f.plugin}>{checkInfo(f.plugin).name}</td>
        <td className="nowrap">{f.category === "env" ? <span className="tag" title="A problem with the test setup, not the code: no issue is opened">Setup problem</span> : f.issueStatus ? <IssueStatusLabel status={f.issueStatus} /> : null}{f.known && <span className="tag" style={{ marginLeft: 6 }}>baseline</span>}</td>
      </tr>
      {open && (
        <tr>
          <td />
          <td colSpan={4} style={{ background: "var(--sunken)" }}>
            <div style={{ display: "grid", gap: 10, padding: "4px 0" }}>
              {f.detail && <p style={{ whiteSpace: "pre-line" }}>{f.detail}</p>}
              <Evidence e={f.evidence} />
              <FoundBy plugin={f.plugin} />
              <div className="small muted">Fingerprint <span className="mono">{f.fingerprint}</span>{issueHref && <> · <Link to={issueHref}>Open issue</Link></>}</div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

export function RunDetailPage() {
  const { orgId } = useCurrentOrg();
  const { projectId = "", runId = "" } = useParams();
  const q = useRun(orgId, projectId, runId);
  const [sev, setSev] = useState<Severity | "all">("all");
  if (q.isLoading) return <Loading />;
  if (q.error instanceof ApiError && q.error.status === 404) return <NotFoundPage what="run" />;
  if (q.error) return <ErrorAlert error={q.error} />;
  const r = q.data!;
  const links = gitLinks(r.git);
  const base = `/o/${orgId}/projects/${projectId}`;
  const findings = r.findings.filter((f) => sev === "all" || f.severity === sev);
  const counts = Object.fromEntries(SEVS.map((s) => [s, r.findings.filter((f) => f.severity === s).length]));
  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div className="crumbs"><Link to={`${base}/runs`}>Runs</Link><span aria-hidden="true">/</span><span>{fmtDate(r.createdAt)}</span></div>
      <div className="panel panel-body">
        <div className="page-head">
          <div>
            <h2 style={{ display: "flex", gap: 10, alignItems: "center" }}><RunStatusLabel status={r.status} /> <span className="muted" style={{ fontWeight: 400 }}>{r.suite} suite</span></h2>
            <p className="muted small" style={{ marginTop: 4 }}>
              Gate fails on {r.gateFailOn} or above · {r.blocking} blocking · {r.newIssues} new · {r.fixedIssues} fixed
            </p>
          </div>
        </div>
        {r.envError && (
          <div className="alert warn">
            <b>Couldn't test the environment:</b> {r.envError}. This is a setup problem, not a code finding: it opens no issue and doesn't count in the pass rate.
            {r.environmentId && <> <Link to={`${base}/environments#setup-${r.environmentId}`}>Check setup</Link> to see what to fix.</>}
          </div>
        )}
        {r.evidenceStatus === "pending" && <div className="alert warn"><b>Evidence is pending:</b> The runner has not confirmed that evidence files were attached.</div>}
        {r.evidenceStatus === "failed" && <div className="alert warn"><b>Evidence upload failed:</b> {r.evidenceError ?? "Evidence files could not be attached to this run."}</div>}
        {r.evidenceStatus === "not_stored" && <p className="small muted" data-testid="evidence-not-stored">Screenshots from this run aren't kept: this VeriQ server has no evidence storage (ARTIFACT_BUCKET). The findings and issues are complete.</p>}
        <dl className="kv">
          <dt>Target</dt><dd className="mono">{r.target ?? "static checks only"}</dd>
          <dt>Coverage</dt><dd>{r.fullCoverage ? "All routes" : `${r.routesSelected} of ${r.routesTotal} routes (${r.selectionReason})`}</dd>
          <dt>Requests</dt><dd>{r.requests}</dd>
          <dt>Duration</dt><dd>{fmtDuration(r.durationMs)}</dd>
          <dt>Trigger</dt><dd><Trigger r={r} /> <span className="muted small">({r.source === "cli" ? "command line" : r.source === "ci" ? "CI" : "hosted runner"})</span></dd>
          {(r.git?.sha || r.git?.ref) && (
            <><dt>Code</dt><dd>{r.git.ref && <span>{r.git.ref} </span>}{r.git.sha && (links.commitUrl ? <a className="mono" href={links.commitUrl} target="_blank" rel="noreferrer">{r.git.sha.slice(0, 8)}</a> : <span className="mono">{r.git.sha.slice(0, 8)}</span>)}{links.prUrl && <> · <a href={links.prUrl} target="_blank" rel="noreferrer">pull request #{r.git.pr}</a></>}</dd></>
          )}
          {r.deployment && <><dt>Deployment</dt><dd>{r.deployment.version ?? r.deployment.sha?.slice(0, 8) ?? "Reported deploy"} <span className="muted">· reported <When at={r.deployment.createdAt} /></span></dd></>}
          {links.ciUrl && <><dt>CI job</dt><dd><a href={links.ciUrl} target="_blank" rel="noreferrer">Job log and report artifact</a></dd></>}
          <dt>Started</dt><dd><When at={r.startedAt} /></dd>
        </dl>
      </div>

      <section className="panel" aria-label="Plugins">
        <div className="panel-head"><h2>Checks</h2></div>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Check</th><th>Result</th><th className="num">Findings</th><th>Time</th><th>Notes</th></tr></thead>
            <tbody>
              {r.plugins.map((p) => (
                <tr key={p.plugin}>
                  <td>{checkInfo(p.plugin).name} <span className="mono muted small">{p.plugin}</span></td>
                  <td><span className={`status ${p.status === "passed" ? "passed" : p.status === "failed" ? "failed" : p.status === "errored" ? "env_error" : ""}`}>{PLUGIN_LABEL[p.status]}</span></td>
                  <td className="num">{p.findingCount}</td>
                  <td className="nowrap">{fmtDuration(p.durationMs)}</td>
                  <td className="muted small">{p.reason ?? (p.stats ? Object.entries(p.stats).map(([k, v]) => `${k} ${v}`).join(" · ") : "")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {!!r.artifacts?.length && <section className="panel panel-body" aria-label="Evidence files"><h2>Evidence files</h2><p className="muted small">Private downloads. Links expire after five minutes; refresh this run for a new link.</p><ul>{r.artifacts.map((a) => <li key={a.id}>{a.downloadUrl && /^https:\/\//.test(a.downloadUrl) ? <a href={a.downloadUrl} target="_blank" rel="noreferrer">{a.name}</a> : a.name} <span className="muted small">({Math.ceil(a.size / 1024)} KB)</span></li>)}</ul></section>}

      <section className="panel" aria-label="Findings">
        <div className="panel-head">
          <h2>Findings <span className="muted" style={{ fontWeight: 400 }}>{r.findings.length}</span></h2>
          <div className="seg" role="group" aria-label="Filter by severity">
            <button aria-pressed={sev === "all"} onClick={() => setSev("all")}>All</button>
            {SEVS.filter((s) => counts[s]).map((s) => <button key={s} aria-pressed={sev === s} onClick={() => setSev(s)}>{s} {counts[s]}</button>)}
          </div>
        </div>
        {!r.findings.length ? (
          <div className="empty"><h3>No findings</h3><p>{r.plugins.some((p) => p.status === "errored") ? "Some checks could not finish. Review the errors above." : "Review skipped checks above to understand the coverage of this run."}</p></div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th><span className="sr-only">Severity edge</span></th><th>Severity</th><th>Finding</th><th>Check</th><th>Issue</th></tr></thead>
              <tbody>{findings.map((f) => <FindingRow key={f.id} f={f} issueHref={f.issueId ? `${base}/issues/${f.issueId}` : null} />)}</tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

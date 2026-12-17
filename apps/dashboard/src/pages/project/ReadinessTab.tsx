import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { checkInfo, READINESS_AREAS, READINESS_CONFIRM_DAYS, READINESS_EVIDENCE_DAYS } from "@qa/shared";
import { api } from "../../api/client";
import { keys, useAction, useEnvironments, useReadiness } from "../../api/queries";
import type { ReadinessItemStatus, ReadinessStatus } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { fmtDate } from "../../lib/format";
import { Button, ErrorAlert, Field, Input, Loading, Modal, SeverityLabel, When, useToast } from "../../components/ui";

export const READINESS_LABEL: Record<ReadinessStatus, string> = {
  verified: "Verified by VeriQ", issue: "Problem found", accepted: "Accepted risk", confirmed: "Confirmed by the team", expired: "Confirmation expired",
  not_applicable: "Not applicable", not_tested: "Not tested yet", coming: "Check in development", needs_evidence: "Needs your test or confirmation",
};
export const ReadinessLabel = ({ s }: { s: ReadinessStatus }) => <span className={`status rd-${s}`}>{READINESS_LABEL[s]}</span>;
const HOW = { auto: "VeriQ checks", scenario: "Your test", team: "Team confirms" } as const;
const ATTENTION: ReadinessStatus[] = ["issue", "expired", "not_tested", "needs_evidence"];
type Filter = "attention" | "all" | "verified" | "not_applicable";
const FILTERS: Array<[Filter, string]> = [["attention", "Needs attention"], ["all", "All"], ["verified", "Verified or confirmed"], ["not_applicable", "Not applicable"]];
const matches = (f: Filter, s: ReadinessStatus) =>
  f === "all" || (f === "attention" ? ATTENTION.includes(s) : f === "verified" ? s === "verified" || s === "confirmed" || s === "accepted" : s === f);
const checkName = (c: string) => (c === "platform:ci" ? "CI runs" : c === "platform:staging" ? "a tested staging environment" : c === "platform:pr-live" ? "pull requests tested running" : c === "platform:uptime" ? "the uptime monitor" : checkInfo(c).name);

function MarkModal({ item, onClose }: { item: ReadinessItemStatus; onClose: () => void }) {
  const { orgId } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const toast = useToast();
  const canConfirm = item.mode !== "auto";
  const [state, setState] = useState<"done" | "not_applicable">(item.mark?.state ?? (canConfirm ? "done" : "not_applicable"));
  const [note, setNote] = useState(item.mark?.note ?? "");
  const [link, setLink] = useState(item.mark?.evidenceUrl ?? "");
  const save = useAction(
    () => api("PUT", `/orgs/${orgId}/projects/${projectId}/readiness/${item.id}`, { state, note, evidenceUrl: link.trim() || null }),
    [keys.readiness(orgId, projectId)],
  );
  return (
    <Modal
      title={item.title}
      description={item.what}
      onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="readiness-mark" busy={save.isPending}>Save</Button></>}
    >
      <form id="readiness-mark" className="form" onSubmit={async (e) => { e.preventDefault(); if (await save.mutateAsync(undefined).catch(() => null)) { toast("Saved"); onClose(); } }}>
        <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ padding: 0 }}>This item</legend>
          {canConfirm && <label className="check"><input type="radio" name="state" checked={state === "done"} onChange={() => setState("done")} /><span>Is in place <span className="muted small">(asked again after {READINESS_CONFIRM_DAYS} days)</span></span></label>}
          <label className="check"><input type="radio" name="state" checked={state === "not_applicable"} onChange={() => setState("not_applicable")} /><span>Doesn't apply to this project</span></label>
          {!canConfirm && <span className="hint">VeriQ checks this item itself, so only its tests can show it is in place.</span>}
        </fieldset>
        <Field label={state === "done" ? "What is in place" : "Why it doesn't apply"} hint="Kept in VeriQ for the team; reports for clients show only the status.">
          {(id) => <textarea id={id} className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={3} required />}
        </Field>
        {state === "done" && <Field label="Evidence link" hint="Optional: a runbook, a dashboard or a ticket (https://).">{(id) => <Input id={id} type="url" value={link} onChange={(e) => setLink(e.target.value)} maxLength={500} placeholder="https://" />}</Field>}
        <ErrorAlert error={save.error} />
      </form>
    </Modal>
  );
}

function Details({ item, base }: { item: ReadinessItemStatus; base: string }) {
  const lines: React.ReactNode[] = [];
  if (item.evidence) {
    const when = <When at={item.evidence.at} />;
    lines.push(<span key="ev">{item.evidence.runId ? "Tested by" : "Measured by"} {item.evidence.checks.map((c) => `${checkName(c.check)}${c.tests > 1 ? ` (${c.tests} ${c.check === "platform:uptime" ? "checks" : "tests"})` : ""}`).join(", ")} · {item.evidence.runId
      ? <Link to={`${base}/runs/${item.evidence.runId}`}>{when}</Link>
      : <Link to={`${base}/uptime`}>{when}</Link>}</span>);
  }
  for (const p of item.problems) {
    lines.push(<span key={p.title}><SeverityLabel s={p.severity} /> {p.issueId ? <Link to={`${base}/issues/${p.issueId}`}>{p.title}</Link> : p.title}{p.accepted && <span className="muted"> · accepted</span>}</span>);
  }
  if (item.mark) {
    lines.push(<span key="mark">{item.mark.note}{item.mark.evidenceUrl && <> · <a href={item.mark.evidenceUrl} target="_blank" rel="noreferrer noopener">evidence</a></>}
      <span className="muted"> · {item.mark.by ?? "Someone"}, {fmtDate(item.mark.at)}{item.mark.expiresAt && `, until ${fmtDate(item.mark.expiresAt)}`}</span></span>);
  }
  if (item.status === "not_tested" && item.reason) {
    lines.push(<span key="how" className="muted">{item.reason}{item.checks.includes("platform:uptime") && <> · <Link to={`${base}/uptime`}>Uptime</Link></>}</span>);
  } else if (item.status === "not_tested") {
    lines.push(<span key="how" className="muted">{item.checks.some((c) => c.startsWith("platform:"))
      ? `Shown by ${item.checks.map(checkName).join(", ")} in the last ${READINESS_EVIDENCE_DAYS} days.`
      : `Turn on ${item.checks.map(checkName).join(" or ")} to test it.`}</span>);
  }
  if (item.status === "needs_evidence" && item.mode === "scenario") lines.push(<span key="tag" className="muted">Tag an API scenario or DB rule with <code>readiness:{item.id}</code>, or confirm it.</span>);
  if (item.limit) lines.push(<span key="limit" className="muted small">Limit: {item.limit}</span>);
  return <div style={{ display: "grid", gap: 4 }}>{lines}</div>;
}

const SIDE_LABEL = { backend: "Backend", frontend: "Frontend", mobile: "Mobile app" } as const;
const STACK_LABEL: Record<string, string> = {
  "node-express": "Node.js (Express)", nestjs: "NestJS", fastapi: "FastAPI", django: "Django", laravel: "Laravel", "openapi-only": "API (OpenAPI)", "web-frontend": "web frontend", other: "other",
};

export function ReadinessTab() {
  const { orgId, can } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const envs = useEnvironments(orgId, projectId);
  const [env, setEnv] = useState("");
  const [filter, setFilter] = useState<Filter>("attention");
  const [side, setSide] = useState<"" | "backend" | "frontend" | "mobile">("");
  const [marking, setMarking] = useState<ReadinessItemStatus | null>(null);
  const [unmarking, setUnmarking] = useState<string | null>(null);
  const q = useReadiness(orgId, projectId, env);
  const toast = useToast();
  const remove = useAction((item: string) => api("DELETE", `/orgs/${orgId}/projects/${projectId}/readiness/${item}`), [keys.readiness(orgId, projectId)]);
  const base = `/o/${orgId}/projects/${projectId}`;
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorAlert error={q.error} />;
  const r = q.data!;
  const s = r.summary;
  const sides = r.scope.sides;
  const ofSide = (i: ReadinessItemStatus) => !side || i.side === side || i.side === "both";
  const shown = r.items.filter((i) => matches(filter, i.status) && ofSide(i));
  const hidden = r.scope.hidden.checklist + r.scope.hidden.beyond;
  const areas = Object.entries(READINESS_AREAS).filter(([a]) => shown.some((i) => i.area === a));
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 16 }}>
      <section className="panel" aria-labelledby="rd-h">
        <div className="panel-head">
          <h2 id="rd-h" style={{ margin: 0 }}>Production readiness</h2>
          <div className="btn-row">
            <label className="small" htmlFor="rd-env">Evidence from</label>
            <select id="rd-env" className="input" value={env} onChange={(e) => setEnv(e.target.value)} style={{ width: "auto" }}>
              <option value="">All environments</option>
              {(envs.data ?? []).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select>
            <Link className="btn" to={`/o/${orgId}/reports?scope=project&id=${projectId}`}>Report for clients</Link>
          </div>
        </div>
        <div className="panel-body">
          <div className="readiness-sum" data-testid="readiness-summary">
            <div><span className="lead-num">{s.ready}%</span><span className="muted"> of {s.applicable} applicable items shown to be in place</span></div>
            <p className="small" style={{ margin: 0 }}>
              <strong>{s.verified}</strong> verified by VeriQ · <strong>{s.confirmed}</strong> confirmed by the team · <strong>{s.issues}</strong> with a problem
              {s.accepted > 0 && <> · {s.accepted} accepted risk</>} · {s.notTested} not tested yet · {s.needsEvidence + s.expired} need your test or confirmation
              {s.notApplicable > 0 && <> · {s.notApplicable} not applicable</>}
            </p>
            <p className="small" style={{ margin: 0 }} data-testid="readiness-scope">
              Items for {sides.map((x) => SIDE_LABEL[x].toLowerCase()).join(", ").replace(/, ([^,]*)$/, " and $1")} code, from the project's stack ({STACK_LABEL[r.scope.stack ?? ""] ?? r.scope.stack ?? "not set"}).
              {hidden > 0 && <> {hidden} item{hidden === 1 ? "" : "s"} for other kinds of project {hidden === 1 ? "is" : "are"} left out.</>}
              {can("projects.update") && <> Wrong? Change the stack in <Link to={`${base}/settings`}>Settings</Link>.</>}
            </p>
            <p className="muted small" style={{ margin: 0 }}>
              VeriQ counts an item only when a run in the last {READINESS_EVIDENCE_DAYS} days actually tested it. Items no tool can test are confirmed by the team and asked again after {READINESS_CONFIRM_DAYS} days.
              Beyond the checklist, VeriQ verified {s.beyond.verified} more{s.beyond.issues > 0 && <> and found problems in {s.beyond.issues}</>}.
            </p>
          </div>
          <div className="btn-row">
            <div className="seg" role="group" aria-label="Show">
              {FILTERS.map(([f, label]) => <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>{label} ({r.items.filter((i) => matches(f, i.status) && ofSide(i)).length})</button>)}
            </div>
            {sides.length > 1 && (
              <>
                <label className="sr-only" htmlFor="rd-side">Kind of code</label>
                <select id="rd-side" className="input" style={{ width: "auto" }} value={side} onChange={(e) => setSide(e.target.value as typeof side)}>
                  <option value="">{sides.map((x) => SIDE_LABEL[x]).join(" and ")}</option>
                  {sides.map((x) => <option key={x} value={x}>{SIDE_LABEL[x]} only</option>)}
                </select>
              </>
            )}
          </div>
        </div>
      </section>

      {!shown.length && <div className="panel"><div className="panel-body"><p className="muted" style={{ margin: 0 }}>Nothing here.</p></div></div>}
      {areas.map(([area, label]) => (
        <section key={area} className="panel table-wrap" aria-labelledby={`rd-${area}`}>
          <div className="panel-head"><h3 id={`rd-${area}`} style={{ margin: 0 }}>{label}</h3></div>
          <table className="table" aria-label={label}>
            <thead><tr><th style={{ width: 40 }}>#</th><th>Item</th><th>How it's known</th><th>Status</th><th>Details</th>{can("readiness.mark") && <th><span className="sr-only">Actions</span></th>}</tr></thead>
            <tbody>
              {shown.filter((i) => i.area === area).map((i) => (
                <tr key={i.id} data-testid={`readiness-${i.id}`}>
                  <td className="muted">{i.n || "+"}</td>
                  <td><strong>{i.title}</strong>{sides.length > 1 && i.side !== "both" && <> <span className="tag">{SIDE_LABEL[i.side]}</span></>}<div className="muted small">{i.what}</div></td>
                  <td className="small">{HOW[i.mode]}</td>
                  <td><ReadinessLabel s={i.status} /></td>
                  <td className="small"><Details item={i} base={base} /></td>
                  {can("readiness.mark") && (
                    <td>
                      <div className="btn-row" style={{ flexWrap: "nowrap" }}>
                        <Button size="sm" onClick={() => setMarking(i)} aria-label={`${i.mark ? "Edit" : i.mode === "auto" ? "Mark not applicable" : "Confirm"}: ${i.title}`}>
                          {i.mark ? "Edit" : i.mode === "auto" ? "Not applicable" : "Confirm"}
                        </Button>
                        {i.mark && <Button size="sm" variant="ghost" busy={remove.isPending && unmarking === i.id} aria-label={`Remove mark: ${i.title}`}
                          onClick={async () => { setUnmarking(i.id); try { await remove.mutateAsync(i.id); toast("Mark removed"); } catch { /* shown below */ } finally { setUnmarking(null); } }}>Remove</Button>}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
      <ErrorAlert error={remove.error} />
      {marking && <MarkModal item={marking} onClose={() => setMarking(null)} />}
    </div>
  );
}

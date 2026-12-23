/**
 * Test cases: the tests a team writes for the project as data, whatever their kind, with one
 * review: a draft does nothing until a person approves it; approved, it runs as advisory; once it
 * passed several runs in a row it may block. The panel shows the case as steps in plain words, so
 * the person approving it reads what will run.
 */
import { useId, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { caseRef, caseWrites, describeCase, TEST_CASE_KIND_LABELS, TEST_CASE_KINDS, type TestCaseKind, type TestCaseState } from "@qa/shared";
import { api } from "../../api/client";
import { keys, useAction } from "../../api/queries";
import type { TestCase, TestCaseDetail } from "../../api/types";
import { parseCases, STARTERS, toText } from "../../lib/testCaseText";
import { useCurrentOrg } from "../../lib/org";
import { DesignerDialog, DesignerProgress, useDesigner } from "./TestDesigner";
import { Button, Confirm, Empty, ErrorAlert, Field, Input, Loading, Modal, SeverityLabel, useToast, When } from "../../components/ui";

const STATE_LABEL: Record<TestCaseState, string> = { draft: "Draft", advisory: "Advisory", blocking: "Blocking", retired: "Retired" };
const stateLabel = (c: { state: TestCaseState; kind: TestCaseKind }) => (c.kind === "manual" && c.state === "advisory" ? "Approved" : STATE_LABEL[c.state]);
const FILTERS: Array<["active" | TestCaseState, string]> = [["active", "All"], ["draft", "Drafts"], ["advisory", "Advisory"], ["blocking", "Blocking"], ["retired", "Retired"]];
const RESULT = { passed: "Passed", failed: "Failed", skipped: "Not run" } as const;
const SOURCE = { code: "Code", page: "Page", requirement: "Requirement", issue: "Issue" } as const;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

const Result = ({ status }: { status: keyof typeof RESULT | null }) => (status ? <span className={`status ${status}`}>{RESULT[status]}</span> : <span className="muted">Never run</span>);

/** Add cases (typed, pasted or from a file), or change one */
function Editor({ editing, onClose }: { editing: TestCase | null; onClose: () => void }) {
  const { orgId } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const [text, setText] = useState(() => toText(editing ? editing.spec : STARTERS.api));
  const [kind, setKind] = useState<TestCaseKind>("api");
  const status = useId();
  const parsed = parseCases(text);
  const tooMany = editing && parsed.cases.length > 1;
  const ready = !parsed.problems.length && parsed.cases.length > 0 && !tooMany;
  const base = `/orgs/${orgId}/projects/${projectId}/test-cases`;
  const save = useAction(async () => editing
    ? api<{ testCase: TestCase }>("PUT", `${base}/${editing.id}`, { revision: editing.revision, spec: parsed.cases[0] }).then((r) => ({ id: r.testCase.id, n: 1 }))
    : api<{ cases: Array<{ id: string }> }>("POST", base, { version: 1, cases: parsed.cases }).then((r) => ({ id: r.cases[0].id, n: r.cases.length })), [keys.testCases(orgId, projectId)]);
  return (
    <Modal wide title={editing ? `Edit ${caseRef(editing.number)}` : "Add test cases"} onClose={onClose}
      description={editing ? "Saving a change makes a new version and a draft: it runs again once someone approves it." : "One case, a list, or a downloaded file, as JSON. They are added as drafts: nothing runs until someone approves it."}
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!ready} busy={save.isPending} onClick={async () => {
          const r = await save.mutateAsync(undefined).catch(() => null);
          if (!r) return;
          toast(editing ? `${caseRef(editing.number)} saved` : `${plural(r.n, "test case")} added as ${r.n === 1 ? "a draft" : "drafts"}`);
          onClose();
          if (r.n === 1) nav(`/o/${orgId}/projects/${projectId}/test-cases/${r.id}`);
        }}>{editing ? "Save as a draft" : "Add as drafts"}</Button>
      </>}>
      {!editing && (
        <div className="btn-row">
          <Field label="Start from an example">
            {(id) => (
              <select id={id} className="input" value={kind} onChange={(e) => { const k = e.target.value as TestCaseKind; setKind(k); setText(toText(STARTERS[k])); }}>
                {TEST_CASE_KINDS.map((k) => <option key={k} value={k}>{TEST_CASE_KIND_LABELS[k]} test case</option>)}
              </select>
            )}
          </Field>
          <Field label="Or open a file">
            {(id) => <input id={id} type="file" accept=".json,application/json" onChange={async (e) => { const f = e.target.files?.[0]; if (f) setText(await f.text()); }} />}
          </Field>
        </div>
      )}
      <Field label="Test case (JSON)">
        {(id) => <textarea id={id} className="input mono" rows={18} spellCheck={false} aria-describedby={status} value={text} onChange={(e) => setText(e.target.value)} />}
      </Field>
      <div id={status} role="status" data-testid="case-check">
        {parsed.problems.length > 0 || tooMany ? (
          <div className="alert warn"><b>Not ready yet</b><ul className="bullets">{(tooMany ? ["Keep one test case here; add others with Add test cases"] : parsed.problems.slice(0, 8)).map((p, i) => <li key={i}>{p}</li>)}</ul></div>
        ) : parsed.cases.length === 1 ? (
          <><p className="small"><b>What it does:</b></p><ol className="small steps">{describeCase(parsed.cases[0]).map((s, i) => <li key={i}>{s}</li>)}</ol></>
        ) : <p className="small">{plural(parsed.cases.length, "test case")} ready to add.</p>}
      </div>
      <p className="muted small">Name test accounts by their name on Environments; never put a password here.</p>
      <ErrorAlert error={save.error} />
    </Modal>
  );
}

function Actions({ c, passes, onEdit }: { c: TestCase; passes: number; onEdit: () => void }) {
  const { orgId, can } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const toast = useToast();
  const [note, setNote] = useState("");
  const [retiring, setRetiring] = useState(false);
  const move = useAction((state: TestCaseState) => api("POST", `/orgs/${orgId}/projects/${projectId}/test-cases/${c.id}/state`, { revision: c.revision, state, ...(note.trim() ? { note: note.trim() } : {}) }), [keys.testCases(orgId, projectId), ["org", orgId, "project", projectId, "issues"]]);
  if (!can("testCases.manage")) return null;
  const ref = caseRef(c.number), auto = c.kind !== "manual", gate = can("checks.manage");
  const go = async (state: TestCaseState, done: string) => { if (await move.mutateAsync(state).then(() => true, () => false)) { toast(done); setNote(""); } };
  if (c.state === "blocking" && !gate) return <p className="small muted">Only an owner or admin can change a blocking test case's state.</p>;
  return (
    <div style={{ display: "grid", gap: 10 }}>
      {c.state !== "retired" && <Field label="Note" hint="Optional. Kept with the decision.">{(id) => <Input id={id} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />}</Field>}
      <div className="btn-row">
        {c.state === "draft" && <Button variant="primary" busy={move.isPending} onClick={() => go("advisory", auto ? `${ref} approved: it runs from the next run on` : `${ref} approved`)}>Approve</Button>}
        {c.state === "advisory" && auto && gate && <Button variant="primary" busy={move.isPending} disabled={c.passedInRow < passes} onClick={() => go("blocking", `${ref} blocks from the next run on`)}>Make blocking</Button>}
        {c.state === "blocking" && <Button busy={move.isPending} onClick={() => go("advisory", `${ref} is advisory again`)}>Make advisory</Button>}
        {c.state === "advisory" && <Button busy={move.isPending} onClick={() => go("draft", `${ref} is a draft again`)}>Back to draft</Button>}
        {c.state === "retired" ? <Button busy={move.isPending} onClick={() => go("draft", `${ref} is a draft again`)}>Bring back as a draft</Button> : <>
          <Button onClick={onEdit}>Edit</Button>
          <Button variant="ghost" onClick={() => setRetiring(true)}>Retire</Button>
        </>}
      </div>
      {c.state === "draft" && auto && <p className="small muted">Approved, it runs with every staging and nightly run. A failure opens an issue, but doesn't fail the gate.</p>}
      {c.state === "advisory" && auto && c.passedInRow < passes && <p className="small muted">It can block after it passed {passes} runs in a row; so far {c.passedInRow}.</p>}
      <ErrorAlert error={move.error} />
      {retiring && <Confirm title={`Retire ${ref}?`} body="It stops running and its open issue is archived. Its results are kept, and you can bring it back as a draft." action="Retire" onClose={() => setRetiring(false)}
        onConfirm={() => move.mutateAsync("retired").then(() => toast(`${ref} retired`))} />}
    </div>
  );
}

function CasePanel({ caseId, passes }: { caseId: string; passes: number }) {
  const { orgId } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const nav = useNavigate();
  const [editing, setEditing] = useState(false);
  const base = `/o/${orgId}/projects/${projectId}`;
  const q = useQuery({ queryKey: [...keys.testCases(orgId, projectId), caseId], queryFn: () => api<TestCaseDetail>("GET", `/orgs/${orgId}/projects/${projectId}/test-cases/${caseId}`) });
  const c = q.data?.testCase;
  return (
    <aside className="panel detail" aria-label="Test case details">
      <div className="panel-head">
        <h2>{c ? caseRef(c.number) : "Test case"}</h2>
        <Button size="sm" variant="ghost" onClick={() => nav(`${base}/test-cases`)} aria-label="Close test case details">Close</Button>
      </div>
      {q.isLoading ? <Loading /> : !c ? <div className="panel-body"><ErrorAlert error={q.error} /></div> : (
        <div className="panel-body" style={{ display: "grid", gap: 14 }}>
          <div style={{ display: "grid", gap: 6 }}>
            <div className="btn-row"><SeverityLabel s={c.spec.severity} /><span className={`status case-${c.state}`}>{stateLabel(c)}</span><span className="tag">{TEST_CASE_KIND_LABELS[c.kind]}</span>{c.byAi && <span className="tag">Written by AI</span>}</div>
            <h3 style={{ fontSize: 16 }}>{c.title}</h3>
          </div>
          <div><h3>Expected result</h3><p className="small">{c.spec.expected}</p></div>
          {c.spec.why && <div><h3>Why it matters</h3><p className="small">{c.spec.why}</p></div>}
          <div data-testid="case-steps">
            <h3>Steps</h3>
            <ol className="small steps">{describeCase(c.spec).map((s, i) => <li key={i} style={{ overflowWrap: "anywhere" }}>{s}</li>)}</ol>
            {caseWrites(c.spec) && <p className="small muted">It changes data, so it runs only on an environment marked disposable.</p>}
            {c.kind === "database" && <p className="small muted">It runs from CI, with the database set in <code>qa.config.ts</code>.</p>}
          </div>
          {c.spec.source.length > 0 && <div><h3>Where it comes from</h3><ul className="bullets small">{c.spec.source.map((s, i) => <li key={i}>{SOURCE[s.kind]}: <span className="mono">{s.ref}</span></li>)}</ul></div>}
          <Actions key={`${c.id}-${c.revision}-${c.state}`} c={c} passes={passes} onEdit={() => setEditing(true)} />
          <dl className="kv">
            <dt>Version</dt><dd>{c.revision}</dd>
            <dt>Added</dt><dd><When at={c.createdAt} />{c.byAi ? <> by VeriQ's AI{c.createdBy && <>, asked by {c.createdBy}</>}</> : c.createdBy && <> by {c.createdBy}</>}</dd>
            {c.reviewedAt && <><dt>Decided</dt><dd><When at={c.reviewedAt} />{c.reviewedBy && <> by {c.reviewedBy}</>}{c.reviewNote && <> · “{c.reviewNote}”</>}</dd></>}
            {c.spec.tags.length > 0 && <><dt>Tags</dt><dd>{c.spec.tags.join(", ")}</dd></>}
          </dl>
          {q.data!.issueId && <p className="small"><Link to={`${base}/issues/${q.data!.issueId}`}>Open its issue</Link> for what failed and the evidence.</p>}
          {c.kind !== "manual" && (
            <div data-testid="case-results">
              <h3>Results</h3>
              {!q.data!.results.length ? <p className="small muted">{c.state === "draft" ? "None: a draft doesn't run." : "None yet: it runs with the next staging or nightly run."}</p> : (
                <ul className="case-results small">
                  {q.data!.results.map((r) => (
                    <li key={r.runId}>
                      <Result status={r.status} /> <Link to={`${base}/runs/${r.runId}`}><When at={r.at} /></Link>
                      <span className="muted">{r.environment && ` · ${r.environment}`}{r.revision !== c.revision && ` · version ${r.revision}`}</span>
                      {r.reason && <div className="muted">{r.reason}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {editing && <Editor editing={c} onClose={() => setEditing(false)} />}
        </div>
      )}
    </aside>
  );
}

function download(cases: TestCase[]) {
  const url = URL.createObjectURL(new Blob([toText({ version: 1, cases: cases.map((c) => c.spec) })], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url; a.download = "test-cases.json"; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function TestCasesTab() {
  const { orgId, can } = useCurrentOrg();
  const { projectId = "", caseId } = useParams();
  const nav = useNavigate();
  const [filter, setFilter] = useState<"active" | TestCaseState>("active");
  const [kind, setKind] = useState<TestCaseKind | "">("");
  const [adding, setAdding] = useState(false);
  const [designing, setDesigning] = useState(false);
  const designer = useDesigner();
  const q = useQuery({ queryKey: keys.testCases(orgId, projectId), queryFn: () => api<{ cases: TestCase[]; rules: { passesToBlock: number } }>("GET", `/orgs/${orgId}/projects/${projectId}/test-cases`) });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorAlert error={q.error} />;
  const { cases, rules } = q.data!;
  const base = `/o/${orgId}/projects/${projectId}/test-cases`;
  const inState = (c: TestCase, f: typeof filter) => (f === "active" ? c.state !== "retired" : c.state === f);
  const ofKind = cases.filter((c) => !kind || c.kind === kind);
  const shown = ofKind.filter((c) => inState(c, filter));
  return (
    <div className={caseId ? "split" : ""}>
      <div className="panel">
        <div className="panel-head">
          <div>
            <h2 style={{ margin: 0 }}>Test cases</h2>
            <p className="small muted" style={{ margin: 0 }}>Your own tests for this project: API steps, journeys through a dashboard, database rules, and steps for a person. A draft runs only after someone approves it.</p>
          </div>
          <div className="btn-row">
            {shown.length > 0 && <Button onClick={() => download(shown)}>Download JSON</Button>}
            {can("testCases.manage") && designer && <Button onClick={() => setDesigning(true)}>Write with AI</Button>}
            {can("testCases.manage") && <Button variant="primary" onClick={() => setAdding(true)}>Add test cases</Button>}
          </div>
        </div>
        {designer && <DesignerProgress d={designer} />}
        <div className="panel-head">
          <div className="seg" role="group" aria-label="Filter by state">
            {FILTERS.map(([v, l]) => <button key={v} type="button" aria-pressed={filter === v} onClick={() => setFilter(v)}>{l} <span className="muted">{ofKind.filter((c) => inState(c, v)).length}</span></button>)}
          </div>
          <label className="sr-only" htmlFor="case-kind">Kind</label>
          <select id="case-kind" className="input" style={{ width: 160 }} value={kind} onChange={(e) => setKind(e.target.value as TestCaseKind | "")}>
            <option value="">All kinds</option>
            {TEST_CASE_KINDS.map((k) => <option key={k} value={k}>{TEST_CASE_KIND_LABELS[k]}</option>)}
          </select>
        </div>
        {!shown.length ? (
          <Empty title={cases.length ? "Nothing here" : "No test cases yet"}>{cases.length ? "No test case matches these filters." : "VeriQ's own checks find common problems. Test cases cover what only your team knows, such as what a refund must do."}</Empty>
        ) : (
          <div className="table-wrap">
            <table className="table" aria-label="Test cases">
              <thead><tr><th>Test case</th><th>State</th><th>Last result</th></tr></thead>
              <tbody>
                {shown.map((c) => (
                  <tr key={c.id} className={`clickable ${c.id === caseId ? "selected" : ""}`} onClick={() => nav(`${base}/${c.id}`)}>
                    <td>
                      <Link to={`${base}/${c.id}`} onClick={(e) => e.stopPropagation()} style={{ fontWeight: 600, color: "var(--ink)" }}>{c.title}</Link>
                      <div className="small muted">{caseRef(c.number)} · {TEST_CASE_KIND_LABELS[c.kind]} · {c.spec.severity}{c.byAi && " · by AI"}</div>
                    </td>
                    <td className="nowrap"><span className={`status case-${c.state}`}>{stateLabel(c)}</span></td>
                    <td className="nowrap">{c.kind === "manual" ? <span className="muted">By a person</span> : <><Result status={c.lastStatus} />{c.lastRunAt && <div className="small muted"><When at={c.lastRunAt} /></div>}</>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {caseId && <CasePanel key={caseId} caseId={caseId} passes={rules.passesToBlock} />}
      {adding && <Editor editing={null} onClose={() => setAdding(false)} />}
      {designing && designer && <DesignerDialog d={designer} onClose={() => setDesigning(false)} />}
    </div>
  );
}

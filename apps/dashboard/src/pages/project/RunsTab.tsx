import { useState } from "react";
import { Link, useOutletContext, useParams } from "react-router-dom";
import { useRunList } from "../../api/queries";
import type { Project, Run } from "../../api/types";
import { fmtDate } from "../../lib/format";
import { useCurrentOrg } from "../../lib/org";
import { Button, Empty, ErrorAlert, Loading, RunStatusLabel, When } from "../../components/ui";
import { JobsPanel, RunNowModal } from "./Hosted";
import { fmtDuration } from "../../lib/format";
import { gitLinks, triggerText } from "../../lib/ci";

/** "PR #12" links to the pull request, "Deploy v1.4" to the commit; plain text otherwise */
export function Trigger({ r }: { r: Run }) {
  const links = gitLinks(r.git);
  const text = triggerText(r);
  const href = r.trigger === "pr" ? links.prUrl : links.commitUrl;
  return href ? <a href={href} target="_blank" rel="noreferrer">{text}</a> : <span>{text}</span>;
}

/** A project counting from a fresh start: when, why, and the earlier runs on request */
function CountingFrom({ countedFrom, earlierRuns, showEarlier, setShowEarlier }: { countedFrom: string; earlierRuns: number; showEarlier: boolean; setShowEarlier: (v: boolean) => void }) {
  const project = useOutletContext<Project | undefined>();
  return (
    <div className="alert" data-testid="counted-from">
      <b>Counting from {fmtDate(countedFrom)}</b> (a fresh start{project?.countedFromBy ? ` by ${project.countedFromBy}` : ""}{project?.countedFromNote ? `: “${project.countedFromNote}”` : ""}).
      {" "}{showEarlier ? "Earlier runs are shown too, marked as before it." : `${earlierRuns} earlier run${earlierRuns === 1 ? " is" : "s are"} kept but not shown or counted.`}
      {earlierRuns > 0 && <> <Button size="sm" variant="ghost" onClick={() => setShowEarlier(!showEarlier)}>{showEarlier ? "Hide earlier runs" : "Show earlier runs"}</Button></>}
    </div>
  );
}

export function RunsTab() {
  const { orgId, can } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const [showEarlier, setShowEarlier] = useState(false);
  const list = useRunList(orgId, projectId, showEarlier);
  const q = { ...list, data: list.data?.runs };
  const countedFrom = list.data?.countedFrom ?? null;
  const before = (r: Run) => !!countedFrom && r.createdAt < countedFrom;
  const [runNow, setRunNow] = useState(false);
  // Runs that couldn't test the environment (a test account couldn't log in, the target didn't answer) are setup problems, kept apart
  const [view, setView] = useState<"tests" | "setup">("tests");
  const base = `/o/${orgId}/projects/${projectId}`;
  const head = (
    <>
      {can("runs.start") && (
        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
          <Button variant="primary" onClick={() => setRunNow(true)}>Run now</Button>
        </div>
      )}
      {runNow && <RunNowModal onClose={() => setRunNow(false)} />}
      <JobsPanel />
      {countedFrom && <CountingFrom countedFrom={countedFrom} earlierRuns={list.data!.earlierRuns} showEarlier={showEarlier} setShowEarlier={setShowEarlier} />}
    </>
  );
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorAlert error={q.error} />;
  if (!q.data!.length)
    return (
      <div style={{ display: "grid", gap: 16 }}>
        {head}
        <div className="panel">
          <Empty title={countedFrom ? "No runs since the fresh start" : "No runs yet"} action={can("apiKeys.manage") ? <Link className="btn" to={`${base}/ci`}>Set up CI</Link> : undefined}>
            Runs arrive from CI (with <code>--upload</code>), from <b>Run now</b>, and from schedules.
          </Empty>
        </div>
      </div>
    );
  const setup = q.data!.filter((r) => r.status === "env_error");
  const tests = q.data!.filter((r) => r.status !== "env_error");
  const filter = (
    <div className="seg" role="group" aria-label="Show runs">
      <button aria-pressed={view === "tests"} onClick={() => setView("tests")}>Test runs <span className="muted">{tests.length}</span></button>
      <button aria-pressed={view === "setup"} onClick={() => setView("setup")}>Couldn't test <span className="muted">{setup.length}</span></button>
    </div>
  );
  if (view === "setup")
    return (
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 16 }}>
        {head}
        <div className="panel">
          <div className="panel-head">{filter}</div>
          {!setup.length ? <Empty title="No setup problems">Every recent run reached the environment and tested it.</Empty> : (
            <>
              <p className="panel-body muted small" style={{ margin: 0 }}>These runs didn't test the code: the target didn't answer or a test account couldn't log in. They open no issues and don't count in the pass rate.</p>
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>Result</th><th>Trigger</th><th>What stopped it</th><th>When</th></tr></thead>
                  <tbody>
                    {setup.map((r) => (
                      <tr key={r.id}>
                        <td><Link to={`${base}/runs/${r.id}`} aria-label={`Open run from ${r.createdAt}`}><RunStatusLabel status={r.status} /></Link></td>
                        <td className="nowrap"><Trigger r={r} /></td>
                        <td className="small">{r.envError ?? "The environment couldn't be tested"}</td>
                        <td className="nowrap"><When at={r.createdAt} />{before(r) && <div className="muted small">Before the fresh start</div>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
    );
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 16 }}>
    {head}
    <div className="panel">
    <div className="panel-head">{filter}</div>
    {!tests.length ? <Empty title="No test runs yet">Every recent run stopped on a setup problem; see <b>Couldn't test</b>.</Empty> : (
    <div className="table-wrap">
      <table className="table">
        <thead><tr><th>Result</th><th>Trigger</th><th>Suite</th><th>Coverage</th><th className="num">New</th><th className="num">Fixed</th><th className="num">Blocking</th><th>Duration</th><th>When</th></tr></thead>
        <tbody>
          {tests.map((r) => (
            <tr key={r.id}>
              <td><Link to={`${base}/runs/${r.id}`} aria-label={`Open run from ${r.createdAt}`}><RunStatusLabel status={r.status} /></Link></td>
              <td className="nowrap"><Trigger r={r} /></td>
              <td>{r.suite}{r.git?.ref && r.trigger !== "push" && <span className="muted small"> · {r.git.ref}</span>}</td>
              <td className="muted">{r.fullCoverage ? "All routes" : `${r.routesSelected} of ${r.routesTotal} routes`}</td>
              <td className="num">{r.newIssues}</td>
              <td className="num">{r.fixedIssues}</td>
              <td className="num">{r.blocking}</td>
              <td className="nowrap">{fmtDuration(r.durationMs)}</td>
              <td className="nowrap"><When at={r.createdAt} />{before(r) && <div className="muted small">Before the fresh start</div>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    )}
    </div>
    </div>
  );
}

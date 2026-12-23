/**
 * The Test Designer on the Test cases tab: choose what VeriQ's AI writes test cases for, watch it
 * work part by part, and see what was left out and what became of its cases. They arrive as drafts.
 */
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api/client";
import { keys, useAction } from "../../api/queries";
import type { DesignArea, DesignJob, TestDesigner } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { plural } from "../../lib/format";
import { Button, ErrorAlert, Field, Modal, useToast } from "../../components/ui";

const DAY = 86_400_000;
const works = (j: DesignJob | null | undefined) => j?.status === "queued" || j?.status === "running";

export function useDesigner() {
  const { orgId } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: keys.testDesigner(orgId, projectId), queryFn: () => api<TestDesigner>("GET", `/orgs/${orgId}/projects/${projectId}/test-designer`),
    refetchInterval: (s) => (works(s.state.data?.job) ? 4000 : false),
  });
  // Its new drafts show in the list as they come
  const added = q.data?.job ? `${q.data.job.id} ${q.data.job.added}` : "", before = useRef("");
  useEffect(() => {
    if (before.current && added !== before.current) void qc.invalidateQueries({ queryKey: keys.testCases(orgId, projectId) });
    before.current = added;
  }, [added, orgId, projectId, qc]);
  return q.data;
}

export function DesignerProgress({ d }: { d: TestDesigner }) {
  const { orgId, can } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const j = d.job, manage = can("testCases.manage");
  const set = useAction((state: "queued" | "cancelled") => api("POST", `/orgs/${orgId}/projects/${projectId}/test-designer/${j!.id}/state`, { state }), [keys.testDesigner(orgId, projectId)]);
  const { written, approvedAsWritten, changed, retired, waiting } = d.fate;
  const show = j && (works(j) || j.status === "stopped" || Date.now() - Date.parse(j.updatedAt) < DAY);
  if (!show && !written) return null;
  const cards = j ? [...new Set(j.rules.map((r) => r.part))] : [];
  const drafts = j ? plural(j.added, "draft") : "";
  return (
    <div className="panel-body designer" data-testid="designer">
      {show && (
        <>
          <div role="status" data-testid="designer-status">
            {works(j) ? <><b>VeriQ's AI is writing test cases: part {j.done + 1} of {j.total}, {j.now}.</b> {drafts} added so far. A part can take a few minutes; you can close this page.</>
              : j.status === "stopped" ? <><b>Writing test cases stopped at part {j.done + 1} of {j.total}.</b> {j.error} {drafts} added so far.</>
              : j.status === "cancelled" ? <><b>Writing test cases was cancelled</b> after {j.done} of {plural(j.total, "part")}. {drafts} added.</>
              : <><b>VeriQ's AI added {drafts}.</b> {j.added ? "Read each one, and approve, change or retire it." : "Nothing it wrote held up: the reasons are below."}</>}
          </div>
          {works(j) && <progress max={j.total} value={j.done} aria-label="Parts done" />}
          {manage && (works(j) || j.status === "stopped") && (
            <div className="btn-row">
              {j.status === "stopped" && <Button variant="primary" busy={set.isPending} onClick={() => set.mutate("queued")}>Go on</Button>}
              <Button busy={set.isPending} onClick={() => set.mutate("cancelled")}>Cancel</Button>
            </div>
          )}
          {j.rules.length > 0 && (
            <details className="small">
              <summary>{plural(j.rules.length, "rule")} it went by</summary>
              <p className="muted">A rule from the code says what the app does today. Whether that is right for the business is yours to judge.</p>
              {cards.map((part) => (
                <div key={part} className="designer-rules">
                  <b>{part}</b>
                  <ul className="bullets">{j.rules.filter((r) => r.part === part).map((r, i) => (
                    <li key={i}>{r.rule}<br /><span className="muted">{r.code ? <>From the code, <span className="mono">{r.code.at}</span>: <code>{r.code.when}</code>{r.code.says && <> gives "{r.code.says}"</>}</> : r.from === "team" ? "From what your team says must work" : "The AI's own idea, from the routes and pages: no line of code says it"}</span></li>
                  ))}</ul>
                </div>
              ))}
            </details>
          )}
          {j.leftOut.length > 0 && (
            <details className="small">
              <summary>{plural(j.leftOut.length, "idea")} left out</summary>
              <ul className="bullets">{j.leftOut.map((l, i) => <li key={i}><b>{l.title}</b>{l.part && l.part !== l.title && ` (${l.part})`}: {l.why.replace(/\.$/, "")}.</li>)}</ul>
            </details>
          )}
          <ErrorAlert error={set.error} />
        </>
      )}
      {written > 0 && <p className="small muted" data-testid="designer-fate">Written by AI so far: {written}. Approved as written: {approvedAsWritten}. Changed by a person: {changed}. Retired: {retired}. Waiting: {waiting}.</p>}
    </div>
  );
}

export function DesignerDialog({ d, onClose }: { d: TestDesigner; onClose: () => void }) {
  const { orgId } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const toast = useToast();
  const [chosen, setChosen] = useState<string[]>([]);
  const [notes, setNotes] = useState("");
  const start = useAction(() => api("POST", `/orgs/${orgId}/projects/${projectId}/test-designer`, { areas: chosen, ...(notes.trim() ? { notes: notes.trim() } : {}) }), [keys.testDesigner(orgId, projectId)]);
  const blind = d.areas.filter((a) => !a.parts).length;
  const map = <Link to={`/o/${orgId}/projects/${projectId}/app-map`}>App map</Link>;
  const why = works(d.job) ? "The AI is already writing test cases for this project. Wait until it is done, or cancel it." : d.unavailable;
  const parts = d.areas.filter((a) => chosen.includes(a.id)).reduce((n, a) => n + a.parts, 0), tooMany = parts > d.rules.maxParts;
  const inCode = (a: DesignArea) => (a.rules ? `${plural(a.rules, "rule")} in the code` : "");
  const known = (a: DesignArea) => a.kind === "page" ? (a.known ? inCode(a) : "VeriQ hasn't seen its headings and buttons yet")
    : `${plural(a.size, "route")}, ${a.known === a.size ? "fields known" : a.known ? `fields known for ${a.known}` : "fields not known yet"}${a.rules ? `, ${inCode(a)}` : ""}`;
  const group = (title: string, areas: DesignArea[]) => areas.length > 0 && (
    <fieldset key={title} className="designer-areas">
      <legend>{title}</legend>
      {areas.map((a) => (
        <label key={a.id} className="check">
          <input type="checkbox" disabled={!a.parts} checked={chosen.includes(a.id)} onChange={(e) => setChosen(e.target.checked ? [...chosen, a.id] : chosen.filter((x) => x !== a.id))} />
          <span>{a.name}{known(a) && <><br /><span className="muted small">{known(a)}</span></>}</span>
        </label>
      ))}
    </fieldset>
  );
  const apps = [...new Set(d.areas.flatMap((a) => (a.app ? [a.app] : [])))];
  return (
    <Modal wide title="Write test cases with AI" onClose={onClose}
      description="VeriQ's AI finds the rules of what you choose, from its code, routes and pages, and writes test cases for them. Nothing runs until someone approves it."
      footer={<>
        <Button onClick={onClose}>{why || !d.areas.length ? "Close" : "Cancel"}</Button>
        {!why && d.areas.length > 0 && <Button variant="primary" disabled={!chosen.length || tooMany} busy={start.isPending} onClick={() => start.mutate(undefined, { onSuccess: () => { toast("VeriQ's AI is writing test cases"); onClose(); } })}>Write test cases</Button>}
      </>}>
      {why ? <div className="alert warn" role="status">{why}</div> : !d.areas.length ? (
        <div className="alert warn" role="status">VeriQ doesn't know this app's routes or pages yet. The {map} says what is missing.</div>
      ) : <>
        <Field label="Anything it should know? (optional)" hint={`The AI finds rules itself. Add only what the code can't say, one per line. Up to ${d.rules.maxNotes.toLocaleString("en")} characters.`}>
          {(id) => <textarea id={id} aria-describedby={`${id}-hint`} className="input" rows={4} maxLength={d.rules.maxNotes} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={"A refund can't be more than what was paid.\nOnly the merchant who made a campaign can change it."} />}
        </Field>
        {blind > 0 && (
          <div className="alert warn" role="status">
            {plural(blind, "page")} can't be chosen yet: VeriQ hasn't seen what {blind === 1 ? "it shows" : "they show"}. Press <b>Run now</b> on the <Link to={`/o/${orgId}/projects/${projectId}/runs`}>Runs tab</Link>, wait for the run to finish, and come back.
          </div>
        )}
        {group("API", d.areas.filter((a) => a.kind === "api"))}
        {apps.map((app) => group(`Dashboard: ${app}`, d.areas.filter((a) => a.app === app)))}
        {d.areas.every((a) => !a.rules) && (
          <div className="alert warn" role="status">VeriQ hasn't read any rules in this project's code yet, so the AI can go only by names. Send one run from CI (the <Link to={`/o/${orgId}/projects/${projectId}/ci`}>CI setup tab</Link> has the workflow): it reads them.</div>
        )}
        <p className="small muted" style={{ margin: 0 }}>What VeriQ knows of each route and page is on the {map}.</p>
        <p className="small" role="status" style={{ margin: 0 }}>{tooMany ? `That is ${parts} parts, and one request takes at most ${d.rules.maxParts}: choose fewer.` : chosen.length ? `${plural(parts, "part")}, one after the other.` : "Choose at least one."}</p>
        <ErrorAlert error={start.error} />
      </>}
    </Modal>
  );
}

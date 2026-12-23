/**
 * AI in the organization's settings: on or off, this month's use, and the log of every call with
 * exactly what was sent. The model is VeriQ's own, so there is no key to enter. Owners and admins only.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AiCallStatus } from "@qa/shared";
import { api } from "../api/client";
import { keys, useAction } from "../api/queries";
import { useCurrentOrg } from "../lib/org";
import { fmtDuration, plural } from "../lib/format";
import { Button, Empty, ErrorAlert, Loading, Modal, When, useToast } from "../components/ui";

interface Ai {
  enabled: boolean; enabledAt: string | null; enabledBy: string | null;
  /** "own": the model runs on this server's network; else the host that gets the texts; null: no AI here */
  receiver: string | null; receiverChanged: boolean;
  month: { tokens: number; calls: number; limit: number | null }; keepTextDays: number;
}
interface AiCall {
  id: string; purpose: string; model: string; status: AiCallStatus; error: string | null;
  inputTokens: number; outputTokens: number; redactions: Record<string, number>; durationMs: number | null; createdAt: string; userName: string | null; projectName: string | null;
}
interface AiCallDetail extends AiCall { sent: { system: string; prompt: string } | null; answer: string | null }

const num = (n: number) => n.toLocaleString("en");
/** A call without an answer counts as the most it can use */
const size = (c: AiCall) => `${c.status === "unknown" || c.status === "pending" ? "up to " : ""}${num(c.inputTokens + c.outputTokens)}`;
const PURPOSE: Record<string, string> = { test: "Connection test", "test-designer": "Writing test cases" };
const STATUS: Record<AiCallStatus, [text: string, look: string]> = { pending: ["Waiting", "running"], done: ["Answered", "passed"], failed: ["Failed", "failed"], unknown: ["No answer", "env_error"] };
const KIND: Record<string, [one: string, many: string]> = {
  SECRET: ["secret", "secrets"], EMAIL: ["email address", "email addresses"], PHONE: ["phone number", "phone numbers"], CARD: ["card number", "card numbers"], ID_NUMBER: ["ID number", "ID numbers"],
  IBAN: ["bank account", "bank accounts"], IP: ["IP address", "IP addresses"], PERSONAL: ["personal detail", "personal details"],
};
const removed = (r: Record<string, number>) => Object.entries(KIND).filter(([k]) => r[k]).map(([k, words]) => plural(r[k], ...words)).join(", ");
const CallStatus = ({ status }: { status: AiCallStatus }) => <span className={`status ${STATUS[status][1]}`}>{STATUS[status][0]}</span>;

export function AiSettings() {
  const { orgId, can } = useCurrentOrg();
  const allowed = can("ai.manage");
  const q = useQuery({ queryKey: keys.ai(orgId), queryFn: () => api<Ai>("GET", `/orgs/${orgId}/ai`), enabled: allowed });
  if (!allowed) return null;
  return (
    <>
      <section className="panel" aria-labelledby="ai-h" data-testid="ai-settings">
        <div className="panel-head"><h2 id="ai-h">AI</h2></div>
        <div className="panel-body form">{q.isLoading ? <Loading /> : q.error ? <ErrorAlert error={q.error} /> : <Controls ai={q.data!} />}</div>
      </section>
      {q.data && <CallLog keepTextDays={q.data.keepTextDays} />}
    </>
  );
}

function Controls({ ai }: { ai: Ai }) {
  const { orgId } = useCurrentOrg();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const save = useAction((enabled: boolean) => api("PUT", `/orgs/${orgId}/ai`, { enabled }), [keys.ai(orgId), keys.audit(orgId)]);
  const test = useAction(() => api<{ message: string }>("POST", `/orgs/${orgId}/ai/test`), [keys.ai(orgId)]);
  const { tokens, calls, limit } = ai.month, own = ai.receiver === "own";
  return (
    <>
      <p style={{ margin: 0 }}>
        <span className={`status ${ai.enabled ? "setup-ok" : "setup-info"}`} data-testid="ai-state">{ai.enabled ? "On" : "Off"}</span>{" "}
        <span className="muted small">{ai.enabled ? <>since <When at={ai.enabledAt} />{ai.enabledBy ? ` by ${ai.enabledBy}` : ""}</> : "Nothing is sent to an AI."}</span>
      </p>
      {ai.receiverChanged && <div className="alert warn" role="status">AI was on, but VeriQ's AI now runs somewhere else. Turn it on again if you agree.</div>}
      <p className="small muted" style={{ margin: 0 }}>VeriQ brings its own AI: you need no account or key. It writes test cases for you to approve, when someone presses Write with AI on a project's Test cases tab. No check or gate uses it.</p>
      <dl className="kv"><dt>This month</dt><dd data-testid="ai-use">{num(tokens)}{limit === null ? "" : ` of ${num(limit)}`} tokens · {plural(calls, "call")}</dd></dl>
      <ErrorAlert error={asking ? null : save.error} />
      <div className="btn-row">
        {ai.enabled
          ? <><Button busy={save.isPending} onClick={() => save.mutate(false, { onSuccess: () => toast("AI is off") })}>Turn AI off</Button><Button busy={test.isPending} onClick={() => test.mutate(undefined)}>Test the connection</Button></>
          : <Button variant="primary" disabled={!ai.receiver} onClick={() => setAsking(true)}>Turn AI on</Button>}
      </div>
      {!ai.receiver && <p className="muted small" style={{ margin: 0 }}>AI isn't set up on this server yet.</p>}
      {test.isPending && <p className="muted small" role="status" style={{ margin: 0 }}>Waiting for the AI. The first answer can take a minute or two.</p>}
      <ErrorAlert error={test.error} />
      {test.data && <div className="alert ok" role="status"><b>The AI answered:</b> “{test.data.message}” The log below shows what was sent.</div>}
      {asking && (
        <Modal
          title="Turn AI on?" onClose={() => setAsking(false)}
          footer={<><Button onClick={() => setAsking(false)}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => save.mutate(true, { onSuccess: () => { setAsking(false); toast("AI is on"); } })}>Turn AI on</Button></>}
        >
          <p>When someone lets it write test cases, parts of that project go to VeriQ's AI: routes with their field names, the conditions in the code under which something is refused, headings and buttons of pages, names and roles of test accounts, and what they type about the app. {own
            ? <>It runs on <b>this VeriQ server's own network</b>; no other company gets them.</>
            : <>It runs at <b>{ai.receiver}</b>, another company's service.</>}</p>
          <ul>
            <li>Passwords, keys, email addresses, phone, card and ID numbers are taken out first. Names and addresses in running text can't all be recognized.</li>
            <li>The log shows owners and admins exactly what was sent, for {ai.keepTextDays} days.</li>
            {limit !== null && <li>Calls stop at {num(limit)} tokens a month.</li>}
          </ul>
          <p>If you test for clients, check that your agreement with them allows it.</p>
          <ErrorAlert error={save.error} />
        </Modal>
      )}
    </>
  );
}

function CallLog({ keepTextDays }: { keepTextDays: number }) {
  const { orgId } = useCurrentOrg();
  const [limit, setLimit] = useState(20);
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery({ queryKey: [...keys.ai(orgId), "calls", limit], queryFn: () => api<{ calls: AiCall[]; more: boolean }>("GET", `/orgs/${orgId}/ai/calls?limit=${limit}`), placeholderData: (old) => old });
  return (
    <section className="panel settings-wide" aria-labelledby="ail-h">
      <div className="panel-head"><div><h2 id="ail-h">AI log</h2><p className="muted small" style={{ margin: 0 }}>Every call to the AI. The texts are deleted after {keepTextDays} days; the call and its size stay.</p></div></div>
      {q.isLoading ? <Loading /> : q.error ? <div className="panel-body"><ErrorAlert error={q.error} /></div> : !q.data!.calls.length ? <Empty title="Nothing has been sent" /> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>When</th><th>What for</th><th>Result</th><th>Taken out</th><th>Tokens</th><th><span className="sr-only">Details</span></th></tr></thead>
            <tbody>
              {q.data!.calls.map((c) => (
                <tr key={c.id} data-testid="ai-call">
                  <td className="nowrap"><When at={c.createdAt} /></td>
                  <td>{PURPOSE[c.purpose] ?? c.purpose}{c.projectName && <div className="muted small">{c.projectName}</div>}</td>
                  <td><CallStatus status={c.status} />{c.error && <div className="muted small">{c.error}</div>}</td>
                  <td className="small">{removed(c.redactions) || <span className="muted">Nothing found</span>}</td>
                  <td className="nowrap">{size(c)}</td>
                  <td><Button size="sm" onClick={() => setOpen(c.id)}>What was sent</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {q.data?.more && limit < 100 && <div className="panel-body"><Button onClick={() => setLimit(100)}>Show more</Button></div>}
      {open && <CallDetail id={open} keepTextDays={keepTextDays} onClose={() => setOpen(null)} />}
    </section>
  );
}

function CallDetail({ id, keepTextDays, onClose }: { id: string; keepTextDays: number; onClose: () => void }) {
  const { orgId } = useCurrentOrg();
  const q = useQuery({ queryKey: [...keys.ai(orgId), "call", id], queryFn: () => api<{ call: AiCallDetail }>("GET", `/orgs/${orgId}/ai/calls/${id}`).then((r) => r.call) });
  const c = q.data;
  const text = (label: string, value: string) => <div><h3>{label}</h3><pre className="code" tabIndex={0} aria-label={label}>{value}</pre></div>;
  return (
    <Modal wide title="What was sent" onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      {q.isLoading ? <Loading /> : q.error ? <ErrorAlert error={q.error} /> : c && (
        <div className="form" data-testid="ai-call-detail">
          <dl className="kv">
            <dt>Result</dt><dd><CallStatus status={c.status} />{c.error ? ` ${c.error}` : ""}</dd>
            <dt>Model</dt><dd>{c.model}</dd>
            <dt>Size</dt><dd>{size(c)} tokens{c.durationMs != null ? `, ${fmtDuration(c.durationMs)}` : ""}</dd>
            {c.userName && <><dt>Started by</dt><dd>{c.userName}</dd></>}
          </dl>
          {c.sent ? <>{text("Instructions", c.sent.system)}{text("Text", c.sent.prompt)}</> : <p className="muted">The texts were deleted after {keepTextDays} days.</p>}
          {c.answer && text("Answer", c.answer)}
        </div>
      )}
    </Modal>
  );
}

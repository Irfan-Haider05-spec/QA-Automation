/**
 * AI in the organization's settings: on or off, a monthly budget, the model, the organization's
 * own API key, and the log of every call with exactly what was sent. Owners and admins only.
 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AiCallStatus, AiModel, AiSettings as Settings } from "@qa/shared";
import { api } from "../api/client";
import { keys, useAction } from "../api/queries";
import { useCurrentOrg } from "../lib/org";
import { fmtDuration, plural } from "../lib/format";
import { Button, Confirm, Empty, ErrorAlert, Field, Input, Loading, Modal, When, useToast } from "../components/ui";

interface Ai {
  settings: Settings; enabledAt: string | null; enabledBy: string | null;
  key: { hint: string; setAt: string } | null; platformKey: boolean;
  month: { spentUsd: number; calls: number };
  models: AiModel[]; pricesAsOf: string; pricesUrl: string; keepTextDays: number; maxBudgetUsd: number;
}
interface AiCall {
  id: string; purpose: string; model: string; keySource: "org" | "platform"; status: AiCallStatus; error: string | null; costUsd: number;
  inputTokens: number | null; outputTokens: number | null; redactions: Record<string, number>; durationMs: number | null; createdAt: string; userName: string | null; projectName: string | null;
}
interface AiCallDetail extends AiCall { sent: { system: string; prompt: string } | null; answer: string | null; requestId: string | null }

const usd = (n: number) => (n > 0 && n < 0.0001 ? "under $0.0001" : `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`);
const price = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const PURPOSE: Record<string, string> = { test: "Connection test" };
const STATUS: Record<AiCallStatus, [text: string, look: string]> = { pending: ["Waiting", "running"], done: ["Answered", "passed"], failed: ["Refused", "failed"], unknown: ["No answer", "env_error"] };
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
      {q.data && <KeyCard ai={q.data} />}
      {q.data && <CallLog keepTextDays={q.data.keepTextDays} />}
    </>
  );
}

function Controls({ ai }: { ai: Ai }) {
  const { orgId } = useCurrentOrg();
  const toast = useToast();
  const s = ai.settings;
  const [budget, setBudget] = useState(String(s.monthlyBudgetUsd));
  const [model, setModel] = useState(s.model);
  const [asking, setAsking] = useState(false);
  useEffect(() => { setBudget(String(s.monthlyBudgetUsd)); setModel(s.model); }, [s.monthlyBudgetUsd, s.model]);
  const save = useAction((next: Partial<Settings>) => api("PUT", `/orgs/${orgId}/ai`, { ...s, ...next }), [keys.ai(orgId), keys.audit(orgId)]);
  const test = useAction(() => api<{ answer: string; costUsd: number }>("POST", `/orgs/${orgId}/ai/test`), [keys.ai(orgId)]);
  const n = Number(budget), budgetOk = budget.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= ai.maxBudgetUsd;
  const ready = !!ai.key || ai.platformKey;
  const chosen = ai.models.find((m) => m.id === model);
  return (
    <>
      <p style={{ margin: 0 }}>
        <span className={`status ${s.enabled ? "setup-ok" : "setup-info"}`} data-testid="ai-state">{s.enabled ? "On" : "Off"}</span>{" "}
        <span className="muted small">{s.enabled ? <>since <When at={ai.enabledAt} />{ai.enabledBy ? ` by ${ai.enabledBy}` : ""}</> : "Nothing is sent to an AI provider."}</span>
      </p>
      <p className="small muted" style={{ margin: 0 }}>No part of VeriQ uses AI yet, except the connection test here. The agents that will write test cases come next and follow these settings.</p>
      <dl className="kv"><dt>This month</dt><dd data-testid="ai-spend">{usd(ai.month.spentUsd)} of ${s.monthlyBudgetUsd} · {plural(ai.month.calls, "call")}</dd></dl>
      <form className="form" onSubmit={(e) => { e.preventDefault(); save.mutate({ monthlyBudgetUsd: n, model }, { onSuccess: () => toast("AI settings saved") }); }}>
        <Field label="Monthly budget (US dollars)" hint="Whole dollars, for a calendar month in UTC. A call that could go over it isn't sent." error={budgetOk ? undefined : `Enter a whole number from 0 to ${ai.maxBudgetUsd}`}>
          {(id) => <Input id={id} inputMode="numeric" value={budget} onChange={(e) => setBudget(e.target.value)} />}
        </Field>
        <Field label="Model" hint={chosen && <>{price(chosen.input)} per million tokens in, {price(chosen.output)} out{chosen.long ? `; ${price(chosen.long.input)} and ${price(chosen.long.output)} for a call over ${chosen.long.over.toLocaleString("en")} tokens` : ""}. <a href={ai.pricesUrl} target="_blank" rel="noreferrer">Prices</a> as of {ai.pricesAsOf}.</>}>
          {(id) => <select id={id} className="input" value={model} onChange={(e) => setModel(e.target.value)}>{ai.models.map((m) => <option key={m.id} value={m.id}>{m.name}: {m.note}</option>)}</select>}
        </Field>
        <ErrorAlert error={save.error} />
        <div className="btn-row">
          <Button type="submit" disabled={!budgetOk || (n === s.monthlyBudgetUsd && model === s.model)} busy={save.isPending && !asking}>Save AI settings</Button>
          {s.enabled
            ? <Button type="button" onClick={() => save.mutate({ enabled: false }, { onSuccess: () => toast("AI is off") })}>Turn AI off</Button>
            : <Button type="button" variant="primary" disabled={!ready} onClick={() => setAsking(true)}>Turn AI on</Button>}
          {s.enabled && <Button type="button" busy={test.isPending} onClick={() => test.mutate(undefined)}>Test the connection</Button>}
        </div>
        {!ready && <p className="muted small" style={{ margin: 0 }}>To turn it on, add an API key first.</p>}
      </form>
      <ErrorAlert error={test.error} />
      {test.data && <div className="alert ok" role="status"><b>The AI provider answered</b> for {usd(test.data.costUsd)}: “{test.data.answer}” The log below shows what was sent.</div>}
      {asking && (
        <Modal
          title="Turn AI on?" onClose={() => setAsking(false)}
          footer={<><Button onClick={() => setAsking(false)}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => save.mutate({ enabled: true }, { onSuccess: () => { setAsking(false); toast("AI is on"); } })}>Turn AI on</Button></>}
        >
          <p>Once agents use it, parts of your projects are sent to <b>Anthropic</b> (the Claude API) {ai.key ? "with your organization's key" : "with this server's key"}: for example routes, page texts and code excerpts.</p>
          <ul>
            <li>Passwords, keys, email addresses, phone, card and ID numbers are taken out first. Names and addresses in running text can't all be recognized.</li>
            <li>The log shows owners and admins exactly what was sent, for {ai.keepTextDays} days.</li>
            <li>Calls stop at ${s.monthlyBudgetUsd} a month.</li>
          </ul>
          <p>If you test for clients, check that your agreement with them allows it.</p>
          <ErrorAlert error={save.error} />
        </Modal>
      )}
    </>
  );
}

function KeyCard({ ai }: { ai: Ai }) {
  const { orgId } = useCurrentOrg();
  const toast = useToast();
  const [key, setKey] = useState("");
  const [removing, setRemoving] = useState(false);
  const stale = [keys.ai(orgId), keys.audit(orgId)];
  const save = useAction((k: string) => api("PUT", `/orgs/${orgId}/ai/key`, { key: k }), stale);
  const remove = useAction(() => api("DELETE", `/orgs/${orgId}/ai/key`), stale);
  return (
    <section className="panel" aria-labelledby="aik-h">
      <div className="panel-head"><h2 id="aik-h">AI key</h2></div>
      <form className="panel-body form" onSubmit={(e) => { e.preventDefault(); save.mutate(key.trim(), { onSuccess: () => { setKey(""); toast("API key checked and saved"); } }); }}>
        <p className="small" style={{ margin: 0 }} data-testid="ai-key">
          {ai.key ? <>Your organization's key, ending in <code>{ai.key.hint}</code>, added <When at={ai.key.setAt} />. Anthropic bills you directly.</>
            : ai.platformKey ? "This server has a key that all its organizations share, with one shared budget. Add your own to use your own Anthropic account."
              : "No key yet. AI needs a Claude API key from your Anthropic account."}
        </p>
        <Field label={ai.key ? "Replace the Claude API key" : "Claude API key"} hint={<>Create one in the <a href="https://platform.claude.com/" target="_blank" rel="noreferrer">Claude Console</a>. VeriQ checks it, stores it encrypted and never shows it again.</>}>
          {(id) => <Input id={id} type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />}
        </Field>
        <ErrorAlert error={save.error} />
        <div className="btn-row">
          <Button type="submit" disabled={!key.trim()} busy={save.isPending}>Check and save key</Button>
          {ai.key && <Button type="button" variant="ghost" onClick={() => setRemoving(true)}>Remove key</Button>}
        </div>
      </form>
      {removing && <Confirm title="Remove the API key?" action="Remove key" body="AI is turned off as well. Also delete the key in the Claude Console if nothing else uses it." onConfirm={() => remove.mutateAsync(undefined).then(() => toast("API key removed, AI is off"))} onClose={() => setRemoving(false)} />}
    </section>
  );
}

function CallLog({ keepTextDays }: { keepTextDays: number }) {
  const { orgId } = useCurrentOrg();
  const [limit, setLimit] = useState(20);
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery({ queryKey: [...keys.ai(orgId), "calls", limit], queryFn: () => api<{ calls: AiCall[]; more: boolean }>("GET", `/orgs/${orgId}/ai/calls?limit=${limit}`), placeholderData: (old) => old });
  return (
    <section className="panel settings-wide" aria-labelledby="ail-h">
      <div className="panel-head"><div><h2 id="ail-h">AI log</h2><p className="muted small" style={{ margin: 0 }}>Every call to the AI provider. The texts are deleted after {keepTextDays} days; the call and its cost stay.</p></div></div>
      {q.isLoading ? <Loading /> : q.error ? <div className="panel-body"><ErrorAlert error={q.error} /></div> : !q.data!.calls.length ? <Empty title="Nothing has been sent" /> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>When</th><th>What for</th><th>Result</th><th>Taken out</th><th>Cost</th><th><span className="sr-only">Details</span></th></tr></thead>
            <tbody>
              {q.data!.calls.map((c) => (
                <tr key={c.id} data-testid="ai-call">
                  <td className="nowrap"><When at={c.createdAt} /></td>
                  <td>{PURPOSE[c.purpose] ?? c.purpose}{c.projectName && <div className="muted small">{c.projectName}</div>}</td>
                  <td><CallStatus status={c.status} />{c.error && <div className="muted small">{c.error}</div>}</td>
                  <td className="small">{removed(c.redactions) || <span className="muted">Nothing found</span>}</td>
                  <td className="nowrap">{c.status === "unknown" || c.status === "pending" ? `up to ${usd(c.costUsd)}` : usd(c.costUsd)}</td>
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
            <dt>Model</dt><dd>{c.model}, {c.keySource === "org" ? "your organization's key" : "the server's key"}</dd>
            {c.inputTokens != null && <><dt>Size</dt><dd>{c.inputTokens.toLocaleString("en")} tokens in, {c.outputTokens!.toLocaleString("en")} out{c.durationMs != null ? `, ${fmtDuration(c.durationMs)}` : ""}</dd></>}
            {c.userName && <><dt>Started by</dt><dd>{c.userName}</dd></>}
            {c.requestId && <><dt>Anthropic's request ID</dt><dd><code>{c.requestId}</code></dd></>}
          </dl>
          {c.sent ? <>{text("Instructions", c.sent.system)}{text("Text", c.sent.prompt)}</> : <p className="muted">The texts were deleted after {keepTextDays} days.</p>}
          {c.answer && text("Answer", c.answer)}
        </div>
      )}
    </Modal>
  );
}

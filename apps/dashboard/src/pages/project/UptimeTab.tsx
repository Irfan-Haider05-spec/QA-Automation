/**
 * Uptime: VeriQ's server checks each monitored environment every minute (or as set). Per
 * environment: its state now, availability over 24 hours, 7 and 30 days (from checks only, with
 * how many checks back each number), response times, a 30-day strip and the incidents.
 */
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../../api/client";
import { keys, useAction, useEnvironments, useUptime } from "../../api/queries";
import type { UptimeEnvironment, UptimeMonitor, UptimeWindow } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { Button, Confirm, Empty, ErrorAlert, Field, Input, Loading, useToast, When } from "../../components/ui";

const INTERVALS: Array<[number, string]> = [[60, "Every minute"], [300, "Every 5 minutes"], [900, "Every 15 minutes"], [3600, "Every hour"]];
const pct = (n: number | null) => (n === null ? "No data" : `${n >= 100 ? "100" : n.toFixed(n >= 99 ? 2 : 1)}%`);
const fmtDuration = (m: number) => (m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`);

type State = { label: string; tone: "up" | "slow" | "down" | "off" | "wrong" };
function stateOf(m: UptimeMonitor | null): State {
  if (!m) return { label: "Not monitored", tone: "off" };
  if (!m.enabled) return { label: "Turned off", tone: "off" };
  if (m.openIncident) return { label: "Down", tone: "down" };
  if (m.lastReason?.startsWith("Paused")) return { label: "Paused", tone: "off" };
  switch (m.lastOutcome) {
    case "up": return { label: "Up", tone: "up" };
    case "slow": return { label: "Slow", tone: "slow" };
    case "down": return { label: "Failing", tone: "slow" };
    case "error": return { label: "Check the path", tone: "wrong" };
    default: return { label: "Waiting for the first check", tone: "off" };
  }
}

function Stat({ label, w, target }: { label: string; w: UptimeWindow; target: number }) {
  const below = w.availability !== null && w.availability < target;
  return (
    <div className="up-stat">
      <span className="up-stat-label">{label}</span>
      <span className={`up-stat-value${below ? " below" : ""}`}>{pct(w.availability)}</span>
      <span className="muted small">{w.checks.toLocaleString()} check{w.checks === 1 ? "" : "s"}{w.checks ? ` · ${w.coverage}% of the time checked` : ""}</span>
    </div>
  );
}

/** Thirty days, one bar each: met the target, slightly under, well under, or not checked */
function DayStrip({ m }: { m: UptimeMonitor }) {
  const byDay = new Map(m.days.map((d) => [d.day, d]));
  const days = Array.from({ length: 30 }, (_, i) => new Date(Date.now() - (29 - i) * 86_400_000).toISOString().slice(0, 10));
  const met = m.days.filter((d) => d.availability !== null && d.availability >= m.targetPercent).length;
  const checked = m.days.filter((d) => d.availability !== null).length;
  return (
    <div className="up-strip" role="img" aria-label={`Last 30 days: ${checked} day(s) checked, ${met} met the ${m.targetPercent}% target`}>
      {days.map((day) => {
        const d = byDay.get(day);
        const tone = !d || d.availability === null ? "none" : d.availability >= m.targetPercent ? "met" : d.availability >= m.targetPercent - 1 ? "near" : "under";
        return <span key={day} className={`up-day ${tone}`} title={d ? `${day}: ${pct(d.availability)} (${d.checks} checks${d.down ? `, ${d.down} down` : ""})` : `${day}: not checked`} />;
      })}
    </div>
  );
}

function MonitorForm({ env, m, onDone }: { env: UptimeEnvironment; m: UptimeMonitor | null; onDone: () => void }) {
  const { orgId } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const toast = useToast();
  const [f, setF] = useState({ path: m?.path ?? "/health", interval: m?.intervalSeconds ?? 60, slowMs: String(m?.slowMs ?? 2000), target: String(m?.targetPercent ?? 99.9) });
  const save = useAction(() => api("PUT", `/orgs/${orgId}/projects/${projectId}/uptime/${env.environmentId}`, {
    enabled: true, path: f.path.trim(), intervalSeconds: f.interval, slowMs: Number(f.slowMs), targetPercent: Number(f.target),
  }), [keys.uptime(orgId, projectId), keys.readiness(orgId, projectId)]);
  const base = env.url ? env.url.slice(0, env.url.length - (m?.path ?? "/").length) : "";
  return (
    <form className="form" onSubmit={async (e) => { e.preventDefault(); if (await save.mutateAsync(undefined).then(() => true, () => false)) { toast(m ? "Monitor updated" : "Monitoring turned on"); onDone(); } }}>
      <div className="form-grid">
        <Field label="Path to check" hint={`VeriQ requests ${base}${f.path || "/"}. Use a route that answers 200 without logging in, such as the health route.`}>
          {(id) => <Input id={id} value={f.path} onChange={(e) => setF({ ...f, path: e.target.value })} required />}
        </Field>
        <Field label="How often">
          {(id) => <select id={id} className="input" value={f.interval} onChange={(e) => setF({ ...f, interval: Number(e.target.value) })}>{INTERVALS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>}
        </Field>
        <Field label="Slow above (ms)" hint="Answers slower than this count as up, and are marked slow.">{(id) => <Input id={id} inputMode="numeric" value={f.slowMs} onChange={(e) => setF({ ...f, slowMs: e.target.value })} />}</Field>
        <Field label="Target (%)" hint="The availability you promise, e.g. 99.9 (about 43 minutes down a month).">{(id) => <Input id={id} inputMode="decimal" value={f.target} onChange={(e) => setF({ ...f, target: e.target.value })} />}</Field>
      </div>
      <ErrorAlert error={save.error} />
      <div className="btn-row">
        <Button variant="primary" type="submit" busy={save.isPending}>{m ? "Save" : "Turn on monitoring"}</Button>
        {m && <Button type="button" onClick={onDone}>Cancel</Button>}
      </div>
    </form>
  );
}

function EnvironmentUptime({ env, runsInGitHub }: { env: UptimeEnvironment; runsInGitHub: boolean }) {
  const { orgId, can } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const toast = useToast();
  const manage = can("uptime.manage");
  const m = env.monitor;
  const [editing, setEditing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const invalidate = [keys.uptime(orgId, projectId), keys.readiness(orgId, projectId)];
  const check = useAction(() => api<{ check: { outcome: string; reason: string | null; ms: number | null } }>("POST", `/orgs/${orgId}/projects/${projectId}/uptime/${env.environmentId}/check`), invalidate);
  const stop = useAction(() => api("DELETE", `/orgs/${orgId}/projects/${projectId}/uptime/${env.environmentId}`), invalidate);
  const state = stateOf(m);
  const base = `/o/${orgId}/projects/${projectId}`;
  const headId = `up-${env.environmentId}`;
  return (
    <section className="panel" aria-labelledby={headId} data-testid="uptime-env">
      <div className="panel-head">
        <h2 id={headId}>{env.environmentName}</h2>
        <span className={`up-state ${state.tone}`}>{state.label}</span>
      </div>
      <div className="panel-body" style={{ display: "grid", gap: 14 }}>
        {env.url && <p className="mono small muted" style={{ margin: 0 }}>{env.url}</p>}
        {runsInGitHub ? (
          <p className="muted" style={{ margin: 0 }}>This environment runs inside GitHub for each CI run (127.0.0.1), so there is nothing to monitor from VeriQ. Monitor your hosted staging or production instead.</p>
        ) : !env.url ? (
          <p className="muted" style={{ margin: 0 }}>Add an API or dashboard URL to this environment first.</p>
        ) : !m && !env.verified ? (
          <p className="muted" style={{ margin: 0 }}>VeriQ only monitors sites their owner has verified. <Link to={`${base}/environments`}>Verify the domain</Link> first.</p>
        ) : !m ? (
          manage ? <MonitorForm env={env} m={null} onDone={() => {}} /> : <p className="muted" style={{ margin: 0 }}>Not monitored yet. An owner, admin or developer can turn it on.</p>
        ) : editing ? (
          <MonitorForm env={env} m={m} onDone={() => setEditing(false)} />
        ) : (
          <>
            {m.openIncident && (
              <div className="alert error" role="alert">Down since <When at={m.openIncident.startedAt} />: {m.openIncident.cause}</div>
            )}
            {m.lastReason && !m.openIncident && m.lastOutcome !== "up" && <div className="alert warn">{m.lastReason}</div>}
            <div className="up-stats">
              <Stat label="Last 24 hours" w={m.windows.day} target={m.targetPercent} />
              <Stat label="Last 7 days" w={m.windows.week} target={m.targetPercent} />
              <Stat label="Last 30 days" w={m.windows.month} target={m.targetPercent} />
              <div className="up-stat">
                <span className="up-stat-label">Response time (24 h)</span>
                <span className="up-stat-value">{m.latency.p50 === null ? "No data" : `${m.latency.p50} ms`}</span>
                <span className="muted small">{m.latency.p95 === null ? "" : `95% under ${m.latency.p95} ms`}</span>
              </div>
            </div>
            <div style={{ display: "grid", gap: 6 }}>
              <span className="small muted">Last 30 days · target {m.targetPercent}% · {INTERVALS.find(([v]) => v === m.intervalSeconds)?.[1].toLowerCase() ?? `every ${m.intervalSeconds} s`}</span>
              <DayStrip m={m} />
            </div>
            {m.incidents.length ? (
              <div className="table-wrap">
                <table className="table">
                  <caption className="sr-only">Incidents</caption>
                  <thead><tr><th>Started</th><th>Lasted</th><th>Cause</th></tr></thead>
                  <tbody>
                    {m.incidents.map((i) => (
                      <tr key={i.id}>
                        <td className="nowrap"><When at={i.startedAt} /></td>
                        <td className="nowrap">{i.endedAt ? fmtDuration(i.minutes) : <b>Ongoing ({fmtDuration(i.minutes)})</b>}</td>
                        <td>{i.cause}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <p className="muted small" style={{ margin: 0 }}>No incidents. An incident opens after two failed checks in a row.</p>}
            <div className="btn-row" style={{ alignItems: "center" }}>
              <span className="muted small">Last check: <When at={m.lastCheckedAt} /></span>
              {manage && <>
                <Button size="sm" busy={check.isPending} onClick={async () => {
                  const r = await check.mutateAsync(undefined).catch(() => null);
                  if (r) toast(r.check.outcome === "up" ? `Up: answered in ${r.check.ms} ms` : `${r.check.outcome === "slow" ? "Slow" : r.check.outcome === "down" ? "Down" : "Check the path"}: ${r.check.reason}`);
                }}>Check now</Button>
                <Button size="sm" onClick={() => setEditing(true)}>Settings</Button>
                <Button size="sm" variant="danger" onClick={() => setStopping(true)}>Stop monitoring</Button>
              </>}
            </div>
            <ErrorAlert error={check.error} />
          </>
        )}
      </div>
      {stopping && (
        <Confirm title={`Stop monitoring ${env.environmentName}?`} action="Stop monitoring" onClose={() => setStopping(false)}
          body="Its checks and incidents are deleted. The uptime readiness item goes back to not tested."
          onConfirm={async () => { await stop.mutateAsync(undefined); toast("Monitoring stopped"); }} />
      )}
    </section>
  );
}

export function UptimeTab() {
  const { orgId } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const q = useUptime(orgId, projectId);
  const envs = useEnvironments(orgId, projectId);
  if (q.isLoading || envs.isLoading) return <Loading />;
  if (q.error) return <ErrorAlert error={q.error} />;
  const inGitHub = new Set((envs.data ?? []).filter((e) => e.runsInGitHub).map((e) => e.id));
  return (
    <div style={{ display: "grid", gap: 16 }}>
      <p className="muted" style={{ margin: 0 }}>VeriQ's server checks each monitored environment from outside, every minute or as you set, and tells your notification channels when it goes down and comes back. Availability counts only checked time.</p>
      {!q.data!.length
        ? <Empty title="No environments yet">Add your hosted staging or production on the Environments tab, verify its domain, then turn monitoring on here.</Empty>
        : q.data!.map((e) => <EnvironmentUptime key={e.environmentId} env={e} runsInGitHub={inGitHub.has(e.environmentId)} />)}
    </div>
  );
}

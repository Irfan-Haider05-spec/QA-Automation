/**
 * The client report, as shown in the dashboard and on public share links, and
 * printed to PDF (see the print rules in app.css). Plain language, no evidence.
 */
import { useEffect, useRef, useState } from "react";
import { READINESS_AREAS } from "@qa/shared";
import type { Report, ReadinessStatus } from "../api/types";
import { SeverityLabel } from "./ui";

const SEV = ["critical", "high", "medium", "low", "info"] as const;
const fmtDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const fmtShort = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });

/**
 * Runs per day. Position carries the outcome so it reads without color:
 * passed runs grow up from the baseline, runs that didn't pass grow down;
 * "couldn't reach" is hatched. A legend and a table view are always there.
 */
function DailyChart({ days }: { days: Report["days"] }) {
  const [hover, setHover] = useState<number | null>(null);
  // Drawn at the box's real width so axis text keeps its size on phones (a scaled viewBox shrinks it)
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(720);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = 180, pad = { l: 28, r: 8, t: 12, b: 24 };
  const mid = pad.t + (H - pad.t - pad.b) / 2;
  const half = (H - pad.t - pad.b) / 2 - 4;
  const max = Math.max(1, ...days.map((d) => Math.max(d.passed, d.failed + d.envError)));
  const slot = (W - pad.l - pad.r) / days.length;
  const bw = Math.max(2, Math.min(24, slot - 2));
  const y = (n: number) => (n / max) * half;
  const ticks = days.length <= 14 ? days.map((_, i) => i) : [0, Math.floor(days.length / 2), days.length - 1];
  // Rounded data-end, square at the baseline
  const bar = (x: number, h: number, up: boolean) => {
    if (h <= 0) return "";
    const r = Math.min(4, bw / 2, h);
    return up
      ? `M${x},${mid - 1} V${mid - h + r} Q${x},${mid - h} ${x + r},${mid - h} H${x + bw - r} Q${x + bw},${mid - h} ${x + bw},${mid - h + r} V${mid - 1} Z`
      : `M${x},${mid + 1} V${mid + h - r} Q${x},${mid + h} ${x + r},${mid + h} H${x + bw - r} Q${x + bw},${mid + h} ${x + bw},${mid + h - r} V${mid + 1} Z`;
  };
  const hv = hover !== null ? days[hover] : null;
  return (
    <figure className="chart" aria-labelledby="chart-cap">
      <figcaption id="chart-cap" className="chart-head">
        <span>Runs per day</span>
        <span className="legend" aria-hidden="true">
          <span><i className="sw pass" />Passed (above the line)</span>
          <span><i className="sw fail" />Failed (below)</span>
          <span><i className="sw env" />Couldn't test the environment</span>
        </span>
      </figcaption>
      <div className="chart-box" ref={box}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Runs per day from ${fmtDay(days[0].date)} to ${fmtDay(days[days.length - 1].date)}. The table below has the numbers.`} onMouseLeave={() => setHover(null)}>
          <defs>
            <pattern id="hatch" patternUnits="userSpaceOnUse" width="5" height="5" patternTransform="rotate(45)">
              <rect width="5" height="5" className="hatch-bg" />
              <line x1="0" y1="0" x2="0" y2="5" className="hatch-line" strokeWidth="2.2" />
            </pattern>
          </defs>
          <text x={pad.l - 6} y={mid - half + 4} className="axis" textAnchor="end">{max}</text>
          <text x={pad.l - 6} y={mid + half + 4} className="axis" textAnchor="end">{max}</text>
          <line x1={pad.l} x2={W - pad.r} y1={mid} y2={mid} className="baseline" />
          {days.map((d, i) => {
            const x = pad.l + i * slot + (slot - bw) / 2;
            const failH = y(d.failed);
            const envH = y(d.envError);
            return (
              <g key={d.date} className={hover === i ? "day on" : "day"}>
                <path d={bar(x, y(d.passed), true)} className="m-pass" />
                {/* stacked below: failed next to the line, then a 2px gap, then couldn't-reach */}
                <path d={bar(x, failH, false)} className="m-fail" />
                {envH > 0 && <rect x={x} y={mid + failH + (failH ? 2 : 1)} width={bw} height={Math.max(2, envH - (failH ? 2 : 0))} rx={Math.min(2, bw / 2)} className="m-env" fill="url(#hatch)" />}
                <rect x={pad.l + i * slot} y={pad.t} width={slot} height={H - pad.t - pad.b} fill="transparent" onMouseEnter={() => setHover(i)} />
              </g>
            );
          })}
          {ticks.map((i) => (
            <text key={i} x={pad.l + i * slot + slot / 2} y={H - 6} className="axis" textAnchor={i === 0 && days.length > 14 ? "start" : i === days.length - 1 && days.length > 14 ? "end" : "middle"}>
              {fmtShort(days[i].date)}
            </text>
          ))}
        </svg>
        {hv && (
          <div className="tip" style={{ left: `${((pad.l + hover! * slot + slot / 2) / W) * 100}%` }} role="status">
            <b>{fmtDay(hv.date)}</b>
            <span>{hv.passed} passed</span><span>{hv.failed} failed</span>{hv.envError > 0 && <span>{hv.envError} couldn't reach</span>}
          </div>
        )}
      </div>
      <details className="no-print">
        <summary>Show as a table</summary>
        <table className="table compact">
          <thead><tr><th>Day</th><th className="num">Passed</th><th className="num">Failed</th><th className="num">Couldn't test</th></tr></thead>
          <tbody>{days.filter((d) => d.passed + d.failed + d.envError > 0).map((d) => <tr key={d.date}><td>{fmtDay(d.date)}</td><td className="num">{d.passed}</td><td className="num">{d.failed}</td><td className="num">{d.envError}</td></tr>)}</tbody>
        </table>
      </details>
    </figure>
  );
}

/** Plain text with its https links made clickable (a check's fix text names the rule's page) */
export function Linked({ text }: { text: string }) {
  return <>{text.split(/(https:\/\/[^\s<>"]+)/).map((part, i) => (i % 2 ? <a key={i} href={part} target="_blank" rel="noreferrer">{part}</a> : part))}</>;
}

const RD_LABEL: Record<ReadinessStatus, string> = {
  verified: "Verified by VeriQ", issue: "Problem found", accepted: "Accepted risk", confirmed: "Confirmed by the team", expired: "Confirmation expired",
  not_applicable: "Not applicable", not_tested: "Not checked", coming: "Not checked", needs_evidence: "Not confirmed",
};

/** Uptime over the period, from VeriQ's monitor: how much of it was checked, and the incidents */
function UptimeSection({ uptime, single }: { uptime: NonNullable<Report["uptime"]>; single: boolean }) {
  const pct = (n: number | null) => (n === null ? "No data" : `${n >= 100 ? "100" : n.toFixed(n >= 99 ? 2 : 1)}%`);
  return (
    <section aria-labelledby="ru-h">
      <h2 id="ru-h">Uptime</h2>
      <p className="small muted">VeriQ's server checked these environments from outside during the period. Availability counts only checked time; "Checked" says how much of the period that was.</p>
      <div className="table-wrap"><table className="table compact">
        <thead><tr>{!single && <th>Project</th>}<th>Environment</th><th className="num">Availability</th><th className="num">Target</th><th className="num">Checked</th><th className="num">Incidents</th><th className="num">Time down</th></tr></thead>
        <tbody>
          {uptime.map((u) => (
            <tr key={`${u.project}/${u.environment}`}>
              {!single && <td>{u.project}</td>}
              <td>{u.environment}</td>
              <td className="num" data-testid="uptime-availability"><strong>{pct(u.availability)}</strong></td>
              <td className="num">{u.targetPercent}%</td>
              <td className="num">{u.coverage}%</td>
              <td className="num">{u.incidents}</td>
              <td className="num">{u.downMinutes < 60 ? `${u.downMinutes} min` : `${Math.floor(u.downMinutes / 60)} h ${u.downMinutes % 60} min`}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
    </section>
  );
}

/** Production readiness: what is shown to be in place, and by whom. A client sees statuses only. */
function ReadinessSection({ readiness, single }: { readiness: NonNullable<Report["readiness"]>; single: boolean }) {
  return (
    <section aria-labelledby="rr-h">
      <h2 id="rr-h">Production readiness</h2>
      <p className="small muted">
        {single ? `Of the ${readiness[0].summary.total} production checklist items that apply to this project` : "Of the production checklist items that apply to each project"}: "Verified by VeriQ" means a VeriQ test of the item ran in the 30 days before the report's end and found no problem.
        "Confirmed by the team" covers what no outside tool can test (backups, incident practice), as stated by the team.
      </p>
      <div className="table-wrap"><table className="table compact">
        <thead><tr>{!single && <th>Project</th>}<th className="num">Shown in place</th><th className="num">Verified by VeriQ</th><th className="num">Confirmed by the team</th><th className="num">Problems</th><th className="num">Not checked</th><th className="num">Not applicable</th></tr></thead>
        <tbody>
          {readiness.map((p) => (
            <tr key={p.project}>
              {!single && <td>{p.project}</td>}
              <td className="num" data-testid="readiness-ready"><strong>{p.summary.ready}%</strong></td>
              <td className="num">{p.summary.verified}</td>
              <td className="num">{p.summary.confirmed}</td>
              <td className="num">{p.summary.issues}</td>
              <td className="num">{p.summary.notTested + (p.summary.coming ?? 0) + p.summary.needsEvidence + p.summary.expired}</td>
              <td className="num">{p.summary.notApplicable}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      {single && readiness[0].items.length > 0 && (
        <div style={{ display: "grid", gap: 12 }} data-testid="readiness-items">
          {Object.entries(READINESS_AREAS).map(([area, label]) => {
            const items = readiness[0].items.filter((i) => i.area === area);
            return items.length ? (
              <div key={area} className="table-wrap"><table className="table compact" aria-label={label}>
                <thead><tr><th colSpan={3}>{label}</th></tr></thead>
                <tbody>
                  {items.map((i) => (
                    <tr key={`${i.n}-${i.title}`}>
                      <td className="num muted" style={{ width: 40 }}>{i.n || "+"}</td>
                      <td>{i.title}{i.problems > 0 && <span className="small muted"> · {i.problems} open problem{i.problems === 1 ? "" : "s"}</span>}</td>
                      <td className="nowrap"><span className={`status rd-${i.status}`}>{RD_LABEL[i.status]}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            ) : null;
          })}
        </div>
      )}
    </section>
  );
}

export function ReportView({ report: r }: { report: Report }) {
  const t = r.totals;
  return (
    <article className="report" aria-label={`Quality report for ${r.scope.name}`}>
      <header className="report-head">
        <p className="report-org">{r.org.name}</p>
        <h1>{r.scope.name}: quality report</h1>
        <p className="muted">{fmtDay(r.period.from)} to {fmtDay(r.period.to)} · {t.projects === 1 ? "1 project" : `${t.projects} projects`}</p>
      </header>

      <section className="report-lead" aria-label="Summary">
        <div className="lead-main">
          <span className="lead-num" data-testid="pass-rate">{t.passRate === null ? "No runs" : `${t.passRate}%`}</span>
          <span className="lead-label">{t.passRate === null ? (t.runs ? "no run could test the environment" : "in this period") : `of ${t.tested ?? t.runs} test runs passed the quality gate`}</span>
          <span className="small muted" data-testid="pass-basis">
            A run passes when it finds no new issue at the blocking level.{t.envErrors > 0 && ` ${t.envErrors} run${t.envErrors === 1 ? "" : "s"} couldn't test the environment (setup problems such as a test account that couldn't log in) and ${t.envErrors === 1 ? "isn't" : "aren't"} counted.`}
          </span>
        </div>
        <dl className="lead-facts">
          <div><dt>Open issues</dt><dd>{t.openIssues}</dd></div>
          <div><dt>Fixed</dt><dd>{t.fixedIssues}</dd></div>
          <div><dt>New</dt><dd>{t.newIssues}</dd></div>
          <div><dt>Came back</dt><dd>{t.regressions}</dd></div>
        </dl>
      </section>

      {t.openIssues > 0 && (
        <p className="sev-line" aria-label="Open issues by severity">
          {SEV.filter((s) => t.openBySeverity[s]).map((s) => <span key={s}><SeverityLabel s={s} /> {t.openBySeverity[s]}</span>)}
        </p>
      )}

      {t.runs > 0 && <DailyChart days={r.days} />}

      {r.projects.length > 1 && (
        <section aria-labelledby="rp-h">
          <h2 id="rp-h">Projects</h2>
          <div className="table-wrap"><table className="table compact">
            <thead><tr><th>Project</th><th className="num">Runs</th><th className="num">Passed</th><th>Latest run</th><th className="num">Open</th><th className="num">Fixed</th></tr></thead>
            <tbody>
              {r.projects.map((p) => (
                <tr key={p.id}>
                  <td>{p.name}</td>
                  <td className="num">{p.runs}</td>
                  <td className="num">{p.passRate === null ? "–" : `${p.passRate}%`}</td>
                  <td>{p.lastRun ? <span className={`status ${p.lastRun.status}`}>{p.lastRun.status === "passed" ? "Passed" : p.lastRun.status === "failed" ? "Failed" : "Couldn't test"}</span> : <span className="muted">No runs</span>}</td>
                  <td className="num">{SEV.reduce((a, s) => a + p.open[s], 0)}</td>
                  <td className="num">{p.fixedInPeriod}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </section>
      )}

      {!!r.uptime?.length && <UptimeSection uptime={r.uptime} single={r.scope.type === "project"} />}

      {!!r.readiness?.length && <ReadinessSection readiness={r.readiness} single={r.scope.type === "project"} />}

      {!!r.checks?.length && (
        <section aria-labelledby="rc-h">
          <h2 id="rc-h">What was tested</h2>
          <div className="table-wrap"><table className="table compact">
            <thead><tr><th>Check</th><th>How it works</th><th className="num">Runs</th></tr></thead>
            <tbody>
              {r.checks.map((c) => (
                <tr key={c.plugin}>
                  <td className="nowrap">{c.name}<div className="small muted">{c.kind === "source" ? "Reads the code" : "Tests the deployed app"}</div></td>
                  <td className="small">{c.how}</td>
                  <td className="num">{c.ran}{c.skipped > 0 && <div className="small muted">{c.skipped} skipped</div>}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </section>
      )}

      <section aria-labelledby="ro-h">
        <h2 id="ro-h">Open issues</h2>
        {!r.openIssues.length ? <p className="muted">None. Every issue found so far is fixed.</p> : (
          <div className="table-wrap"><table className="table compact issues">
            <thead><tr><th>Severity</th><th>Issue</th>{r.projects.length > 1 && <th>Project</th>}<th>Since</th></tr></thead>
            <tbody>
              {r.openIssues.map((i, n) => (
                <tr key={n}>
                  <td><SeverityLabel s={i.severity} /></td>
                  <td>
                    <div>{i.title}</div>
                    <div className="small muted">{i.check && <>{i.check} · </>}<span className="mono">{i.target}</span></div>
                    {i.where && (i.where.pages.length > 0 || i.where.file) && (
                      <div className="small"><b>Where:</b> {i.where.file ? <span className="mono">{i.where.file}</span> : <>on <span className="mono">{i.where.pages.join(", ")}</span></>}{i.where.elements.length > 0 && <>; element <span className="mono">{i.where.elements.join(" · ")}</span></>}</div>
                    )}
                    {i.where?.fix && <div className="small"><b>How to fix:</b> <Linked text={i.where.fix} /></div>}
                    {i.status === "accepted" && <div className="small">Accepted for now{i.acceptedUntil ? ` until ${fmtDay(i.acceptedUntil)}` : ""}{i.acceptedReason ? `: ${i.acceptedReason}` : ""}</div>}
                  </td>
                  {r.projects.length > 1 && <td>{i.project}</td>}
                  <td className="nowrap">{fmtDay(i.firstSeenAt.slice(0, 10))}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </section>

      {r.fixedIssues.length > 0 && (
        <section aria-labelledby="rf-h">
          <h2 id="rf-h">Fixed in this period</h2>
          <div className="table-wrap"><table className="table compact">
            <thead><tr><th>Severity</th><th>Issue</th>{r.projects.length > 1 && <th>Project</th>}<th>Fixed</th></tr></thead>
            <tbody>
              {r.fixedIssues.map((i, n) => (
                <tr key={n}>
                  <td><SeverityLabel s={i.severity} /></td>
                  <td><div>{i.title}</div><div className="mono small muted">{i.target}</div></td>
                  {r.projects.length > 1 && <td>{i.project}</td>}
                  <td className="nowrap">{fmtDay(i.fixedAt.slice(0, 10))}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </section>
      )}

      <footer className="report-foot muted small">
        Generated {new Date(r.generatedAt).toLocaleString()} by automated API and dashboard checks. Issues are counted once however often a check finds them. Setup problems (a run that couldn't test the environment) are not issues.
      </footer>
    </article>
  );
}

/** Open and fixed issues as CSV, for clients who track work in a spreadsheet */
export function reportCsv(r: Report): string {
  const esc = (v: string | number | null) => {
    const s = v === null ? "" : String(v);
    // Leading = + - @ would be run as formulas by spreadsheet apps
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const rows: Array<Array<string | number | null>> = [["Status", "Severity", "Project", "Issue", "Where", "Since or fixed", "Note", "Check", "Pages", "How to fix"]];
  for (const i of r.openIssues) rows.push([i.status === "accepted" ? "Accepted" : "Open", i.severity, i.project, i.title, i.target, i.firstSeenAt.slice(0, 10), i.acceptedReason, i.check ?? null, i.where?.file ?? i.where?.pages.join(" ") ?? null, i.where?.fix ?? null]);
  for (const i of r.fixedIssues) rows.push(["Fixed", i.severity, i.project, i.title, i.target, i.fixedAt.slice(0, 10), null, null, null, null]);
  return rows.map((row) => row.map(esc).join(",")).join("\r\n") + "\r\n";
}

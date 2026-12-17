/**
 * Checks: how accurate each check is on this project, from the team's reviews of its issues,
 * and whether its findings may fail the gate. Beta checks are advisory until reviews show they
 * are accurate; the project can make any check blocking or advisory.
 */
import { api } from "../../api/client";
import { keys, useAction, useChecks } from "../../api/queries";
import type { CheckAccuracy, CheckGate } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { Button, Empty, ErrorAlert, Loading, useToast } from "../../components/ui";
import { useParams } from "react-router-dom";

const pct = (n: number | null) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const GATE_LABEL: Record<CheckGate, string> = { blocking: "Blocking", advisory: "Advisory" };

function GateCell({ c, onSet, busy }: { c: CheckAccuracy; onSet: ((gate: CheckGate | null) => void) | null; busy: boolean }) {
  const source = c.setting ? "your choice" : c.tier === "beta" ? "beta" : "default";
  if (!onSet) return <span>{GATE_LABEL[c.gate]} <span className="muted small">({source})</span></span>;
  return (
    <>
      <label className="sr-only" htmlFor={`gate-${c.plugin}`}>Gate for {c.name}</label>
      <select id={`gate-${c.plugin}`} className="input" style={{ width: 210 }} disabled={busy} value={c.setting ?? ""}
        onChange={(e) => onSet((e.target.value || null) as CheckGate | null)}>
        <option value="">{`Default: ${GATE_LABEL[c.tier === "beta" ? "advisory" : "blocking"]}${c.tier === "beta" ? " (beta)" : ""}`}</option>
        <option value="blocking">Blocking</option>
        <option value="advisory">Advisory</option>
      </select>
    </>
  );
}

export function ChecksTab() {
  const { orgId, can } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const toast = useToast();
  const q = useChecks(orgId, projectId);
  const set = useAction(
    (v: { plugin: string; gate: CheckGate | null }) => api("PUT", `/orgs/${orgId}/projects/${projectId}/checks/${encodeURIComponent(v.plugin)}`, { gate: v.gate }),
    [keys.checks(orgId, projectId)],
  );
  const manage = can("checks.manage");
  const apply = async (c: CheckAccuracy, gate: CheckGate | null) => {
    if (await set.mutateAsync({ plugin: c.plugin, gate }).then(() => true).catch(() => false)) {
      toast(gate === null ? `${c.name} follows its default again` : `${c.name} is ${gate} now`);
    }
  };
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorAlert error={q.error} />;
  const { checks, rules } = q.data!;
  const toReview = checks.reduce((n, c) => n + c.unreviewed, 0);
  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h2>Checks</h2>
          <p className="small muted" style={{ margin: 0 }}>
            How accurate each check is here, from your team's reviews of its issues ({toReview} open issue{toReview === 1 ? "" : "s"} not reviewed yet).
            Blocking checks fail the gate; advisory ones report without failing it. Beta checks are advisory until reviews show they are accurate.
          </p>
        </div>
      </div>
      <ErrorAlert error={set.error} />
      {!checks.length ? (
        <Empty title="No checks yet">Checks appear here after the first run is uploaded.</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Check</th><th>Gate</th><th className="num">To review</th><th className="num">Real</th><th className="num">False positive</th>
                <th className="num">Not applicable</th><th className="num">Noise</th><th>Reviews suggest</th>
              </tr>
            </thead>
            <tbody>
              {checks.map((c) => (
                <tr key={c.plugin}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{c.name} {c.tier === "beta" && <span className="tag" title={c.betaReason ?? undefined}>Beta</span>}</div>
                    <div className="small muted"><span className="mono">{c.plugin}</span>{c.betaReason && <> · {c.betaReason}</>}</div>
                  </td>
                  <td className="nowrap"><GateCell c={c} busy={set.isPending} onSet={manage ? (g) => apply(c, g) : null} /></td>
                  <td className="num">{c.unreviewed}</td>
                  <td className="num">{c.confirmed}</td>
                  <td className="num">{c.falsePositive}</td>
                  <td className="num">{c.notApplicable}</td>
                  <td className="num">{pct(c.noise)}</td>
                  <td>
                    {c.suggestion === "block" ? (
                      <>Make it blocking {manage && <Button size="sm" busy={set.isPending} onClick={() => apply(c, "blocking")}>Make blocking</Button>}</>
                    ) : c.suggestion === "advise" ? (
                      <>Make it advisory {manage && <Button size="sm" busy={set.isPending} onClick={() => apply(c, "advisory")}>Make advisory</Button>}</>
                    ) : <span className="muted small">Nothing yet</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="panel-body">
        <p className="small muted" style={{ margin: 0 }}>
          Noise is the share of reviewed issues that were false positives or didn't apply. VeriQ suggests blocking after {rules.promoteMinReviewed} reviews
          with at most {pct(rules.promoteMaxNoise)} noise, and advisory after {rules.demoteMinReviewed} reviews with more than {pct(rules.demoteMinNoise)}.
          A repository's qa.config.ts (gate.blocking, gate.advisory) still decides for the runs from that repository.
        </p>
      </div>
    </div>
  );
}

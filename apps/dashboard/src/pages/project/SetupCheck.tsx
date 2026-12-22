/**
 * Check setup, on each environment's card: one row per thing the environment needs before a run can
 * test it, with what VeriQ found and the fix, linked to where the fix is made. The login check runs
 * on VeriQ's runner and fills in while the page is open.
 */
import { Link, useParams } from "react-router-dom";
import { api } from "../../api/client";
import { keys, useAction, useSetupCheck } from "../../api/queries";
import type { Environment, SetupCheck, SetupRow, SetupStatus } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { Button, ErrorAlert, When } from "../../components/ui";

const LABEL: Record<SetupStatus, string> = { ok: "OK", fail: "Fix this", warn: "Look at this", info: "Note", wait: "Waiting" };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function summary(c: SetupCheck, envName: string): string {
  const { fail, warn, wait } = c.summary;
  if (fail) return `${plural(fail, "thing")} to fix before runs can test ${envName}${warn ? `, ${warn} to look at` : ""}.`;
  if (wait) return `Nothing to fix so far; ${wait} still waiting.`;
  if (warn) return `Ready to test, with ${plural(warn, "thing")} to look at.`;
  return `Ready to test: everything ${envName} needs is in place.`;
}

function FixLink({ row, env, onEdit }: { row: SetupRow; env: Environment; onEdit: () => void }) {
  const { orgId } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const base = `/o/${orgId}/projects/${projectId}`;
  switch (row.where) {
    case "edit": return <Button size="sm" variant="ghost" onClick={onEdit}>Edit environment</Button>;
    case "verify": return <a className="small" href={`#verify-${env.id}`}>Go to domain verification</a>;
    case "accounts": return <a className="small" href={`#accounts-${env.id}`}>Go to test accounts</a>;
    case "ci": return <Link className="small" to={`${base}/ci`}>Open CI setup</Link>;
    case "uptime": return <Link className="small" to={`${base}/uptime`}>Open Uptime</Link>;
    default: return null;
  }
}

export function SetupCheckPanel({ env, onEdit }: { env: Environment; onEdit: () => void }) {
  const { orgId, can } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const q = useSetupCheck(orgId, projectId, env.id);
  const check = useAction(() => api<SetupCheck>("POST", `/orgs/${orgId}/projects/${projectId}/environments/${env.id}/setup-check`), [keys.setup(orgId, projectId, env.id)]);
  const data = q.data;
  const checked = !!data?.rows.length;
  return (
    <div className="setup-check" data-testid="setup-check" id={`setup-${env.id}`}>
      <div className="btn-row" style={{ justifyContent: "space-between" }}>
        <h3>Setup check</h3>
        {can("environments.manage") && (
          <Button size="sm" variant={checked ? undefined : "primary"} busy={check.isPending} onClick={() => check.mutate(undefined)}>
            {checked ? "Check again" : "Check setup"}
          </Button>
        )}
      </div>
      {check.isPending && <p className="small muted" role="status">Checking… a server that is starting up can take a minute and a half to answer.</p>}
      <ErrorAlert error={check.error ?? q.error} />
      {!checked ? (
        <p className="small muted">
          Not checked yet. Check setup looks at the addresses, the domain, the test accounts, whether the API and each login page answer, and whether
          VeriQ can log in, then says what to fix.
        </p>
      ) : (
        <>
          <p className="small" data-testid="setup-summary">
            {summary(data!, env.name)} <span className="muted">Checked <When at={data!.checkedAt} />.</span>
          </p>
          <ul className="setup-rows">
            {data!.rows.map((r) => (
              <li key={r.id} className="setup-row" data-testid={`setup-row-${r.id}`}>
                <span className={`status setup-${r.status}`}>{LABEL[r.status]}</span>
                <div>
                  <b>{r.title}</b>
                  <p className="small">{r.detail}</p>
                  {r.fix && (
                    <p className="small setup-fix">
                      <span><b>Fix:</b> {r.fix}</span> <FixLink row={r} env={env} onEdit={onEdit} />
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

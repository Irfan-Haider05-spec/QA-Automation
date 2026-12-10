/**
 * "Cloudflare bot protection": with a Cloudflare API token set here, each CI run allows its own
 * runner's IP on the site's zone for the run and removes it afterwards, so Bot Fight Mode can
 * stay on. The token is checked with Cloudflare when saved and never shown again.
 */
import { useState } from "react";
import { api } from "../../api/client";
import { keys, useAction, useCloudflare } from "../../api/queries";
import type { Project } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { CLOUDFLARE_TOKEN_URL } from "../../lib/ci";
import { Button, Confirm, ErrorAlert, Field, Input, When, useToast } from "../../components/ui";

export function CloudflareCard({ project }: { project: Project }) {
  const { orgId, role } = useCurrentOrg();
  const toast = useToast();
  const manage = role === "owner" || role === "admin";
  const q = useCloudflare(orgId, project.id);
  const [token, setToken] = useState("");
  const [removing, setRemoving] = useState(false);
  const path = `/orgs/${orgId}/projects/${project.id}/cloudflare`;
  const save = useAction((t: string) => api("PUT", path, { token: t }), [keys.cloudflare(orgId, project.id)]);
  const remove = useAction(() => api("DELETE", path), [keys.cloudflare(orgId, project.id)]);
  const cf = q.data;
  return (
    <section className="panel" aria-labelledby="cf-h">
      <div className="panel-head"><h2 id="cf-h">Cloudflare bot protection</h2></div>
      <div className="panel-body" style={{ display: "grid", gap: 12 }}>
        <p className="small" style={{ margin: 0 }}>
          If your site uses Cloudflare's Bot Fight Mode, it blocks GitHub's runners and the staging checks can't open your dashboards.
          Add a Cloudflare API token here: each run then lets its own runner through for the run and removes it afterwards, so Bot Fight Mode stays on.
          Not using Cloudflare bot protection? Skip this.
        </p>
        {q.isError && <ErrorAlert error={q.error} />}
        {cf?.configured ? (
          <div className="alert ok" data-testid="cloudflare-status">
            <b>Set.</b> Runs allow their runner on {cf.zones.join(", ")}. Added <When at={cf.setAt!} />.
            {manage && <Button variant="ghost" size="sm" onClick={() => setRemoving(true)} style={{ marginLeft: 8 }}>Remove token</Button>}
          </div>
        ) : manage ? (
          <form
            style={{ display: "grid", gap: 10 }}
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(token.trim(), { onSuccess: () => { setToken(""); toast("Cloudflare token checked and saved"); } });
            }}
          >
            <ol className="small" style={{ margin: 0, paddingLeft: 18 }}>
              <li><a href={CLOUDFLARE_TOKEN_URL} target="_blank" rel="noreferrer">Create the token in Cloudflare</a>: the form opens filled in (Zone Read, Firewall Services Edit). Under <b>Zone Resources</b>, pick your site's zone, then create the token.</li>
              <li>Paste it below. VeriQ checks it with Cloudflare, stores it encrypted and never shows it again.</li>
            </ol>
            <Field label="Cloudflare API token">
              {(id) => <Input id={id} type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />}
            </Field>
            {save.isError && <ErrorAlert error={save.error} />}
            <div><Button type="submit" disabled={!token.trim() || save.isPending}>{save.isPending ? "Checking with Cloudflare…" : "Check and save"}</Button></div>
          </form>
        ) : (
          <p className="muted small" style={{ margin: 0 }}>No token set. An owner or admin can add one.</p>
        )}
      </div>
      {removing && (
        <Confirm
          title="Remove the Cloudflare token?"
          action="Remove token"
          body="Runs will no longer let their runner through Cloudflare, so with Bot Fight Mode on the staging checks will be blocked. Also delete the token in Cloudflare."
          onConfirm={() => remove.mutateAsync(undefined).then(() => toast("Cloudflare token removed"))}
          onClose={() => setRemoving(false)}
        />
      )}
    </section>
  );
}

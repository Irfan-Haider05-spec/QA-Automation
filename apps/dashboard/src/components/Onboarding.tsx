import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import { useNewProject } from "../lib/newProject";

interface Status {
  steps: Record<"project" | "environment" | "verified" | "accounts" | "connected" | "firstRun" | "notifications" | "team", boolean>;
  firstProjectId: string | null;
  done: number;
  total: number;
}

const hiddenKey = (orgId: string) => `qa.onboarding.hidden.${orgId}`;

/** First-run checklist on the overview, for owners and admins, until it's done or hidden */
export function Onboarding({ orgId }: { orgId: string }) {
  const q = useQuery({ queryKey: ["org", orgId, "onboarding"], queryFn: () => api<Status>("GET", `/orgs/${orgId}/onboarding`) });
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(hiddenKey(orgId)) === "1"; } catch { return false; } });
  const newProject = useNewProject();
  const s = q.data;
  if (!s || hidden || s.done === s.total) return null;
  const o = `/o/${orgId}`;
  const p = s.firstProjectId ? `${o}/projects/${s.firstProjectId}` : null;
  const inProject = (tab: string) => (p ? `${p}/${tab}` : newProject);
  const items: Array<{ key: keyof Status["steps"]; title: string; why: string; to: string }> = [
    { key: "project", title: "Create a project", why: "One codebase you want tested: its API, dashboards or app.", to: newProject },
    { key: "environment", title: "Add an environment", why: "Where the app runs: your staging or free-hosting URL (Vercel, Render…), or http://127.0.0.1:<port> if it isn't hosted yet (it then runs in GitHub for each test). For a frontend, each dashboard's URL and login page.", to: inProject("environments") },
    { key: "verified", title: "Verify the domain (runs from VeriQ only)", why: "A DNS record or a file proves it's yours. Only runs started from VeriQ need it; tests from GitHub and an app that runs in GitHub don't.", to: inProject("environments") },
    { key: "accounts", title: "Store the test accounts", why: "Logins for each role; each dashboard logs in as one of them. Encrypted, handed to runs, never shown again. Then press Check setup on the environment: it says what is still missing.", to: inProject("environments") },
    { key: "connected", title: "Connect CI or schedule runs", why: "Connect the GitHub repository in CI setup, or schedule runs on the hosted runner. Behind Cloudflare's Bot Fight Mode? Add a token there too.", to: inProject("ci") },
    { key: "firstRun", title: "Get the first run", why: "Merging the setup pull request runs the first check on what is deployed; or press Run now on the Runs tab.", to: inProject("runs") },
    { key: "notifications", title: "Send alerts to Slack or email", why: "Hear about failed gates and issues that come back.", to: `${o}/notifications` },
    { key: "team", title: "Invite your team", why: "Developers fix issues; clients can get read-only access to their projects.", to: `${o}/members` },
  ];
  const next = items.find((i) => !s.steps[i.key]);
  return (
    <section className="panel onboarding" aria-labelledby="onb-title">
      <div className="panel-head">
        <div>
          <h2 id="onb-title">Getting started</h2>
          <p className="muted small">{s.done} of {s.total} done</p>
        </div>
        <button type="button" className="btn ghost sm" onClick={() => { try { localStorage.setItem(hiddenKey(orgId), "1"); } catch { /* storage off */ } setHidden(true); }}>Hide checklist</button>
      </div>
      <progress className="onb-progress" max={s.total} value={s.done} aria-label={`Setup progress: ${s.done} of ${s.total} steps done`} />
      <ol className="onb-list">
        {items.map((i) => {
          const done = s.steps[i.key];
          return (
            <li key={i.key} className={done ? "done" : i === next ? "next" : ""}>
              <span className="onb-mark" aria-hidden="true">{done ? "✓" : ""}</span>
              <div>
                {done ? <span className="onb-title">{i.title}</span> : <Link className="onb-title" to={i.to}>{i.title}</Link>}
                <span className="sr-only">{done ? " (done)" : " (to do)"}</span>
                {!done && <p className="muted small">{i.why}</p>}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

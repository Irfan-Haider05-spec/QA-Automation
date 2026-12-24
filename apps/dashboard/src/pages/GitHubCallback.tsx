/**
 * GitHub sends the browser back here after installing the VeriQ app or signing in to link it
 * (the App's "Callback URL"). The code and state go to the API, which links the installations
 * this GitHub account can access; then the user lands back where they started: the project's
 * CI setup tab, or the setup of a new project.
 */
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { AuthLayout } from "./auth/AuthLayout";
import { ErrorAlert } from "../components/ui";

export function GitHubCallbackPage() {
  const started = useRef(false), nav = useNavigate(), qc = useQueryClient();
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    if (started.current) return; started.current = true;
    const params = new URLSearchParams(location.search), code = params.get("code"), state = params.get("state");
    history.replaceState(null, "", location.pathname);
    if (!state) { setError(new Error("This page was opened without a VeriQ link. Start from the project's CI setup tab.")); return; }
    if (!code) { setError(new Error("GitHub didn't return a sign-in code. The VeriQ app needs \"Request user authorization (OAuth) during installation\" turned on; then use \"Link an existing installation\" on the CI setup tab.")); return; }
    api<{ orgId: string; projectId: string | null; linked: number }>("POST", "/github/complete", { code, state }).then(async (r) => {
      await qc.invalidateQueries({ queryKey: ["org", r.orgId, "github"] });
      if (!r.linked) throw new Error("Your GitHub account can't see a VeriQ installation yet. Install the app on the account that owns the repository, then try again.");
      nav(r.projectId ? `/o/${r.orgId}/projects/${r.projectId}/ci` : `/o/${r.orgId}/projects/new`, { replace: true });
    }).catch(setError);
  }, [nav, qc]);
  return (
    <AuthLayout>
      <h1>Connecting GitHub</h1>
      <ErrorAlert error={error} />
      {error ? <Link to="/">Return to your workspace</Link> : <p>Linking your GitHub account…</p>}
    </AuthLayout>
  );
}

/**
 * Domain verification, made a two-minute job: VeriQ only sends live tests to servers the
 * customer controls. The default is one route in their own app (code ready to paste for their
 * stack, with their code in it); a DNS record is the alternative, and is hidden on shared
 * hosting (onrender.com, vercel.app…) where nobody can add one. A failed check shows what VeriQ
 * actually found, per method.
 */
import { useState } from "react";
import { useParams } from "react-router-dom";
import { api, ApiError } from "../../api/client";
import { keys, useAction, useProject, useVerification } from "../../api/queries";
import type { Environment } from "../../api/types";
import { useCurrentOrg } from "../../lib/org";
import { Button, CopyField, ErrorAlert, Field, Loading, When, useToast } from "../../components/ui";

type Framework = "express" | "nest" | "fastapi" | "django" | "laravel" | "static";

const FRAMEWORKS: Array<{ id: Framework; label: string; where: string }> = [
  { id: "express", label: "Express (Node.js)", where: "In the file that creates your app (often app.ts or app.js), before your routers and outside any /api prefix:" },
  { id: "nest", label: "NestJS", where: "In main.ts, after NestFactory.create (this route skips your global prefix):" },
  { id: "fastapi", label: "FastAPI", where: "In the file that creates your FastAPI app:" },
  { id: "django", label: "Django", where: "In your project's urls.py:" },
  { id: "laravel", label: "Laravel", where: "In routes/web.php:" },
  { id: "static", label: "Static site / other", where: "Create this file in the folder your site serves as-is (often public/ or static/):" },
];

const fromStack = (stack?: string): Framework =>
  stack === "nestjs" ? "nest" : stack === "fastapi" ? "fastapi" : stack === "django" ? "django" : stack === "laravel" ? "laravel" : stack === "openapi-only" || stack === "web-frontend" ? "static" : "express";

export function verificationSnippet(fw: Framework, code: string): string {
  const path = "/.well-known/qa-verification.txt";
  switch (fw) {
    case "express":
      return `app.get("${path}", (_req, res) => res.type("text/plain").send("${code}"));`;
    case "nest":
      return `app.getHttpAdapter().get("${path}", (_req, res) => res.type("text/plain").send("${code}"));`;
    case "fastapi":
      return `from fastapi.responses import PlainTextResponse\n\n@app.get("${path}", response_class=PlainTextResponse, include_in_schema=False)\ndef qa_verification():\n    return "${code}"`;
    case "django":
      return `from django.http import HttpResponse\nfrom django.urls import path\n\nurlpatterns += [\n    path(".well-known/qa-verification.txt", lambda request: HttpResponse("${code}", content_type="text/plain")),\n]`;
    case "laravel":
      return `Route::get('${path}', fn () => response('${code}')->header('Content-Type', 'text/plain'));`;
    case "static":
      return `.well-known/qa-verification.txt\n\n${code}`;
  }
}

function CodeBlock({ code, label }: { code: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div style={{ display: "grid", gap: 6 }}>
      {/* tabIndex: the box can scroll, so keyboard users must be able to reach it */}
      <pre className="code" tabIndex={0} aria-label={label} style={{ whiteSpace: "pre", wordBreak: "normal" }}>{code}</pre>
      <div>
        <Button size="sm" type="button" onClick={async () => { try { await navigator.clipboard.writeText(code); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard blocked */ } }}>
          {copied ? "Copied" : "Copy code"}
        </Button>
      </div>
    </div>
  );
}

export function VerifyPanel({ env }: { env: Environment }) {
  const { orgId, can } = useCurrentOrg();
  const { projectId = "" } = useParams();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [method, setMethod] = useState<"route" | "dns">("route");
  const [fw, setFw] = useState<Framework | null>(null);
  const project = useProject(orgId, projectId);
  const v = useVerification(orgId, projectId, env.id, open && can("environments.manage"));
  const check = useAction(() => api("POST", `/orgs/${orgId}/projects/${projectId}/environments/${env.id}/verify`), [keys.envs(orgId, projectId), keys.project(orgId, projectId)]);

  if (!env.domain) return <p className="muted small">Add a URL to verify the domain.</p>;
  // The app runs inside GitHub's runner for each run: nothing on the internet to prove
  if (env.runsInGitHub) {
    return <p className="small"><span className="status passed">Runs in GitHub</span> <span className="muted">· {env.domain} is inside GitHub's runner: each run starts your app there and tests it. No domain verification needed.</span></p>;
  }
  if (env.verifiedAt) return <p className="small"><span className="status passed">Domain verified</span> <span className="muted">· {env.domain} · <When at={env.verifiedAt} /></span></p>;

  const ins = v.data?.instructions;
  const framework = fw ?? fromStack(project.data?.stack);
  const fwInfo = FRAMEWORKS.find((f) => f.id === framework)!;
  const useDns = method === "dns" && !ins?.sharedHost;
  const failed = check.error instanceof ApiError && check.error.status === 422 ? (check.error.details?.checks as { file: string; dns: string } | undefined) : undefined;

  return (
    <div style={{ display: "grid", gap: 10 }}>
      <div className="btn-row">
        <span className="status env_error">Domain not verified</span>
        <span className="muted small">Tests from GitHub work without this. Runs started from VeriQ (Run now, schedules) only test servers you control: prove {env.domain} is yours once; it takes about two minutes. Free hosting addresses (vercel.app, netlify.app, onrender.com…) work with the route method.</span>
        {can("environments.manage") && !open && <Button size="sm" onClick={() => setOpen(true)}>Verify domain</Button>}
      </div>
      {!can("environments.manage") && <p className="muted small">An owner, admin or developer of this project can verify it.</p>}
      {open && (v.isLoading ? <Loading /> : v.error ? <ErrorAlert error={v.error} /> : ins && (
        <div className="alert" style={{ display: "grid", gap: 14 }} data-testid="verify-domain">
          <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 6 }}>
            <legend style={{ fontWeight: 600, marginBottom: 6 }}>How do you want to prove it?</legend>
            <label className="check">
              <input type="radio" name={`m-${env.id}`} checked={!useDns} onChange={() => setMethod("route")} />
              <span>Add one route to your app <span className="muted small">(recommended: works on any hosting)</span></span>
            </label>
            {ins.sharedHost ? (
              <p className="muted small" style={{ margin: "0 0 0 26px" }}>A DNS record isn't possible here: {ins.sharedHost} is shared hosting, so only its owner can add records.</p>
            ) : (
              <label className="check">
                <input type="radio" name={`m-${env.id}`} checked={useDns} onChange={() => setMethod("dns")} />
                <span>Add a DNS record <span className="muted small">(if you manage DNS for {ins.domain.split(":")[0]})</span></span>
              </label>
            )}
          </fieldset>

          {!useDns ? (
            <ol className="steps" style={{ display: "grid", gap: 12 }}>
              <li style={{ display: "grid", gap: 8 }}>
                <Field label="Your framework" hint="Picked from the project's stack; change it if needed">
                  {(id) => (
                    <select id={id} className="input" value={framework} onChange={(e) => setFw(e.target.value as Framework)} style={{ maxWidth: 320 }}>
                      {FRAMEWORKS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
                    </select>
                  )}
                </Field>
                <span>{fwInfo.where}</span>
                <CodeBlock code={verificationSnippet(framework, ins.file.content)} label="Verification code to add" />
              </li>
              <li style={{ display: "grid", gap: 6 }}>
                <span>Deploy, then open <a href={ins.file.url} target="_blank" rel="noreferrer" className="mono">{ins.file.url}</a>. It should show only this code:</span>
                <CopyField label="Verification code" value={ins.file.content} />
              </li>
              <li>Press <b>Check now</b>. You can remove the route after the domain is verified.</li>
            </ol>
          ) : (
            <ol className="steps" style={{ display: "grid", gap: 12 }}>
              <li style={{ display: "grid", gap: 6 }}>
                <span>At your DNS provider, add a <b>TXT</b> record with this name:</span>
                <CopyField label="DNS record name" value={ins.dns.name} />
                <span className="muted small">Most providers (Cloudflare, GoDaddy, Namecheap…) add your main domain by themselves: then enter the name without it, e.g. for <code>_qa-verify.staging.example.com</code> enter <code>_qa-verify.staging</code>.</span>
              </li>
              <li style={{ display: "grid", gap: 6 }}>
                <span>and this value:</span>
                <CopyField label="DNS record value" value={ins.dns.value} />
              </li>
              <li>Press <b>Check now</b>. New records usually appear within a few minutes.</li>
            </ol>
          )}

          <div className="btn-row">
            <Button variant="primary" busy={check.isPending} onClick={async () => { if (await check.mutateAsync(undefined).then(() => true).catch(() => false)) toast("Domain verified"); }}>
              {check.isPending ? "Checking…" : "Check now"}
            </Button>
            <Button variant="ghost" onClick={() => setOpen(false)}>Hide</Button>
          </div>
          {check.isPending && <p className="muted small" role="status">A sleeping server can take up to half a minute to answer.</p>}
          {check.error && !check.isPending && (
            <div className="alert error" role="alert" style={{ display: "grid", gap: 6 }}>
              {failed ? (
                <>
                  <b>Not verified yet. What VeriQ found:</b>
                  <span><b>Route:</b> {failed.file}</span>
                  {!ins.sharedHost && <span><b>DNS:</b> {failed.dns}</span>}
                </>
              ) : (check.error as Error).message}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

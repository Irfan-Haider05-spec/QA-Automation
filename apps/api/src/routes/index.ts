/**
 * All API routes, mounted under /api/v1. A typical Express layout
 * (an apiRoutes array), so the QA engine's route discovery can audit this API.
 */
import express from "express";
import { AuthRoutes } from "../modules/auth/auth.routes.js";
import { OrgRoutes } from "../modules/orgs/orgs.routes.js";
import { MembersRouter } from "../modules/members/members.routes.js";
import { InvitesRouter } from "../modules/invites/invites.routes.js";
import { InviteAcceptRouter } from "../modules/invites/invite-accept.routes.js";
import { ClientsRouter } from "../modules/clients/clients.routes.js";
import { ProjectsRouter } from "../modules/projects/projects.routes.js";
import { EnvironmentsRouter } from "../modules/environments/environments.routes.js";
import { CredentialsRouter } from "../modules/credentials/credentials.routes.js";
import { SetupRouter } from "../modules/setup/setup.routes.js";
import { WizardRouter } from "../modules/setup/wizard.routes.js";
import { TestDesignerRouter } from "../modules/testdesigner/testdesigner.routes.js";
import { TestCasesRouter } from "../modules/testcases/testcases.routes.js";
import { AppMapRouter } from "../modules/appmap/appmap.routes.js";
import { ApiKeysRouter } from "../modules/apiKeys/apiKeys.routes.js";
import { RunsRouter } from "../modules/runs/runs.routes.js";
import { IssuesRouter } from "../modules/issues/issues.routes.js";
import { CollaborationRouter } from "../modules/issues/collaboration.routes.js";
import { UatRouter } from "../modules/uat/uat.routes.js";
import { ReadinessRouter } from "../modules/readiness/readiness.routes.js";
import { ChecksRouter } from "../modules/checks/checks.routes.js";
import { UptimeRouter } from "../modules/uptime/uptime.routes.js";
import { AuditRouter } from "../modules/audit/audit.routes.js";
import { RunnerRouter } from "../modules/runner/runner.routes.js";
import { DeploymentsRouter } from "../modules/deployments/deployments.routes.js";
import { JobsRouter } from "../modules/jobs/jobs.routes.js";
import { HostedStatusRouter } from "../modules/jobs/hostedStatus.routes.js";
import { SchedulesRouter } from "../modules/schedules/schedules.routes.js";
import { HostedRouter } from "../modules/hosted/hosted.routes.js";
import { NotificationsRouter } from "../modules/notifications/notifications.routes.js";
import { ReportsRouter } from "../modules/reports/reports.routes.js";
import { ReportSharesRouter } from "../modules/reports/shares.routes.js";
import { PublicReportsRouter } from "../modules/reports/public.routes.js";
import { ArtifactUploadRouter } from "../modules/artifacts/artifacts.routes.js";
import { MfaRouter } from "../modules/auth/mfa.routes.js";
import { SsoRouter } from "../modules/auth/sso.routes.js";
import { BillingRouter, BillingEventsRouter } from "../modules/billing/billing.routes.js";
import { GitHubOrgRouter, GitHubProjectRouter, GitHubRouter } from "../modules/github/github.routes.js";
import { AiRouter } from "../modules/ai/ai.routes.js";
import { CloudflareRouter } from "../modules/cloudflare/cloudflare.routes.js";

const router = express.Router();

const apiRoutes = [
  { path: "/auth", route: AuthRoutes },
  { path: "/auth", route: MfaRouter },
  { path: "/auth", route: SsoRouter },
  { path: "/billing", route: BillingEventsRouter },
  { path: "/orgs/:orgId/billing", route: BillingRouter },
  { path: "/github", route: GitHubRouter },
  { path: "/orgs/:orgId/github", route: GitHubOrgRouter },
  { path: "/invites", route: InviteAcceptRouter },
  { path: "/orgs", route: OrgRoutes },
  { path: "/orgs/:orgId/members", route: MembersRouter },
  { path: "/orgs/:orgId/invites", route: InvitesRouter },
  { path: "/orgs/:orgId/clients", route: ClientsRouter },
  { path: "/orgs/:orgId/audit", route: AuditRouter },
  { path: "/orgs/:orgId/ai", route: AiRouter },
  { path: "/orgs/:orgId/projects", route: ProjectsRouter },
  { path: "/orgs/:orgId/projects/:projectId/setup", route: WizardRouter },
  { path: "/orgs/:orgId/projects/:projectId/environments", route: EnvironmentsRouter },
  { path: "/orgs/:orgId/projects/:projectId/environments/:environmentId/credentials", route: CredentialsRouter },
  { path: "/orgs/:orgId/projects/:projectId/environments/:environmentId/setup-check", route: SetupRouter },
  { path: "/orgs/:orgId/projects/:projectId/app-map", route: AppMapRouter },
  { path: "/orgs/:orgId/projects/:projectId/test-cases", route: TestCasesRouter },
  { path: "/orgs/:orgId/projects/:projectId/test-designer", route: TestDesignerRouter },
  { path: "/orgs/:orgId/projects/:projectId/api-keys", route: ApiKeysRouter },
  { path: "/orgs/:orgId/projects/:projectId/github", route: GitHubProjectRouter },
  { path: "/orgs/:orgId/projects/:projectId/cloudflare", route: CloudflareRouter },
  { path: "/orgs/:orgId/projects/:projectId/runs", route: RunsRouter },
  { path: "/orgs/:orgId/projects/:projectId/issues", route: IssuesRouter },
  { path: "/orgs/:orgId/projects/:projectId/collaboration", route: CollaborationRouter },
  { path: "/orgs/:orgId/projects/:projectId/uat", route: UatRouter },
  { path: "/orgs/:orgId/projects/:projectId/readiness", route: ReadinessRouter },
  { path: "/orgs/:orgId/projects/:projectId/checks", route: ChecksRouter },
  { path: "/orgs/:orgId/projects/:projectId/uptime", route: UptimeRouter },
  { path: "/orgs/:orgId/projects/:projectId/deployments", route: DeploymentsRouter },
  { path: "/orgs/:orgId/projects/:projectId/jobs", route: JobsRouter },
  { path: "/orgs/:orgId/projects/:projectId/hosted", route: HostedStatusRouter },
  { path: "/orgs/:orgId/projects/:projectId/schedules", route: SchedulesRouter },
  { path: "/runner", route: RunnerRouter },
  { path: "/runner", route: ArtifactUploadRouter },
  { path: "/hosted", route: HostedRouter },
  { path: "/orgs/:orgId/notifications", route: NotificationsRouter },
  { path: "/orgs/:orgId/reports", route: ReportsRouter },
  { path: "/orgs/:orgId/report-shares", route: ReportSharesRouter },
  { path: "/public", route: PublicReportsRouter },
];

apiRoutes.forEach((r) => router.use(r.path, r.route));

export default router;

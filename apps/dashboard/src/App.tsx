import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import type { ReactNode } from "react";
import { useAuth } from "./auth/AuthProvider";
import { Loading } from "./components/ui";
import { AppShell } from "./layout/AppShell";
import { LoginPage } from "./pages/auth/Login";
import { SsoCallbackPage } from "./pages/auth/SsoCallback";
import { SignupPage } from "./pages/auth/Signup";
import { AcceptInvitePage } from "./pages/auth/AcceptInvite";
import { ForgotPasswordPage } from "./pages/auth/ForgotPassword";
import { ResetPasswordPage } from "./pages/auth/ResetPassword";
import { VerifyEmailPage } from "./pages/auth/VerifyEmail";
import { OverviewPage } from "./pages/Overview";
import { ProjectsPage } from "./pages/Projects";
import { SetupPage } from "./pages/Setup";
import { ProjectLayout } from "./pages/project/ProjectLayout";
import { RunsTab } from "./pages/project/RunsTab";
import { TrendsTab } from "./pages/project/Trends";
import { RunDetailPage } from "./pages/project/RunDetail";
import { IssuesTab } from "./pages/project/IssuesTab";
import { EnvironmentsTab } from "./pages/project/EnvironmentsTab";
import { ApiKeysTab } from "./pages/project/ApiKeysTab";
import { ProjectSettingsTab } from "./pages/project/ProjectSettings";
import { CiTab } from "./pages/project/CiTab";
import { SchedulesTab } from "./pages/project/SchedulesTab";
import { UatTab, UatReleasePage } from "./pages/project/UatTab";
import { ReadinessTab } from "./pages/project/ReadinessTab";
import { AppMapTab } from "./pages/project/AppMapTab";
import { TestCasesTab } from "./pages/project/TestCasesTab";
import { ChecksTab } from "./pages/project/ChecksTab";
import { UptimeTab } from "./pages/project/UptimeTab";
import { ClientsPage } from "./pages/Clients";
import { MembersPage } from "./pages/Members";
import { AuditPage } from "./pages/Audit";
import { ReportsPage } from "./pages/Reports";
import { PublicReportPage } from "./pages/PublicReport";
import { NotificationsPage } from "./pages/Notifications";
import { GuidePage } from "./pages/Guide";
import { OrgSettingsPage } from "./pages/OrgSettings";
import { NotFoundPage, NoOrgPage } from "./pages/NotFound";
import { PrivacyPage, TermsPage } from "./pages/Legal";
import { AccountPage } from "./pages/Account";
import { GitHubCallbackPage } from "./pages/GitHubCallback";

function RequireAuth({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const loc = useLocation();
  if (status === "loading") return <Loading label="Signing you in…" />;
  if (status === "signed-out") return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  return <>{children}</>;
}

function Home() {
  const { orgs } = useAuth();
  let last: string | null = null;
  try { last = localStorage.getItem("qa.lastOrg"); } catch { /* storage unavailable */ }
  const target = orgs.find((o) => o.id === last) ?? orgs[0];
  return target ? <Navigate to={`/o/${target.id}`} replace /> : <NoOrgPage />;
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/sso/callback" element={<SsoCallbackPage />} />
      <Route path="/signup" element={<SignupPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/verify-email" element={<VerifyEmailPage />} />
      <Route path="/r/:token" element={<PublicReportPage />} />
      <Route path="/terms" element={<TermsPage />} />
      <Route path="/privacy" element={<PrivacyPage />} />
      <Route path="/invite" element={<RequireAuth><AcceptInvitePage /></RequireAuth>} />
      <Route path="/github/callback" element={<RequireAuth><GitHubCallbackPage /></RequireAuth>} />
      <Route path="/" element={<RequireAuth><Home /></RequireAuth>} />
      <Route path="/o/:orgId" element={<RequireAuth><AppShell /></RequireAuth>}>
        <Route index element={<OverviewPage />} />
        <Route path="projects" element={<ProjectsPage />} />
        <Route path="projects/new" element={<SetupPage />} />
        <Route path="projects/:projectId/setup" element={<SetupPage />} />
        <Route path="projects/:projectId" element={<ProjectLayout />}>
          <Route index element={<Navigate to="runs" replace />} />
          <Route path="runs" element={<RunsTab />} />
          <Route path="trends" element={<TrendsTab />} />
          <Route path="runs/:runId" element={<RunDetailPage />} />
          <Route path="issues" element={<IssuesTab />} />
          <Route path="issues/:issueId" element={<IssuesTab />} />
          <Route path="environments" element={<EnvironmentsTab />} />
          <Route path="api-keys" element={<ApiKeysTab />} />
          <Route path="ci" element={<CiTab />} />
          <Route path="schedules" element={<SchedulesTab />} />
          <Route path="uat" element={<UatTab />} />
          <Route path="readiness" element={<ReadinessTab />} />
          <Route path="app-map" element={<AppMapTab />} />
          <Route path="test-cases" element={<TestCasesTab />} />
          <Route path="test-cases/:caseId" element={<TestCasesTab />} />
          <Route path="checks" element={<ChecksTab />} />
          <Route path="uptime" element={<UptimeTab />} />
          <Route path="uat/:releaseId" element={<UatReleasePage />} />
          <Route path="settings" element={<ProjectSettingsTab />} />
        </Route>
        <Route path="clients" element={<ClientsPage />} />
        <Route path="members" element={<MembersPage />} />
        <Route path="audit" element={<AuditPage />} />
        <Route path="reports" element={<ReportsPage />} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="guide" element={<GuidePage />} />
        <Route path="settings" element={<OrgSettingsPage />} />
        <Route path="account" element={<AccountPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}

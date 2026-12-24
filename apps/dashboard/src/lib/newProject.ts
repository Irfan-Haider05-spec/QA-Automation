import { useGitHub } from "../api/queries";
import { useCurrentOrg } from "./org";

/** Where "New project" goes: the setup wizard when it can read repositories for this person, else the form */
export function useNewProject(): string {
  const { orgId, role } = useCurrentOrg();
  const github = useGitHub(orgId, role === "owner" || role === "admin");
  return github.data?.enabled ? `/o/${orgId}/projects/new` : `/o/${orgId}/projects?new=1`;
}

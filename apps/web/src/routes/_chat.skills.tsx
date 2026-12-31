import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { SkillsHubPage } from "../components/skills/SkillsHubPage";

function SkillsRoute() {
  const search = Route.useSearch();
  return (
    <SkillsHubPage
      {...(search.environmentId ? { initialEnvironmentId: search.environmentId } : {})}
      {...(search.projectId ? { initialProjectId: search.projectId } : {})}
    />
  );
}

export const Route = createFileRoute("/_chat/skills")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId.trim()) }
      : {}),
    ...(typeof raw.projectId === "string" && raw.projectId.trim()
      ? { projectId: ProjectId.make(raw.projectId.trim()) }
      : {}),
  }),
  component: SkillsRoute,
});

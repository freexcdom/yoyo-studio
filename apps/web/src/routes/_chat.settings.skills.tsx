import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { AgentSkillsSettingsPanel } from "../components/settings/AgentSkillsSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function SettingsSkillsRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt("Reconnect {label} to manage its skills library.", {
              label: scope.label,
            })
          : gt("Connect an environment to manage its skills library.")}
      </p>
    );
  }
  return (
    <AgentSkillsSettingsPanel
      environmentId={environment.environmentId}
      {...(target.projectId ? { initialProjectId: target.projectId } : {})}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/skills")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId.trim()) }
      : {}),
    ...(typeof raw.projectId === "string" && raw.projectId.trim()
      ? { projectId: ProjectId.make(raw.projectId.trim()) }
      : {}),
  }),
  component: SettingsSkillsRoute,
});

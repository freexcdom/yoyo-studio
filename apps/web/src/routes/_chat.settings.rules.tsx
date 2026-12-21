import { AgentRuleFileName, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { AgentRulesSettingsPanel } from "../components/settings/AgentRulesSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

const isAgentRuleFileName = Schema.is(AgentRuleFileName);

function SettingsRulesRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt("Reconnect {label} to manage its rules and personalization.", {
              label: scope.label,
            })
          : gt("Connect an environment to manage its rules and personalization.")}
      </p>
    );
  }
  return (
    <AgentRulesSettingsPanel
      environmentId={environment.environmentId}
      {...(target.projectId ? { initialProjectId: target.projectId } : {})}
      {...(target.file ? { initialFile: target.file } : {})}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/rules")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId.trim()) }
      : {}),
    ...(typeof raw.projectId === "string" && raw.projectId.trim()
      ? { projectId: ProjectId.make(raw.projectId.trim()) }
      : {}),
    ...(typeof raw.file === "string" && isAgentRuleFileName(raw.file.trim())
      ? { file: raw.file.trim() as AgentRuleFileName }
      : {}),
  }),
  component: SettingsRulesRoute,
});

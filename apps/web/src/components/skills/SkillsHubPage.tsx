import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironments } from "../../state/environments";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { AgentSkillsSettingsPanel } from "../settings/AgentSkillsSettingsPanel";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";

export interface SkillsHubPageProps {
  readonly initialEnvironmentId?: EnvironmentId | undefined;
  readonly initialProjectId?: ProjectId | undefined;
}

export function SkillsHubPage({ initialEnvironmentId, initialProjectId }: SkillsHubPageProps) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const connectedEnvironments = environments.filter((env) => env.serverConfig !== null);
  const defaultEnvId =
    (initialEnvironmentId && environments.some((env) => env.environmentId === initialEnvironmentId)
      ? initialEnvironmentId
      : null) ??
    connectedEnvironments[0]?.environmentId ??
    environments[0]?.environmentId ??
    null;

  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const activeEnvironmentId =
    (selectedEnvironmentId &&
    environments.some((env) => env.environmentId === selectedEnvironmentId)
      ? selectedEnvironmentId
      : null) ?? defaultEnvId;
  const activeEnvironment =
    environments.find((env) => env.environmentId === activeEnvironmentId) ?? null;

  return (
    <AppRouteModal label={gt("Skills Hub")}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b ps-5 pe-2">
          <WorkspaceBreadcrumb ariaLabel={gt("Skills Hub")}>
            <WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbText>
                <T>Skills Hub</T>
              </WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="flex items-center gap-2">
            {environments.length > 1 && activeEnvironment ? (
              <Select
                value={activeEnvironment.environmentId}
                onValueChange={(value) => {
                  if (value) setSelectedEnvironmentId(value as EnvironmentId);
                }}
              >
                <SelectTrigger size="xs" aria-label={gt("Environment")}>
                  <SelectValue>{activeEnvironment.label}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {environments.map((env) => (
                    <SelectItem key={env.environmentId} value={env.environmentId}>
                      {env.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            <AppRouteModalClose />
          </div>
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            {activeEnvironment ? (
              <AgentSkillsSettingsPanel
                key={activeEnvironment.environmentId}
                environmentId={activeEnvironment.environmentId}
                {...(initialProjectId ? { initialProjectId } : {})}
                embeddedInHub
              />
            ) : (
              <p className="p-8 text-sm text-muted-foreground">
                <T>Connect an environment to manage your skills library.</T>
              </p>
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}

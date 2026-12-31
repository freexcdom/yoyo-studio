import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ListAgentSkillsResult,
  ProjectId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  BookOpenIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  FileTextIcon,
  GitBranchIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  WorkflowIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import {
  computeSkillCatalogStats,
  mergeManagedSkillsForDisplay,
  resolveEffectiveSkillMode,
  resolveSkillHumanTitle,
} from "~/components/settings/agentSkillsLogic";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useServerConfigs } from "~/state/entities";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  ComputeModeProfileEditor,
  ComputeModeSegmentedControl,
  ProjectComputeModeSegmentedControl,
  useComputeModeMeta,
  useEnvironmentComputeMode,
  useProjectComputeMode,
} from "./ComputeModeControls";
import { parseProjectAgentsSummary, parseProjectStatusSummary } from "./computeMode.logic";

const AGENTS_DOC_PATH = "AGENTS.md" as const;
const PROJECT_STATUS_DOC_PATH = "PROJECT_STATUS.md" as const;

function ProjectFlowDocsSummary({
  environmentId,
  workspaceRoot,
  threadRef,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const { canReadFiles, isPending } = useFilesystemReadAccess(environmentId);

  if (isPending) {
    return (
      <div className="rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2 text-2xs text-muted-foreground">
        <T>Reading…</T>
      </div>
    );
  }

  if (!canReadFiles) {
    return (
      <div className="rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2 text-2xs text-muted-foreground">
        <T>File reading is disabled for this environment.</T>
      </div>
    );
  }

  return (
    <ProjectFlowDocsReader
      environmentId={environmentId}
      workspaceRoot={workspaceRoot}
      threadRef={threadRef}
      onClose={onClose}
    />
  );
}

function ProjectFlowDocsReader({
  environmentId,
  workspaceRoot,
  threadRef,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const agentsResult = useAtomValue(
    projectEnvironment.readFile({
      environmentId,
      input: { cwd: workspaceRoot, relativePath: AGENTS_DOC_PATH, allowMissing: true },
    }),
  );
  const statusResult = useAtomValue(
    projectEnvironment.readFile({
      environmentId,
      input: { cwd: workspaceRoot, relativePath: PROJECT_STATUS_DOC_PATH, allowMissing: true },
    }),
  );

  const agentsData = AsyncResult.isSuccess(agentsResult) ? agentsResult.value : null;
  const statusData = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
  const agentsLoading = AsyncResult.isInitial(agentsResult) || AsyncResult.isWaiting(agentsResult);
  const statusLoading = AsyncResult.isInitial(statusResult) || AsyncResult.isWaiting(statusResult);

  const agentsSummary = parseProjectAgentsSummary(
    agentsData?.contents,
    agentsData !== null && agentsData.exists !== false,
  );
  const statusSummary = parseProjectStatusSummary(
    statusData?.contents,
    statusData !== null && statusData.exists !== false,
  );

  const openWorkspaceFile = (relativePath: "AGENTS.md" | "PROJECT_STATUS.md") => {
    useRightPanelStore.getState().openFile(threadRef, relativePath);
    onClose();
  };

  return (
    <div className="flex flex-col gap-1.5" data-testid="project-flow-docs-summary">
      <div className="flex items-start justify-between gap-2 rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <FileTextIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            <span className="font-mono text-2xs font-medium text-foreground">
              {AGENTS_DOC_PATH}
            </span>
            {agentsLoading ? (
              <Badge variant="outline" size="sm">
                <T>Reading…</T>
              </Badge>
            ) : agentsSummary.hasThreeLaneRules ? (
              <Badge variant="success" size="sm" data-testid="flow-card-agents-three-lane-badge">
                <CheckCircle2Icon aria-hidden className="size-3" />
                <T>Three-lane configured</T>
              </Badge>
            ) : agentsSummary.exists ? (
              <Badge variant="secondary" size="sm">
                <T>Present</T>
              </Badge>
            ) : (
              <Badge variant="outline" size="sm">
                <T>Not configured</T>
              </Badge>
            )}
          </div>
          {agentsSummary.forbidsSameModelSubcontracting ? (
            <p className="text-2xs leading-snug text-muted-foreground">
              <T>Single-driver execution · no same-model subcontracting</T>
            </p>
          ) : agentsSummary.summaryLine ? (
            <p className="truncate text-2xs text-muted-foreground">{agentsSummary.summaryLine}</p>
          ) : null}
        </div>
        {agentsSummary.exists ? (
          <Button
            size="xs"
            variant="outline"
            data-testid="flow-card-open-agents"
            onClick={() => openWorkspaceFile("AGENTS.md")}
          >
            {gt("Open")}
          </Button>
        ) : null}
      </div>

      <div className="flex items-start justify-between gap-2 rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <GitBranchIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            <span className="font-mono text-2xs font-medium text-foreground">
              {PROJECT_STATUS_DOC_PATH}
            </span>
            {statusLoading ? (
              <Badge variant="outline" size="sm">
                <T>Reading…</T>
              </Badge>
            ) : statusSummary.exists ? (
              <Badge variant="info" size="sm" data-testid="flow-card-status-present-badge">
                {statusSummary.updatedAt
                  ? gt("Updated {time}", { time: statusSummary.updatedAt })
                  : gt("Present")}
              </Badge>
            ) : (
              <Badge variant="outline" size="sm">
                <T>Not created</T>
              </Badge>
            )}
          </div>
          {statusSummary.head || statusSummary.branch ? (
            <p className="font-mono text-3xs text-muted-foreground">
              {[statusSummary.branch, statusSummary.head].filter(Boolean).join(" · ")}
            </p>
          ) : null}
          {statusSummary.latestHighlight ? (
            <p className="line-clamp-2 text-2xs leading-snug text-muted-foreground">
              {statusSummary.latestHighlight}
            </p>
          ) : null}
        </div>
        {statusSummary.exists ? (
          <Button
            size="xs"
            variant="outline"
            data-testid="flow-card-open-status"
            onClick={() => openWorkspaceFile("PROJECT_STATUS.md")}
          >
            {gt("Open")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function ProjectFlowSkillsSummary({
  environmentId,
  projectId,
  supportsStandbyMode,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly supportsStandbyMode: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [loaded, setLoaded] = useState<{
    readonly environmentId: EnvironmentId;
    readonly data: ListAgentSkillsResult;
  } | null>(null);
  const [settledEnvId, setSettledEnvId] = useState<EnvironmentId | null>(null);
  const loading = settledEnvId !== environmentId;

  const listAgentSkills = useAtomCommand(serverEnvironment.listAgentSkills, {
    label: "flow card skills summary",
    reportFailure: false,
  });

  const loadSkills = useEffectEvent((targetEnvironmentId: EnvironmentId) =>
    listAgentSkills({ environmentId: targetEnvironmentId, input: {} }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lazy-loads project skills summary only while the Flow Card popover is open
  useEffect(() => {
    let cancelled = false;
    void loadSkills(environmentId).then((result) => {
      if (cancelled) return;
      setSettledEnvId(environmentId);
      if (result._tag === "Success") {
        setLoaded({ environmentId, data: result.value });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId]);

  const data = loaded?.environmentId === environmentId ? loaded.data : null;
  const merged = data ? mergeManagedSkillsForDisplay(data.skills).map((item) => item.primary) : [];
  const stats = computeSkillCatalogStats(merged, { projectIdFilter: projectId });
  const activeAutoSkills = merged
    .filter(
      (skill) =>
        (skill.scope !== "project" || (projectId !== null && skill.projectId === projectId)) &&
        resolveEffectiveSkillMode(skill, projectId) === "auto",
    )
    .slice(0, 4);

  return (
    <div
      data-testid="flow-card-skills-summary"
      className="space-y-1.5 rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-2xs">
          <BookOpenIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          <span className="font-medium text-foreground">
            <T>Project skills</T>
          </span>
          {data ? (
            <span className="text-3xs text-muted-foreground tabular-nums">
              {supportsStandbyMode
                ? gt("Auto {auto} · Standby {standby} · ~{tokens} tok", {
                    auto: stats.autoCount,
                    standby: stats.standbyCount,
                    tokens: stats.enabledCatalogTokens.toLocaleString(),
                  })
                : gt("Auto {auto} · ~{tokens} tok", {
                    auto: stats.autoCount,
                    tokens: stats.enabledCatalogTokens.toLocaleString(),
                  })}
            </span>
          ) : loading ? (
            <span className="text-3xs text-muted-foreground">
              <T>Reading…</T>
            </span>
          ) : null}
        </div>
        <Button
          size="xs"
          variant="outline"
          data-testid="flow-card-open-skills"
          onClick={() => {
            onClose();
            void navigate({
              to: "/skills",
              search: {
                environmentId,
                ...(projectId ? { projectId } : {}),
              },
            });
          }}
        >
          <span>{gt("Manage")}</span>
          <ExternalLinkIcon aria-hidden className="size-3" />
        </Button>
      </div>
      {activeAutoSkills.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          {activeAutoSkills.map((skill) => (
            <Badge key={skill.id} variant="secondary" size="sm">
              {resolveSkillHumanTitle(skill)}
            </Badge>
          ))}
          {stats.autoCount > activeAutoSkills.length ? (
            <span className="text-3xs text-muted-foreground">
              {gt("+{count} more", { count: stats.autoCount - activeAutoSkills.length })}
            </span>
          ) : null}
        </div>
      ) : data ? (
        <p className="text-3xs text-muted-foreground">
          <T>No always-on skills in this project; standby skills can still be invoked anytime.</T>
        </p>
      ) : null}
    </div>
  );
}

export function ProjectFlowCardButton({
  environmentId,
  projectId,
  threadRef,
  projectName,
  workspaceRoot,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly threadRef: ScopedThreadRef;
  readonly projectName: string | null | undefined;
  readonly workspaceRoot: string | null;
}) {
  const gt = useGT();
  const serverConfigs = useServerConfigs();
  const serverConfig = serverConfigs.get(environmentId);
  const supportsSkillsPanel = serverConfig?.environment?.capabilities?.agentSkillsPanel === true;
  const supportsStandbyMode = serverConfig?.environment?.capabilities?.agentSkillsStandby === true;
  const [open, setOpen] = useState(false);
  const [editingModels, setEditingModels] = useState(false);
  const resolvedProjectId = projectId ?? null;
  const hasProjectScope = resolvedProjectId !== null;
  const envState = useEnvironmentComputeMode(hasProjectScope ? null : environmentId);
  const projectState = useProjectComputeMode(
    hasProjectScope ? environmentId : null,
    resolvedProjectId,
  );
  const computeMode = hasProjectScope ? projectState.computeMode : envState.computeMode;
  const computeModeProfiles = hasProjectScope
    ? projectState.computeModeProfiles
    : envState.computeModeProfiles;
  const selectableModels = hasProjectScope
    ? projectState.selectableModels
    : envState.selectableModels;
  const canWriteSettings = hasProjectScope
    ? projectState.canWriteSettings
    : envState.canWriteSettings;
  const canEditMode = hasProjectScope ? projectState.canEditMode : envState.canEditMode;
  const canEditProfile = hasProjectScope ? projectState.canEditProfile : envState.canEditProfile;
  const modeLockedByManagedPolicy = hasProjectScope
    ? projectState.modeLockedByManagedPolicy
    : envState.modeLockedByManagedPolicy;
  const profileLockedByManagedPolicy = hasProjectScope
    ? projectState.profileLockedByManagedPolicy
    : envState.profileLockedByManagedPolicy;
  const managedOrganization = hasProjectScope
    ? projectState.managedOrganization
    : envState.managedOrganization;
  const pending = hasProjectScope ? projectState.pending : envState.pending;
  const profileResetKey = hasProjectScope ? projectState.profileResetKey : envState.profileResetKey;
  const meta = useComputeModeMeta(computeMode, computeModeProfiles, selectableModels);
  const globalMeta = useComputeModeMeta(
    projectState.globalComputeMode,
    undefined,
    selectableModels,
  );
  const isProjectOverridden = hasProjectScope && projectState.isModeOverridden;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  size="xs"
                  variant={open ? "outline" : "ghost"}
                  data-testid="chat-header-flow-card-trigger"
                  data-compute-mode={computeMode}
                  data-compute-mode-scope={isProjectOverridden ? "project" : "global"}
                  aria-label={gt("Project workflow & compute mode ({mode})", {
                    mode: meta.shortLabel,
                  })}
                />
              }
            />
          }
        >
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", meta.dotClassName)} />
          <WorkflowIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="hidden sm:inline">
            <T>Flow</T>
          </span>
        </TooltipTrigger>
        <TooltipPopup side="bottom">
          {isProjectOverridden
            ? gt("Flow card · Project compute mode: {mode}", { mode: meta.shortLabel })
            : hasProjectScope
              ? gt("Flow card · Compute mode: {mode} (follows global)", { mode: meta.shortLabel })
              : gt("Flow card · Compute mode: {mode}", { mode: meta.shortLabel })}
        </TooltipPopup>
      </Tooltip>

      <PopoverPopup
        side="bottom"
        align="end"
        width="lg"
        padding="none"
        data-testid="project-flow-card-popover"
        aria-label={gt("Project workflow card")}
      >
        <div className="flex flex-col gap-3 p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 font-semibold text-foreground">
                <WorkflowIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                <span className="truncate">
                  {projectName
                    ? gt("{project} · Workflow", { project: projectName })
                    : gt("Project workflow")}
                </span>
              </div>
              <p className="mt-0.5 text-2xs text-muted-foreground">
                {hasProjectScope ? (
                  <T>Per-project compute routing, three-lane rules & live project docs</T>
                ) : (
                  <T>Global compute routing, three-lane rules & live project docs</T>
                )}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {hasProjectScope ? (
                <Badge
                  variant={isProjectOverridden ? "secondary" : "outline"}
                  size="sm"
                  data-testid="flow-card-compute-mode-scope-badge"
                >
                  {isProjectOverridden ? <T>Project</T> : <T>Follows global</T>}
                </Badge>
              ) : null}
              <Badge variant="outline" size="sm">
                <span aria-hidden className={cn("size-1.5 rounded-full", meta.dotClassName)} />
                <span>{meta.shortLabel}</span>
              </Badge>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {hasProjectScope ? <T>Project compute mode</T> : <T>Global compute mode</T>}
              </span>
              <span className="inline-flex items-center gap-1 text-3xs text-muted-foreground">
                <ShieldCheckIcon aria-hidden className="size-3 text-success" />
                <T>Silent system injection</T>
              </span>
            </div>
            {hasProjectScope ? (
              <ProjectComputeModeSegmentedControl
                value={computeMode}
                isFollowingGlobal={!projectState.isModeOverridden}
                disabled={!canEditMode || pending}
                testIdPrefix="flow-card-compute-mode"
                onSelect={(next) => void projectState.setProjectComputeMode(next)}
                onFollowGlobal={() => void projectState.followGlobalComputeMode()}
              />
            ) : (
              <ComputeModeSegmentedControl
                value={computeMode}
                disabled={!canEditMode || pending}
                testIdPrefix="flow-card-compute-mode"
                onSelect={(next) => void envState.setComputeMode(next)}
              />
            )}
            {hasProjectScope && !projectState.isModeOverridden ? (
              <p
                data-testid="flow-card-compute-mode-inherit-note"
                className="text-2xs text-muted-foreground"
              >
                {gt("Following global default ({mode}). Pick a mode above to pin this project.", {
                  mode: globalMeta.shortLabel,
                })}
              </p>
            ) : null}
            {!canWriteSettings ? (
              <p
                data-testid="flow-card-compute-mode-permission-note"
                className="text-2xs text-muted-foreground"
              >
                <T>Settings write permission is required to change compute mode.</T>
              </p>
            ) : managedOrganization &&
              (modeLockedByManagedPolicy || profileLockedByManagedPolicy) ? (
              <p
                data-testid="flow-card-compute-mode-managed-note"
                className="text-2xs text-muted-foreground"
              >
                {gt("Managed by {organization}.", { organization: managedOrganization })}
              </p>
            ) : null}
            <div className="space-y-1 rounded-lg border border-border/55 bg-muted/20 px-2.5 py-2 text-2xs leading-relaxed text-muted-foreground">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p>
                    <strong className="font-medium text-foreground">
                      <T>Build:</T>
                    </strong>{" "}
                    {meta.devSummary}
                  </p>
                  <p>
                    <strong className="font-medium text-foreground">
                      <T>Review:</T>
                    </strong>{" "}
                    {meta.reviewSummary}
                  </p>
                </div>
                <Button
                  size="xs"
                  variant={editingModels ? "secondary" : "outline"}
                  data-testid="flow-card-toggle-model-editor"
                  onClick={() => setEditingModels((current) => !current)}
                >
                  <SlidersHorizontalIcon aria-hidden className="size-3" />
                  <span>{editingModels ? gt("Done") : gt("Models")}</span>
                </Button>
              </div>
              {editingModels ? (
                <div className="pt-1.5">
                  <ComputeModeProfileEditor
                    mode={computeMode}
                    profiles={computeModeProfiles}
                    selectableModels={selectableModels}
                    disabled={!canEditProfile || pending}
                    hideReset={!canEditProfile}
                    hasCustomOverride={
                      hasProjectScope ? projectState.isProfileOverriddenForActiveMode : undefined
                    }
                    resetLabel={hasProjectScope ? gt("Reset to global") : undefined}
                    overlayResetKey={profileResetKey}
                    testIdPrefix="flow-card-compute-mode-profile"
                    onChangeProfile={(mode, nextProfile) =>
                      void (hasProjectScope
                        ? projectState.updateProjectComputeModeProfile(mode, nextProfile)
                        : envState.updateComputeModeProfile(mode, nextProfile))
                    }
                    onResetMode={(mode) =>
                      void (hasProjectScope
                        ? projectState.updateProjectComputeModeProfile(mode, null)
                        : envState.updateComputeModeProfile(mode, null))
                    }
                  />
                </div>
              ) : null}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                <T>Three-lane delivery</T>
              </span>
              <Badge variant="secondary" size="sm">
                <T>No same-model subcontracting</T>
              </Badge>
            </div>
            <div className="grid grid-cols-3 gap-1.5 text-2xs">
              <div className="rounded-lg border border-success/25 bg-success/8 p-2">
                <div className="flex items-center gap-1 font-medium text-foreground">
                  <span aria-hidden className="size-1.5 rounded-full bg-success" />
                  <T>Fast lane</T>
                </div>
                <p className="mt-0.5 text-3xs leading-snug text-muted-foreground">
                  <T>≤3 files · single-driver direct delivery</T>
                </p>
              </div>
              <div className="rounded-lg border border-warning/25 bg-warning/8 p-2">
                <div className="flex items-center gap-1 font-medium text-foreground">
                  <span aria-hidden className="size-1.5 rounded-full bg-warning" />
                  <T>Standard lane</T>
                </div>
                <p className="mt-0.5 text-3xs leading-snug text-muted-foreground">
                  <T>Single-driver + 1 fresh independent review</T>
                </p>
              </div>
              <div className="rounded-lg border border-destructive/25 bg-destructive/8 p-2">
                <div className="flex items-center gap-1 font-medium text-foreground">
                  <span aria-hidden className="size-1.5 rounded-full bg-destructive" />
                  <T>Strict lane</T>
                </div>
                <p className="mt-0.5 text-3xs leading-snug text-muted-foreground">
                  <T>Align plan first + full gate sign-off</T>
                </p>
              </div>
            </div>
          </div>

          {open && supportsSkillsPanel ? (
            <ProjectFlowSkillsSummary
              environmentId={environmentId}
              projectId={resolvedProjectId}
              supportsStandbyMode={supportsStandbyMode}
              onClose={() => setOpen(false)}
            />
          ) : null}

          <div className="space-y-1.5">
            <span className="font-medium text-foreground">
              <T>Project docs</T>
            </span>
            {open && workspaceRoot ? (
              <ProjectFlowDocsSummary
                environmentId={environmentId}
                workspaceRoot={workspaceRoot}
                threadRef={threadRef}
                onClose={() => setOpen(false)}
              />
            ) : (
              <div className="rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2 text-2xs text-muted-foreground">
                <T>No workspace directory linked to this thread.</T>
              </div>
            )}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

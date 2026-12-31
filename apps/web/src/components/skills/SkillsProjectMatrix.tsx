import type {
  AgentSkillActivationMode,
  ManagedAgentSkillProjectSummary,
  ManagedAgentSkillSummary,
  ProjectId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, FolderIcon, MoreHorizontalIcon, RotateCcwIcon, StarIcon } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import {
  computeSkillCatalogStats,
  isSkillModeOverriddenInProject,
  resolveEffectiveSkillMode,
  resolveSkillCategory,
  resolveSkillGlobalMode,
  resolveSkillHumanTitle,
} from "../settings/agentSkillsLogic";

export interface SkillsProjectMatrixProps {
  readonly skills: ReadonlyArray<ManagedAgentSkillSummary>;
  readonly allSkillsForStats: ReadonlyArray<ManagedAgentSkillSummary>;
  readonly projects: ReadonlyArray<ManagedAgentSkillProjectSummary>;
  readonly canWrite: boolean;
  readonly supportsStandbyMode: boolean;
  readonly busyKey: string | null;
  readonly onSelectSkill: (skill: ManagedAgentSkillSummary) => void;
  readonly onSetGlobalMode: (
    skill: ManagedAgentSkillSummary,
    mode: AgentSkillActivationMode,
  ) => void;
  readonly onSetProjectMode: (
    skill: ManagedAgentSkillSummary,
    projectId: ProjectId,
    mode: AgentSkillActivationMode | "inherit",
  ) => void;
  readonly onBulkProjectGlobalMode: (
    projectId: ProjectId,
    mode: AgentSkillActivationMode | "inherit",
  ) => void;
  readonly formatCategoryDisplay: (category: string) => string;
}

function ModePillContent({
  mode,
  inherited,
}: {
  readonly mode: AgentSkillActivationMode;
  readonly inherited: boolean;
}) {
  const dotClass =
    mode === "auto" ? "bg-success" : mode === "standby" ? "bg-info" : "bg-muted-foreground/50";
  return (
    <>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
      <span>
        {mode === "auto" ? <T>Auto</T> : mode === "standby" ? <T>Standby</T> : <T>Off</T>}
      </span>
      {!inherited ? (
        <span aria-hidden className="ms-0.5 size-1 shrink-0 rounded-full bg-primary" />
      ) : null}
    </>
  );
}

function pillButtonClass(mode: AgentSkillActivationMode, inherited: boolean): string {
  if (mode === "auto") {
    return inherited
      ? "border-success/25 bg-success/8 text-foreground/85 hover:border-success/45"
      : "border-success/55 bg-success/14 text-foreground font-medium hover:border-success/75";
  }
  if (mode === "standby") {
    return inherited
      ? "border-info/25 bg-info/8 text-foreground/85 hover:border-info/45"
      : "border-info/55 bg-info/14 text-foreground font-medium hover:border-info/75";
  }
  return inherited
    ? "border-border/60 bg-muted/30 text-muted-foreground hover:border-border"
    : "border-border bg-muted/65 text-foreground/80 font-medium hover:border-foreground/30";
}

export function SkillsProjectMatrix({
  skills,
  allSkillsForStats,
  projects,
  canWrite,
  supportsStandbyMode,
  busyKey,
  onSelectSkill,
  onSetGlobalMode,
  onSetProjectMode,
  onBulkProjectGlobalMode,
  formatCategoryDisplay,
}: SkillsProjectMatrixProps) {
  const gt = useGT();
  const modeOptions: ReadonlyArray<AgentSkillActivationMode> = supportsStandbyMode
    ? ["auto", "standby", "disabled"]
    : ["auto", "disabled"];

  if (skills.length === 0) {
    return (
      <div
        data-testid="skills-matrix-empty"
        className="rounded-xl border border-border bg-card p-8 text-center text-xs text-muted-foreground"
      >
        <T>No skills match your search.</T>
      </div>
    );
  }

  return (
    <div
      data-testid="skills-project-matrix"
      className="overflow-hidden rounded-xl border border-border bg-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/20 px-4 py-2 text-2xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="size-1.5 rounded-full bg-success" />
            <T>Auto (always loaded)</T>
          </span>
          {supportsStandbyMode ? (
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden className="size-1.5 rounded-full bg-info" />
              <T>Standby (0 tok, on-demand)</T>
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="size-1.5 rounded-full bg-muted-foreground/50" />
            <T>Off (hidden)</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="size-1 rounded-full bg-primary" />
            <T>Pinned for project</T>
          </span>
        </div>
        <span>
          <T>Click any cell to change state</T>
        </span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-border/70 bg-muted/25">
              <th className="sticky left-0 z-10 min-w-56 border-r border-border/60 bg-card px-4 py-2.5 font-medium text-foreground">
                <T>Skill</T>
              </th>
              <th className="min-w-28 border-r border-border/60 px-3 py-2.5 text-center font-medium text-foreground">
                <div>
                  <T>Global default</T>
                </div>
              </th>
              {projects.map((project) => {
                const projectStats = computeSkillCatalogStats(allSkillsForStats, {
                  projectIdFilter: project.projectId,
                });
                const isBulkBusy = busyKey === `bulk-global:${project.projectId}`;
                return (
                  <th
                    key={project.projectId}
                    data-testid={`skills-matrix-project-col-${project.projectId}`}
                    className="min-w-36 border-r border-border/50 px-3 py-2 text-center font-medium text-foreground last:border-r-0"
                  >
                    <div className="flex items-center justify-center gap-1">
                      <Tooltip>
                        <TooltipTrigger render={<span className="max-w-28 truncate" />}>
                          {project.projectTitle}
                        </TooltipTrigger>
                        <TooltipPopup side="top">{project.projectTitle}</TooltipPopup>
                      </Tooltip>
                      {canWrite ? (
                        <Menu>
                          <MenuTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                disabled={isBulkBusy}
                                data-testid={`skills-matrix-project-bulk-${project.projectId}`}
                                aria-label={gt("Bulk configure skills for {project}", {
                                  project: project.projectTitle,
                                })}
                              />
                            }
                          >
                            <MoreHorizontalIcon aria-hidden className="size-3.5" />
                          </MenuTrigger>
                          <MenuPopup align="end">
                            {supportsStandbyMode ? (
                              <MenuItem
                                data-testid={`skills-matrix-bulk-standby-${project.projectId}`}
                                onClick={() =>
                                  onBulkProjectGlobalMode(project.projectId, "standby")
                                }
                              >
                                <T>Set all global skills to Standby (0 tok)</T>
                              </MenuItem>
                            ) : null}
                            <MenuItem
                              data-testid={`skills-matrix-bulk-auto-${project.projectId}`}
                              onClick={() => onBulkProjectGlobalMode(project.projectId, "auto")}
                            >
                              <T>Set all global skills to Auto</T>
                            </MenuItem>
                            <MenuItem
                              data-testid={`skills-matrix-bulk-disabled-${project.projectId}`}
                              onClick={() => onBulkProjectGlobalMode(project.projectId, "disabled")}
                            >
                              <T>Turn off all global skills here</T>
                            </MenuItem>
                            <MenuSeparator />
                            <MenuItem
                              data-testid={`skills-matrix-bulk-inherit-${project.projectId}`}
                              onClick={() => onBulkProjectGlobalMode(project.projectId, "inherit")}
                            >
                              <RotateCcwIcon aria-hidden className="size-3.5" />
                              <T>Follow global defaults</T>
                            </MenuItem>
                          </MenuPopup>
                        </Menu>
                      ) : null}
                    </div>
                    <div className="mt-0.5 text-3xs font-normal text-muted-foreground tabular-nums">
                      {gt("Auto {auto} · ~{tokens} tok", {
                        auto: projectStats.autoCount,
                        tokens: projectStats.enabledCatalogTokens.toLocaleString(),
                      })}
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody className="divide-y divide-border/50">
            {skills.map((skill) => {
              const globalMode = resolveSkillGlobalMode(skill);
              const humanTitle = resolveSkillHumanTitle(skill);
              const category = resolveSkillCategory(skill);
              const isStarred = skill.catalogMeta?.starred === true;
              const globalBusy = busyKey === `global:${skill.id}`;

              return (
                <tr
                  key={skill.id}
                  data-testid={`skills-matrix-row-${skill.slug}`}
                  className="transition-colors hover:bg-muted/20"
                >
                  <td className="sticky left-0 z-10 border-r border-border/60 bg-card px-4 py-2">
                    <button
                      type="button"
                      onClick={() => onSelectSkill(skill)}
                      className="flex w-full cursor-pointer flex-col items-start gap-0.5 text-left outline-none"
                    >
                      <div className="flex max-w-60 items-center gap-1.5">
                        {isStarred ? (
                          <StarIcon
                            aria-hidden
                            className="size-3 shrink-0 fill-current text-warning"
                          />
                        ) : null}
                        <span className="truncate font-medium text-foreground">{humanTitle}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1 text-3xs text-muted-foreground">
                        <span className="font-mono">{skill.slug}</span>
                        <span>·</span>
                        <span>{formatCategoryDisplay(category)}</span>
                        {skill.scope === "project" && skill.projectTitle ? (
                          <Badge variant="outline" size="sm">
                            <FolderIcon aria-hidden />
                            {skill.projectTitle}
                          </Badge>
                        ) : null}
                      </div>
                    </button>
                  </td>

                  <td className="border-r border-border/60 px-3 py-2 text-center">
                    {skill.scope === "project" ? (
                      <span aria-hidden className="text-3xs text-muted-foreground">
                        -
                      </span>
                    ) : (
                      <Menu>
                        <MenuTrigger
                          render={
                            <button
                              type="button"
                              disabled={!canWrite || globalBusy}
                              data-testid={`skills-matrix-global-cell-${skill.slug}`}
                              data-mode={globalMode}
                              aria-label={gt("Global mode for {skill}", { skill: humanTitle })}
                              className={cn(
                                "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-2xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                                pillButtonClass(globalMode, true),
                              )}
                            />
                          }
                        >
                          <ModePillContent mode={globalMode} inherited />
                        </MenuTrigger>
                        <MenuPopup align="center">
                          {modeOptions.map((option) => (
                            <MenuItem
                              key={option}
                              data-testid={`skills-matrix-global-option-${skill.slug}-${option}`}
                              onClick={() => onSetGlobalMode(skill, option)}
                            >
                              <span className="flex w-3.5 items-center justify-center">
                                {globalMode === option ? (
                                  <CheckIcon aria-hidden className="size-3.5 text-primary" />
                                ) : null}
                              </span>
                              <span>
                                {option === "auto" ? (
                                  <T>Auto (always loaded)</T>
                                ) : option === "standby" ? (
                                  <T>Standby (0 tok, on-demand)</T>
                                ) : (
                                  <T>Off (hidden)</T>
                                )}
                              </span>
                            </MenuItem>
                          ))}
                        </MenuPopup>
                      </Menu>
                    )}
                  </td>

                  {projects.map((project) => {
                    const appliesToProject =
                      skill.scope !== "project" || skill.projectId === project.projectId;
                    if (!appliesToProject) {
                      return (
                        <td
                          key={project.projectId}
                          className="border-r border-border/50 px-3 py-2 text-center text-muted-foreground/50 last:border-r-0"
                        >
                          <span aria-hidden>-</span>
                        </td>
                      );
                    }

                    const effectiveMode = resolveEffectiveSkillMode(skill, project.projectId);
                    const overridden = isSkillModeOverriddenInProject(skill, project.projectId);
                    const globallyLockedOff =
                      skill.scope !== "project" && globalMode === "disabled";
                    const cellBusy = busyKey === `project:${project.projectId}:${skill.id}`;

                    if (globallyLockedOff) {
                      return (
                        <td
                          key={project.projectId}
                          className="border-r border-border/50 px-3 py-2 text-center last:border-r-0"
                        >
                          <span
                            data-testid={`skills-matrix-cell-${skill.slug}-${project.projectId}`}
                            data-mode="disabled"
                            className="inline-flex h-6 items-center gap-1 rounded-full border border-border/50 bg-muted/25 px-2 text-3xs text-muted-foreground"
                          >
                            <T>Globally off</T>
                          </span>
                        </td>
                      );
                    }

                    return (
                      <td
                        key={project.projectId}
                        className="border-r border-border/50 px-3 py-2 text-center last:border-r-0"
                      >
                        <Menu>
                          <MenuTrigger
                            render={
                              <button
                                type="button"
                                disabled={!canWrite || cellBusy}
                                data-testid={`skills-matrix-cell-${skill.slug}-${project.projectId}`}
                                data-mode={effectiveMode}
                                data-overridden={overridden ? "true" : "false"}
                                aria-label={gt("{skill} mode in {project}", {
                                  skill: humanTitle,
                                  project: project.projectTitle,
                                })}
                                className={cn(
                                  "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-2xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                                  pillButtonClass(effectiveMode, !overridden),
                                )}
                              />
                            }
                          >
                            <ModePillContent mode={effectiveMode} inherited={!overridden} />
                          </MenuTrigger>
                          <MenuPopup align="center">
                            {modeOptions.map((option) => (
                              <MenuItem
                                key={option}
                                data-testid={`skills-matrix-cell-option-${skill.slug}-${project.projectId}-${option}`}
                                onClick={() => onSetProjectMode(skill, project.projectId, option)}
                              >
                                <span className="flex w-3.5 items-center justify-center">
                                  {effectiveMode === option ? (
                                    <CheckIcon aria-hidden className="size-3.5 text-primary" />
                                  ) : null}
                                </span>
                                <span>
                                  {option === "auto" ? (
                                    <T>Auto (always loaded)</T>
                                  ) : option === "standby" ? (
                                    <T>Standby (0 tok, on-demand)</T>
                                  ) : (
                                    <T>Off (hidden)</T>
                                  )}
                                </span>
                              </MenuItem>
                            ))}
                            {overridden && skill.scope !== "project" ? (
                              <>
                                <MenuSeparator />
                                <MenuItem
                                  data-testid={`skills-matrix-cell-inherit-${skill.slug}-${project.projectId}`}
                                  onClick={() =>
                                    onSetProjectMode(skill, project.projectId, "inherit")
                                  }
                                >
                                  <RotateCcwIcon aria-hidden className="size-3.5" />
                                  <T>Follow global default</T>
                                </MenuItem>
                              </>
                            ) : null}
                          </MenuPopup>
                        </Menu>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

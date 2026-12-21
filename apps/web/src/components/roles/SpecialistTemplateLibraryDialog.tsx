import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  AuthOrchestrationOperateScope,
  estimateRoleProfileTokens,
  ROLE_PROFILE_INJECT_MAX_CHARS,
  ROLE_PROFILE_MAX_BYTES,
  type EnvironmentId,
  type ManagedPolicySummary,
  type ProjectId,
  type ServerProvider,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BookmarkPlusIcon,
  BriefcaseIcon,
  Clock3Icon,
  LockIcon,
  SearchIcon,
  Trash2Icon,
  UserPlusIcon,
} from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useProjectDepartments } from "~/state/departments/storage";
import { useProjects, useServerConfigs } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";
import {
  resolveSpecialistModelSelection,
  runHireSpecialist,
  type HireSpecialistInput,
} from "~/state/roles/hireSpecialist";
import {
  deleteCustomSpecialistTemplate,
  filterSpecialistTemplates,
  formatSuggestedScheduleLabel,
  listSpecialistTemplates,
  saveCustomSpecialistTemplate,
  useCustomSpecialistTemplates,
  type SpecialistSuggestedSchedule,
  type SpecialistTemplate,
  type SpecialistTemplateCategory,
  type SpecialistTemplateFilterCategory,
} from "~/state/roles/specialistTemplates";
import {
  getAllowedSquadEfforts,
  normalizeSquadEffort,
  resolveRoleModelAvailability,
  type AvailableProviderModelEntry,
  type SquadModelSpec,
} from "~/state/rooms/squadBlueprints";
import { toAvailableProviderModelEntries } from "~/state/rooms/squadModelSelection";
import type { RoomMemberAccent } from "~/state/rooms/types";
import { useEnvironmentsWithScope } from "~/state/session";
import { buildThreadRouteParams } from "~/threadRoutes";
import type { CharacterId } from "../rooms/characterIdentity";
import { isLatchedStandaloneRoomsWindow, isStandaloneRoomsLocation } from "../rooms/roomsEntrance";
import { RoomPelicanAvatar } from "../rooms/RoomPelicanAvatar";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  exceedsRoleProfileInjectLimit,
  exceedsRoleProfileMaxBytes,
  formatRoleProfileSize,
  utf8RoleProfileByteLength,
} from "./roleProfileLogic";
import {
  closeSpecialistTemplateDialog,
  specialistTemplateDialogAtom,
  type SpecialistTemplateDialogRequest,
} from "./specialistTemplateDialogState";

export interface SpecialistTargetDepartmentOption {
  readonly id: string;
  readonly name: string;
}

export interface SpecialistTargetProjectOption {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | undefined;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly title: string;
  readonly canOperate: boolean;
  readonly supportsRoleProfiles: boolean;
  readonly supportsScheduledTaskThreadModes: boolean;
  readonly availableProviders: readonly AvailableProviderModelEntry[];
  readonly serverProviders?: readonly ServerProvider[] | undefined;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
  readonly departments: readonly SpecialistTargetDepartmentOption[];
}

export interface SpecialistHireSubmission {
  readonly project: SpecialistTargetProjectOption;
  readonly departmentId: string | null;
  readonly specialistName: string;
  readonly characterId: CharacterId;
  readonly accent: RoomMemberAccent;
  readonly modelSpec: SquadModelSpec;
  readonly providerInstanceId?: string | null | undefined;
  readonly soulContent: string;
  readonly enableSchedule: boolean;
  readonly suggestedSchedule: SpecialistSuggestedSchedule | null;
}

export interface SpecialistTemplateLibraryDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly projects: readonly SpecialistTargetProjectOption[];
  readonly initialProjectKey?: string | undefined;
  readonly initialDepartmentId?: string | null | undefined;
  readonly initialTemplateId?: string | undefined;
  readonly submitting?: boolean;
  readonly onHire: (payload: SpecialistHireSubmission) => void | Promise<void>;
}

interface FlattenedModelOption {
  readonly key: string;
  readonly providerInstanceId: string;
  readonly driverKind: string;
  readonly modelId: string;
  readonly label: string;
}

const FILTER_CATEGORIES: readonly SpecialistTemplateFilterCategory[] = [
  "all",
  "engineering",
  "ops-intel",
  "design-docs",
  "custom",
];

const NO_DEPARTMENT_VALUE = "__none__";
const ROLE_PROFILE_MAX_KIB = Math.round(ROLE_PROFILE_MAX_BYTES / 1024);

function toSquadDriverKind(driverKind: string): SquadModelSpec["driverKind"] {
  if (driverKind === "codex" || driverKind === "antigravity" || driverKind === "claudeAgent") {
    return driverKind;
  }
  return "codex";
}

function flattenAvailableModels(
  providers: readonly AvailableProviderModelEntry[],
): readonly FlattenedModelOption[] {
  const options: FlattenedModelOption[] = [];
  for (const provider of providers) {
    if (!provider.enabled) continue;
    for (const model of provider.models) {
      options.push({
        key: `${provider.providerInstanceId}::${model.id}`,
        providerInstanceId: provider.providerInstanceId,
        driverKind: provider.driverKind,
        modelId: model.id,
        label: model.label,
      });
    }
  }
  return options;
}

function resolveInitialProjectKey(
  projects: readonly SpecialistTargetProjectOption[],
  initialProjectKey: string | undefined,
): string {
  // Preserve an explicit caller target even if temporarily absent so we prompt re-selection
  // instead of silently redirecting thread/schedule creation to another project or environment.
  if (initialProjectKey !== undefined && initialProjectKey.length > 0) {
    return initialProjectKey;
  }
  return projects[0]?.key ?? "";
}

function formatProjectOptionLabel(
  project: SpecialistTargetProjectOption,
  showEnvironment: boolean,
): string {
  if (!showEnvironment) return project.title;
  const envLabel = project.environmentLabel?.trim() || String(project.environmentId);
  return `${project.title} (${envLabel})`;
}

export function SpecialistTemplateLibraryDialog({
  open,
  onOpenChange,
  projects,
  initialProjectKey,
  initialDepartmentId = null,
  initialTemplateId,
  submitting = false,
  onHire,
}: SpecialistTemplateLibraryDialogProps) {
  const gt = useGT();
  const messages = useMessages();
  const customTemplates = useCustomSpecialistTemplates();
  const allTemplates = listSpecialistTemplates(customTemplates, messages);

  const initialTemplate =
    (initialTemplateId
      ? allTemplates.find((template) => template.id === initialTemplateId)
      : undefined) ?? allTemplates[0]!;

  const [category, setCategory] = useState<SpecialistTemplateFilterCategory>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(initialTemplate.id);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>(() =>
    resolveInitialProjectKey(projects, initialProjectKey),
  );
  const [selectedDepartmentId, setSelectedDepartmentId] = useState<string>(
    initialDepartmentId ?? NO_DEPARTMENT_VALUE,
  );
  const [specialistName, setSpecialistName] = useState<string>(initialTemplate.name);
  const [summaryDraft, setSummaryDraft] = useState<string>(initialTemplate.summary);
  const [categoryDraft, setCategoryDraft] = useState<SpecialistTemplateCategory>(
    initialTemplate.category,
  );
  const [characterId, setCharacterId] = useState<CharacterId>(initialTemplate.characterId);
  const [accent, setAccent] = useState<RoomMemberAccent>(initialTemplate.accent);
  const [modelSpec, setModelSpec] = useState<SquadModelSpec>(initialTemplate.model);
  const [selectedProviderInstanceId, setSelectedProviderInstanceId] = useState<string | null>(null);
  const [soulContent, setSoulContent] = useState<string>(initialTemplate.soulTemplate);
  const [suggestedSchedule, setSuggestedSchedule] = useState<SpecialistSuggestedSchedule | null>(
    initialTemplate.suggestedSchedule,
  );
  // Scheduled patrol consent MUST always default to OFF and stay bound to the exact project key.
  const [scheduleAuthorizedProjectKey, setScheduleAuthorizedProjectKey] = useState<string | null>(
    null,
  );

  const selectedTemplate =
    allTemplates.find((template) => template.id === selectedTemplateId) ?? allTemplates[0]!;
  const filteredTemplates = filterSpecialistTemplates(allTemplates, {
    category,
    query: searchQuery,
  });

  const activeProject =
    selectedProjectKey.length > 0
      ? (projects.find((project) => project.key === selectedProjectKey) ?? null)
      : null;
  // Clear schedule consent immediately when the selected target disappears so a later
  // reappearance of the same project key cannot silently resurrect auto-scheduling.
  if (activeProject === null && scheduleAuthorizedProjectKey !== null) {
    setScheduleAuthorizedProjectKey(null);
  }
  const selectedProjectMissing = selectedProjectKey.length > 0 && activeProject === null;
  const duplicateProjectTitles = new Set<string>();
  const seenProjectTitles = new Set<string>();
  for (const project of projects) {
    if (seenProjectTitles.has(project.title)) {
      duplicateProjectTitles.add(project.title);
    } else {
      seenProjectTitles.add(project.title);
    }
  }
  const activeProjectDepartments = activeProject?.departments ?? [];
  const effectiveDepartmentId =
    selectedDepartmentId !== NO_DEPARTMENT_VALUE &&
    activeProjectDepartments.some((dept) => dept.id === selectedDepartmentId)
      ? selectedDepartmentId
      : NO_DEPARTMENT_VALUE;

  const availableProviders = activeProject?.availableProviders ?? [];
  const availableModels = flattenAvailableModels(availableProviders);
  const duplicateModelLabels = new Set<string>();
  const seenModelLabels = new Set<string>();
  for (const option of availableModels) {
    if (seenModelLabels.has(option.label)) {
      duplicateModelLabels.add(option.label);
    } else {
      seenModelLabels.add(option.label);
    }
  }
  const modelAvailability = resolveRoleModelAvailability(modelSpec, availableProviders, {
    allowScarceFallback: false,
  });

  const matchedModelOption =
    selectedProviderInstanceId !== null
      ? availableModels.find(
          (option) =>
            option.providerInstanceId === selectedProviderInstanceId &&
            option.modelId === modelSpec.model,
        )
      : availableModels.find(
          (option) =>
            option.modelId === (modelAvailability.matchedModelId ?? modelSpec.model) &&
            (modelAvailability.matchedInstanceId === null ||
              option.providerInstanceId === modelAvailability.matchedInstanceId),
        );
  const explicitModelSelection =
    activeProject !== null && selectedProviderInstanceId !== null
      ? resolveSpecialistModelSelection({
          modelSpec,
          providerInstanceId: selectedProviderInstanceId,
          availableProviders,
          serverProviders: activeProject.serverProviders,
        })
      : null;
  const selectedInstanceUnavailable =
    activeProject !== null &&
    selectedProviderInstanceId !== null &&
    (matchedModelOption === undefined || explicitModelSelection === null);
  const formatModelOptionLabel = (option: FlattenedModelOption) =>
    duplicateModelLabels.has(option.label)
      ? `${option.label} (${option.providerInstanceId})`
      : option.label;
  const currentModelSelectValue = matchedModelOption
    ? matchedModelOption.key
    : selectedProviderInstanceId !== null
      ? `missing::${selectedProviderInstanceId}::${modelSpec.model}`
      : `current::${modelSpec.model}`;
  const currentModelDisplayLabel = matchedModelOption
    ? formatModelOptionLabel(matchedModelOption)
    : selectedProviderInstanceId !== null
      ? `${modelSpec.displayName} (${selectedProviderInstanceId})`
      : modelSpec.displayName;
  const allowedEfforts = getAllowedSquadEfforts(modelSpec.driverKind);
  const normalizedEffort = normalizeSquadEffort(modelSpec.driverKind, modelSpec.effort);

  const soulByteLength = utf8RoleProfileByteLength(soulContent);
  const soulEstimatedTokens = estimateRoleProfileTokens(soulContent);
  const soulTooLarge = exceedsRoleProfileMaxBytes(soulContent);
  const soulExceedsInjectLimit = exceedsRoleProfileInjectLimit(soulContent);

  const hasSuggestedSchedule = suggestedSchedule !== null;
  const effectiveEnableSchedule =
    hasSuggestedSchedule &&
    activeProject !== null &&
    scheduleAuthorizedProjectKey === activeProject.key;
  const canOperate = activeProject?.canOperate ?? false;
  const hasProject = activeProject !== null;
  const modelUnavailable =
    modelAvailability.status === "unavailable" || selectedInstanceUnavailable;
  const canHire =
    !submitting &&
    hasProject &&
    canOperate &&
    !modelUnavailable &&
    !soulTooLarge &&
    specialistName.trim().length > 0;

  function applyTemplate(template: SpecialistTemplate) {
    setSelectedTemplateId(template.id);
    setSpecialistName(template.name);
    setSummaryDraft(template.summary);
    setCategoryDraft(template.category);
    setCharacterId(template.characterId);
    setAccent(template.accent);
    setModelSpec(template.model);
    setSelectedProviderInstanceId(null);
    setSoulContent(template.soulTemplate);
    setSuggestedSchedule(template.suggestedSchedule);
    setScheduleAuthorizedProjectKey(null);
  }

  function categoryLabel(value: SpecialistTemplateFilterCategory): string {
    switch (value) {
      case "all":
        return gt("All", { $context: "specialist template category" });
      case "engineering":
        return gt("Engineering", { $context: "specialist template category" });
      case "ops-intel":
        return gt("Ops & Intel", { $context: "specialist template category" });
      case "design-docs":
        return gt("Design & Docs", { $context: "specialist template category" });
      case "custom":
        return gt("Custom", { $context: "specialist template category" });
    }
  }

  function effortLabel(effort: string): string {
    switch (effort) {
      case "xhigh":
        return gt("Extra High");
      case "max":
        return gt("Max");
      default:
        return gt("High");
    }
  }

  function handleSaveAsCustomTemplate() {
    const trimmedName = specialistName.trim();
    if (!trimmedName) {
      toastManager.add({
        type: "error",
        title: gt("Enter a specialist name before saving a custom template."),
      });
      return;
    }
    const saved = saveCustomSpecialistTemplate({
      name: trimmedName,
      summary: summaryDraft.trim() || selectedTemplate.summary,
      category: categoryDraft,
      characterId,
      accent,
      model: modelSpec,
      soulTemplate: soulContent,
      suggestedSchedule,
      keywords: selectedTemplate.keywords,
    });
    if (!saved.ok) {
      toastManager.add({
        type: "error",
        title: gt("Could not save custom template"),
        description: saved.error,
      });
      return;
    }
    setSelectedTemplateId(saved.value.id);
    toastManager.add({
      type: "success",
      title: gt("Saved custom role template"),
      description: saved.value.name,
    });
  }

  function handleDeleteCustomTemplate(template: SpecialistTemplate) {
    if (template.source !== "custom") return;
    const deleted = deleteCustomSpecialistTemplate(template.id);
    if (!deleted.ok) {
      toastManager.add({
        type: "error",
        title: gt("Could not delete custom template"),
        description: deleted.error,
      });
      return;
    }
    const fallback = allTemplates.find((entry) => entry.id !== template.id) ?? allTemplates[0];
    if (fallback) {
      applyTemplate(fallback);
    }
    toastManager.add({
      type: "success",
      title: gt("Deleted custom role template"),
      description: template.name,
    });
  }

  function handleHireSubmit() {
    if (!canHire || activeProject === null) return;
    void onHire({
      project: activeProject,
      departmentId: effectiveDepartmentId === NO_DEPARTMENT_VALUE ? null : effectiveDepartmentId,
      specialistName: specialistName.trim(),
      characterId,
      accent,
      modelSpec,
      providerInstanceId: selectedProviderInstanceId,
      soulContent,
      enableSchedule: effectiveEnableSchedule,
      suggestedSchedule,
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <BriefcaseIcon aria-hidden className="size-4 text-primary" />
              <T>Specialist Role Template Library</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              Pick a ready-made specialist or custom template, review its SOUL.md charter and model
              routing, and spin up a dedicated thread in one click.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[19.5rem_minmax(0,1fr)]">
            {/* Left pane: category filters, search, and template cards */}
            <div className="flex min-h-0 flex-col gap-3 rounded-xl border border-border/65 bg-muted/20 p-3">
              <div
                role="tablist"
                aria-label={gt("Specialist template categories")}
                className="flex flex-wrap gap-1"
              >
                {FILTER_CATEGORIES.map((item) => {
                  const active = category === item;
                  return (
                    <button
                      key={item}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-specialist-category={item}
                      onClick={() => setCategory(item)}
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        active
                          ? "border-primary/50 bg-primary/12 text-primary"
                          : "border-border/70 bg-background/70 text-muted-foreground hover:border-border hover:text-foreground",
                      )}
                    >
                      <span>{categoryLabel(item)}</span>
                      {item === "custom" && customTemplates.length > 0 ? (
                        <span className="tabular-nums opacity-80">{customTemplates.length}</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>

              <InputGroup>
                <InputGroupAddon align="inline-start">
                  <SearchIcon aria-hidden className="size-3.5 text-muted-foreground" />
                </InputGroupAddon>
                <InputGroupInput
                  size="sm"
                  data-testid="specialist-search-input"
                  aria-label={gt("Search role templates")}
                  placeholder={gt("Search roles, skills, models…")}
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                />
              </InputGroup>

              <div
                data-testid="specialist-template-list"
                className="flex max-h-[27rem] flex-col gap-1.5 overflow-y-auto pr-0.5"
              >
                {filteredTemplates.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border/70 bg-background/50 px-3 py-6 text-center text-xs text-muted-foreground">
                    {category === "custom" ? (
                      <T>
                        No custom templates yet. Edit any role on the right and save it as a custom
                        template.
                      </T>
                    ) : (
                      <T>No role templates match your search.</T>
                    )}
                  </div>
                ) : (
                  filteredTemplates.map((template) => {
                    const isSelected = template.id === selectedTemplate.id;
                    return (
                      <button
                        key={template.id}
                        type="button"
                        data-specialist-card={template.id}
                        aria-pressed={isSelected}
                        onClick={() => applyTemplate(template)}
                        className={cn(
                          "flex w-full cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          isSelected
                            ? "border-primary/55 bg-primary/10 text-foreground"
                            : "border-border/65 bg-background/70 text-foreground/90 hover:border-border hover:bg-background",
                        )}
                      >
                        <RoomPelicanAvatar
                          memberKey={template.id}
                          characterId={template.characterId}
                          accent={template.accent}
                          alias={template.name}
                          title={template.name}
                          size="sm"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="min-w-0 flex-1 truncate text-xs font-medium">
                              {template.name}
                            </span>
                            {template.source === "custom" ? (
                              <Badge variant="outline" size="sm">
                                <T>Custom</T>
                              </Badge>
                            ) : null}
                          </div>
                          {template.summary ? (
                            <p className="mt-0.5 line-clamp-2 text-2xs leading-snug text-muted-foreground">
                              {template.summary}
                            </p>
                          ) : null}
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-3xs text-muted-foreground">
                            <span className="truncate rounded-sm bg-muted/65 px-1.5 py-0.5 font-mono text-foreground/80">
                              {template.model.displayName}
                            </span>
                            {template.suggestedSchedule ? (
                              <span className="inline-flex items-center gap-0.5 text-muted-foreground">
                                <Clock3Icon aria-hidden className="size-2.5 shrink-0" />
                                <span>
                                  {formatSuggestedScheduleLabel(
                                    template.suggestedSchedule,
                                    messages,
                                  )}
                                </span>
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* Right pane: specialist configuration & SOUL.md preview/editor */}
            <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/65 bg-background/60 p-3.5">
              {/* Identity row */}
              <div className="flex items-start gap-3">
                <RoomPelicanAvatar
                  memberKey={selectedTemplate.id}
                  characterId={characterId}
                  accent={accent}
                  alias={specialistName}
                  title={specialistName}
                  size="md"
                />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="specialist-name-input"
                      className="text-xs font-medium text-foreground"
                    >
                      <T>Specialist name</T>
                    </label>
                    <div className="flex items-center gap-1.5">
                      <Badge variant="secondary" size="sm">
                        {categoryLabel(categoryDraft)}
                      </Badge>
                      {selectedTemplate.source === "custom" ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          data-testid="specialist-delete-custom"
                          disabled={submitting}
                          onClick={() => handleDeleteCustomTemplate(selectedTemplate)}
                        >
                          <Trash2Icon aria-hidden className="size-3 text-destructive" />
                          <T>Delete template</T>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <Input
                    id="specialist-name-input"
                    size="compact"
                    data-testid="specialist-name-input"
                    value={specialistName}
                    onChange={(event) => setSpecialistName(event.target.value)}
                    placeholder={gt("e.g. Bug Triage Specialist")}
                    disabled={submitting}
                  />
                </div>
              </div>

              {/* Project & optional department selectors */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <span className="text-2xs font-medium text-muted-foreground">
                    <T>Target project</T>
                  </span>
                  {projects.length === 0 ? (
                    <div
                      data-testid="specialist-no-projects"
                      className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning"
                    >
                      <T>Add a project first before hiring a specialist.</T>
                    </div>
                  ) : (
                    <Select
                      value={activeProject?.key ?? ""}
                      disabled={submitting}
                      onValueChange={(nextKey, eventDetails) => {
                        // Prevent Base UI from auto-reverting to initialValue when the active project disappears.
                        if (eventDetails.reason === "none" || !nextKey) {
                          eventDetails.cancel();
                          return;
                        }
                        setSelectedProjectKey(nextKey);
                        setSelectedDepartmentId(NO_DEPARTMENT_VALUE);
                        setScheduleAuthorizedProjectKey(null);
                        setSelectedProviderInstanceId(null);
                      }}
                    >
                      <SelectTrigger
                        size="compact"
                        data-testid="specialist-project-select"
                        aria-label={gt("Target project")}
                      >
                        <SelectValue placeholder={gt("Select a project")}>
                          {activeProject
                            ? formatProjectOptionLabel(
                                activeProject,
                                duplicateProjectTitles.has(activeProject.title),
                              )
                            : null}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {projects.map((project) => {
                          const optionLabel = formatProjectOptionLabel(
                            project,
                            duplicateProjectTitles.has(project.title),
                          );
                          return (
                            <SelectItem key={project.key} value={project.key} label={optionLabel}>
                              {optionLabel}
                            </SelectItem>
                          );
                        })}
                      </SelectPopup>
                    </Select>
                  )}
                  {selectedProjectMissing ? (
                    <p
                      data-testid="specialist-project-missing"
                      className="flex items-center gap-1.5 text-2xs text-destructive"
                    >
                      <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0" />
                      <span>
                        <T>
                          The selected project is no longer available. Choose a target project
                          before hiring.
                        </T>
                      </span>
                    </p>
                  ) : null}
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-2xs font-medium text-muted-foreground">
                    <T>Department (optional)</T>
                  </span>
                  <Select
                    value={effectiveDepartmentId}
                    disabled={submitting || activeProjectDepartments.length === 0}
                    onValueChange={(nextDeptId) => {
                      if (!nextDeptId) return;
                      setSelectedDepartmentId(nextDeptId);
                    }}
                  >
                    <SelectTrigger
                      size="compact"
                      data-testid="specialist-department-select"
                      aria-label={gt("Department (optional)")}
                    >
                      <SelectValue>
                        {effectiveDepartmentId === NO_DEPARTMENT_VALUE
                          ? gt("Unassigned (project root)")
                          : (activeProjectDepartments.find(
                              (dept) => dept.id === effectiveDepartmentId,
                            )?.name ?? gt("Unassigned (project root)"))}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value={NO_DEPARTMENT_VALUE}>
                        <T>Unassigned (project root)</T>
                      </SelectItem>
                      {activeProjectDepartments.map((dept) => (
                        <SelectItem key={dept.id} value={dept.id} label={dept.name}>
                          {dept.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              {/* Model & reasoning effort selectors */}
              <div className="flex flex-col gap-1.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_9.5rem]">
                  <div className="flex flex-col gap-1">
                    <span className="text-2xs font-medium text-muted-foreground">
                      <T>Model</T>
                    </span>
                    <Select
                      value={currentModelSelectValue}
                      disabled={submitting || availableModels.length === 0}
                      onValueChange={(nextKey, eventDetails) => {
                        // Prevent Base UI from auto-reverting to initialValue when the chosen instance disappears.
                        if (eventDetails.reason === "none" || !nextKey) {
                          eventDetails.cancel();
                          return;
                        }
                        const picked = availableModels.find((option) => option.key === nextKey);
                        if (!picked) return;
                        const nextDriverKind = toSquadDriverKind(picked.driverKind);
                        setSelectedProviderInstanceId(picked.providerInstanceId);
                        setModelSpec({
                          driverKind: nextDriverKind,
                          model: picked.modelId,
                          displayName: picked.label,
                          effort: normalizeSquadEffort(nextDriverKind, modelSpec.effort),
                          ...(nextDriverKind === "codex"
                            ? { serviceTier: modelSpec.serviceTier ?? "default" }
                            : {}),
                        });
                      }}
                    >
                      <SelectTrigger
                        size="compact"
                        data-testid="specialist-model-select"
                        aria-label={gt("Model")}
                      >
                        <SelectValue>{currentModelDisplayLabel}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {!matchedModelOption ? (
                          <SelectItem value={currentModelSelectValue}>
                            {currentModelDisplayLabel}
                          </SelectItem>
                        ) : null}
                        {availableModels.map((option) => {
                          const optionLabel = formatModelOptionLabel(option);
                          return (
                            <SelectItem key={option.key} value={option.key} label={optionLabel}>
                              {optionLabel}
                            </SelectItem>
                          );
                        })}
                      </SelectPopup>
                    </Select>
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-2xs font-medium text-muted-foreground">
                      <T>Reasoning effort</T>
                    </span>
                    <Select
                      value={normalizedEffort}
                      disabled={submitting}
                      onValueChange={(nextEffort) => {
                        if (!nextEffort) return;
                        const safeEffort = normalizeSquadEffort(modelSpec.driverKind, nextEffort);
                        setModelSpec((prev) => ({
                          ...prev,
                          effort: safeEffort,
                        }));
                      }}
                    >
                      <SelectTrigger
                        size="compact"
                        data-testid="specialist-effort-select"
                        aria-label={gt("Reasoning effort")}
                      >
                        <SelectValue>{effortLabel(normalizedEffort)}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {allowedEfforts.map((effort) => (
                          <SelectItem key={effort} value={effort}>
                            {effortLabel(effort)}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                </div>

                {!selectedInstanceUnavailable && modelAvailability.status === "fallback" ? (
                  <p
                    data-testid="specialist-model-fallback"
                    className="flex items-center gap-1.5 text-2xs text-warning"
                  >
                    <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0" />
                    <span>
                      <T>
                        Default model is unavailable in this environment; will automatically fall
                        back to <Var>{modelAvailability.fallbackDisplayName}</Var>.
                      </T>
                    </span>
                  </p>
                ) : null}
                {selectedInstanceUnavailable ? (
                  <p
                    data-testid="specialist-instance-unavailable"
                    className="flex items-center gap-1.5 text-2xs text-destructive"
                  >
                    <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0" />
                    <span>
                      <T>
                        The selected provider instance is no longer available. Choose another model.
                      </T>
                    </span>
                  </p>
                ) : modelAvailability.status === "unavailable" && hasProject ? (
                  <p
                    data-testid="specialist-model-unavailable"
                    className="flex items-center gap-1.5 text-2xs text-destructive"
                  >
                    <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0" />
                    <span>
                      <T>No enabled provider model is available in this environment.</T>
                    </span>
                  </p>
                ) : null}
              </div>

              {/* SOUL.md preview / editor */}
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="specialist-soul-editor"
                    className="text-xs font-medium text-foreground"
                  >
                    <T>SOUL.md role charter</T>
                  </label>
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {gt("{size} · ~{tokens} tokens", {
                      size: formatRoleProfileSize(soulByteLength),
                      tokens: soulEstimatedTokens.toLocaleString(),
                    })}
                  </span>
                </div>
                <textarea
                  id="specialist-soul-editor"
                  data-testid="specialist-soul-editor"
                  rows={8}
                  value={soulContent}
                  disabled={submitting}
                  onChange={(event) => setSoulContent(event.target.value)}
                  className="min-h-40 w-full resize-y rounded-lg border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60"
                />
                {soulTooLarge ? (
                  <p className="text-2xs text-destructive">
                    <T>
                      SOUL.md exceeds the <Var>{ROLE_PROFILE_MAX_KIB}</Var> KiB maximum limit.
                    </T>
                  </p>
                ) : soulExceedsInjectLimit ? (
                  <p className="text-2xs text-warning">
                    <T>
                      Exceeds the <Var>{ROLE_PROFILE_INJECT_MAX_CHARS.toLocaleString()}</Var>
                      -character fresh-session injection cap; the tail will be truncated when
                      injected.
                    </T>
                  </p>
                ) : null}
                {activeProject && !activeProject.supportsRoleProfiles ? (
                  <p
                    data-testid="specialist-role-profiles-unsupported"
                    className="flex items-center gap-1.5 text-2xs text-warning"
                  >
                    <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0" />
                    <span>
                      <T>
                        This environment does not support persistent SOUL.md files yet; the thread
                        will be created without saving SOUL.md.
                      </T>
                    </span>
                  </p>
                ) : null}
              </div>

              {/* Opt-in scheduled patrol toggle (ALWAYS OFF by default) */}
              <div className="flex flex-col gap-1.5 rounded-lg border border-border/65 bg-muted/25 p-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Clock3Icon aria-hidden className="size-3.5 text-muted-foreground" />
                      <span>
                        <T>Enable scheduled patrol</T>
                      </span>
                    </div>
                    <p
                      data-testid="specialist-schedule-cadence"
                      className="mt-0.5 text-2xs text-muted-foreground"
                    >
                      {formatSuggestedScheduleLabel(suggestedSchedule, messages)}
                    </p>
                  </div>
                  <Switch
                    size="sm"
                    data-testid="specialist-schedule-toggle"
                    aria-label={gt("Enable scheduled patrol")}
                    checked={effectiveEnableSchedule}
                    disabled={submitting || !hasSuggestedSchedule || !hasProject || !canOperate}
                    onCheckedChange={(checked) =>
                      setScheduleAuthorizedProjectKey(
                        checked && activeProject !== null ? activeProject.key : null,
                      )
                    }
                  />
                </div>
                {hasSuggestedSchedule && effectiveEnableSchedule ? (
                  <p
                    data-testid="specialist-schedule-prompt-preview"
                    className="rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 text-2xs text-muted-foreground"
                  >
                    {suggestedSchedule.prompt}
                  </p>
                ) : null}
              </div>

              {/* Permission disabled notice */}
              {hasProject && !canOperate ? (
                <div
                  data-testid="specialist-permission-denied"
                  className="flex items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
                >
                  <LockIcon aria-hidden className="size-3.5 shrink-0" />
                  <span>
                    <T>
                      This connection is read-only and cannot create threads or scheduled tasks in
                      this environment.
                    </T>
                  </span>
                </div>
              ) : null}
            </div>
          </div>
        </DialogPanel>

        <DialogFooter className="items-center sm:justify-between">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="specialist-save-custom"
            disabled={submitting || specialistName.trim().length === 0 || soulTooLarge}
            onClick={handleSaveAsCustomTemplate}
          >
            <BookmarkPlusIcon aria-hidden className="size-3.5" />
            <T>Save as custom template</T>
          </Button>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="specialist-hire-submit"
              disabled={!canHire}
              onClick={handleHireSubmit}
            >
              <UserPlusIcon aria-hidden className="size-3.5" />
              {submitting ? <T>Hiring…</T> : <T>Hire & create specialist thread</T>}
            </Button>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SpecialistTemplateLibraryDialogHostContent({
  request,
}: {
  readonly request: SpecialistTemplateDialogRequest;
}) {
  const gt = useGT();
  const router = useRouter();
  const { environments } = useEnvironments();
  const operableEnvironments = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const allProjects = useProjects();
  const serverConfigs = useServerConfigs();
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const projectDepartments = useProjectDepartments();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const [submitting, setSubmitting] = useState(false);

  const requestedProjectCompositeKey =
    request.environmentId && request.projectId
      ? `${request.environmentId}:${request.projectId}`
      : undefined;

  const projectOptions: SpecialistTargetProjectOption[] = allProjects
    .filter(
      (project) =>
        project.archivedAt == null ||
        `${project.environmentId}:${project.id}` === requestedProjectCompositeKey,
    )
    .sort((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null))
    .map((project) => {
      const compositeKey = `${project.environmentId}:${project.id}`;
      const logicalKey =
        (compositeKey === requestedProjectCompositeKey && request.projectKey
          ? request.projectKey
          : null) ?? deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings);
      const serverConfig = serverConfigs.get(project.environmentId);
      const serverProviders = providersByEnvironment.get(project.environmentId) ?? [];
      const availableProviders = toAvailableProviderModelEntries(
        serverProviders,
        serverConfig?.settings ?? null,
        project.id,
      );
      const departments = projectDepartments
        .filter((dept) => dept.projectKey === logicalKey)
        .map((dept) => ({ id: dept.id, name: dept.name }));

      return {
        key: compositeKey,
        environmentId: project.environmentId,
        environmentLabel: serverConfig?.environment.label ?? String(project.environmentId),
        projectId: project.id,
        projectKey: logicalKey,
        title: project.title,
        canOperate: operableEnvironments.has(project.environmentId),
        supportsRoleProfiles: serverConfig?.environment.capabilities.roleProfiles === true,
        supportsScheduledTaskThreadModes:
          serverConfig?.environment.capabilities.scheduledTaskThreadModes === true,
        availableProviders,
        serverProviders,
        managedPolicy: serverConfig?.managedPolicy,
        departments,
      };
    });

  return (
    <SpecialistTemplateLibraryDialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          closeSpecialistTemplateDialog();
        }
      }}
      projects={projectOptions}
      initialProjectKey={requestedProjectCompositeKey}
      initialDepartmentId={request.departmentId ?? null}
      initialTemplateId={request.initialTemplateId}
      submitting={submitting}
      onHire={async (payload) => {
        if (submitting) return;
        setSubmitting(true);
        const input: HireSpecialistInput = {
          environmentId: payload.project.environmentId,
          projectId: payload.project.projectId,
          projectKey: payload.project.projectKey,
          departmentId: payload.departmentId,
          specialistName: payload.specialistName,
          characterId: payload.characterId,
          accent: payload.accent,
          modelSpec: payload.modelSpec,
          providerInstanceId: payload.providerInstanceId ?? null,
          soulContent: payload.soulContent,
          supportsRoleProfiles: payload.project.supportsRoleProfiles,
          supportsScheduledTaskThreadModes: payload.project.supportsScheduledTaskThreadModes,
          enableSchedule: payload.enableSchedule,
          suggestedSchedule: payload.suggestedSchedule,
          availableProviders: payload.project.availableProviders,
          serverProviders: payload.project.serverProviders,
          managedPolicy: payload.project.managedPolicy,
          navigateToThread: ({ environmentId, threadId }) => {
            const { pathname, search } = router.state.location;
            if (isLatchedStandaloneRoomsWindow() || isStandaloneRoomsLocation(pathname, search)) {
              void window.desktopBridge
                ?.openRouteInMainWindow?.({
                  kind: "thread",
                  environmentId,
                  threadId,
                })
                .catch(() => undefined);
              return;
            }
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
            });
          },
        };
        await runHireSpecialist(input, {
          onError: (description) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt("Could not hire specialist"),
                description,
              }),
            );
          },
          onSuccess: (result) => {
            closeSpecialistTemplateDialog();
            if (result.warnings.length > 0) {
              for (const warning of result.warnings) {
                toastManager.add({
                  type: "warning",
                  title: gt("Specialist hired with warnings"),
                  description: warning,
                });
              }
            } else {
              toastManager.add({
                type: "success",
                title: gt("Specialist hired"),
                description: payload.specialistName,
              });
            }
          },
          onFinally: () => {
            setSubmitting(false);
          },
        });
      }}
    />
  );
}

export function SpecialistTemplateLibraryDialogHost() {
  const request = useAtomValue(specialistTemplateDialogAtom);
  if (request === null) return null;
  return (
    <SpecialistTemplateLibraryDialogHostContent
      key={`${request.environmentId ?? "any"}:${request.projectId ?? "any"}:${request.departmentId ?? "none"}:${request.initialTemplateId ?? "default"}`}
      request={request}
    />
  );
}

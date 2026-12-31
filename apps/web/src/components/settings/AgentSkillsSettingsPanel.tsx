import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AGENT_SKILL_BUILTIN_CATEGORIES,
  AGENT_SKILL_MAX_BYTES,
  AuthSettingsWriteScope,
  type AgentSkillActivationMode,
  type AgentSkillCatalogMeta,
  type AgentSkillScope,
  type EnvironmentId,
  type GlobalAgentSkillLocation,
  type ImportAgentSkillInput,
  type ListAgentSkillsResult,
  type ManagedAgentSkillSummary,
  type ProjectAgentSkillLocation,
  type ProjectId,
  type ReadAgentSkillResult,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronRightIcon,
  Edit3Icon,
  ExternalLinkIcon,
  EyeIcon,
  FilePlus2Icon,
  FolderIcon,
  FolderUpIcon,
  LayoutGridIcon,
  LayersIcon,
  ListIcon,
  LockIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  SearchIcon,
  StarIcon,
  TagIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { SkillImportDialog } from "../skills/SkillImportDialog";
import { SkillsProjectMatrix } from "../skills/SkillsProjectMatrix";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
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
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  ALL_GLOBAL_SKILL_LOCATIONS,
  type AgentSkillCategoryFilter,
  type MergedManagedSkillItem,
  type SkillPolicySettingsSnapshot,
  agentSkillCategoryLabel,
  agentSkillLocationLabel,
  agentSkillLocationPathPreview,
  agentSkillProviderLabel,
  agentSkillTargetFromSummary,
  buildSkillMarkdownTemplate,
  buildSyncGlobalExpectedHashes,
  collectSkillCategoryFacets,
  computeSkillCatalogStats,
  exceedsAgentSkillMaxBytes,
  filterManagedSkills,
  findProjectConflictingGlobalSkillIds,
  groupManagedSkillsForView,
  isSkillActiveInView,
  isSkillMissingHumanCard,
  isSkillModeOverriddenInProject,
  isSkillSlugValidForCreate,
  mergeManagedSkillsForDisplay,
  parseAgentSkillError,
  resolveEffectiveSkillMode,
  resolveSkillGlobalMode,
  resolveSkillHumanSummary,
  resolveSkillHumanTitle,
  setGlobalSkillMode,
  setProjectGlobalSkillsMode,
  setProjectSkillMode,
  utf8SkillByteLength,
} from "./agentSkillsLogic";
import { SettingsPageContainer } from "./settingsLayout";

export interface AgentSkillsSettingsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly initialProjectId?: ProjectId | undefined;
  readonly embeddedInHub?: boolean | undefined;
}

type InspectorMode = "preview" | "edit";

interface SkillDraftEntry {
  readonly content: string;
  readonly baseHash: string;
  readonly revision: number;
}

interface CatalogCardEditorDraft {
  readonly skillId: string;
  readonly baseUpdatedAt: AgentSkillCatalogMeta["updatedAt"] | null;
  readonly title: string;
  readonly summary: string;
  readonly whenToUse: string;
  readonly category: string;
  readonly customCategory: string;
  readonly tagsText: string;
  readonly sourceUrl: string;
}

const CUSTOM_CATEGORY_VALUE = "__custom__";

export function AgentSkillsSettingsPanel({
  environmentId,
  initialProjectId,
  embeddedInHub = false,
}: AgentSkillsSettingsPanelProps) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const serverConfigs = useServerConfigs();
  const serverConfig = serverConfigs.get(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const supportsSkillsPanel = serverConfig?.environment.capabilities.agentSkillsPanel === true;
  const supportsStandbyMode = serverConfig?.environment.capabilities.agentSkillsStandby === true;
  const modeOptions: ReadonlyArray<AgentSkillActivationMode> = supportsStandbyMode
    ? ["auto", "standby", "disabled"]
    : ["auto", "disabled"];

  const listAgentSkills = useAtomCommand(serverEnvironment.listAgentSkills, {
    label: "list agent skills",
    reportFailure: false,
  });
  const readAgentSkill = useAtomCommand(serverEnvironment.readAgentSkill, {
    label: "read agent skill",
    reportFailure: false,
  });
  const writeAgentSkill = useAtomCommand(serverEnvironment.writeAgentSkill, {
    label: "write agent skill",
    reportFailure: false,
  });
  const deleteAgentSkill = useAtomCommand(serverEnvironment.deleteAgentSkill, {
    label: "delete agent skill",
    reportFailure: false,
  });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "update skill visibility settings",
    reportFailure: false,
  });
  const updateAgentSkillCatalogMeta = useAtomCommand(
    serverEnvironment.updateAgentSkillCatalogMeta,
    {
      label: "update agent skill catalog meta",
      reportFailure: false,
    },
  );
  const autoDescribeAgentSkills = useAtomCommand(serverEnvironment.autoDescribeAgentSkills, {
    label: "auto describe agent skills",
    reportFailure: false,
  });
  const importAgentSkill = useAtomCommand(serverEnvironment.importAgentSkill, {
    label: "import agent skill",
    reportFailure: false,
  });
  const syncGlobalAgentSkill = useAtomCommand(serverEnvironment.syncGlobalAgentSkill, {
    label: "sync global agent skill",
    reportFailure: false,
  });

  const [listResultState, setListResultState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly data: ListAgentSkillsResult;
  } | null>(null);
  const [listReloadNonce, setListReloadNonce] = useState(0);
  const [settledListKey, setSettledListKey] = useState<string | null>(null);
  const [listErrorState, setListErrorState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly message: string;
  } | null>(null);

  const [projectIdFilter, setProjectIdFilter] = useState<ProjectId | null>(
    initialProjectId ?? null,
  );
  const [viewMode, setViewMode] = useState<"list" | "matrix">("list");
  const [categoryFilter, setCategoryFilter] = useState<AgentSkillCategoryFilter>("all");
  const [query, setQuery] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<
    Readonly<Record<AgentSkillScope, boolean>>
  >({
    project: false,
    global: false,
    builtin: true,
  });
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);

  const [loadedSkillsByKey, setLoadedSkillsByKey] = useState<
    Readonly<Record<string, ReadAgentSkillResult>>
  >({});
  const [readReloadNonce, setReadReloadNonce] = useState(0);
  const [settledReadKey, setSettledReadKey] = useState<string | null>(null);
  const [settledBySaveNonceByKey, setSettledBySaveNonceByKey] = useState<
    Readonly<Record<string, number>>
  >({});
  const [readErrorsByKey, setReadErrorsByKey] = useState<Readonly<Record<string, string>>>({});

  const [inspectorMode, setInspectorMode] = useState<InspectorMode>("preview");
  const [draftsBySkillId, setDraftsBySkillId] = useState<Readonly<Record<string, SkillDraftEntry>>>(
    {},
  );
  const draftsRef = useRef<Readonly<Record<string, SkillDraftEntry>>>({});
  const [savingBySkillKey, setSavingBySkillKey] = useState<Readonly<Record<string, number>>>({});
  const [conflictsBySkillKey, setConflictsBySkillKey] = useState<Readonly<Record<string, number>>>(
    {},
  );
  const saveRequestSeqRef = useRef(0);
  const latestSaveSeqByKeyRef = useRef<Record<string, number>>({});
  const readRequestSeqRef = useRef(0);
  const minValidReadSeqByKeyRef = useRef<Record<string, number>>({});
  const [updatingToggleKey, setUpdatingToggleKey] = useState<string | null>(null);
  const settingsQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingSettingsRef = useRef<{
    state: SkillPolicySettingsSnapshot;
    inFlight: number;
    syncedFrom: unknown;
  }>({
    state: {
      disabledGlobal: [],
      standbyGlobal: [],
      disabledByProject: {},
      standbyByProject: {},
      autoByProject: {},
    },
    inFlight: 0,
    syncedFrom: undefined,
  });

  const [updatingMetaKey, setUpdatingMetaKey] = useState<string | null>(null);
  const [autoDescribing, setAutoDescribing] = useState(false);
  const [syncingSkillId, setSyncingSkillId] = useState<string | null>(null);
  const [cardEditorDraft, setCardEditorDraft] = useState<CatalogCardEditorDraft | null>(null);

  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [importing, setImporting] = useState(false);

  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createScope, setCreateScope] = useState<"global" | "project">(
    initialProjectId ? "project" : "global",
  );
  const [createGlobalLocation, setCreateGlobalLocation] =
    useState<GlobalAgentSkillLocation>("antigravity");
  const [createSyncAllGlobal, setCreateSyncAllGlobal] = useState(true);
  const [createProjectLocation, setCreateProjectLocation] =
    useState<ProjectAgentSkillLocation>("agents");
  const [createProjectId, setCreateProjectId] = useState<ProjectId | "">(initialProjectId ?? "");
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [createCategory, setCreateCategory] = useState<string>("__auto__");
  const [createAdvancedOpen, setCreateAdvancedOpen] = useState(false);
  const [creating, setCreating] = useState(false);

  const currentListKey = supportsSkillsPanel ? `${environmentId}:${listReloadNonce}` : null;
  const listLoading = currentListKey !== null && settledListKey !== currentListKey;

  const invokeListSkills = useEffectEvent((targetEnvironmentId: EnvironmentId) =>
    listAgentSkills({
      environmentId: targetEnvironmentId,
      input: {},
    }),
  );

  const handleListLoaded = useEffectEvent(
    (
      targetEnvironmentId: EnvironmentId,
      requestKey: string,
      result: Awaited<ReturnType<typeof listAgentSkills>>,
    ) => {
      setSettledListKey(requestKey);
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const parsed = parseAgentSkillError(squashAtomCommandFailure(result));
        setListErrorState({ environmentId: targetEnvironmentId, message: parsed.message });
        setListResultState((prev) => (prev?.environmentId === targetEnvironmentId ? prev : null));
        return;
      }
      setListErrorState(null);
      setListResultState({ environmentId: targetEnvironmentId, data: result.value });
      if (result.value.skills.length === 0) {
        setSelectedSkillId(null);
        setLoadedSkillsByKey({});
        setReadErrorsByKey({});
        setConflictsBySkillKey({});
      } else if (
        selectedSkillId !== null &&
        !result.value.skills.some((item) => item.id === selectedSkillId)
      ) {
        setSelectedSkillId(null);
      }
      if (createProjectId === "" && result.value.projects.length > 0) {
        setCreateProjectId(result.value.projects[0]?.projectId ?? "");
      }
    },
  );

  function refreshList(selectAfterId?: string | null) {
    if (!supportsSkillsPanel) return;
    if (selectAfterId !== undefined) {
      setSelectedSkillId(selectAfterId);
    }
    setListReloadNonce((value) => value + 1);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches skills inventory when environment or reload nonce changes
  useEffect(() => {
    if (!supportsSkillsPanel || currentListKey === null) return;
    let cancelled = false;
    void invokeListSkills(environmentId).then((result) => {
      if (cancelled) return;
      handleListLoaded(environmentId, currentListKey, result);
    });
    return () => {
      cancelled = true;
    };
  }, [currentListKey, environmentId, supportsSkillsPanel]);

  const listResult = listResultState?.environmentId === environmentId ? listResultState.data : null;
  const listError = listErrorState?.environmentId === environmentId ? listErrorState.message : null;
  const listReady = listResult !== null && !listLoading;
  const hasLoadedProjectList = listResult !== null;
  const allSkills = listResult?.skills ?? [];
  const projects = listResult?.projects ?? [];
  const activeProject =
    projectIdFilter === null
      ? null
      : (projects.find((project) => project.projectId === projectIdFilter) ?? null);
  const effectiveProjectIdFilter: ProjectId | null =
    hasLoadedProjectList && activeProject !== null ? activeProject.projectId : null;

  const mergedItems = mergeManagedSkillsForDisplay(allSkills);
  const mergedPrimarySkills = mergedItems.map((item) => item.primary);
  const mergedByPrimaryId = new Map<string, MergedManagedSkillItem>(
    mergedItems.map((item) => [item.primary.id, item]),
  );
  const mergedByAnyId = new Map<string, MergedManagedSkillItem>();
  for (const item of mergedItems) {
    for (const variant of item.variants) {
      mergedByAnyId.set(variant.id, item);
    }
  }

  const categoryFacets = collectSkillCategoryFacets(mergedPrimarySkills, effectiveProjectIdFilter);
  const unorganizedSkills = mergedPrimarySkills.filter(isSkillMissingHumanCard);

  const hasSearchQuery = query.trim().length > 0;
  const hasActiveFilter = hasSearchQuery || categoryFilter !== "all";
  const filteredSkills = filterManagedSkills(mergedPrimarySkills, {
    projectIdFilter: effectiveProjectIdFilter,
    categoryFilter,
    query,
  });
  const skillGroups = groupManagedSkillsForView(filteredSkills, effectiveProjectIdFilter);
  const visibleGroups = skillGroups.filter((group) => group.skills.length > 0);

  const globalSkills = allSkills.filter((skill) => skill.scope === "global");
  const conflictingGlobalSkillIds =
    effectiveProjectIdFilter === null
      ? new Set<string>()
      : findProjectConflictingGlobalSkillIds(allSkills, effectiveProjectIdFilter);
  const bulkEligibleGlobalSkills = globalSkills.filter(
    (skill) => !conflictingGlobalSkillIds.has(skill.id),
  );
  const activeGlobalSkillsInProjectCount =
    effectiveProjectIdFilter === null
      ? 0
      : bulkEligibleGlobalSkills.filter(
          (skill) => resolveEffectiveSkillMode(skill, effectiveProjectIdFilter) === "auto",
        ).length;
  const nonDisabledGlobalSkillsInProjectCount =
    effectiveProjectIdFilter === null
      ? 0
      : bulkEligibleGlobalSkills.filter(
          (skill) => resolveEffectiveSkillMode(skill, effectiveProjectIdFilter) !== "disabled",
        ).length;
  const overriddenGlobalSkillsInProjectCount =
    effectiveProjectIdFilter === null
      ? 0
      : bulkEligibleGlobalSkills.filter((skill) =>
          isSkillModeOverriddenInProject(skill, effectiveProjectIdFilter),
        ).length;

  const selectedMerged =
    selectedSkillId === null ? null : (mergedByAnyId.get(selectedSkillId) ?? null);
  const selectedSkill =
    selectedSkillId === null
      ? null
      : (allSkills.find((item) => item.id === selectedSkillId) ?? selectedMerged?.primary ?? null);
  const activeSelectedSkillId = selectedSkill?.id ?? null;

  const activeDraftKey = selectedSkill ? `${environmentId}::${selectedSkill.id}` : null;
  const loadedSkill = activeDraftKey !== null ? (loadedSkillsByKey[activeDraftKey] ?? null) : null;
  const readError = activeDraftKey !== null ? (readErrorsByKey[activeDraftKey] ?? null) : null;
  const currentReadKey =
    supportsSkillsPanel && activeSelectedSkillId !== null
      ? `${environmentId}:${activeSelectedSkillId}:${readReloadNonce}`
      : null;
  const readLoading =
    currentReadKey !== null &&
    settledReadKey !== currentReadKey &&
    !(activeDraftKey !== null && settledBySaveNonceByKey[activeDraftKey] === readReloadNonce);

  const invokeReadSkill = useEffectEvent((targetEnvironmentId: EnvironmentId) => {
    if (!selectedSkill) return null;
    return readAgentSkill({
      environmentId: targetEnvironmentId,
      input: { target: agentSkillTargetFromSummary(selectedSkill) },
    });
  });

  const handleSkillLoaded = useEffectEvent(
    (
      requestKey: string,
      requestSeq: number,
      skillKey: string,
      result: Awaited<ReturnType<typeof readAgentSkill>>,
    ) => {
      setSettledReadKey(requestKey);
      setSettledBySaveNonceByKey((previous) => {
        if (previous[skillKey] === undefined) return previous;
        const next = { ...previous };
        delete next[skillKey];
        return next;
      });
      // Discard reads started before a newer save completed for the same skill so stale content
      // never overwrites saved edits or triggers false version-drift conflicts.
      if (requestSeq <= (minValidReadSeqByKeyRef.current[skillKey] ?? 0)) {
        return;
      }
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const message = parseAgentSkillError(squashAtomCommandFailure(result)).message;
        setReadErrorsByKey((previous) => ({ ...previous, [skillKey]: message }));
        setLoadedSkillsByKey((previous) => {
          if (previous[skillKey] === undefined) return previous;
          const next = { ...previous };
          delete next[skillKey];
          return next;
        });
        return;
      }
      setReadErrorsByKey((previous) => {
        if (previous[skillKey] === undefined) return previous;
        const next = { ...previous };
        delete next[skillKey];
        return next;
      });
      setLoadedSkillsByKey((previous) => ({ ...previous, [skillKey]: result.value }));
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches selected skill contents when drawer selection or reload nonce changes
  useEffect(() => {
    if (!supportsSkillsPanel || currentReadKey === null || activeSelectedSkillId === null) return;
    const skillKey = `${environmentId}::${activeSelectedSkillId}`;
    const requestSeq = readRequestSeqRef.current + 1;
    readRequestSeqRef.current = requestSeq;
    const promise = invokeReadSkill(environmentId);
    if (!promise) return;
    let cancelled = false;
    void promise.then((result) => {
      if (cancelled) return;
      handleSkillLoaded(currentReadKey, requestSeq, skillKey, result);
    });
    return () => {
      cancelled = true;
    };
  }, [activeSelectedSkillId, currentReadKey, environmentId, supportsSkillsPanel]);

  const stats = computeSkillCatalogStats(mergedPrimarySkills, {
    projectIdFilter: effectiveProjectIdFilter,
  });
  const currentPolicySnapshot: SkillPolicySettingsSnapshot = {
    disabledGlobal: serverConfig?.settings.disabledGlobalSkillNames ?? [],
    standbyGlobal: serverConfig?.settings.standbyGlobalSkillNames ?? [],
    disabledByProject: serverConfig?.settings.disabledSkillsByProject ?? {},
    standbyByProject: serverConfig?.settings.standbySkillsByProject ?? {},
    autoByProject: serverConfig?.settings.autoSkillsByProject ?? {},
  };

  const hasLoadedSelectedSkill =
    selectedSkill !== null &&
    loadedSkill !== null &&
    loadedSkill.summary.id === selectedSkill.id &&
    !readLoading;
  const isSelectedSkillLoaded = hasLoadedSelectedSkill && loadedSkill.summary.contentHash !== null;

  const activeDraft = activeDraftKey !== null ? draftsBySkillId[activeDraftKey] : undefined;
  const draftHashDrifted =
    isSelectedSkillLoaded &&
    activeDraft !== undefined &&
    activeDraft.baseHash !== loadedSkill.summary.contentHash;
  const hasActiveConflict =
    activeDraftKey !== null &&
    (conflictsBySkillKey[activeDraftKey] !== undefined || draftHashDrifted);
  const activeSkillSaving = activeDraftKey !== null && (savingBySkillKey[activeDraftKey] ?? 0) > 0;
  const draftContent =
    activeDraft !== undefined
      ? activeDraft.content
      : isSelectedSkillLoaded
        ? loadedSkill.content
        : "";
  const isDirty =
    isSelectedSkillLoaded &&
    activeDraft !== undefined &&
    (activeDraft.content !== loadedSkill.content || draftHashDrifted);
  const draftTooLarge = exceedsAgentSkillMaxBytes(draftContent);
  const draftBytes = utf8SkillByteLength(draftContent);

  const drawerProjects =
    selectedSkill?.scope === "project" && selectedSkill.projectId
      ? projects.filter((project) => project.projectId === selectedSkill.projectId)
      : projects;

  const isEditingCard =
    selectedSkill !== null &&
    cardEditorDraft !== null &&
    cardEditorDraft.skillId === selectedSkill.id;

  function formatCategoryDisplay(category: string): string {
    const label = agentSkillCategoryLabel(category);
    return label ? m(label) : category;
  }

  function openCardEditor(skill: ManagedAgentSkillSummary) {
    const existingCat = skill.catalogMeta?.category?.trim() ?? "other";
    const isBuiltin = (AGENT_SKILL_BUILTIN_CATEGORIES as ReadonlyArray<string>).includes(
      existingCat,
    );
    setCardEditorDraft({
      skillId: skill.id,
      baseUpdatedAt: skill.catalogMeta?.updatedAt ?? null,
      title: skill.catalogMeta?.title ?? "",
      summary: skill.catalogMeta?.summary ?? "",
      whenToUse: skill.catalogMeta?.whenToUse ?? "",
      category: isBuiltin ? existingCat : CUSTOM_CATEGORY_VALUE,
      customCategory: isBuiltin ? "" : existingCat,
      tagsText: (skill.catalogMeta?.tags ?? []).join(", "),
      sourceUrl: skill.catalogMeta?.sourceUrl ?? "",
    });
  }

  function setSkillDraft(skillId: string, nextContent: string, baseHash: string) {
    const key = `${environmentId}::${skillId}`;
    const previous = draftsRef.current[key];
    const nextEntry: SkillDraftEntry = {
      content: nextContent,
      baseHash: previous?.baseHash ?? baseHash,
      revision: (previous?.revision ?? 0) + 1,
    };
    const nextMap = { ...draftsRef.current, [key]: nextEntry };
    draftsRef.current = nextMap;
    setDraftsBySkillId(nextMap);
  }

  function rebaseSkillDraft(skillId: string, expectedRevision: number, nextBaseHash: string) {
    const key = `${environmentId}::${skillId}`;
    const existing = draftsRef.current[key];
    if (!existing) return;
    if (existing.revision === expectedRevision) {
      const nextMap = { ...draftsRef.current };
      delete nextMap[key];
      draftsRef.current = nextMap;
      setDraftsBySkillId(nextMap);
      return;
    }
    const nextMap = {
      ...draftsRef.current,
      [key]: { ...existing, baseHash: nextBaseHash },
    };
    draftsRef.current = nextMap;
    setDraftsBySkillId(nextMap);
  }

  function clearSkillDraft(skillId: string, expectedRevision?: number) {
    const key = `${environmentId}::${skillId}`;
    const existing = draftsRef.current[key];
    if (!existing) return;
    if (expectedRevision !== undefined && existing.revision !== expectedRevision) return;
    const nextMap = { ...draftsRef.current };
    delete nextMap[key];
    draftsRef.current = nextMap;
    setDraftsBySkillId(nextMap);
  }

  function markSkillConflict(skillKey: string, revision: number) {
    setConflictsBySkillKey((previous) => ({ ...previous, [skillKey]: revision }));
  }

  function clearSkillConflict(skillKey: string) {
    setConflictsBySkillKey((previous) => {
      if (previous[skillKey] === undefined) return previous;
      const next = { ...previous };
      delete next[skillKey];
      return next;
    });
  }

  function enqueueSettingsMutation(
    key: string,
    buildPatch: (current: SkillPolicySettingsSnapshot) => {
      readonly nextState: SkillPolicySettingsSnapshot;
      readonly patch: ServerSettingsPatch;
    },
  ): Promise<boolean> {
    const serverSettingsSnapshot = serverConfig?.settings;
    if (
      pendingSettingsRef.current.inFlight === 0 &&
      pendingSettingsRef.current.syncedFrom !== serverSettingsSnapshot
    ) {
      pendingSettingsRef.current.state = currentPolicySnapshot;
      pendingSettingsRef.current.syncedFrom = serverSettingsSnapshot;
    }
    pendingSettingsRef.current.inFlight += 1;

    const run = settingsQueueRef.current.then(async (): Promise<boolean> => {
      const { nextState, patch } = buildPatch(pendingSettingsRef.current.state);
      const prevState = pendingSettingsRef.current.state;
      pendingSettingsRef.current.state = nextState;

      setUpdatingToggleKey(key);
      const result = await updateSettings({
        environmentId,
        input: { patch },
      });
      pendingSettingsRef.current.inFlight = Math.max(0, pendingSettingsRef.current.inFlight - 1);
      if (pendingSettingsRef.current.inFlight === 0) {
        setUpdatingToggleKey(null);
      }
      if (result._tag === "Failure") {
        pendingSettingsRef.current.state = prevState;
        if (isAtomCommandInterrupted(result)) return false;
        toastManager.add({
          type: "error",
          title: gt("Failed to update skill settings"),
          description: parseAgentSkillError(squashAtomCommandFailure(result)).message,
        });
        return false;
      }
      refreshList();
      return true;
    });

    settingsQueueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function handleSetGlobalMode(
    skill: ManagedAgentSkillSummary,
    nextMode: AgentSkillActivationMode,
  ) {
    if (!canWrite) return;
    if (!supportsStandbyMode && nextMode === "standby") return;
    await enqueueSettingsMutation(`global:${skill.id}`, (current) => {
      const { nextDisabledGlobal, nextStandbyGlobal } = setGlobalSkillMode(
        current,
        skill,
        nextMode,
      );
      return {
        nextState: {
          ...current,
          disabledGlobal: nextDisabledGlobal,
          ...(supportsStandbyMode ? { standbyGlobal: nextStandbyGlobal } : {}),
        },
        patch: supportsStandbyMode
          ? {
              disabledGlobalSkillNames: [...nextDisabledGlobal],
              standbyGlobalSkillNames: [...nextStandbyGlobal],
            }
          : {
              disabledGlobalSkillNames: [...nextDisabledGlobal],
            },
      };
    });
  }

  async function handleSetProjectMode(
    skill: ManagedAgentSkillSummary,
    projectId: ProjectId,
    nextMode: AgentSkillActivationMode | "inherit",
  ) {
    if (
      !canWrite ||
      !hasLoadedProjectList ||
      !projects.some((project) => project.projectId === projectId)
    ) {
      return;
    }
    if (!supportsStandbyMode && nextMode === "standby") return;
    await enqueueSettingsMutation(`project:${projectId}:${skill.id}`, (current) => {
      const { nextDisabledByProject, nextStandbyByProject, nextAutoByProject } =
        setProjectSkillMode(current, projectId, skill, nextMode);
      return {
        nextState: {
          ...current,
          disabledByProject: nextDisabledByProject,
          ...(supportsStandbyMode
            ? {
                standbyByProject: nextStandbyByProject,
                autoByProject: nextAutoByProject,
              }
            : {}),
        },
        patch: supportsStandbyMode
          ? {
              disabledSkillsByProject: nextDisabledByProject,
              standbySkillsByProject: nextStandbyByProject,
              autoSkillsByProject: nextAutoByProject,
            }
          : {
              disabledSkillsByProject: nextDisabledByProject,
            },
      };
    });
  }

  async function handleBulkProjectGlobalMode(
    projectId: ProjectId,
    nextMode: AgentSkillActivationMode | "inherit",
  ) {
    if (
      !canWrite ||
      !hasLoadedProjectList ||
      !projects.some((project) => project.projectId === projectId)
    ) {
      return;
    }
    if (!supportsStandbyMode && nextMode === "standby") return;
    let skippedConflictingCount = 0;
    const succeeded = await enqueueSettingsMutation(`bulk-global:${projectId}`, (current) => {
      const planned = setProjectGlobalSkillsMode(current, projectId, allSkills, nextMode);
      skippedConflictingCount = planned.skippedConflictingCount;
      return {
        nextState: {
          ...current,
          disabledByProject: planned.nextDisabledByProject,
          ...(supportsStandbyMode
            ? {
                standbyByProject: planned.nextStandbyByProject,
                autoByProject: planned.nextAutoByProject,
              }
            : {}),
        },
        patch: supportsStandbyMode
          ? {
              disabledSkillsByProject: planned.nextDisabledByProject,
              standbySkillsByProject: planned.nextStandbyByProject,
              autoSkillsByProject: planned.nextAutoByProject,
            }
          : {
              disabledSkillsByProject: planned.nextDisabledByProject,
            },
      };
    });
    if (succeeded && skippedConflictingCount > 0) {
      toastManager.add({
        type: "info",
        title: gt(
          "{count, plural, one {Skipped {count} global skill with the same name as a project skill} other {Skipped {count} global skills with the same name as project skills}}",
          { count: skippedConflictingCount },
        ),
        description: gt("This avoids accidentally changing your project-only skill."),
      });
    }
  }

  async function handleToggleStar(skill: ManagedAgentSkillSummary) {
    if (!canWrite || !listReady) return;
    const key = `star:${skill.id}`;
    setUpdatingMetaKey(key);
    const nextStarred = skill.catalogMeta?.starred !== true;
    const result = await updateAgentSkillCatalogMeta({
      environmentId,
      input: {
        target: agentSkillTargetFromSummary(skill),
        meta: { starred: nextStarred },
        merge: true,
      },
    });
    setUpdatingMetaKey((prev) => (prev === key ? null : prev));
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt("Failed to update favorite"),
        description: parseAgentSkillError(squashAtomCommandFailure(result)).message,
      });
      return;
    }
    refreshList();
  }

  async function handleSaveCatalogCard() {
    if (!canWrite || !listReady || !selectedSkill || !cardEditorDraft) return;
    const key = `card:${selectedSkill.id}`;
    const resolvedCategory =
      cardEditorDraft.category === CUSTOM_CATEGORY_VALUE
        ? cardEditorDraft.customCategory.trim() || "other"
        : cardEditorDraft.category.trim() || "other";
    const tags = cardEditorDraft.tagsText
      .split(/[,，\n]+/)
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);

    const nextMeta: AgentSkillCatalogMeta = {
      ...(cardEditorDraft.title.trim() ? { title: cardEditorDraft.title.trim() } : {}),
      ...(cardEditorDraft.summary.trim() ? { summary: cardEditorDraft.summary.trim() } : {}),
      ...(cardEditorDraft.whenToUse.trim() ? { whenToUse: cardEditorDraft.whenToUse.trim() } : {}),
      category: resolvedCategory,
      ...(tags.length > 0 ? { tags } : {}),
      ...(selectedSkill.catalogMeta?.starred ? { starred: true } : {}),
      ...(cardEditorDraft.sourceUrl.trim() ? { sourceUrl: cardEditorDraft.sourceUrl.trim() } : {}),
      autoGenerated: false,
    };

    setUpdatingMetaKey(key);
    const result = await updateAgentSkillCatalogMeta({
      environmentId,
      input: {
        target: agentSkillTargetFromSummary(selectedSkill),
        meta: nextMeta,
        expectedUpdatedAt: cardEditorDraft.baseUpdatedAt,
      },
    });
    setUpdatingMetaKey((prev) => (prev === key ? null : prev));
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt("Failed to save skill card"),
        description: parseAgentSkillError(squashAtomCommandFailure(result)).message,
      });
      return;
    }
    setCardEditorDraft(null);
    toastManager.add({
      type: "success",
      title: gt("Skill card saved"),
      description: resolveSkillHumanTitle({
        ...selectedSkill,
        catalogMeta: result.value.catalogMeta ?? undefined,
      }),
    });
    refreshList();
  }

  async function handleAutoDescribeBatch() {
    if (!canWrite || autoDescribing || mergedPrimarySkills.length === 0) return;
    const targets = unorganizedSkills.map(agentSkillTargetFromSummary);
    if (targets.length === 0) {
      toastManager.add({
        type: "info",
        title: gt("All skills are already organized"),
        description: gt("Open any skill card to refresh or customize its summary."),
      });
      return;
    }
    setAutoDescribing(true);
    const result = await autoDescribeAgentSkills({
      environmentId,
      input: {
        targets,
        locale,
        overwriteExisting: false,
      },
    });
    setAutoDescribing(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt("Failed to organize skills"),
        description: parseAgentSkillError(squashAtomCommandFailure(result)).message,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("Organized {count} skills", { count: result.value.updated.length }),
      description: gt("Plain titles, summaries, and categories are ready."),
    });
    refreshList();
  }

  async function handleAutoDescribeSingle(skill: ManagedAgentSkillSummary) {
    if (!canWrite || autoDescribing) return;
    setAutoDescribing(true);
    const result = await autoDescribeAgentSkills({
      environmentId,
      input: {
        targets: [agentSkillTargetFromSummary(skill)],
        locale,
        overwriteExisting: true,
      },
    });
    setAutoDescribing(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt("Failed to auto-fill skill card"),
        description: parseAgentSkillError(squashAtomCommandFailure(result)).message,
      });
      return;
    }
    const generated = result.value.updated[0]?.catalogMeta;
    if (generated && cardEditorDraft?.skillId === skill.id) {
      const cat = generated.category ?? "other";
      const isBuiltin = (AGENT_SKILL_BUILTIN_CATEGORIES as ReadonlyArray<string>).includes(cat);
      setCardEditorDraft({
        skillId: skill.id,
        baseUpdatedAt: generated.updatedAt ?? null,
        title: generated.title ?? "",
        summary: generated.summary ?? "",
        whenToUse: generated.whenToUse ?? "",
        category: isBuiltin ? cat : CUSTOM_CATEGORY_VALUE,
        customCategory: isBuiltin ? "" : cat,
        tagsText: (generated.tags ?? []).join(", "),
        sourceUrl: generated.sourceUrl ?? cardEditorDraft.sourceUrl,
      });
    }
    toastManager.add({
      type: "success",
      title: gt("Skill card updated"),
      description: generated?.title ?? skill.displayName,
    });
    refreshList();
  }

  async function handleImportSkill(input: ImportAgentSkillInput): Promise<boolean> {
    if (!canWrite || importing) return false;
    setImporting(true);
    const result = await importAgentSkill({
      environmentId,
      input,
    });
    setImporting(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return false;
      toastManager.add({
        type: "error",
        title: gt("Failed to import skill"),
        description: parseAgentSkillError(squashAtomCommandFailure(result)).message,
      });
      return false;
    }
    const first = result.value.imported[0];
    toastManager.add({
      type: result.value.partialFallback ? "info" : "success",
      title: result.value.partialFallback
        ? gt("Skill imported (SKILL.md only)")
        : gt("Skill imported"),
      description: result.value.partialFallback
        ? gt(
            "{title} was imported from raw SKILL.md because the full GitHub archive could not be downloaded.",
            {
              title: result.value.catalogMeta?.title ?? first?.displayName ?? result.value.slug,
            },
          )
        : gt("{title} ({files} files synced to {engines} targets)", {
            title: result.value.catalogMeta?.title ?? first?.displayName ?? result.value.slug,
            files: result.value.importedFileCount,
            engines: result.value.imported.length,
          }),
    });
    refreshList(first?.id ?? null);
    return true;
  }

  async function handleSyncGlobalSkill(merged: MergedManagedSkillItem) {
    if (
      !canWrite ||
      merged.primary.scope !== "global" ||
      merged.missingGlobalLocations.length === 0
    ) {
      return;
    }
    const sourceLocation = merged.syncedGlobalLocations[0];
    if (!sourceLocation) return;
    setSyncingSkillId(merged.primary.id);
    const result = await syncGlobalAgentSkill({
      environmentId,
      input: {
        skillSlug: merged.primary.slug,
        sourceLocation,
        targetLocations: merged.missingGlobalLocations,
        overwriteExisting: false,
      },
    });
    setSyncingSkillId((prev) => (prev === merged.primary.id ? null : prev));
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt("Failed to sync skill across models"),
        description: parseAgentSkillError(squashAtomCommandFailure(result)).message,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("Synced across models"),
      description: gt("{title} is now available in {count} more engines.", {
        title: resolveSkillHumanTitle(merged.primary),
        count: result.value.synced.length,
      }),
    });
    refreshList();
  }

  async function handleSaveSkill() {
    if (
      !selectedSkill ||
      !selectedSkill.writable ||
      !canWrite ||
      draftTooLarge ||
      !isSelectedSkillLoaded
    ) {
      return;
    }
    const saveSkillId = selectedSkill.id;
    const saveKey = `${environmentId}::${saveSkillId}`;
    const saveContent = draftContent;
    const currentDraft = draftsRef.current[saveKey];
    const saveRevision = currentDraft?.revision ?? 0;
    const expectedHash = currentDraft?.baseHash ?? loadedSkill.summary.contentHash;
    if (expectedHash === null) return;

    const syncedGlobalLocations =
      selectedSkill.scope === "global" &&
      selectedMerged &&
      selectedMerged.syncedGlobalLocations.length > 1
        ? selectedMerged.syncedGlobalLocations
        : undefined;
    const syncGlobalExpectedHashes =
      syncedGlobalLocations && selectedMerged
        ? buildSyncGlobalExpectedHashes(selectedMerged, expectedHash)
        : undefined;

    const requestSeq = saveRequestSeqRef.current + 1;
    saveRequestSeqRef.current = requestSeq;
    latestSaveSeqByKeyRef.current[saveKey] = requestSeq;

    setSavingBySkillKey((previous) => ({
      ...previous,
      [saveKey]: (previous[saveKey] ?? 0) + 1,
    }));
    clearSkillConflict(saveKey);
    const result = await writeAgentSkill({
      environmentId,
      input: {
        target: agentSkillTargetFromSummary(selectedSkill),
        content: saveContent,
        expectedHash,
        createIfMissing: false,
        ...(syncedGlobalLocations ? { syncGlobalLocations: syncedGlobalLocations } : {}),
        ...(syncGlobalExpectedHashes ? { syncGlobalExpectedHashes } : {}),
      },
    });
    setSavingBySkillKey((previous) => {
      const nextCount = Math.max(0, (previous[saveKey] ?? 1) - 1);
      if (nextCount === 0) {
        const next = { ...previous };
        delete next[saveKey];
        return next;
      }
      return { ...previous, [saveKey]: nextCount };
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      if (latestSaveSeqByKeyRef.current[saveKey] !== requestSeq) return;
      const parsed = parseAgentSkillError(squashAtomCommandFailure(result));
      if (parsed.code === "conflict") {
        markSkillConflict(saveKey, saveRevision);
      }
      toastManager.add({
        type: "error",
        title: gt("Failed to save skill"),
        description: parsed.message,
      });
      return;
    }
    if (latestSaveSeqByKeyRef.current[saveKey] !== requestSeq) return;
    minValidReadSeqByKeyRef.current[saveKey] = readRequestSeqRef.current;
    clearSkillConflict(saveKey);
    if (result.value.summary.contentHash !== null) {
      rebaseSkillDraft(saveSkillId, saveRevision, result.value.summary.contentHash);
    } else {
      clearSkillDraft(saveSkillId, saveRevision);
    }
    setReadErrorsByKey((previous) => {
      if (previous[saveKey] === undefined) return previous;
      const next = { ...previous };
      delete next[saveKey];
      return next;
    });
    setSettledBySaveNonceByKey((previous) => ({ ...previous, [saveKey]: readReloadNonce }));
    setLoadedSkillsByKey((previous) => ({
      ...previous,
      [saveKey]: {
        target: result.value.target,
        summary: result.value.summary,
        content: saveContent,
      },
    }));
    toastManager.add({
      type: "success",
      title: gt("Skill saved"),
      description: resolveSkillHumanTitle(result.value.summary),
    });
    refreshList();
  }

  async function handleDeleteSkill() {
    if (!selectedSkill || !selectedSkill.writable || !canWrite || !isSelectedSkillLoaded) return;
    const deletedSkillId = selectedSkill.id;
    const deleteKey = `${environmentId}::${deletedSkillId}`;
    const expectedHash = draftsRef.current[deleteKey]?.baseHash ?? loadedSkill.summary.contentHash;
    if (expectedHash === null) return;
    const deletedDisplayName = resolveSkillHumanTitle(selectedSkill);

    const syncedGlobalLocations =
      selectedSkill.scope === "global" &&
      selectedMerged &&
      selectedMerged.syncedGlobalLocations.length > 1
        ? selectedMerged.syncedGlobalLocations
        : undefined;
    const syncGlobalExpectedHashes =
      syncedGlobalLocations && selectedMerged
        ? buildSyncGlobalExpectedHashes(selectedMerged, expectedHash)
        : undefined;

    setDeleting(true);
    const result = await deleteAgentSkill({
      environmentId,
      input: {
        target: agentSkillTargetFromSummary(selectedSkill),
        expectedHash,
        ...(syncedGlobalLocations ? { syncGlobalLocations: syncedGlobalLocations } : {}),
        ...(syncGlobalExpectedHashes ? { syncGlobalExpectedHashes } : {}),
      },
    });
    setDeleting(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const parsed = parseAgentSkillError(squashAtomCommandFailure(result));
      if (parsed.code === "conflict") {
        markSkillConflict(deleteKey, draftsRef.current[deleteKey]?.revision ?? 0);
        setDeleteDialogOpen(false);
      }
      toastManager.add({
        type: "error",
        title: gt("Failed to delete skill"),
        description: parsed.message,
      });
      return;
    }
    clearSkillDraft(deletedSkillId);
    clearSkillConflict(deleteKey);
    setReadErrorsByKey((previous) => {
      if (previous[deleteKey] === undefined) return previous;
      const next = { ...previous };
      delete next[deleteKey];
      return next;
    });
    setDeleteDialogOpen(false);
    toastManager.add({
      type: "success",
      title: gt("Skill deleted"),
      description: deletedDisplayName,
    });
    setSelectedSkillId((current) => (current === deletedSkillId ? null : current));
    refreshList();
  }

  function handleOpenCreateDialog() {
    if (effectiveProjectIdFilter !== null) {
      setCreateScope("project");
      setCreateProjectId(effectiveProjectIdFilter);
    } else {
      setCreateScope("global");
    }
    setCreateCategory("__auto__");
    setCreateSyncAllGlobal(true);
    setCreateAdvancedOpen(false);
    setCreateDialogOpen(true);
  }

  const createSlugValidation = isSkillSlugValidForCreate(createName);
  const createPathPreview = agentSkillLocationPathPreview(
    createScope,
    createScope === "global" ? createGlobalLocation : createProjectLocation,
    createSlugValidation.slug,
  );

  async function handleCreateSkill() {
    if (!canWrite || !createSlugValidation.valid) return;
    if (createScope === "project" && !createProjectId) return;

    const target =
      createScope === "global"
        ? ({
            scope: "global",
            location: createGlobalLocation,
            skillSlug: createSlugValidation.slug,
          } as const)
        : ({
            scope: "project",
            projectId: createProjectId as ProjectId,
            location: createProjectLocation,
            skillSlug: createSlugValidation.slug,
          } as const);

    const template = buildSkillMarkdownTemplate({
      slug: createSlugValidation.slug,
      name: createName,
      description: createDescription,
    });

    const catalogMeta: AgentSkillCatalogMeta | undefined =
      createCategory !== "__auto__" || createDescription.trim().length > 0
        ? {
            title: createName.trim(),
            ...(createDescription.trim() ? { summary: createDescription.trim() } : {}),
            ...(createCategory !== "__auto__" ? { category: createCategory } : {}),
            autoGenerated: false,
          }
        : undefined;

    setCreating(true);
    const result = await writeAgentSkill({
      environmentId,
      input: {
        target,
        content: template,
        expectedHash: null,
        createIfMissing: true,
        ...(createScope === "global" && createSyncAllGlobal
          ? { syncGlobalLocations: ALL_GLOBAL_SKILL_LOCATIONS }
          : {}),
        ...(catalogMeta ? { catalogMeta } : {}),
      },
    });
    setCreating(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const parsed = parseAgentSkillError(squashAtomCommandFailure(result));
      toastManager.add({
        type: "error",
        title: gt("Failed to create skill"),
        description: parsed.message,
      });
      return;
    }

    setCreateDialogOpen(false);
    setCreateName("");
    setCreateDescription("");
    setCreateCategory("__auto__");
    setCreateAdvancedOpen(false);
    setInspectorMode("edit");
    toastManager.add({
      type: "success",
      title: gt("Skill created"),
      description: result.value.summary.displayName,
    });
    refreshList(result.value.summary.id);
  }

  function groupHeading(scope: AgentSkillScope, count: number): string {
    if (scope === "project") {
      return effectiveProjectIdFilter !== null
        ? gt("Project skills ({count})", { count })
        : gt("Project-only skills ({count})", { count });
    }
    if (scope === "global") {
      return gt("My global skills ({count})", { count });
    }
    return gt("Built-in ({count})", { count });
  }

  const wrapContent = (node: React.ReactNode) =>
    embeddedInHub ? (
      <>{node}</>
    ) : (
      <SettingsPageContainer width="readable">{node}</SettingsPageContainer>
    );

  if (!supportsSkillsPanel) {
    return wrapContent(
      <div
        data-testid="skills-unsupported-server"
        className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground"
      >
        <T>
          This environment is running an older server that does not support Skills management yet.
          Update the server to manage global, project, and built-in skills here.
        </T>
      </div>,
    );
  }

  return wrapContent(
    <>
      <div data-testid="agent-skills-settings-panel" className="space-y-4">
        {/* Header, compact status line & controls */}
        <section className="space-y-3 rounded-xl border border-border bg-card p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <BookOpenIcon aria-hidden className="size-4 text-muted-foreground" />
                <h2 className="text-base font-semibold text-foreground">
                  {embeddedInHub ? <T>Skills Hub</T> : <T>Skills</T>}
                </h2>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Import, categorize, and manage skills across all models and projects. Click any
                  skill to inspect or edit its card and instructions.
                </T>
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="xs"
                variant="outline"
                data-testid="skills-refresh-button"
                disabled={listLoading}
                onClick={() => refreshList(selectedSkill?.id ?? null)}
              >
                <RefreshCwIcon aria-hidden className="size-3.5" />
                <T>Refresh</T>
              </Button>
              <Button
                size="xs"
                variant="outline"
                data-testid="skills-auto-describe-button"
                disabled={
                  !canWrite || listLoading || autoDescribing || mergedPrimarySkills.length === 0
                }
                onClick={() => void handleAutoDescribeBatch()}
              >
                <TagIcon aria-hidden className="size-3.5" />
                {autoDescribing ? (
                  <T>Organizing…</T>
                ) : unorganizedSkills.length > 0 ? (
                  <span>{gt("Auto-organize ({count})", { count: unorganizedSkills.length })}</span>
                ) : (
                  <T>Auto-organize</T>
                )}
              </Button>
              <Button
                size="xs"
                variant="outline"
                data-testid="skills-import-button"
                disabled={!canWrite || !listReady}
                onClick={() => setImportDialogOpen(true)}
              >
                <FolderUpIcon aria-hidden className="size-3.5" />
                <T>Import skill</T>
              </Button>
              <Button
                size="xs"
                variant="default"
                data-testid="skills-new-button"
                disabled={!canWrite || !listReady}
                onClick={handleOpenCreateDialog}
              >
                <FilePlus2Icon aria-hidden className="size-3.5" />
                <T>New skill</T>
              </Button>
            </div>
          </div>

          {/* Single-line compact 3-state status bar */}
          <div
            data-testid="skills-stats-bar"
            data-high-budget={stats.isTokenBudgetHigh ? "true" : "false"}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2 text-xs"
          >
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-muted-foreground tabular-nums">
              <span
                data-testid="skills-stat-enabled"
                className="inline-flex items-center gap-1.5 font-medium text-foreground"
              >
                <span aria-hidden className="size-1.5 rounded-full bg-success" />
                {gt("Auto {auto} / {total}", {
                  auto: stats.autoCount,
                  total: stats.total,
                })}
              </span>
              {supportsStandbyMode ? (
                <>
                  <span aria-hidden>·</span>
                  <span
                    data-testid="skills-stat-standby"
                    className="inline-flex items-center gap-1.5"
                  >
                    <span aria-hidden className="size-1.5 rounded-full bg-info" />
                    {stats.standbySavedTokens > 0
                      ? gt("Standby {count} (saves ~{tokens} tok)", {
                          count: stats.standbyCount,
                          tokens: stats.standbySavedTokens.toLocaleString(),
                        })
                      : gt("Standby {count}", { count: stats.standbyCount })}
                  </span>
                </>
              ) : null}
              <span aria-hidden>·</span>
              <span data-testid="skills-stat-tokens">
                {gt("Catalog ~{tokens} tok", {
                  tokens: stats.enabledCatalogTokens.toLocaleString(),
                })}
              </span>
            </div>
            {stats.isTokenBudgetHigh ? (
              <Badge variant="warning" size="sm" data-testid="skills-token-warning-badge">
                <AlertTriangleIcon aria-hidden />
                <T>Many active skills</T>
              </Badge>
            ) : null}
          </div>

          {/* Search, view mode switcher & scope selector */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-52 flex-1">
              <InputGroup>
                <InputGroupAddon align="inline-start">
                  <SearchIcon aria-hidden className="size-3.5 text-muted-foreground" />
                </InputGroupAddon>
                <InputGroupInput
                  data-testid="skills-search-input"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={gt("Search skills by title, category, or description…")}
                  aria-label={gt("Search skills")}
                />
              </InputGroup>
            </div>

            {projects.length > 0 ? (
              <div
                role="tablist"
                aria-label={gt("Skills view mode")}
                className="inline-flex items-center gap-0.5 rounded-lg border border-border/80 bg-background p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === "list"}
                  data-testid="skills-view-tab-list"
                  onClick={() => setViewMode("list")}
                  className={cn(
                    "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2.5 text-xs font-medium transition-colors",
                    viewMode === "list"
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <ListIcon aria-hidden className="size-3.5" />
                  <T>List</T>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === "matrix"}
                  data-testid="skills-view-tab-matrix"
                  onClick={() => setViewMode("matrix")}
                  className={cn(
                    "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2.5 text-xs font-medium transition-colors",
                    viewMode === "matrix"
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <LayoutGridIcon aria-hidden className="size-3.5" />
                  <T>Project matrix</T>
                </button>
              </div>
            ) : null}

            {projects.length > 0 && viewMode === "list" ? (
              <div className="w-52">
                <Select
                  value={effectiveProjectIdFilter ?? "__all__"}
                  onValueChange={(value) => {
                    if (value === "__all__" || !value) {
                      setProjectIdFilter(null);
                    } else {
                      setProjectIdFilter(value as ProjectId);
                    }
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    data-testid="skills-project-filter"
                    aria-label={gt("Choose scope view")}
                  >
                    <SelectValue>
                      {activeProject ? activeProject.projectTitle : gt("All (Global)")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="__all__">{gt("All (Global)")}</SelectItem>
                    {projects.map((project) => (
                      <SelectItem key={project.projectId} value={project.projectId}>
                        {project.projectTitle}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
          </div>

          {/* Category filter pills */}
          {categoryFacets.total > 0 ? (
            <div data-testid="skills-category-bar" className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="skills-category-pill-all"
                onClick={() => setCategoryFilter("all")}
                className={cn(
                  "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-2xs font-medium transition-colors",
                  categoryFilter === "all"
                    ? "border-primary/40 bg-primary/10 text-foreground"
                    : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
                )}
              >
                <T>All</T>
                <span className="text-3xs opacity-70 tabular-nums">{categoryFacets.total}</span>
              </button>

              {categoryFacets.starredCount > 0 || categoryFilter === "starred" ? (
                <button
                  type="button"
                  data-testid="skills-category-pill-starred"
                  onClick={() =>
                    setCategoryFilter((prev) => (prev === "starred" ? "all" : "starred"))
                  }
                  className={cn(
                    "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-2xs font-medium transition-colors",
                    categoryFilter === "starred"
                      ? "border-warning/50 bg-warning/12 text-foreground"
                      : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
                  )}
                >
                  <StarIcon aria-hidden className="size-3 fill-current text-warning" />
                  <T>Starred</T>
                  <span className="text-3xs opacity-70 tabular-nums">
                    {categoryFacets.starredCount}
                  </span>
                </button>
              ) : null}

              {categoryFacets.categories.map((facet) => {
                const active = categoryFilter === facet.key;
                return (
                  <button
                    key={facet.key}
                    type="button"
                    data-testid={`skills-category-pill-${facet.key}`}
                    onClick={() =>
                      setCategoryFilter((prev) => (prev === facet.key ? "all" : facet.key))
                    }
                    className={cn(
                      "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-2xs font-medium transition-colors",
                      active
                        ? "border-primary/40 bg-primary/10 text-foreground"
                        : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span>{formatCategoryDisplay(facet.key)}</span>
                    <span className="text-3xs opacity-70 tabular-nums">{facet.count}</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {/* Project-view bulk global skill actions */}
          {viewMode === "list" && effectiveProjectIdFilter !== null && globalSkills.length > 0 ? (
            <div
              data-testid="skills-project-bulk-bar"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/25 px-3 py-2 text-xs"
            >
              <span className="text-muted-foreground">
                {activeProject ? (
                  <T>
                    Controls below set each skill’s mode in <Var>{activeProject.projectTitle}</Var>.
                  </T>
                ) : (
                  <T>Controls below set each skill’s mode in this project.</T>
                )}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {supportsStandbyMode ? (
                  <Button
                    size="xs"
                    variant="outline"
                    data-testid="skills-project-standby-all-global"
                    disabled={
                      !canWrite ||
                      updatingToggleKey !== null ||
                      listLoading ||
                      activeGlobalSkillsInProjectCount === 0
                    }
                    onClick={() =>
                      void handleBulkProjectGlobalMode(effectiveProjectIdFilter, "standby")
                    }
                  >
                    <T>All global to Standby (0 tok)</T>
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="skills-project-disable-all-global"
                  disabled={
                    !canWrite ||
                    updatingToggleKey !== null ||
                    listLoading ||
                    nonDisabledGlobalSkillsInProjectCount === 0
                  }
                  onClick={() =>
                    void handleBulkProjectGlobalMode(effectiveProjectIdFilter, "disabled")
                  }
                >
                  <T>Disable all global skills here</T>
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="skills-project-restore-all-global"
                  disabled={
                    !canWrite ||
                    updatingToggleKey !== null ||
                    listLoading ||
                    overriddenGlobalSkillsInProjectCount === 0
                  }
                  onClick={() =>
                    void handleBulkProjectGlobalMode(effectiveProjectIdFilter, "inherit")
                  }
                >
                  <RotateCcwIcon aria-hidden className="size-3" />
                  <T>Follow global defaults</T>
                </Button>
              </div>
            </div>
          ) : null}

          {!canWrite ? (
            <div
              data-testid="skills-readonly-permission-banner"
              className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
            >
              <LockIcon aria-hidden className="size-3.5 shrink-0" />
              <span>
                <T>
                  Read-only access: you need permission to change settings before toggling, editing,
                  creating, or deleting skills.
                </T>
              </span>
            </div>
          ) : null}
        </section>

        {listError ? (
          <div className="rounded-xl border border-destructive/35 bg-destructive/10 p-3 text-xs text-destructive">
            {listError}
          </div>
        ) : null}

        {/* Matrix view OR Single-column auto-grouped compact list */}
        {viewMode === "matrix" && projects.length > 0 ? (
          <SkillsProjectMatrix
            skills={filterManagedSkills(mergedPrimarySkills, {
              categoryFilter,
              query,
            })}
            allSkillsForStats={mergedPrimarySkills}
            projects={projects}
            canWrite={canWrite}
            supportsStandbyMode={supportsStandbyMode}
            busyKey={updatingToggleKey}
            onSelectSkill={(skill) => {
              if (selectedSkill?.id === skill.id) return;
              setSettledBySaveNonceByKey({});
              setSelectedSkillId(skill.id);
            }}
            onSetGlobalMode={(skill, mode) => void handleSetGlobalMode(skill, mode)}
            onSetProjectMode={(skill, projectId, mode) =>
              void handleSetProjectMode(skill, projectId, mode)
            }
            onBulkProjectGlobalMode={(projectId, mode) =>
              void handleBulkProjectGlobalMode(projectId, mode)
            }
            formatCategoryDisplay={formatCategoryDisplay}
          />
        ) : (
          <div data-testid="skills-list" className="space-y-3">
            {visibleGroups.length === 0 ? (
              <div className="rounded-xl border border-border bg-card p-8 text-center text-xs text-muted-foreground">
                {listLoading ? <T>Loading skills…</T> : <T>No skills match your search.</T>}
              </div>
            ) : (
              visibleGroups.map((group) => {
                const isOpen = hasActiveFilter || !collapsedGroups[group.scope];
                return (
                  <section
                    key={group.scope}
                    data-testid={`skills-group-${group.scope}`}
                    className="overflow-hidden rounded-xl border border-border bg-card"
                  >
                    <Collapsible
                      open={isOpen}
                      onOpenChange={(nextOpen) => {
                        if (hasActiveFilter) return;
                        setCollapsedGroups((previous) => ({
                          ...previous,
                          [group.scope]: !nextOpen,
                        }));
                      }}
                    >
                      <CollapsibleTrigger
                        data-testid={`skills-group-trigger-${group.scope}`}
                        className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/30 data-panel-open:[&_svg]:rotate-90"
                      >
                        <span className="flex items-center gap-1.5">
                          <ChevronRightIcon
                            aria-hidden
                            className="size-3.5 shrink-0 transition-transform"
                          />
                          <span>{groupHeading(group.scope, group.skills.length)}</span>
                        </span>
                      </CollapsibleTrigger>

                      <CollapsiblePanel>
                        <div className="divide-y divide-border/60 border-t border-border/60">
                          {group.skills.map((skill) => {
                            const merged = mergedByPrimaryId.get(skill.id);
                            const isSelected =
                              selectedSkill?.id === skill.id ||
                              (selectedMerged !== null && merged?.key === selectedMerged.key);
                            const effectiveMode = resolveEffectiveSkillMode(
                              skill,
                              effectiveProjectIdFilter,
                            );
                            const globalMode = resolveSkillGlobalMode(skill);
                            const isActive = isSkillActiveInView(skill, effectiveProjectIdFilter);
                            const isProjectView = effectiveProjectIdFilter !== null;
                            const isGloballyOffInProjectView =
                              isProjectView && globalMode === "disabled";
                            const toggleKey = isProjectView
                              ? `project:${effectiveProjectIdFilter}:${skill.id}`
                              : `global:${skill.id}`;
                            const humanTitle = resolveSkillHumanTitle(skill);
                            const humanSummary = resolveSkillHumanSummary(skill);
                            const explicitCategory = skill.catalogMeta?.category?.trim() || null;
                            const isStarred = skill.catalogMeta?.starred === true;
                            const showSlugSub =
                              humanTitle.toLowerCase() !== skill.slug.toLowerCase() &&
                              humanTitle.toLowerCase() !== skill.displayName.toLowerCase();
                            const companionCount =
                              merged?.companionFileCount ?? skill.companionFileCount ?? 0;
                            const isMultiEngineSynced =
                              merged !== undefined && merged.syncedGlobalLocations.length > 1;
                            const projectOverrideCount = new Set([
                              ...skill.disabledProjectIds,
                              ...(skill.standbyProjectIds ?? []),
                              ...(skill.autoProjectIds ?? []),
                            ]).size;

                            return (
                              <div
                                key={skill.id}
                                data-testid={`skill-row-${skill.slug}`}
                                data-skill-scope={skill.scope}
                                data-skill-mode={effectiveMode}
                                data-skill-active={isActive ? "true" : "false"}
                                className={cn(
                                  "flex items-center justify-between gap-2.5 px-4 py-2.5 transition-colors",
                                  isSelected ? "bg-primary/8" : "hover:bg-muted/30",
                                )}
                              >
                                <button
                                  type="button"
                                  data-testid={`skill-star-button-${skill.slug}`}
                                  disabled={
                                    !canWrite ||
                                    !listReady ||
                                    updatingMetaKey === `star:${skill.id}`
                                  }
                                  aria-label={
                                    isStarred
                                      ? gt("Remove {skill} from starred", { skill: humanTitle })
                                      : gt("Star {skill}", { skill: humanTitle })
                                  }
                                  onClick={() => void handleToggleStar(skill)}
                                  className={cn(
                                    "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-muted/60 disabled:cursor-not-allowed disabled:opacity-40",
                                    isStarred
                                      ? "text-warning"
                                      : "text-muted-foreground/45 hover:text-muted-foreground",
                                  )}
                                >
                                  <StarIcon
                                    aria-hidden
                                    className={cn("size-3.5", isStarred && "fill-current")}
                                  />
                                </button>

                                <button
                                  type="button"
                                  data-testid={`skill-row-button-${skill.slug}`}
                                  className={cn(
                                    "min-w-0 flex-1 cursor-pointer text-left outline-none",
                                    effectiveMode === "disabled" && "opacity-60",
                                  )}
                                  onClick={() => {
                                    if (selectedSkill?.id === skill.id) return;
                                    setSettledBySaveNonceByKey({});
                                    setSelectedSkillId(skill.id);
                                  }}
                                >
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="truncate text-sm font-medium text-foreground">
                                      {humanTitle}
                                    </span>
                                    {showSlugSub ? (
                                      <span className="truncate font-mono text-3xs text-muted-foreground">
                                        {skill.slug}
                                      </span>
                                    ) : null}
                                    {explicitCategory ? (
                                      <Badge variant="secondary" size="sm">
                                        {formatCategoryDisplay(explicitCategory)}
                                      </Badge>
                                    ) : null}
                                    {!isProjectView &&
                                    skill.scope === "project" &&
                                    skill.projectTitle ? (
                                      <Badge variant="outline" size="sm">
                                        <FolderIcon aria-hidden />
                                        {skill.projectTitle}
                                      </Badge>
                                    ) : null}
                                    {companionCount > 0 ? (
                                      <Badge variant="outline" size="sm">
                                        {gt("+{count} files", { count: companionCount })}
                                      </Badge>
                                    ) : null}
                                    {isMultiEngineSynced ? (
                                      <Badge variant="outline" size="sm">
                                        <LayersIcon aria-hidden />
                                        {`${merged.syncedGlobalLocations.length}/${ALL_GLOBAL_SKILL_LOCATIONS.length}`}
                                      </Badge>
                                    ) : null}
                                    {!isProjectView && projectOverrideCount > 0 ? (
                                      <span
                                        data-testid={`skill-row-project-off-hint-${skill.slug}`}
                                        className="shrink-0 text-2xs text-muted-foreground"
                                      >
                                        {gt(
                                          "{count, plural, one {Custom in {count} project} other {Custom in {count} projects}}",
                                          { count: projectOverrideCount },
                                        )}
                                      </span>
                                    ) : null}
                                  </div>
                                  {humanSummary ? (
                                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                                      {humanSummary}
                                    </p>
                                  ) : null}
                                  {skill.catalogMeta?.whenToUse ? (
                                    <p className="mt-0.5 truncate text-3xs text-muted-foreground/80">
                                      {gt("When to use: {when}", {
                                        when: skill.catalogMeta.whenToUse,
                                      })}
                                    </p>
                                  ) : null}
                                </button>

                                <div className="flex shrink-0 items-center gap-2">
                                  {isGloballyOffInProjectView ? (
                                    <span
                                      data-testid={`skill-globally-off-label-${skill.slug}`}
                                      className="text-2xs text-muted-foreground"
                                    >
                                      <T>Globally off</T>
                                    </span>
                                  ) : null}
                                  <div
                                    role="radiogroup"
                                    data-testid={
                                      isProjectView
                                        ? `skill-row-mode-${skill.slug}`
                                        : `skill-global-mode-${skill.slug}`
                                    }
                                    aria-label={
                                      isProjectView
                                        ? gt("{skill} mode in {project}", {
                                            skill: humanTitle,
                                            project:
                                              activeProject?.projectTitle ?? gt("this project"),
                                          })
                                        : gt("Global mode for {skill}", { skill: humanTitle })
                                    }
                                    className="inline-flex items-center gap-0.5 rounded-lg border border-border/80 bg-background/80 p-0.5"
                                  >
                                    {modeOptions.map((option) => {
                                      const selected = effectiveMode === option;
                                      const isDisabledControl =
                                        !canWrite ||
                                        isGloballyOffInProjectView ||
                                        updatingToggleKey === toggleKey;
                                      return (
                                        <button
                                          key={option}
                                          type="button"
                                          role="radio"
                                          aria-checked={selected}
                                          disabled={isDisabledControl}
                                          data-testid={
                                            isProjectView
                                              ? `skill-row-mode-${skill.slug}-${option}`
                                              : `skill-global-mode-${skill.slug}-${option}`
                                          }
                                          onClick={() => {
                                            if (selected) return;
                                            if (
                                              isProjectView &&
                                              effectiveProjectIdFilter !== null
                                            ) {
                                              void handleSetProjectMode(
                                                skill,
                                                effectiveProjectIdFilter,
                                                option,
                                              );
                                            } else {
                                              void handleSetGlobalMode(skill, option);
                                            }
                                          }}
                                          className={cn(
                                            "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                                            selected
                                              ? option === "auto"
                                                ? "bg-success/15 font-medium text-foreground"
                                                : option === "standby"
                                                  ? "bg-info/15 font-medium text-foreground"
                                                  : "bg-muted font-medium text-foreground"
                                              : "text-muted-foreground hover:text-foreground",
                                          )}
                                        >
                                          <span
                                            aria-hidden
                                            className={cn(
                                              "size-1.5 rounded-full",
                                              option === "auto"
                                                ? "bg-success"
                                                : option === "standby"
                                                  ? "bg-info"
                                                  : "bg-muted-foreground/50",
                                            )}
                                          />
                                          <span>
                                            {option === "auto" ? (
                                              <T>Auto</T>
                                            ) : option === "standby" ? (
                                              <T>Standby</T>
                                            ) : (
                                              <T>Off</T>
                                            )}
                                          </span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </CollapsiblePanel>
                    </Collapsible>
                  </section>
                );
              })
            )}
          </div>
        )}
      </div>

      {/* Right slide-over detail drawer */}
      <Sheet
        open={selectedSkill !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedSkillId(null);
            setCardEditorDraft(null);
          }
        }}
      >
        <SheetPopup
          side="right"
          keepMounted={false}
          data-testid="skill-detail-drawer"
          className="w-[min(92vw,42rem)] max-w-2xl"
        >
          {selectedSkill ? (
            <>
              <SheetHeader>
                <div className="flex flex-wrap items-center gap-2 pe-8">
                  <SheetTitle>{resolveSkillHumanTitle(selectedSkill)}</SheetTitle>
                  {selectedSkill.catalogMeta?.title &&
                  selectedSkill.catalogMeta.title.toLowerCase() !==
                    selectedSkill.slug.toLowerCase() ? (
                    <span className="font-mono text-2xs text-muted-foreground">
                      {selectedSkill.slug}
                    </span>
                  ) : null}
                  {!selectedSkill.writable ? (
                    <Badge variant="outline" size="sm" data-testid="skill-readonly-badge">
                      <LockIcon aria-hidden />
                      <T>Read-only built-in</T>
                    </Badge>
                  ) : null}
                </div>
                <div className="flex items-center justify-between gap-3 pt-1 text-xs">
                  <span className="text-muted-foreground">
                    <T>Global mode</T>
                  </span>
                  <div
                    role="radiogroup"
                    data-testid="skill-drawer-global-mode"
                    aria-label={gt("Global mode for {skill}", {
                      skill: resolveSkillHumanTitle(selectedSkill),
                    })}
                    className="inline-flex items-center gap-0.5 rounded-lg border border-border/80 bg-background/80 p-0.5"
                  >
                    {modeOptions.map((option) => {
                      const currentGlobalMode = resolveSkillGlobalMode(selectedSkill);
                      const selected = currentGlobalMode === option;
                      return (
                        <button
                          key={option}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={!canWrite || updatingToggleKey === `global:${selectedSkill.id}`}
                          data-testid={`skill-drawer-global-mode-${option}`}
                          onClick={() => {
                            if (!selected) void handleSetGlobalMode(selectedSkill, option);
                          }}
                          className={cn(
                            "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                            selected
                              ? option === "auto"
                                ? "bg-success/15 font-medium text-foreground"
                                : option === "standby"
                                  ? "bg-info/15 font-medium text-foreground"
                                  : "bg-muted font-medium text-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <span
                            aria-hidden
                            className={cn(
                              "size-1.5 rounded-full",
                              option === "auto"
                                ? "bg-success"
                                : option === "standby"
                                  ? "bg-info"
                                  : "bg-muted-foreground/50",
                            )}
                          />
                          <span>
                            {option === "auto" ? (
                              <T>Auto</T>
                            ) : option === "standby" ? (
                              <T>Standby</T>
                            ) : (
                              <T>Off</T>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </SheetHeader>

              <div
                data-slot="sheet-panel"
                data-testid="skill-drawer-scroll-body"
                className="min-h-0 flex-1 space-y-5 overflow-y-auto border-t border-border/60 px-6 py-4 text-xs"
              >
                {selectedSkill.description ? (
                  <p
                    data-testid="skill-drawer-description"
                    className="break-words whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground"
                  >
                    {selectedSkill.description}
                  </p>
                ) : null}

                {/* Plain-language skill card & category editor */}
                <section
                  data-testid="skill-catalog-card-section"
                  className="space-y-2.5 rounded-lg border border-border/70 bg-muted/20 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-foreground">
                      <TagIcon aria-hidden className="size-3.5 text-muted-foreground" />
                      <span>
                        <T>Skill card &amp; category</T>
                      </span>
                      {selectedSkill.catalogMeta?.category ? (
                        <Badge variant="secondary" size="sm">
                          {formatCategoryDisplay(selectedSkill.catalogMeta.category)}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="ghost"
                        data-testid="skill-card-auto-fill-button"
                        disabled={!canWrite || autoDescribing}
                        onClick={() => void handleAutoDescribeSingle(selectedSkill)}
                      >
                        <TagIcon aria-hidden className="size-3" />
                        <T>Auto-fill</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="skill-card-edit-toggle"
                        disabled={!canWrite}
                        onClick={() => {
                          if (isEditingCard) {
                            setCardEditorDraft(null);
                          } else {
                            openCardEditor(selectedSkill);
                          }
                        }}
                      >
                        {isEditingCard ? <T>Cancel</T> : <T>Edit card</T>}
                      </Button>
                    </div>
                  </div>

                  {isEditingCard && cardEditorDraft ? (
                    <div className="space-y-2.5 pt-1">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div className="space-y-1">
                          <label className="text-3xs text-muted-foreground">
                            <T>Plain title</T>
                          </label>
                          <Input
                            data-testid="skill-card-title-input"
                            value={cardEditorDraft.title}
                            onChange={(event) =>
                              setCardEditorDraft({
                                ...cardEditorDraft,
                                title: event.target.value,
                              })
                            }
                            placeholder={selectedSkill.displayName}
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-3xs text-muted-foreground">
                            <T>Category</T>
                          </label>
                          <Select
                            value={cardEditorDraft.category}
                            onValueChange={(value) => {
                              if (value) {
                                setCardEditorDraft({
                                  ...cardEditorDraft,
                                  category: value,
                                });
                              }
                            }}
                          >
                            <SelectTrigger size="sm" data-testid="skill-card-category-select">
                              <SelectValue>
                                {cardEditorDraft.category === CUSTOM_CATEGORY_VALUE
                                  ? gt("Custom category")
                                  : formatCategoryDisplay(cardEditorDraft.category)}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectPopup>
                              {AGENT_SKILL_BUILTIN_CATEGORIES.map((cat) => (
                                <SelectItem key={cat} value={cat}>
                                  {formatCategoryDisplay(cat)}
                                </SelectItem>
                              ))}
                              <SelectItem value={CUSTOM_CATEGORY_VALUE}>
                                {gt("Custom category")}
                              </SelectItem>
                            </SelectPopup>
                          </Select>
                        </div>
                      </div>

                      {cardEditorDraft.category === CUSTOM_CATEGORY_VALUE ? (
                        <div className="space-y-1">
                          <label className="text-3xs text-muted-foreground">
                            <T>Custom category name</T>
                          </label>
                          <Input
                            data-testid="skill-card-custom-category-input"
                            value={cardEditorDraft.customCategory}
                            onChange={(event) =>
                              setCardEditorDraft({
                                ...cardEditorDraft,
                                customCategory: event.target.value,
                              })
                            }
                            placeholder={gt("e.g. Marketing")}
                          />
                        </div>
                      ) : null}

                      <div className="space-y-1">
                        <label className="text-3xs text-muted-foreground">
                          <T>One-line summary</T>
                        </label>
                        <Input
                          data-testid="skill-card-summary-input"
                          value={cardEditorDraft.summary}
                          onChange={(event) =>
                            setCardEditorDraft({
                              ...cardEditorDraft,
                              summary: event.target.value,
                            })
                          }
                          placeholder={gt("Explain in plain language what this skill does")}
                        />
                      </div>

                      <div className="space-y-1">
                        <label className="text-3xs text-muted-foreground">
                          <T>When to use</T>
                        </label>
                        <Input
                          data-testid="skill-card-when-input"
                          value={cardEditorDraft.whenToUse}
                          onChange={(event) =>
                            setCardEditorDraft({
                              ...cardEditorDraft,
                              whenToUse: event.target.value,
                            })
                          }
                          placeholder={gt("e.g. Use when drafting long-form posts or guides")}
                        />
                      </div>

                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div className="space-y-1">
                          <label className="text-3xs text-muted-foreground">
                            <T>Tags (comma separated)</T>
                          </label>
                          <Input
                            data-testid="skill-card-tags-input"
                            value={cardEditorDraft.tagsText}
                            onChange={(event) =>
                              setCardEditorDraft({
                                ...cardEditorDraft,
                                tagsText: event.target.value,
                              })
                            }
                            placeholder={gt("writing, editing")}
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-3xs text-muted-foreground">
                            <T>Source link (optional)</T>
                          </label>
                          <Input
                            data-testid="skill-card-source-input"
                            value={cardEditorDraft.sourceUrl}
                            onChange={(event) =>
                              setCardEditorDraft({
                                ...cardEditorDraft,
                                sourceUrl: event.target.value,
                              })
                            }
                            placeholder="https://github.com/..."
                          />
                        </div>
                      </div>

                      <div className="flex justify-end gap-2 pt-1">
                        <Button
                          size="xs"
                          variant="default"
                          data-testid="skill-card-save-button"
                          disabled={updatingMetaKey === `card:${selectedSkill.id}`}
                          onClick={() => void handleSaveCatalogCard()}
                        >
                          <SaveIcon aria-hidden className="size-3" />
                          <T>Save card</T>
                        </Button>
                      </div>
                    </div>
                  ) : selectedSkill.catalogMeta ? (
                    <div className="space-y-1.5 text-2xs">
                      {selectedSkill.catalogMeta.summary ? (
                        <p className="text-foreground">{selectedSkill.catalogMeta.summary}</p>
                      ) : null}
                      {selectedSkill.catalogMeta.whenToUse ? (
                        <p className="text-muted-foreground">
                          <span className="font-medium text-foreground">
                            <T>When to use:</T>{" "}
                          </span>
                          {selectedSkill.catalogMeta.whenToUse}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {(selectedSkill.catalogMeta.tags ?? []).map((tag) => (
                          <Badge key={tag} variant="outline" size="sm">
                            {tag}
                          </Badge>
                        ))}
                        {selectedSkill.catalogMeta.sourceUrl ? (
                          <a
                            href={selectedSkill.catalogMeta.sourceUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-3xs text-primary hover:underline"
                          >
                            <ExternalLinkIcon aria-hidden className="size-3" />
                            <T>Source</T>
                          </a>
                        ) : null}
                      </div>
                    </div>
                  ) : (
                    <p className="text-2xs text-muted-foreground">
                      <T>
                        No plain card yet. Click Auto-fill or Edit card to add a readable title,
                        summary, and category without changing the original file.
                      </T>
                    </p>
                  )}
                </section>

                {/* Cross-model sync section for global skills */}
                {selectedSkill.scope === "global" && selectedMerged ? (
                  <section
                    data-testid="skill-global-sync-section"
                    className="space-y-2 rounded-lg border border-border/70 bg-background/60 p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 font-semibold text-foreground">
                        <LayersIcon aria-hidden className="size-3.5 text-muted-foreground" />
                        <span>
                          <T>Cross-model sync</T>
                        </span>
                      </div>
                      {selectedMerged.missingGlobalLocations.length > 0 ? (
                        <Button
                          size="xs"
                          variant="outline"
                          data-testid="skill-sync-all-button"
                          disabled={
                            !canWrite || !listReady || syncingSkillId === selectedMerged.primary.id
                          }
                          onClick={() => void handleSyncGlobalSkill(selectedMerged)}
                        >
                          {syncingSkillId === selectedMerged.primary.id ? (
                            <T>Syncing…</T>
                          ) : (
                            <T>Sync to all models</T>
                          )}
                        </Button>
                      ) : selectedMerged.divergedGlobalLocations.length > 0 ? (
                        <Badge variant="warning" size="sm" data-testid="skill-diverged-badge">
                          <AlertTriangleIcon aria-hidden />
                          <T>Different versions across models</T>
                        </Badge>
                      ) : (
                        <Badge variant="secondary" size="sm" data-testid="skill-synced-all-badge">
                          <CheckIcon aria-hidden />
                          <T>Synced to all models</T>
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {ALL_GLOBAL_SKILL_LOCATIONS.map((loc) => {
                        const synced = selectedMerged.syncedGlobalLocations.includes(loc);
                        const diverged = selectedMerged.divergedGlobalLocations.includes(loc);
                        return (
                          <Badge
                            key={loc}
                            variant={synced ? "success" : diverged ? "warning" : "outline"}
                            size="sm"
                          >
                            {synced ? <CheckIcon aria-hidden /> : null}
                            {diverged ? <AlertTriangleIcon aria-hidden /> : null}
                            {agentSkillProviderLabel(loc)}
                            {diverged ? ` (${gt("different")})` : ""}
                          </Badge>
                        );
                      })}
                    </div>
                    {selectedMerged.divergedGlobalLocations.length > 0 ? (
                      <p className="text-3xs text-muted-foreground">
                        <T>
                          Another model has a different skill with the same folder ID. Edits and
                          deletes here will only apply to matching copies.
                        </T>
                      </p>
                    ) : null}
                  </section>
                ) : null}

                {/* Markdown preview & editor */}
                <section data-testid="skill-detail-card" className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1">
                      <Button
                        size="xs"
                        variant={inspectorMode === "preview" ? "secondary" : "ghost"}
                        data-testid="skill-mode-preview"
                        onClick={() => setInspectorMode("preview")}
                      >
                        <EyeIcon aria-hidden className="size-3" />
                        <T>Preview</T>
                      </Button>
                      <Button
                        size="xs"
                        variant={inspectorMode === "edit" ? "secondary" : "ghost"}
                        data-testid="skill-mode-edit"
                        disabled={!selectedSkill.writable || !canWrite}
                        onClick={() => setInspectorMode("edit")}
                      >
                        <Edit3Icon aria-hidden className="size-3" />
                        <T>Edit</T>
                      </Button>
                    </div>
                    {selectedSkill.writable ? (
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="xs"
                          variant="default"
                          data-testid="skill-save-button"
                          disabled={
                            !canWrite ||
                            !isDirty ||
                            activeSkillSaving ||
                            draftTooLarge ||
                            !isSelectedSkillLoaded
                          }
                          onClick={() => void handleSaveSkill()}
                        >
                          <SaveIcon aria-hidden className="size-3" />
                          <T>Save</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="destructive-outline"
                          data-testid="skill-delete-button"
                          disabled={!canWrite || deleting || !isSelectedSkillLoaded}
                          onClick={() => setDeleteDialogOpen(true)}
                        >
                          <Trash2Icon aria-hidden className="size-3" />
                          <T>Delete</T>
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  {hasActiveConflict ? (
                    <div
                      data-testid="skill-conflict-banner"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
                    >
                      <span className="text-foreground">
                        <T>This file changed on disk. Reload the latest version before saving.</T>
                      </span>
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="skill-conflict-reload-button"
                        onClick={() => {
                          if (selectedSkill && activeDraftKey !== null) {
                            clearSkillDraft(selectedSkill.id);
                            clearSkillConflict(activeDraftKey);
                          }
                          setReadReloadNonce((value) => value + 1);
                        }}
                      >
                        <T>Reload</T>
                      </Button>
                    </div>
                  ) : null}

                  {draftTooLarge ? (
                    <div className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                      {gt("Content exceeds the {max} byte limit ({current} bytes).", {
                        max: AGENT_SKILL_MAX_BYTES.toLocaleString(),
                        current: draftBytes.toLocaleString(),
                      })}
                    </div>
                  ) : null}

                  {readError ? (
                    <div
                      data-testid="skill-read-error"
                      className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    >
                      {readError}
                    </div>
                  ) : readLoading || !hasLoadedSelectedSkill ? (
                    <p className="py-8 text-center text-muted-foreground">
                      <T>Loading skill content…</T>
                    </p>
                  ) : inspectorMode === "edit" &&
                    selectedSkill.writable &&
                    canWrite &&
                    isSelectedSkillLoaded ? (
                    <textarea
                      data-testid="skill-editor-textarea"
                      value={draftContent}
                      onChange={(event) => {
                        if (
                          selectedSkill &&
                          isSelectedSkillLoaded &&
                          loadedSkill.summary.contentHash !== null
                        ) {
                          setSkillDraft(
                            selectedSkill.id,
                            event.target.value,
                            loadedSkill.summary.contentHash,
                          );
                        }
                      }}
                      rows={16}
                      aria-label={gt("Skill markdown source")}
                      className="w-full rounded-lg border border-input bg-background p-3 font-mono text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    />
                  ) : (
                    <div
                      data-testid="skill-preview-content"
                      className="max-h-96 overflow-y-auto rounded-lg border border-border/60 bg-background/60 p-3"
                    >
                      <ChatMarkdown text={loadedSkill?.content ?? ""} cwd={undefined} />
                    </div>
                  )}
                </section>

                {/* Enabled in projects */}
                <section
                  data-testid="skill-project-isolation-section"
                  className="space-y-2.5 border-t border-border/60 pt-4"
                >
                  <div className="space-y-0.5">
                    <h4 className="font-semibold text-foreground">
                      <T>Enabled in projects</T>
                    </h4>
                    <p className="text-2xs text-muted-foreground">
                      <T>
                        Turning this off in a project keeps it out of that project&apos;s chats,
                        saving prompt space and avoiding mix-ups.
                      </T>
                    </p>
                  </div>

                  {resolveSkillGlobalMode(selectedSkill) === "disabled" ? (
                    <p
                      data-testid="skill-drawer-globally-off-notice"
                      className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-2xs text-muted-foreground"
                    >
                      <T>
                        This skill is currently turned off globally. Switch its global mode to Auto
                        or Standby above to use it in projects.
                      </T>
                    </p>
                  ) : null}

                  {drawerProjects.length === 0 ? (
                    <p className="text-2xs text-muted-foreground">
                      <T>No active projects registered in this environment yet.</T>
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {drawerProjects.map((project) => {
                        const globalLockedOff =
                          selectedSkill.scope !== "project" &&
                          resolveSkillGlobalMode(selectedSkill) === "disabled";
                        const effectiveProjectMode = resolveEffectiveSkillMode(
                          selectedSkill,
                          project.projectId,
                        );
                        const overridden = isSkillModeOverriddenInProject(
                          selectedSkill,
                          project.projectId,
                        );
                        const toggleKey = `project:${project.projectId}:${selectedSkill.id}`;
                        return (
                          <div
                            key={project.projectId}
                            data-testid={`skill-project-toggle-row-${project.projectId}`}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="truncate font-medium text-foreground">
                                {project.projectTitle}
                              </p>
                              <p className="truncate font-mono text-3xs text-muted-foreground">
                                {project.workspaceRoot}
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {overridden &&
                              selectedSkill.scope !== "project" &&
                              !globalLockedOff ? (
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={!canWrite || updatingToggleKey === toggleKey}
                                  data-testid={`skill-project-reset-${project.projectId}`}
                                  aria-label={gt("Reset {project} to follow global mode", {
                                    project: project.projectTitle,
                                  })}
                                  onClick={() =>
                                    void handleSetProjectMode(
                                      selectedSkill,
                                      project.projectId,
                                      "inherit",
                                    )
                                  }
                                >
                                  <RotateCcwIcon aria-hidden className="size-3" />
                                </Button>
                              ) : null}
                              <div
                                role="radiogroup"
                                data-testid={`skill-project-mode-${project.projectId}`}
                                aria-label={gt("{skill} mode in {project}", {
                                  skill: resolveSkillHumanTitle(selectedSkill),
                                  project: project.projectTitle,
                                })}
                                className="inline-flex items-center gap-0.5 rounded-lg border border-border/80 bg-background p-0.5"
                              >
                                {modeOptions.map((option) => {
                                  const selected = effectiveProjectMode === option;
                                  return (
                                    <button
                                      key={option}
                                      type="button"
                                      role="radio"
                                      aria-checked={selected}
                                      disabled={
                                        !canWrite ||
                                        globalLockedOff ||
                                        updatingToggleKey === toggleKey
                                      }
                                      data-testid={`skill-project-mode-${project.projectId}-${option}`}
                                      onClick={() => {
                                        if (!selected) {
                                          void handleSetProjectMode(
                                            selectedSkill,
                                            project.projectId,
                                            option,
                                          );
                                        }
                                      }}
                                      className={cn(
                                        "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                                        selected
                                          ? option === "auto"
                                            ? "bg-success/15 font-medium text-foreground"
                                            : option === "standby"
                                              ? "bg-info/15 font-medium text-foreground"
                                              : "bg-muted font-medium text-foreground"
                                          : "text-muted-foreground hover:text-foreground",
                                      )}
                                    >
                                      {option === "auto" ? (
                                        <T>Auto</T>
                                      ) : option === "standby" ? (
                                        <T>Standby</T>
                                      ) : (
                                        <T>Off</T>
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Technical details */}
                <section
                  data-testid="skill-technical-details"
                  className="space-y-2 border-t border-border/60 pt-4"
                >
                  <h4 className="font-semibold text-foreground">
                    <T>Technical details</T>
                  </h4>
                  <div className="space-y-2 rounded-lg border border-border/60 bg-background/60 p-3 text-2xs">
                    <div className="space-y-0.5">
                      <div className="text-muted-foreground">
                        <T>File path</T>
                      </div>
                      <p className="break-all font-mono text-foreground">
                        {selectedSkill.displayPath}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-muted-foreground">
                        <T>Available in</T>
                      </span>
                      <div className="flex flex-wrap items-center gap-1">
                        {(selectedMerged?.visibleProviders ?? selectedSkill.visibleProviders).map(
                          (provider) => (
                            <Badge key={provider} variant="secondary" size="sm">
                              {agentSkillProviderLabel(provider)}
                            </Badge>
                          ),
                        )}
                      </div>
                    </div>
                    {(selectedMerged?.companionFileCount ?? selectedSkill.companionFileCount ?? 0) >
                    0 ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 tabular-nums">
                        <span className="text-muted-foreground">
                          <T>Companion files</T>
                        </span>
                        <span className="text-foreground">
                          {gt("{count} additional files", {
                            count:
                              selectedMerged?.companionFileCount ??
                              selectedSkill.companionFileCount ??
                              0,
                          })}
                        </span>
                      </div>
                    ) : null}
                    <div className="flex flex-wrap items-center justify-between gap-2 tabular-nums">
                      <span className="text-muted-foreground">
                        <T>Size</T>
                      </span>
                      <span className="text-foreground">
                        {gt("~{tokens} tok · {lines} lines · {bytes} B", {
                          tokens: selectedSkill.estimatedCatalogTokens,
                          lines: selectedSkill.lineCount,
                          bytes: selectedSkill.sizeBytes.toLocaleString(),
                        })}
                      </span>
                    </div>
                  </div>
                </section>
              </div>
            </>
          ) : null}
        </SheetPopup>

        {/* Delete confirmation dialog nested inside Sheet so Base UI coordinates outside clicks and Escape */}
        <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
          <DialogPopup data-testid="delete-skill-dialog" className="max-w-sm">
            <DialogHeader>
              <DialogTitle>
                <T>Delete skill</T>
              </DialogTitle>
              <DialogDescription>
                {selectedSkill ? (
                  selectedMerged && selectedMerged.syncedGlobalLocations.length > 1 ? (
                    <T>
                      Remove <Var>{resolveSkillHumanTitle(selectedSkill)}</Var> (
                      <Var>{selectedSkill.slug}</Var>) from all{" "}
                      <Var>{selectedMerged.syncedGlobalLocations.length}</Var> synced model folders?
                      This cannot be undone.
                    </T>
                  ) : (
                    <T>
                      Remove <Var>{resolveSkillHumanTitle(selectedSkill)}</Var> (
                      <Var>{selectedSkill.slug}</Var>) from disk? This cannot be undone.
                    </T>
                  )
                ) : null}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" size="sm" onClick={() => setDeleteDialogOpen(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                variant="destructive"
                size="sm"
                data-testid="delete-skill-confirm"
                disabled={deleting || !isSelectedSkillLoaded}
                onClick={() => void handleDeleteSkill()}
              >
                <T>Delete</T>
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      </Sheet>

      {/* Import skill dialog */}
      <SkillImportDialog
        open={importDialogOpen}
        onOpenChange={setImportDialogOpen}
        projects={projects}
        defaultProjectId={effectiveProjectIdFilter}
        supportsStandbyMode={supportsStandbyMode}
        submitting={importing}
        onSubmit={handleImportSkill}
      />

      {/* Create new skill dialog */}
      <Dialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
        <DialogPopup data-testid="create-skill-dialog" className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>New skill</T>
            </DialogTitle>
            <DialogDescription>
              <T>Add a reusable instruction guide that agents can follow automatically.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3 text-xs">
              <div className="space-y-1">
                <label className="font-medium text-foreground">
                  <T>Skill name</T>
                </label>
                <Input
                  data-testid="create-skill-name-input"
                  value={createName}
                  onChange={(event) => setCreateName(event.target.value)}
                  placeholder={gt("e.g. Release checklist")}
                />
                {createName.trim().length > 0 && !createSlugValidation.valid ? (
                  <p className="text-3xs text-destructive">
                    <T>
                      Include at least one English letter or number so a folder name can be created.
                    </T>
                  </p>
                ) : null}
              </div>

              <div className="space-y-1">
                <label className="font-medium text-foreground">
                  <T>What it&apos;s for</T>
                </label>
                <Input
                  data-testid="create-skill-description-input"
                  value={createDescription}
                  onChange={(event) => setCreateDescription(event.target.value)}
                  placeholder={gt("One-line description of when agents should use this skill")}
                />
              </div>

              <div className="space-y-1">
                <label className="font-medium text-foreground">
                  <T>Category</T>
                </label>
                <Select
                  value={createCategory}
                  onValueChange={(value) => {
                    if (value) setCreateCategory(value);
                  }}
                >
                  <SelectTrigger size="sm" data-testid="create-skill-category-select">
                    <SelectValue>
                      {createCategory === "__auto__"
                        ? gt("Auto detect")
                        : formatCategoryDisplay(createCategory)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="__auto__">{gt("Auto detect")}</SelectItem>
                    {AGENT_SKILL_BUILTIN_CATEGORIES.map((cat) => (
                      <SelectItem key={cat} value={cat}>
                        {formatCategoryDisplay(cat)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="space-y-1">
                <label className="font-medium text-foreground">
                  <T>Where to use it</T>
                </label>
                <div className="flex gap-2">
                  <Button
                    size="xs"
                    variant={createScope === "global" ? "secondary" : "outline"}
                    data-testid="create-skill-scope-global"
                    onClick={() => setCreateScope("global")}
                  >
                    <T>All projects (Global)</T>
                  </Button>
                  <Button
                    size="xs"
                    variant={createScope === "project" ? "secondary" : "outline"}
                    data-testid="create-skill-scope-project"
                    disabled={projects.length === 0}
                    onClick={() => setCreateScope("project")}
                  >
                    <T>Specific project</T>
                  </Button>
                </div>
              </div>

              {createScope === "global" ? (
                <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                  <span className="text-2xs text-foreground">
                    <T>Sync to all models (Antigravity, Codex, Claude)</T>
                  </span>
                  <Switch
                    data-testid="create-skill-sync-all-switch"
                    checked={createSyncAllGlobal}
                    onCheckedChange={(checked) => setCreateSyncAllGlobal(Boolean(checked))}
                  />
                </label>
              ) : null}

              {createScope === "project" ? (
                <div className="space-y-1">
                  <label className="font-medium text-foreground">
                    <T>Project</T>
                  </label>
                  <Select
                    value={createProjectId || null}
                    onValueChange={(value) => {
                      if (value) setCreateProjectId(value as ProjectId);
                    }}
                  >
                    <SelectTrigger size="sm" data-testid="create-skill-project-select">
                      <SelectValue>
                        {projects.find((project) => project.projectId === createProjectId)
                          ?.projectTitle ?? gt("Select project")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {projects.map((project) => (
                        <SelectItem key={project.projectId} value={project.projectId}>
                          {project.projectTitle}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}

              <Collapsible open={createAdvancedOpen} onOpenChange={setCreateAdvancedOpen}>
                <CollapsibleTrigger
                  data-testid="create-skill-advanced-trigger"
                  className="flex w-full items-center gap-1.5 pt-1 text-2xs font-medium text-muted-foreground hover:text-foreground data-panel-open:[&_svg]:rotate-90"
                >
                  <ChevronRightIcon aria-hidden className="size-3.5 transition-transform" />
                  <span>
                    <T>Advanced options</T>
                  </span>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="mt-2 space-y-3 rounded-lg border border-border/60 bg-muted/20 p-3">
                    <div className="space-y-1">
                      <label className="font-medium text-foreground">
                        <T>Save location</T>
                      </label>
                      {createScope === "global" ? (
                        <Select
                          value={createGlobalLocation}
                          onValueChange={(value) => {
                            if (
                              value === "antigravity" ||
                              value === "claudeAgent" ||
                              value === "codex"
                            ) {
                              setCreateGlobalLocation(value);
                            }
                          }}
                        >
                          <SelectTrigger size="sm" data-testid="create-skill-location-select">
                            <SelectValue>
                              {m(agentSkillLocationLabel(createGlobalLocation))}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="antigravity">
                              {m(agentSkillLocationLabel("antigravity"))}
                            </SelectItem>
                            <SelectItem value="claudeAgent">
                              {m(agentSkillLocationLabel("claudeAgent"))}
                            </SelectItem>
                            <SelectItem value="codex">
                              {m(agentSkillLocationLabel("codex"))}
                            </SelectItem>
                          </SelectPopup>
                        </Select>
                      ) : (
                        <Select
                          value={createProjectLocation}
                          onValueChange={(value) => {
                            if (value === "agents" || value === "claudeAgent") {
                              setCreateProjectLocation(value);
                            }
                          }}
                        >
                          <SelectTrigger size="sm" data-testid="create-skill-location-select">
                            <SelectValue>
                              {m(agentSkillLocationLabel(createProjectLocation))}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="agents">
                              {m(agentSkillLocationLabel("agents"))}
                            </SelectItem>
                            <SelectItem value="claudeAgent">
                              {m(agentSkillLocationLabel("claudeAgent"))}
                            </SelectItem>
                          </SelectPopup>
                        </Select>
                      )}
                    </div>
                    <div className="space-y-0.5">
                      <div className="text-2xs text-muted-foreground">
                        <T>File path preview</T>
                      </div>
                      <p
                        data-testid="create-skill-path-preview"
                        className="break-all font-mono text-3xs text-foreground"
                      >
                        {createPathPreview}
                      </p>
                    </div>
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setCreateDialogOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button
              size="sm"
              data-testid="create-skill-submit"
              disabled={
                creating ||
                !createSlugValidation.valid ||
                (createScope === "project" && !createProjectId)
              }
              onClick={() => void handleCreateSkill()}
            >
              <T>Create skill</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>,
  );
}

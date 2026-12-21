import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AGENT_SKILL_MAX_BYTES,
  AuthSettingsWriteScope,
  type AgentSkillScope,
  type EnvironmentId,
  type GlobalAgentSkillLocation,
  type ListAgentSkillsResult,
  type ManagedAgentSkillSummary,
  type ProjectAgentSkillLocation,
  type ProjectId,
  type ReadAgentSkillResult,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  ChevronRightIcon,
  Edit3Icon,
  EyeIcon,
  FilePlus2Icon,
  FolderIcon,
  LockIcon,
  RefreshCwIcon,
  SaveIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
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
  agentSkillLocationLabel,
  agentSkillLocationPathPreview,
  agentSkillProviderLabel,
  agentSkillTargetFromSummary,
  buildSkillMarkdownTemplate,
  computeSkillCatalogStats,
  exceedsAgentSkillMaxBytes,
  filterManagedSkills,
  findProjectConflictingGlobalSkillIds,
  groupManagedSkillsForView,
  isSkillActiveInView,
  isSkillSlugValidForCreate,
  parseAgentSkillError,
  setProjectGlobalSkillsDisabled,
  toggleGlobalSkillDisabled,
  toggleProjectSkillDisabled,
  utf8SkillByteLength,
} from "./agentSkillsLogic";
import { SettingsPageContainer } from "./settingsLayout";

export interface AgentSkillsSettingsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly initialProjectId?: ProjectId | undefined;
}

type InspectorMode = "preview" | "edit";

interface SkillDraftEntry {
  readonly content: string;
  readonly baseHash: string;
  readonly revision: number;
}

export function AgentSkillsSettingsPanel({
  environmentId,
  initialProjectId,
}: AgentSkillsSettingsPanelProps) {
  const gt = useGT();
  const m = useMessages();
  const serverConfigs = useServerConfigs();
  const serverConfig = serverConfigs.get(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const supportsSkillsPanel = serverConfig?.environment.capabilities.agentSkillsPanel === true;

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

  const [listResult, setListResult] = useState<ListAgentSkillsResult | null>(null);
  const [listReloadNonce, setListReloadNonce] = useState(0);
  const [settledListKey, setSettledListKey] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  const [projectIdFilter, setProjectIdFilter] = useState<ProjectId | null>(
    initialProjectId ?? null,
  );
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
    global: ReadonlyArray<string>;
    byProject: Readonly<Record<string, ReadonlyArray<string>>>;
    inFlight: number;
    syncedFrom: unknown;
  }>({
    global: [],
    byProject: {},
    inFlight: 0,
    syncedFrom: undefined,
  });

  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createScope, setCreateScope] = useState<"global" | "project">(
    initialProjectId ? "project" : "global",
  );
  const [createGlobalLocation, setCreateGlobalLocation] =
    useState<GlobalAgentSkillLocation>("antigravity");
  const [createProjectLocation, setCreateProjectLocation] =
    useState<ProjectAgentSkillLocation>("agents");
  const [createProjectId, setCreateProjectId] = useState<ProjectId | "">(initialProjectId ?? "");
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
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
    (requestKey: string, result: Awaited<ReturnType<typeof listAgentSkills>>) => {
      setSettledListKey(requestKey);
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const parsed = parseAgentSkillError(squashAtomCommandFailure(result));
        setListError(parsed.message);
        return;
      }
      setListError(null);
      setListResult(result.value);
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
      handleListLoaded(currentListKey, result);
    });
    return () => {
      cancelled = true;
    };
  }, [currentListKey, environmentId, supportsSkillsPanel]);

  const hasLoadedProjectList = listResult !== null;
  const allSkills = listResult?.skills ?? [];
  const projects = listResult?.projects ?? [];
  const activeProject =
    projectIdFilter === null
      ? null
      : (projects.find((project) => project.projectId === projectIdFilter) ?? null);
  const effectiveProjectIdFilter: ProjectId | null =
    hasLoadedProjectList && activeProject !== null ? activeProject.projectId : null;
  const hasSearchQuery = query.trim().length > 0;
  const filteredSkills = filterManagedSkills(allSkills, {
    projectIdFilter: effectiveProjectIdFilter,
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
          (skill) => skill.enabled && !skill.disabledProjectIds.includes(effectiveProjectIdFilter),
        ).length;
  const blockedGlobalSkillsInProjectCount =
    effectiveProjectIdFilter === null
      ? 0
      : bulkEligibleGlobalSkills.filter((skill) =>
          skill.disabledProjectIds.includes(effectiveProjectIdFilter),
        ).length;

  const selectedSkill =
    selectedSkillId === null
      ? null
      : (allSkills.find((item) => item.id === selectedSkillId) ?? null);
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

  const stats = computeSkillCatalogStats(allSkills, { projectIdFilter: effectiveProjectIdFilter });
  const currentDisabledGlobal = serverConfig?.settings.disabledGlobalSkillNames ?? [];
  const currentDisabledByProject = serverConfig?.settings.disabledSkillsByProject ?? {};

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
    buildPatch: (current: {
      readonly global: ReadonlyArray<string>;
      readonly byProject: Readonly<Record<string, ReadonlyArray<string>>>;
    }) => {
      readonly nextGlobal: ReadonlyArray<string>;
      readonly nextByProject: Readonly<Record<string, ReadonlyArray<string>>>;
      readonly patch: ServerSettingsPatch;
    },
  ): Promise<boolean> {
    const serverSettingsSnapshot = serverConfig?.settings;
    if (
      pendingSettingsRef.current.inFlight === 0 &&
      pendingSettingsRef.current.syncedFrom !== serverSettingsSnapshot
    ) {
      pendingSettingsRef.current.global = currentDisabledGlobal;
      pendingSettingsRef.current.byProject = currentDisabledByProject;
      pendingSettingsRef.current.syncedFrom = serverSettingsSnapshot;
    }
    pendingSettingsRef.current.inFlight += 1;

    const run = settingsQueueRef.current.then(async (): Promise<boolean> => {
      const { nextGlobal, nextByProject, patch } = buildPatch({
        global: pendingSettingsRef.current.global,
        byProject: pendingSettingsRef.current.byProject,
      });
      const prevGlobal = pendingSettingsRef.current.global;
      const prevByProject = pendingSettingsRef.current.byProject;
      pendingSettingsRef.current.global = nextGlobal;
      pendingSettingsRef.current.byProject = nextByProject;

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
        pendingSettingsRef.current.global = prevGlobal;
        pendingSettingsRef.current.byProject = prevByProject;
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

  async function handleToggleGlobalEnabled(skill: ManagedAgentSkillSummary, nextEnabled: boolean) {
    if (!canWrite) return;
    await enqueueSettingsMutation(`global:${skill.id}`, (current) => {
      const nextGlobal = toggleGlobalSkillDisabled(current.global, skill, nextEnabled);
      return {
        nextGlobal,
        nextByProject: current.byProject,
        patch: { disabledGlobalSkillNames: [...nextGlobal] },
      };
    });
  }

  async function handleToggleProjectVisibility(
    skill: ManagedAgentSkillSummary,
    projectId: ProjectId,
    nextEnabledInProject: boolean,
  ) {
    if (
      !canWrite ||
      !hasLoadedProjectList ||
      !projects.some((project) => project.projectId === projectId)
    ) {
      return;
    }
    await enqueueSettingsMutation(`project:${projectId}:${skill.id}`, (current) => {
      const nextByProject = toggleProjectSkillDisabled(
        current.byProject,
        projectId,
        skill,
        nextEnabledInProject,
      );
      return {
        nextGlobal: current.global,
        nextByProject,
        patch: { disabledSkillsByProject: nextByProject },
      };
    });
  }

  async function handleBulkProjectGlobalSkills(
    projectId: ProjectId,
    nextEnabledInProject: boolean,
  ) {
    if (
      !canWrite ||
      !hasLoadedProjectList ||
      !projects.some((project) => project.projectId === projectId)
    ) {
      return;
    }
    let skippedConflictingCount = 0;
    const succeeded = await enqueueSettingsMutation(`bulk-global:${projectId}`, (current) => {
      const planned = setProjectGlobalSkillsDisabled(
        current.byProject,
        current.global,
        projectId,
        allSkills,
        nextEnabledInProject,
      );
      skippedConflictingCount = planned.skippedConflictingCount;
      return {
        nextGlobal: current.global,
        nextByProject: planned.nextByProject,
        patch: { disabledSkillsByProject: planned.nextByProject },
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
      description: result.value.summary.displayName,
    });
    refreshList();
  }

  async function handleDeleteSkill() {
    if (!selectedSkill || !selectedSkill.writable || !canWrite || !isSelectedSkillLoaded) return;
    const deletedSkillId = selectedSkill.id;
    const deleteKey = `${environmentId}::${deletedSkillId}`;
    const expectedHash = draftsRef.current[deleteKey]?.baseHash ?? loadedSkill.summary.contentHash;
    if (expectedHash === null) return;
    const deletedDisplayName = selectedSkill.displayName;

    setDeleting(true);
    const result = await deleteAgentSkill({
      environmentId,
      input: {
        target: agentSkillTargetFromSummary(selectedSkill),
        expectedHash,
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

    setCreating(true);
    const result = await writeAgentSkill({
      environmentId,
      input: {
        target,
        content: template,
        expectedHash: null,
        createIfMissing: true,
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

  if (!supportsSkillsPanel) {
    return (
      <SettingsPageContainer width="readable">
        <div
          data-testid="skills-unsupported-server"
          className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground"
        >
          <T>
            This environment is running an older server that does not support Skills management yet.
            Update the server to manage global, project, and built-in skills here.
          </T>
        </div>
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer width="readable">
      <div data-testid="agent-skills-settings-panel" className="space-y-4">
        {/* Header, compact status line & controls */}
        <section className="space-y-3 rounded-xl border border-border bg-card p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <BookOpenIcon aria-hidden className="size-4 text-muted-foreground" />
                <h2 className="text-base font-semibold text-foreground">
                  <T>Skills</T>
                </h2>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Turn skills on or off globally or per project, and click any skill to inspect or
                  edit its instructions.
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
                variant="default"
                data-testid="skills-new-button"
                disabled={!canWrite}
                onClick={handleOpenCreateDialog}
              >
                <FilePlus2Icon aria-hidden className="size-3.5" />
                <T>New skill</T>
              </Button>
            </div>
          </div>

          {/* Single-line compact status bar */}
          <div
            data-testid="skills-stats-bar"
            data-high-budget={stats.isTokenBudgetHigh ? "true" : "false"}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2 text-xs"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground tabular-nums">
              <span data-testid="skills-stat-enabled" className="font-medium text-foreground">
                {gt("Enabled {enabled} / {total}", {
                  enabled: stats.enabledCount,
                  total: stats.total,
                })}
              </span>
              <span aria-hidden>·</span>
              <span data-testid="skills-stat-tokens">
                {gt("~{tokens} tok", {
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

          {/* Search & scope view switcher */}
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
                  placeholder={gt("Search skills by name or description…")}
                  aria-label={gt("Search skills")}
                />
              </InputGroup>
            </div>

            {projects.length > 0 ? (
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

          {/* Project-view bulk global skill actions */}
          {effectiveProjectIdFilter !== null && globalSkills.length > 0 ? (
            <div
              data-testid="skills-project-bulk-bar"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/25 px-3 py-2 text-xs"
            >
              <span className="text-muted-foreground">
                {activeProject ? (
                  <T>
                    Switches below control whether each skill is on in{" "}
                    <Var>{activeProject.projectTitle}</Var>.
                  </T>
                ) : (
                  <T>Switches below control whether each skill is on in this project.</T>
                )}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="skills-project-disable-all-global"
                  disabled={
                    !canWrite ||
                    updatingToggleKey !== null ||
                    listLoading ||
                    activeGlobalSkillsInProjectCount === 0
                  }
                  onClick={() =>
                    void handleBulkProjectGlobalSkills(effectiveProjectIdFilter, false)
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
                    blockedGlobalSkillsInProjectCount === 0
                  }
                  onClick={() => void handleBulkProjectGlobalSkills(effectiveProjectIdFilter, true)}
                >
                  <T>Restore all global skills</T>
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

        {/* Single-column auto-grouped compact list */}
        <div data-testid="skills-list" className="space-y-3">
          {visibleGroups.length === 0 ? (
            <div className="rounded-xl border border-border bg-card p-8 text-center text-xs text-muted-foreground">
              {listLoading ? <T>Loading skills…</T> : <T>No skills match your search.</T>}
            </div>
          ) : (
            visibleGroups.map((group) => {
              const isOpen = hasSearchQuery || !collapsedGroups[group.scope];
              return (
                <section
                  key={group.scope}
                  data-testid={`skills-group-${group.scope}`}
                  className="overflow-hidden rounded-xl border border-border bg-card"
                >
                  <Collapsible
                    open={isOpen}
                    onOpenChange={(nextOpen) => {
                      if (hasSearchQuery) return;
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
                          const isSelected = selectedSkill?.id === skill.id;
                          const isActive = isSkillActiveInView(skill, effectiveProjectIdFilter);
                          const isProjectView = effectiveProjectIdFilter !== null;
                          const isGloballyOffInProjectView = isProjectView && !skill.enabled;
                          const isEnabledInProject =
                            effectiveProjectIdFilter !== null &&
                            !skill.disabledProjectIds.includes(effectiveProjectIdFilter);
                          const toggleKey = isProjectView
                            ? `project:${effectiveProjectIdFilter}:${skill.id}`
                            : `global:${skill.id}`;

                          return (
                            <div
                              key={skill.id}
                              data-testid={`skill-row-${skill.slug}`}
                              data-skill-scope={skill.scope}
                              data-skill-active={isActive ? "true" : "false"}
                              className={cn(
                                "flex items-center justify-between gap-3 px-4 py-2.5 transition-colors",
                                isSelected ? "bg-primary/8" : "hover:bg-muted/30",
                              )}
                            >
                              <button
                                type="button"
                                data-testid={`skill-row-button-${skill.slug}`}
                                className={cn(
                                  "min-w-0 flex-1 cursor-pointer text-left outline-none",
                                  !isActive && "opacity-60",
                                )}
                                onClick={() => {
                                  if (selectedSkill?.id === skill.id) return;
                                  setSettledBySaveNonceByKey({});
                                  setSelectedSkillId(skill.id);
                                }}
                              >
                                <div className="flex items-center gap-2">
                                  <span className="truncate text-sm font-medium text-foreground">
                                    {skill.displayName}
                                  </span>
                                  {!isProjectView &&
                                  skill.scope === "project" &&
                                  skill.projectTitle ? (
                                    <Badge variant="outline" size="sm">
                                      <FolderIcon aria-hidden />
                                      {skill.projectTitle}
                                    </Badge>
                                  ) : null}
                                  {!isProjectView && skill.disabledProjectIds.length > 0 ? (
                                    <span
                                      data-testid={`skill-row-project-off-hint-${skill.slug}`}
                                      className="shrink-0 text-2xs text-muted-foreground"
                                    >
                                      {gt(
                                        "{count, plural, one {Off in {count} project} other {Off in {count} projects}}",
                                        { count: skill.disabledProjectIds.length },
                                      )}
                                    </span>
                                  ) : null}
                                </div>
                                {skill.description ? (
                                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                                    {skill.description}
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
                                {isProjectView ? (
                                  <Switch
                                    data-testid={`skill-row-toggle-${skill.slug}`}
                                    checked={!isGloballyOffInProjectView && isEnabledInProject}
                                    disabled={
                                      !canWrite ||
                                      isGloballyOffInProjectView ||
                                      updatingToggleKey === toggleKey
                                    }
                                    aria-label={gt("Enable {skill} in {project}", {
                                      skill: skill.displayName,
                                      project: activeProject?.projectTitle ?? gt("this project"),
                                    })}
                                    onCheckedChange={(checked) => {
                                      if (effectiveProjectIdFilter === null) return;
                                      void handleToggleProjectVisibility(
                                        skill,
                                        effectiveProjectIdFilter,
                                        Boolean(checked),
                                      );
                                    }}
                                  />
                                ) : (
                                  <Switch
                                    data-testid={`skill-global-toggle-${skill.slug}`}
                                    checked={skill.enabled}
                                    disabled={!canWrite || updatingToggleKey === toggleKey}
                                    aria-label={gt("Enable {skill} globally", {
                                      skill: skill.displayName,
                                    })}
                                    onCheckedChange={(checked) =>
                                      void handleToggleGlobalEnabled(skill, Boolean(checked))
                                    }
                                  />
                                )}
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
      </div>

      {/* Right slide-over detail drawer */}
      <Sheet
        open={selectedSkill !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedSkillId(null);
          }
        }}
      >
        <SheetPopup
          side="right"
          keepMounted={false}
          data-testid="skill-detail-drawer"
          className="w-[min(92vw,40rem)] max-w-2xl"
        >
          {selectedSkill ? (
            <>
              <SheetHeader>
                <div className="flex flex-wrap items-center gap-2 pe-8">
                  <SheetTitle>{selectedSkill.displayName}</SheetTitle>
                  {!selectedSkill.writable ? (
                    <Badge variant="outline" size="sm" data-testid="skill-readonly-badge">
                      <LockIcon aria-hidden />
                      <T>Read-only built-in</T>
                    </Badge>
                  ) : null}
                </div>
                <div className="flex items-center justify-between gap-3 pt-1 text-xs">
                  <span className="text-muted-foreground">
                    <T>Global switch</T>
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-2xs text-muted-foreground">
                      {selectedSkill.enabled ? <T>On</T> : <T>Off</T>}
                    </span>
                    <Switch
                      data-testid="skill-drawer-global-toggle"
                      checked={selectedSkill.enabled}
                      disabled={!canWrite || updatingToggleKey === `global:${selectedSkill.id}`}
                      aria-label={gt("Enable {skill} globally", {
                        skill: selectedSkill.displayName,
                      })}
                      onCheckedChange={(checked) =>
                        void handleToggleGlobalEnabled(selectedSkill, Boolean(checked))
                      }
                    />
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

                  {!selectedSkill.enabled ? (
                    <p
                      data-testid="skill-drawer-globally-off-notice"
                      className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-2xs text-muted-foreground"
                    >
                      <T>
                        This skill is currently turned off globally. Turn on the global switch above
                        to use it in projects.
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
                        const isBlockedInProject = selectedSkill.disabledProjectIds.includes(
                          project.projectId,
                        );
                        const enabledInProject = selectedSkill.enabled && !isBlockedInProject;
                        const toggleKey = `project:${project.projectId}:${selectedSkill.id}`;
                        return (
                          <div
                            key={project.projectId}
                            data-testid={`skill-project-toggle-row-${project.projectId}`}
                            className="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-background/60 px-3 py-2"
                          >
                            <div className="min-w-0">
                              <p className="truncate font-medium text-foreground">
                                {project.projectTitle}
                              </p>
                              <p className="truncate font-mono text-3xs text-muted-foreground">
                                {project.workspaceRoot}
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              <span className="text-3xs text-muted-foreground">
                                {enabledInProject ? <T>On</T> : <T>Off</T>}
                              </span>
                              <Switch
                                data-testid={`skill-project-toggle-${project.projectId}`}
                                checked={enabledInProject}
                                disabled={
                                  !canWrite ||
                                  !selectedSkill.enabled ||
                                  updatingToggleKey === toggleKey
                                }
                                aria-label={gt("Enable {skill} in {project}", {
                                  skill: selectedSkill.displayName,
                                  project: project.projectTitle,
                                })}
                                onCheckedChange={(checked) =>
                                  void handleToggleProjectVisibility(
                                    selectedSkill,
                                    project.projectId,
                                    Boolean(checked),
                                  )
                                }
                              />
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
                        {selectedSkill.visibleProviders.map((provider) => (
                          <Badge key={provider} variant="secondary" size="sm">
                            {agentSkillProviderLabel(provider)}
                          </Badge>
                        ))}
                      </div>
                    </div>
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
                  <T>
                    Remove <Var>{selectedSkill.displayName}</Var> (<Var>{selectedSkill.slug}</Var>)
                    from disk? This cannot be undone.
                  </T>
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
    </SettingsPageContainer>
  );
}

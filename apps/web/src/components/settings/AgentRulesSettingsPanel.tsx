import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AGENT_RULE_MAX_BYTES,
  AuthSettingsWriteScope,
  type AgentRuleFileName,
  type AgentRuleTarget,
  type EnvironmentId,
  type GlobalAgentRuleCoordinate,
  type GlobalAgentRuleSummary,
  type GlobalAgentRuleTarget,
  type ListAgentRulesResult,
  type ProjectAgentRuleGroup,
  type ProjectId,
  type ReadAgentRuleResult,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowLeftRightIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  Edit3Icon,
  EyeIcon,
  FilePlus2Icon,
  FileTextIcon,
  FolderIcon,
  InfoIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  SearchIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { toastManager } from "../ui/toast";
import {
  agentRuleDraftKey,
  deleteAgentRuleDraft,
  getAgentRuleDraft,
  getLastSelectedAgentRuleTarget,
  reconcileAgentRuleDraftAfterSave,
  setAgentRuleDraft,
  setLastSelectedAgentRuleTarget,
  useAgentRuleDrafts,
  type AgentRuleInspectorMode,
} from "./agentRulesDraftStore";
import {
  ALL_GLOBAL_RULE_COORDINATES,
  CLAUDE_AGENTS_POINTER_CONTENT,
  agentRuleProviderLabel,
  agentRuleTargetKey,
  computeGlobalRuleConsistency,
  defaultSyncTargetsForSource,
  exceedsAgentRuleMaxBytes,
  filterProjectRuleGroups,
  findGlobalRuleSummary,
  formatGlobalAgentRuleTargetLabel,
  formatGlobalCoordinateLabel,
  formatRuleSize,
  globalRuleCoordinateKey,
  isSameAgentRuleTarget,
  parseAgentRuleError,
  resolveInitialAgentRuleTarget,
  utf8ByteLength,
  type GlobalRuleConsistencyStatus,
  type ParsedAgentRuleError,
} from "./agentRulesLogic";
import { SettingsPageContainer } from "./settingsLayout";

const AGENTS_RULE_FILE: AgentRuleFileName = "AGENTS.md";

interface SyncErrorState {
  readonly message: string;
  readonly syncedTargets: ReadonlyArray<GlobalAgentRuleTarget>;
  readonly failedTargets: ReadonlyArray<GlobalAgentRuleTarget>;
}

interface SyncConflictState {
  readonly conflictingTargets: ReadonlyArray<string>;
  readonly syncedTargets: ReadonlyArray<GlobalAgentRuleTarget>;
}

export interface AgentRulesSettingsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly initialProjectId?: ProjectId | undefined;
  readonly initialFile?: AgentRuleFileName | undefined;
}

export function AgentRulesSettingsPanel({
  environmentId,
  initialProjectId,
  initialFile,
}: AgentRulesSettingsPanelProps) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);

  const canReadRules = useAtomValue(serverEnvironment.listAgentRules.permissionAtom(environmentId));
  const canWriteProjectRules = useAtomValue(
    serverEnvironment.writeAgentRule.permissionAtom(environmentId),
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canSyncPermission = useAtomValue(
    serverEnvironment.syncGlobalAgentRules.permissionAtom(environmentId),
  );
  const canWriteGlobalRules = canWriteProjectRules && canWriteSettings;
  const canSyncGlobalRules = canSyncPermission && canWriteProjectRules;

  const listRulesCommand = useAtomCommand(serverEnvironment.listAgentRules, {
    label: "list agent rules",
    reportFailure: false,
  });
  const readRuleCommand = useAtomCommand(serverEnvironment.readAgentRule, {
    label: "read agent rule",
    reportFailure: false,
  });
  const writeRuleCommand = useAtomCommand(serverEnvironment.writeAgentRule, {
    label: "write agent rule",
    reportFailure: false,
  });
  const syncGlobalRulesCommand = useAtomCommand(serverEnvironment.syncGlobalAgentRules, {
    label: "sync global agent rules",
    reportFailure: false,
  });

  const drafts = useAgentRuleDrafts();

  const [rulesList, setRulesList] = useState<ListAgentRulesResult | null>(null);
  const [listReloadNonce, setListReloadNonce] = useState(0);
  const [settledListKey, setSettledListKey] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [autoExpandedArchived, setAutoExpandedArchived] = useState(false);
  const [projectQuery, setProjectQuery] = useState("");

  const [selectedTarget, setSelectedTarget] = useState<AgentRuleTarget | null>(() =>
    initialProjectId !== undefined
      ? {
          scope: "project",
          projectId: initialProjectId,
          file: initialFile ?? "AGENTS.md",
        }
      : getLastSelectedAgentRuleTarget(environmentId),
  );
  const [antigravityFile, setAntigravityFile] = useState<"AGENTS.md" | "GEMINI.md">(() => {
    const initialTarget =
      initialProjectId !== undefined ? null : getLastSelectedAgentRuleTarget(environmentId);
    return initialTarget?.scope === "global" &&
      initialTarget.provider === "antigravity" &&
      (initialTarget.file === "AGENTS.md" || initialTarget.file === "GEMINI.md")
      ? initialTarget.file
      : "AGENTS.md";
  });
  const [inspectorMode, setInspectorMode] = useState<AgentRuleInspectorMode>(() => {
    const initialTarget: AgentRuleTarget | null =
      initialProjectId !== undefined
        ? {
            scope: "project",
            projectId: initialProjectId,
            file: initialFile ?? "AGENTS.md",
          }
        : getLastSelectedAgentRuleTarget(environmentId);
    return (
      (initialTarget ? getAgentRuleDraft(environmentId, initialTarget)?.editorMode : undefined) ??
      "preview"
    );
  });
  const [loadedRule, setLoadedRule] = useState<ReadAgentRuleResult | null>(null);
  const [ruleReloadNonce, setRuleReloadNonce] = useState(0);
  const [settledRuleKey, setSettledRuleKey] = useState<string | null>(null);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [saveConflictDetected, setSaveConflictDetected] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pointerCreatingProjectId, setPointerCreatingProjectId] = useState<ProjectId | null>(null);
  const mountedRef = useRef(true);
  const activeContextRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly target: AgentRuleTarget | null;
  }>({ environmentId, target: selectedTarget });

  const [syncOpen, setSyncOpen] = useState(false);
  const [syncSource, setSyncSource] = useState<GlobalAgentRuleCoordinate>({
    provider: "codex",
    file: "AGENTS.md",
  });
  const [syncTargetKeys, setSyncTargetKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [syncing, setSyncing] = useState(false);
  const [syncConflictState, setSyncConflictState] = useState<SyncConflictState | null>(null);
  const [syncError, setSyncError] = useState<SyncErrorState | null>(null);

  const initialRouteKey =
    initialProjectId !== undefined ? `${initialProjectId}:${initialFile ?? "AGENTS.md"}` : null;
  const [seenInitialRouteKey, setSeenInitialRouteKey] = useState(initialRouteKey);
  if (seenInitialRouteKey !== initialRouteKey) {
    setSeenInitialRouteKey(initialRouteKey);
    if (initialProjectId !== undefined) {
      const nextTarget: AgentRuleTarget = {
        scope: "project",
        projectId: initialProjectId,
        file: initialFile ?? "AGENTS.md",
      };
      setSelectedTarget(nextTarget);
      setSaveConflictDetected(false);
      setRuleError(null);
      setAutoExpandedArchived(false);
      setInspectorMode(getAgentRuleDraft(environmentId, nextTarget)?.editorMode ?? "preview");
    }
  }

  const currentListKey = canReadRules
    ? `${environmentId}:${includeArchived ? "1" : "0"}:${listReloadNonce}`
    : null;
  const listLoading = currentListKey !== null && settledListKey !== currentListKey;

  const currentRuleKey =
    canReadRules && selectedTarget !== null
      ? `${environmentId}:${agentRuleTargetKey(selectedTarget)}:${ruleReloadNonce}`
      : null;
  const ruleLoading = currentRuleKey !== null && settledRuleKey !== currentRuleKey;

  const formatBaseRuleErrorMessage = (parsed: ParsedAgentRuleError): string => {
    const hasSynced = (parsed.syncedTargets?.length ?? 0) > 0;
    const hasFailed = (parsed.failedTargets?.length ?? 0) > 0;
    if (hasSynced && hasFailed) {
      return gt("Sync partially completed. Some target rule files could not be updated.");
    }
    switch (parsed.code) {
      case "file-too-large":
        return gt("Rule file exceeds the {limit} size limit.", {
          limit: formatRuleSize(parsed.maxBytes ?? AGENT_RULE_MAX_BYTES),
        });
      case "conflict":
        return gt("This file was modified externally since you loaded it.");
      case "source-empty":
        return gt("The selected source rule file is empty or has not been created yet.");
      case "project-not-found":
        return gt("Project not found or was removed.");
      case "project-root-missing":
        return gt("The project directory does not exist on disk.");
      case "not-a-file":
        return gt("The target path is not a regular file.");
      case "path-escape":
        return gt("Refused to access a rule file outside its allowed directory.");
      case "invalid-target":
        return gt("Invalid rule target.");
      case "sync-overwrite-blocked":
        return gt("One or more target rule files contain different content.");
      case "io-failed":
        return gt("Could not read or write the rule file on disk.");
    }
  };

  const formatRuleErrorMessage = (error: unknown): string => {
    const parsed: ParsedAgentRuleError | null = parseAgentRuleError(error);
    if (parsed !== null) {
      const base = formatBaseRuleErrorMessage(parsed);
      const details: string[] = [];
      if (parsed.syncedTargets && parsed.syncedTargets.length > 0) {
        details.push(
          gt("Synced: {targets}", {
            targets: parsed.syncedTargets.map(formatGlobalAgentRuleTargetLabel).join(", "),
          }),
        );
      }
      if (parsed.failedTargets && parsed.failedTargets.length > 0) {
        details.push(
          gt("Failed / not synced: {targets}", {
            targets: parsed.failedTargets.map(formatGlobalAgentRuleTargetLabel).join(", "),
          }),
        );
      }
      return details.length > 0 ? `${base} ${details.join(" ")}` : base;
    }
    return (
      (error instanceof Error ? thrownErrorMessage(error, m) : null) ??
      gt("Could not complete the rule operation.")
    );
  };

  const invokeListRules = useEffectEvent(
    (targetEnvironmentId: EnvironmentId, nextIncludeArchived: boolean) =>
      listRulesCommand({
        environmentId: targetEnvironmentId,
        input: { includeArchived: nextIncludeArchived },
      }),
  );

  const handleRulesListLoaded = useEffectEvent(
    (
      nextIncludeArchived: boolean,
      requestKey: string,
      result: Awaited<ReturnType<typeof listRulesCommand>>,
    ) => {
      setSettledListKey(requestKey);
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        setListError(formatRuleErrorMessage(squashAtomCommandFailure(result)));
        return;
      }
      setListError(null);
      const data = result.value;
      setRulesList(data);

      if (
        initialProjectId !== undefined &&
        !nextIncludeArchived &&
        !autoExpandedArchived &&
        !data.projectRules.some((group) => group.projectId === initialProjectId)
      ) {
        setAutoExpandedArchived(true);
        setIncludeArchived(true);
        return;
      }

      if (selectedTarget === null) {
        const resolved = resolveInitialAgentRuleTarget({
          globalRules: data.globalRules,
          projectRules: data.projectRules,
          requestedProjectId: initialProjectId,
          requestedFile: initialFile,
        });
        setSelectedTarget(resolved);
        const existingDraft = getAgentRuleDraft(environmentId, resolved);
        if (existingDraft !== undefined) {
          setInspectorMode(existingDraft.editorMode);
        }
      }
    },
  );

  const invokeReadRule = useEffectEvent(
    (targetEnvironmentId: EnvironmentId, target: AgentRuleTarget) =>
      readRuleCommand({
        environmentId: targetEnvironmentId,
        input: { target },
      }),
  );

  const handleRuleContentLoaded = useEffectEvent(
    (requestKey: string, result: Awaited<ReturnType<typeof readRuleCommand>>) => {
      setSettledRuleKey(requestKey);
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        setLoadedRule(null);
        setSaveConflictDetected(false);
        setRuleError(formatRuleErrorMessage(squashAtomCommandFailure(result)));
        return;
      }
      setRuleError(null);
      setSaveConflictDetected(false);
      setLoadedRule(result.value);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches agent rule inventory from server when environment, archive filter, or reload nonce changes
  useEffect(() => {
    if (!canReadRules || currentListKey === null) return;
    let cancelled = false;
    void invokeListRules(environmentId, includeArchived).then((result) => {
      if (cancelled) return;
      handleRulesListLoaded(includeArchived, currentListKey, result);
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, includeArchived, canReadRules, currentListKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifecycle to prevent updating state after unmount during async saves
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remembers last selected target per environment and fetches its contents from server
  useEffect(() => {
    activeContextRef.current = { environmentId, target: selectedTarget };
    if (selectedTarget !== null) {
      setLastSelectedAgentRuleTarget(environmentId, selectedTarget);
    }
    if (!canReadRules || selectedTarget === null || currentRuleKey === null) return;
    let cancelled = false;
    void invokeReadRule(environmentId, selectedTarget).then((result) => {
      if (cancelled) return;
      handleRuleContentLoaded(currentRuleKey, result);
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, selectedTarget, canReadRules, currentRuleKey]);

  const currentLoadedRule =
    loadedRule !== null &&
    selectedTarget !== null &&
    isSameAgentRuleTarget(loadedRule.target, selectedTarget)
      ? loadedRule
      : null;
  const selectedDraftEntry =
    selectedTarget !== null
      ? drafts.get(agentRuleDraftKey(environmentId, selectedTarget))
      : undefined;
  const draft =
    selectedDraftEntry !== undefined
      ? selectedDraftEntry.draftContent
      : (currentLoadedRule?.content ?? "");
  const isDirty = selectedDraftEntry !== undefined;
  const hasStoredDraftDiskMismatch =
    currentLoadedRule !== null &&
    selectedDraftEntry !== undefined &&
    selectedDraftEntry.baseContentHash !== currentLoadedRule.contentHash;
  const conflictDetected = saveConflictDetected || hasStoredDraftDiskMismatch;
  const draftBytes = utf8ByteLength(draft);
  const isOverMaxBytes = exceedsAgentRuleMaxBytes(draft);
  const canWriteCurrentTarget =
    selectedTarget === null
      ? false
      : selectedTarget.scope === "global"
        ? canWriteGlobalRules
        : canWriteProjectRules;
  const isPointerCreatingCurrentTarget =
    pointerCreatingProjectId !== null &&
    selectedTarget?.scope === "project" &&
    selectedTarget.projectId === pointerCreatingProjectId &&
    selectedTarget.file === "CLAUDE.md";
  const isWriteInFlightForCurrentTarget = saving || isPointerCreatingCurrentTarget;

  const handleInspectorModeChange = (nextMode: AgentRuleInspectorMode) => {
    setInspectorMode(nextMode);
    if (selectedTarget !== null && selectedDraftEntry !== undefined) {
      setAgentRuleDraft(environmentId, selectedTarget, {
        ...selectedDraftEntry,
        editorMode: nextMode,
      });
    }
  };

  const applyTargetSelection = (target: AgentRuleTarget, mode?: AgentRuleInspectorMode) => {
    if (target.scope === "global" && target.provider === "antigravity") {
      if (target.file === "AGENTS.md" || target.file === "GEMINI.md") {
        setAntigravityFile(target.file);
      }
    }
    if (isSameAgentRuleTarget(selectedTarget, target)) {
      if (mode !== undefined) handleInspectorModeChange(mode);
      return;
    }
    setLastSelectedAgentRuleTarget(environmentId, target);
    setSelectedTarget(target);
    setSaveConflictDetected(false);
    setRuleError(null);
    const existingDraft = getAgentRuleDraft(environmentId, target);
    setInspectorMode(mode ?? existingDraft?.editorMode ?? "preview");
  };

  const handleSave = async (options?: { readonly forceOverwrite?: boolean }) => {
    if (
      selectedTarget === null ||
      !canWriteCurrentTarget ||
      isWriteInFlightForCurrentTarget ||
      ruleLoading ||
      isOverMaxBytes
    ) {
      return;
    }
    const saveEnvironmentId = environmentId;
    const targetToSave = selectedTarget;
    const contentToSave = draft;
    setSaving(true);
    setRuleError(null);
    const expectedContentHash = options?.forceOverwrite
      ? undefined
      : selectedDraftEntry !== undefined
        ? selectedDraftEntry.baseContentHash
        : (currentLoadedRule?.contentHash ?? null);
    const result = await writeRuleCommand({
      environmentId: saveEnvironmentId,
      input: {
        target: targetToSave,
        content: contentToSave,
        ...(expectedContentHash !== undefined ? { expectedContentHash } : {}),
      },
    });
    const isStillMounted = mountedRef.current;
    const isStillOnSavedTarget =
      isStillMounted &&
      activeContextRef.current.environmentId === saveEnvironmentId &&
      isSameAgentRuleTarget(activeContextRef.current.target, targetToSave);
    if (isStillMounted) {
      setSaving(false);
    }
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const failure = squashAtomCommandFailure(result);
      const parsed = parseAgentRuleError(failure);
      if (parsed?.code === "conflict") {
        if (isStillOnSavedTarget) {
          setSaveConflictDetected(true);
        }
        return;
      }
      const message = formatRuleErrorMessage(failure);
      if (isStillOnSavedTarget) {
        setRuleError(message);
      }
      toastManager.add({
        type: "error",
        title: gt("Could not save rule file"),
        description: message,
      });
      return;
    }
    const saved = result.value;
    reconcileAgentRuleDraftAfterSave(
      saveEnvironmentId,
      targetToSave,
      contentToSave,
      saved.contentHash,
    );
    if (isStillOnSavedTarget) {
      setSaveConflictDetected(false);
      setLoadedRule({
        target: saved.target,
        displayPath: saved.displayPath,
        exists: true,
        content: contentToSave,
        sizeBytes: saved.sizeBytes,
        lineCount: saved.lineCount,
        updatedAt: saved.updatedAt,
        contentHash: saved.contentHash,
      });
    }
    toastManager.add({
      type: "success",
      title: gt("Rule file saved"),
      description: saved.displayPath,
    });
    if (isStillMounted) {
      setListReloadNonce((n) => n + 1);
    }
  };

  const handleAddClaudePointer = async (group: ProjectAgentRuleGroup) => {
    if (!canWriteProjectRules || pointerCreatingProjectId !== null) return;
    const pointerEnvironmentId = environmentId;
    const target: AgentRuleTarget = {
      scope: "project",
      projectId: group.projectId,
      file: "CLAUDE.md",
    };
    if (getAgentRuleDraft(pointerEnvironmentId, target) !== undefined) return;
    setPointerCreatingProjectId(group.projectId);
    const result = await writeRuleCommand({
      environmentId: pointerEnvironmentId,
      input: {
        target,
        content: CLAUDE_AGENTS_POINTER_CONTENT,
        expectedContentHash: null,
      },
    });
    const isStillMounted = mountedRef.current;
    if (isStillMounted) {
      setPointerCreatingProjectId(null);
    }
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const message = formatRuleErrorMessage(squashAtomCommandFailure(result));
      toastManager.add({
        type: "error",
        title: gt("Could not create CLAUDE.md pointer"),
        description: message,
      });
      return;
    }
    const saved = result.value;
    reconcileAgentRuleDraftAfterSave(
      pointerEnvironmentId,
      target,
      CLAUDE_AGENTS_POINTER_CONTENT,
      saved.contentHash,
    );
    const preservedNewDraft = getAgentRuleDraft(pointerEnvironmentId, target) !== undefined;
    const isStillOnPointerTarget =
      isStillMounted &&
      activeContextRef.current.environmentId === pointerEnvironmentId &&
      isSameAgentRuleTarget(activeContextRef.current.target, target);
    if (isStillOnPointerTarget) {
      setSaveConflictDetected(false);
      setLoadedRule({
        target: saved.target,
        displayPath: saved.displayPath,
        exists: true,
        content: CLAUDE_AGENTS_POINTER_CONTENT,
        sizeBytes: saved.sizeBytes,
        lineCount: saved.lineCount,
        updatedAt: saved.updatedAt,
        contentHash: saved.contentHash,
      });
    }
    toastManager.add({
      type: "success",
      title: gt("CLAUDE.md pointer created"),
      description: gt("Created {project} CLAUDE.md pointing to @AGENTS.md.", {
        project: group.projectTitle,
      }),
    });
    if (!isStillMounted) return;
    setListReloadNonce((n) => n + 1);
    const activeTarget = activeContextRef.current.target;
    const isActiveTargetDirty =
      activeTarget !== null &&
      getAgentRuleDraft(activeContextRef.current.environmentId, activeTarget) !== undefined;
    if (!isActiveTargetDirty && !preservedNewDraft) {
      applyTargetSelection(target, "preview");
      setRuleReloadNonce((n) => n + 1);
    }
  };

  const globalRules = rulesList?.globalRules ?? [];
  const projectRules = rulesList?.projectRules ?? [];

  const nonEmptyGlobalSources = ALL_GLOBAL_RULE_COORDINATES.filter((coordinate) => {
    const summary = findGlobalRuleSummary(globalRules, coordinate.provider, coordinate.file);
    return summary !== null && summary.exists && summary.sizeBytes > 0;
  });

  const openSyncDialog = () => {
    if (!canSyncGlobalRules || nonEmptyGlobalSources.length === 0) return;
    const preferredSource =
      selectedTarget?.scope === "global" &&
      nonEmptyGlobalSources.some(
        (candidate) =>
          candidate.provider === selectedTarget.provider && candidate.file === selectedTarget.file,
      )
        ? { provider: selectedTarget.provider, file: selectedTarget.file }
        : nonEmptyGlobalSources[0]!;
    setSyncSource(preferredSource);
    setSyncTargetKeys(
      new Set(defaultSyncTargetsForSource(preferredSource).map(globalRuleCoordinateKey)),
    );
    setSyncConflictState(null);
    setSyncError(null);
    setSyncOpen(true);
  };

  const handleSyncSourceChange = (nextSource: GlobalAgentRuleCoordinate) => {
    setSyncSource(nextSource);
    setSyncTargetKeys(
      new Set(defaultSyncTargetsForSource(nextSource).map(globalRuleCoordinateKey)),
    );
    setSyncConflictState(null);
    setSyncError(null);
  };

  const toggleSyncTarget = (coordinate: GlobalAgentRuleCoordinate, checked: boolean) => {
    const key = globalRuleCoordinateKey(coordinate);
    setSyncTargetKeys((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
    setSyncConflictState(null);
    setSyncError(null);
  };

  const refreshAfterSyncTargets = (
    affectedTargets: ReadonlyArray<Pick<GlobalAgentRuleCoordinate, "provider" | "file">>,
  ) => {
    setListReloadNonce((n) => n + 1);
    const activeTarget = activeContextRef.current.target;
    if (
      activeTarget?.scope === "global" &&
      affectedTargets.some(
        (target) => target.provider === activeTarget.provider && target.file === activeTarget.file,
      )
    ) {
      setRuleReloadNonce((n) => n + 1);
    }
  };

  const executeGlobalSync = async (overwriteNonEmpty: boolean) => {
    if (!canSyncGlobalRules || syncing) return;
    const targets = ALL_GLOBAL_RULE_COORDINATES.filter(
      (coordinate) =>
        (coordinate.provider !== syncSource.provider || coordinate.file !== syncSource.file) &&
        syncTargetKeys.has(globalRuleCoordinateKey(coordinate)),
    );
    if (targets.length === 0) return;

    setSyncing(true);
    setSyncError(null);
    const result = await syncGlobalRulesCommand({
      environmentId,
      input: {
        sourceProvider: syncSource.provider,
        sourceFile: syncSource.file,
        targets,
        overwriteNonEmpty,
      },
    });
    if (!mountedRef.current) return;
    setSyncing(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        setSyncConflictState(null);
        setSyncError({
          message: gt(
            "Sync was interrupted before completing. Some target rule files may have been updated; the list has been refreshed.",
          ),
          syncedTargets: [],
          failedTargets: [],
        });
        refreshAfterSyncTargets(targets);
        return;
      }
      const failure = squashAtomCommandFailure(result);
      const parsed = parseAgentRuleError(failure);
      if (parsed?.code === "sync-overwrite-blocked") {
        const syncedTargets = parsed.syncedTargets ?? [];
        setSyncConflictState({
          conflictingTargets:
            parsed.conflictingTargets && parsed.conflictingTargets.length > 0
              ? parsed.conflictingTargets
              : targets.map(globalRuleCoordinateKey),
          syncedTargets,
        });
        if (syncedTargets.length > 0) {
          refreshAfterSyncTargets(syncedTargets);
        }
        return;
      }
      const syncedTargets = parsed?.syncedTargets ?? [];
      const failedTargets = parsed?.failedTargets ?? [];
      setSyncConflictState(null);
      setSyncError({
        message:
          parsed !== null ? formatBaseRuleErrorMessage(parsed) : formatRuleErrorMessage(failure),
        syncedTargets,
        failedTargets,
      });
      if (syncedTargets.length > 0) {
        refreshAfterSyncTargets(syncedTargets);
      }
      return;
    }

    const updatedCount = result.value.updatedTargets.length;
    setSyncOpen(false);
    setSyncConflictState(null);
    toastManager.add({
      type: "success",
      title: gt("Global rules synced"),
      description: gt("Updated {count} target rule files from {source}.", {
        count: updatedCount,
        source: `${agentRuleProviderLabel(syncSource.provider)} (${syncSource.file})`,
      }),
    });
    refreshAfterSyncTargets(targets);
  };

  const displayedGlobalCards: ReadonlyArray<GlobalAgentRuleCoordinate> = [
    { provider: "codex", file: "AGENTS.md" },
    { provider: "antigravity", file: antigravityFile },
    { provider: "claudeAgent", file: "CLAUDE.md" },
  ];
  const consistency = computeGlobalRuleConsistency(globalRules, displayedGlobalCards);
  const filteredProjects = filterProjectRuleGroups(projectRules, projectQuery);

  const selectedProjectGroup =
    selectedTarget?.scope === "project"
      ? (projectRules.find((group) => group.projectId === selectedTarget.projectId) ?? null)
      : null;

  const selectedOwnershipLabel =
    selectedTarget === null
      ? null
      : selectedTarget.scope === "global"
        ? gt("Global · {provider}", { provider: agentRuleProviderLabel(selectedTarget.provider) })
        : gt("Project · {project}", {
            project: selectedProjectGroup?.projectTitle ?? selectedTarget.projectId,
          });

  const syncSourceSummary = findGlobalRuleSummary(
    globalRules,
    syncSource.provider,
    syncSource.file,
  );
  const syncCandidateTargets = ALL_GLOBAL_RULE_COORDINATES.filter(
    (coordinate) =>
      coordinate.provider !== syncSource.provider || coordinate.file !== syncSource.file,
  );

  if (!canReadRules) {
    return (
      <SettingsPageContainer width="expanded">
        <section
          data-testid="agent-rules-no-read-permission"
          className="flex flex-col gap-2 rounded-xl border border-border bg-card p-6 text-sm"
        >
          <div className="flex items-center gap-2 font-medium text-foreground">
            <AlertTriangleIcon aria-hidden className="size-4 text-warning" />
            <T>Filesystem read permission required</T>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            <T>
              This connection lacks filesystem read permission, so global and project rule files
              cannot be inspected.
            </T>
          </p>
        </section>
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer width="expanded" className="gap-6 pb-8">
      {/* Top: Global Personalization */}
      <section data-testid="agent-rules-global-section" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-base font-semibold text-foreground">
              <T>Global personalization</T>
            </h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>
                Changes take effect in new threads. Antigravity automatically syncs
                ~/.gemini/AGENTS.md on the next session start.
              </T>
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={listLoading}
              data-testid="agent-rules-refresh"
              onClick={() => {
                setListReloadNonce((n) => n + 1);
                if (selectedTarget !== null) {
                  setRuleReloadNonce((n) => n + 1);
                }
              }}
            >
              <RefreshCwIcon aria-hidden className="size-3.5" />
              <T>Refresh</T>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={!canSyncGlobalRules || nonEmptyGlobalSources.length === 0}
              data-testid="agent-rules-sync-open"
              onClick={openSyncDialog}
            >
              <ArrowLeftRightIcon aria-hidden className="size-3.5" />
              <T>Sync to other models</T>
            </Button>
          </div>
        </div>

        {listError ? (
          <div
            role="alert"
            data-testid="agent-rules-list-error"
            className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <AlertTriangleIcon aria-hidden className="size-4 shrink-0" />
            <span>{listError}</span>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {displayedGlobalCards.map((coordinate) => {
            const summary = findGlobalRuleSummary(
              globalRules,
              coordinate.provider,
              coordinate.file,
            );
            const target: AgentRuleTarget = {
              scope: "global",
              provider: coordinate.provider,
              file: coordinate.file,
            };
            const selected = isSameAgentRuleTarget(selectedTarget, target);
            const cardConsistency =
              consistency.statusByKey.get(globalRuleCoordinateKey(coordinate)) ?? "missing";
            const hasDraft = drafts.has(agentRuleDraftKey(environmentId, target));
            const antigravityDraftFiles =
              coordinate.provider === "antigravity"
                ? {
                    "AGENTS.md": drafts.has(
                      agentRuleDraftKey(environmentId, {
                        scope: "global",
                        provider: "antigravity",
                        file: "AGENTS.md",
                      }),
                    ),
                    "GEMINI.md": drafts.has(
                      agentRuleDraftKey(environmentId, {
                        scope: "global",
                        provider: "antigravity",
                        file: "GEMINI.md",
                      }),
                    ),
                  }
                : undefined;

            return (
              <GlobalRuleCard
                key={coordinate.provider}
                coordinate={coordinate}
                summary={summary}
                selected={selected}
                hasDraft={hasDraft}
                antigravityDraftFiles={antigravityDraftFiles}
                consistency={cardConsistency}
                timestampFormat={timestampFormat}
                antigravityFile={antigravityFile}
                onSelect={() => applyTargetSelection(target)}
                onSwitchAntigravityFile={(nextFile) => {
                  setAntigravityFile(nextFile);
                  applyTargetSelection({
                    scope: "global",
                    provider: "antigravity",
                    file: nextFile,
                  });
                }}
              />
            );
          })}
        </div>
      </section>

      {/* Bottom split: Project Rules list (left) + Markdown Preview / Edit Inspector (right) */}
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <section
          data-testid="agent-rules-projects-section"
          className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              <T>Project rules</T>
            </h3>
            <span className="text-xs text-muted-foreground tabular-nums">
              {filteredProjects.length}
            </span>
          </div>

          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              data-testid="agent-rules-project-search"
              size="sm"
              value={projectQuery}
              onChange={(event) => setProjectQuery(event.currentTarget.value)}
              placeholder={gt("Filter projects by name or path")}
              aria-label={gt("Filter projects by name or path")}
            />
          </InputGroup>

          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              data-testid="agent-rules-include-archived"
              checked={includeArchived}
              onCheckedChange={(checked) => setIncludeArchived(Boolean(checked))}
            />
            <span>
              <T>Show archived projects</T>
            </span>
          </label>

          {filteredProjects.length === 0 ? (
            <div
              data-testid="agent-rules-projects-empty"
              className="rounded-lg border border-dashed border-border/80 px-3 py-6 text-center text-xs text-muted-foreground"
            >
              {projectRules.length === 0 ? (
                <T>No projects registered in this environment yet.</T>
              ) : (
                <T>No projects match your filter.</T>
              )}
            </div>
          ) : (
            <ul className="flex max-h-[34rem] flex-col gap-2 overflow-y-auto pe-0.5">
              {filteredProjects.map((group) => {
                const agentsFile = group.files.find((file) => file.file === "AGENTS.md");
                const claudeFile = group.files.find((file) => file.file === "CLAUDE.md");
                const claudeTarget: AgentRuleTarget = {
                  scope: "project",
                  projectId: group.projectId,
                  file: "CLAUDE.md",
                };
                const hasClaudeDraft = drafts.has(agentRuleDraftKey(environmentId, claudeTarget));
                const canAddClaudePointer =
                  Boolean(agentsFile?.exists) && !claudeFile?.exists && !hasClaudeDraft;

                return (
                  <li
                    key={group.projectId}
                    data-testid={`project-rule-group-${group.projectId}`}
                    className="flex flex-col gap-2 rounded-lg border border-border/75 bg-background/60 p-2.5"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <FolderIcon
                          aria-hidden
                          className="size-3.5 shrink-0 text-muted-foreground"
                        />
                        <span className="truncate text-xs font-medium text-foreground">
                          {group.projectTitle}
                        </span>
                        {group.archived ? (
                          <Badge variant="secondary" size="sm">
                            <T>Archived</T>
                          </Badge>
                        ) : null}
                      </div>
                      <p className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
                        {group.workspaceRoot}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {group.files.map((fileSummary) => {
                        const target: AgentRuleTarget = {
                          scope: "project",
                          projectId: group.projectId,
                          file: fileSummary.file,
                        };
                        const isSelected = isSameAgentRuleTarget(selectedTarget, target);
                        const hasDraft = drafts.has(agentRuleDraftKey(environmentId, target));
                        return (
                          <button
                            key={fileSummary.file}
                            type="button"
                            data-testid={`project-rule-chip-${group.projectId}-${fileSummary.file}`}
                            data-exists={fileSummary.exists ? "true" : "false"}
                            data-selected={isSelected ? "true" : "false"}
                            data-has-draft={hasDraft ? "true" : "false"}
                            onClick={() => applyTargetSelection(target)}
                            className={cn(
                              "inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              isSelected
                                ? "border-primary bg-primary/12 font-semibold text-foreground"
                                : fileSummary.exists
                                  ? "border-border bg-card text-foreground hover:bg-accent"
                                  : "border-dashed border-border/80 bg-transparent text-muted-foreground hover:border-border hover:text-foreground",
                            )}
                          >
                            <span
                              aria-hidden
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                hasDraft
                                  ? "bg-warning"
                                  : fileSummary.exists
                                    ? "bg-success"
                                    : "bg-muted-foreground/40",
                              )}
                            />
                            <span>{fileSummary.file}</span>
                            {fileSummary.isAgentsPointer ? (
                              <span
                                data-testid={`project-rule-pointer-badge-${group.projectId}`}
                                className="inline-flex items-center gap-0.5 text-primary"
                              >
                                <ArrowRightIcon aria-hidden className="size-2.5" />
                                <span>{AGENTS_RULE_FILE}</span>
                              </span>
                            ) : null}
                            {hasDraft ? (
                              <span
                                data-testid={`project-rule-draft-badge-${group.projectId}-${fileSummary.file}`}
                                className="rounded bg-warning/20 px-1 py-px font-sans text-2xs font-medium text-warning-foreground"
                              >
                                <T>Unsaved</T>
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>

                    {canAddClaudePointer ? (
                      <div className="pt-0.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={!canWriteProjectRules || pointerCreatingProjectId !== null}
                          data-testid={`project-add-claude-pointer-${group.projectId}`}
                          onClick={() => void handleAddClaudePointer(group)}
                        >
                          <FilePlus2Icon aria-hidden className="size-3" />
                          <T>Add Claude pointer</T>
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Right: Markdown Preview / Edit Inspector */}
        <section
          data-testid="agent-rules-inspector"
          className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4 lg:sticky lg:top-4"
        >
          {selectedTarget === null ? (
            <div className="flex min-h-72 flex-col items-center justify-center gap-2 text-center text-xs text-muted-foreground">
              <FileTextIcon aria-hidden className="size-6 opacity-60" />
              <p>
                <T>Select a global or project rule file to inspect or edit.</T>
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 pb-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {selectedOwnershipLabel ? (
                      <Badge variant="outline" size="sm">
                        {selectedOwnershipLabel}
                      </Badge>
                    ) : null}
                    <h3 className="font-mono text-sm font-semibold text-foreground">
                      {selectedTarget.file}
                    </h3>
                    {isDirty ? (
                      <Badge variant="warning" size="sm" data-testid="agent-rules-dirty-badge">
                        <T>Unsaved</T>
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground">
                    {currentLoadedRule?.displayPath ? (
                      <span data-testid="agent-rules-display-path" className="truncate font-mono">
                        {currentLoadedRule.displayPath}
                      </span>
                    ) : null}
                    {currentLoadedRule?.exists ? (
                      <span className="tabular-nums">
                        {gt("{size} · {lines} lines", {
                          size: formatRuleSize(currentLoadedRule.sizeBytes),
                          lines: currentLoadedRule.lineCount,
                        })}
                      </span>
                    ) : null}
                    {currentLoadedRule?.updatedAt ? (
                      <span className="tabular-nums">
                        {gt("Updated {time}", {
                          time: formatDateTimeTimestamp(
                            currentLoadedRule.updatedAt,
                            timestampFormat,
                          ),
                        })}
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1 rounded-lg border border-border/80 bg-muted/40 p-0.5">
                  <button
                    type="button"
                    data-testid="agent-rules-mode-preview"
                    aria-pressed={inspectorMode === "preview"}
                    onClick={() => handleInspectorModeChange("preview")}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                      inspectorMode === "preview"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <EyeIcon aria-hidden className="size-3.5" />
                    <T>Preview</T>
                  </button>
                  <button
                    type="button"
                    data-testid="agent-rules-mode-edit"
                    aria-pressed={inspectorMode === "edit"}
                    onClick={() => handleInspectorModeChange("edit")}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                      inspectorMode === "edit"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Edit3Icon aria-hidden className="size-3.5" />
                    <T>Edit</T>
                  </button>
                </div>
              </div>

              {!canWriteCurrentTarget ? (
                <div
                  data-testid="agent-rules-readonly-notice"
                  className="flex items-start gap-2 rounded-lg border border-border/80 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                >
                  <InfoIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    {selectedTarget.scope === "global" ? (
                      <T>
                        Read-only mode. Filesystem write and settings write permissions are required
                        to edit global rules.
                      </T>
                    ) : (
                      <T>
                        Read-only mode. Filesystem write permission is required to edit project
                        rules.
                      </T>
                    )}
                  </span>
                </div>
              ) : null}

              {conflictDetected ? (
                <div
                  role="alert"
                  data-testid="agent-rules-conflict-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2.5 text-xs"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2 text-warning-foreground">
                    <AlertTriangleIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                    <div className="space-y-0.5">
                      <p className="font-medium">
                        <T>File was modified externally</T>
                      </p>
                      <p className="text-muted-foreground">
                        <T>
                          Reload to see the latest content on disk, or overwrite it with your
                          current edits.
                        </T>
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={ruleLoading || saving}
                      data-testid="agent-rules-conflict-reload"
                      onClick={() => {
                        deleteAgentRuleDraft(environmentId, selectedTarget);
                        setSaveConflictDetected(false);
                        setRuleReloadNonce((n) => n + 1);
                        setListReloadNonce((n) => n + 1);
                      }}
                    >
                      <RotateCcwIcon aria-hidden className="size-3" />
                      <T>Reload from disk</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="destructive"
                      disabled={!canWriteCurrentTarget || saving || isOverMaxBytes}
                      data-testid="agent-rules-conflict-overwrite"
                      onClick={() => void handleSave({ forceOverwrite: true })}
                    >
                      <SaveIcon aria-hidden className="size-3" />
                      <T>Overwrite and save</T>
                    </Button>
                  </div>
                </div>
              ) : null}

              {ruleError ? (
                <div
                  role="alert"
                  data-testid="agent-rules-error-banner"
                  className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  <AlertTriangleIcon aria-hidden className="size-4 shrink-0" />
                  <span>{ruleError}</span>
                </div>
              ) : null}

              {ruleLoading ? (
                <div className="flex min-h-64 items-center justify-center text-xs text-muted-foreground">
                  <T>Loading rule file...</T>
                </div>
              ) : inspectorMode === "preview" ? (
                !currentLoadedRule?.exists && !isDirty ? (
                  <div
                    data-testid="agent-rules-empty-preview"
                    className="flex min-h-64 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border/80 bg-muted/20 px-4 py-8 text-center"
                  >
                    <FileTextIcon aria-hidden className="size-6 text-muted-foreground/70" />
                    <div className="space-y-1">
                      <p className="text-sm font-medium text-foreground">
                        <T>Rule file not created yet</T>
                      </p>
                      <p className="text-xs text-muted-foreground">
                        <T>Create this file to customize instructions for your agents.</T>
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      disabled={!canWriteCurrentTarget}
                      data-testid="agent-rules-create-button"
                      onClick={() => handleInspectorModeChange("edit")}
                    >
                      <FilePlus2Icon aria-hidden className="size-3.5" />
                      <T>Create file</T>
                    </Button>
                  </div>
                ) : (
                  <div
                    data-testid="agent-rules-markdown-preview"
                    className="min-h-64 max-h-[34rem] overflow-y-auto rounded-lg border border-border/70 bg-background/60 px-4 py-3 text-sm"
                  >
                    {draft.trim().length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        <T>This rule file is currently empty.</T>
                      </p>
                    ) : (
                      <ChatMarkdown
                        text={draft}
                        cwd={selectedProjectGroup?.workspaceRoot}
                        environmentId={environmentId}
                      />
                    )}
                  </div>
                )
              ) : (
                <div className="flex flex-col gap-3">
                  <textarea
                    data-testid="agent-rules-editor"
                    aria-label={gt("Rule file content")}
                    value={draft}
                    readOnly={!canWriteCurrentTarget}
                    onChange={(event) => {
                      const nextContent = event.currentTarget.value;
                      if (
                        !isWriteInFlightForCurrentTarget &&
                        currentLoadedRule !== null &&
                        nextContent === currentLoadedRule.content
                      ) {
                        deleteAgentRuleDraft(environmentId, selectedTarget);
                        setSaveConflictDetected(false);
                      } else {
                        const baseContentHash =
                          selectedDraftEntry !== undefined
                            ? selectedDraftEntry.baseContentHash
                            : (currentLoadedRule?.contentHash ?? null);
                        setAgentRuleDraft(environmentId, selectedTarget, {
                          draftContent: nextContent,
                          baseContentHash,
                          editorMode: inspectorMode,
                        });
                        if (saveConflictDetected) setSaveConflictDetected(false);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (
                        (event.metaKey || event.ctrlKey) &&
                        event.key.toLowerCase() === "s" &&
                        !event.altKey &&
                        !event.shiftKey
                      ) {
                        event.preventDefault();
                        void handleSave();
                      }
                    }}
                    placeholder={gt("Write Markdown instructions for your coding agents...")}
                    className="min-h-80 max-h-[34rem] w-full resize-y rounded-lg border border-input bg-background px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30 read-only:opacity-75"
                  />

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={cn(
                        "font-mono text-2xs tabular-nums",
                        isOverMaxBytes ? "font-medium text-destructive" : "text-muted-foreground",
                      )}
                    >
                      {isOverMaxBytes
                        ? gt("Exceeds {limit} limit ({size})", {
                            limit: formatRuleSize(AGENT_RULE_MAX_BYTES),
                            size: formatRuleSize(draftBytes),
                          })
                        : gt("{size} / {limit}", {
                            size: formatRuleSize(draftBytes),
                            limit: formatRuleSize(AGENT_RULE_MAX_BYTES),
                          })}
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!isDirty || saving}
                        data-testid="agent-rules-discard"
                        onClick={() => {
                          deleteAgentRuleDraft(environmentId, selectedTarget);
                          setSaveConflictDetected(false);
                          setRuleError(null);
                        }}
                      >
                        <T>Discard changes</T>
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={
                          !canWriteCurrentTarget ||
                          isWriteInFlightForCurrentTarget ||
                          ruleLoading ||
                          isOverMaxBytes ||
                          (!isDirty && currentLoadedRule?.exists === true)
                        }
                        data-testid="agent-rules-save"
                        onClick={() => void handleSave()}
                      >
                        <SaveIcon aria-hidden className="size-3.5" />
                        {saving ? <T>Saving...</T> : <T>Save</T>}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </div>

      {/* Sync to other models Dialog */}
      <Dialog
        open={syncOpen}
        onOpenChange={(open) => {
          setSyncOpen(open);
          if (!open) {
            setSyncConflictState(null);
            setSyncError(null);
          }
        }}
      >
        <DialogPopup data-testid="agent-rules-sync-dialog">
          <DialogHeader>
            <DialogTitle>
              <T>Sync global rules</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Copy one model's global personalization file to other models on this environment.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="space-y-2">
                <p className="text-xs font-medium text-foreground">
                  <T>Source rule file</T>
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {nonEmptyGlobalSources.map((coordinate) => {
                    const key = globalRuleCoordinateKey(coordinate);
                    const active = key === globalRuleCoordinateKey(syncSource);
                    return (
                      <button
                        key={key}
                        type="button"
                        data-testid={`sync-source-${coordinate.provider}-${coordinate.file}`}
                        aria-pressed={active}
                        onClick={() => handleSyncSourceChange(coordinate)}
                        className={cn(
                          "inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                          active
                            ? "border-primary bg-primary/12 font-medium text-foreground"
                            : "border-border bg-background text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <span>{agentRuleProviderLabel(coordinate.provider)}</span>
                        <span className="font-mono text-2xs opacity-80">{coordinate.file}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <p className="text-xs font-medium text-foreground">
                  <T>Target rule files</T>
                </p>
                <div className="flex flex-col gap-1.5">
                  {syncCandidateTargets.map((coordinate) => {
                    const key = globalRuleCoordinateKey(coordinate);
                    const targetSummary = findGlobalRuleSummary(
                      globalRules,
                      coordinate.provider,
                      coordinate.file,
                    );
                    const checked = syncTargetKeys.has(key);
                    const isSameAsSource =
                      Boolean(targetSummary?.exists) &&
                      Boolean(syncSourceSummary?.contentHash) &&
                      targetSummary?.contentHash === syncSourceSummary?.contentHash;
                    const hasDifferentContent =
                      Boolean(targetSummary?.exists) &&
                      (targetSummary?.sizeBytes ?? 0) > 0 &&
                      !isSameAsSource;

                    return (
                      <label
                        key={key}
                        className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-border/80 bg-background/60 px-3 py-2 text-xs"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Checkbox
                            data-testid={`sync-target-${coordinate.provider}-${coordinate.file}`}
                            checked={checked}
                            onCheckedChange={(value) =>
                              toggleSyncTarget(coordinate, Boolean(value))
                            }
                          />
                          <span className="font-medium text-foreground">
                            {agentRuleProviderLabel(coordinate.provider)}
                          </span>
                          <span className="font-mono text-2xs text-muted-foreground">
                            {coordinate.file}
                          </span>
                        </span>
                        {isSameAsSource ? (
                          <Badge variant="success" size="sm">
                            <T>Same content</T>
                          </Badge>
                        ) : hasDifferentContent ? (
                          <Badge variant="warning" size="sm">
                            <T>Different content</T>
                          </Badge>
                        ) : (
                          <Badge variant="secondary" size="sm">
                            <T>Not configured</T>
                          </Badge>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>

              {syncConflictState !== null ? (
                <div
                  role="alert"
                  data-testid="agent-rules-sync-conflict-confirm"
                  className="flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 p-3 text-xs"
                >
                  <div className="flex items-start gap-2 font-medium text-warning-foreground">
                    <AlertTriangleIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                    <span>
                      <T>Confirm overwriting existing target files</T>
                    </span>
                  </div>
                  <p className="text-muted-foreground">
                    <T>
                      The following files already have different content and will be overwritten:
                    </T>
                  </p>
                  <ul className="list-disc space-y-0.5 ps-5 font-mono text-2xs text-foreground">
                    {syncConflictState.conflictingTargets.map((targetLabel) => (
                      <li key={targetLabel}>{formatGlobalCoordinateLabel(targetLabel)}</li>
                    ))}
                  </ul>
                  {syncConflictState.syncedTargets.length > 0 ? (
                    <div
                      data-testid="agent-rules-sync-conflict-synced"
                      className="space-y-1 border-t border-warning/30 pt-2 text-foreground"
                    >
                      <p className="text-2xs font-medium text-muted-foreground">
                        <T>Synced</T>
                      </p>
                      <ul className="list-disc space-y-0.5 ps-5 font-mono text-2xs">
                        {syncConflictState.syncedTargets.map((target) => (
                          <li key={globalRuleCoordinateKey(target)}>
                            {formatGlobalAgentRuleTargetLabel(target)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {syncError ? (
                <div
                  role="alert"
                  data-testid="agent-rules-sync-error"
                  className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
                >
                  <div className="flex items-start gap-2 font-medium">
                    <AlertTriangleIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                    <span>{syncError.message}</span>
                  </div>
                  {syncError.syncedTargets.length > 0 ? (
                    <div
                      data-testid="agent-rules-sync-error-synced"
                      className="space-y-1 ps-6 text-foreground"
                    >
                      <p className="text-2xs font-medium text-muted-foreground">
                        <T>Synced</T>
                      </p>
                      <ul className="list-disc space-y-0.5 ps-4 font-mono text-2xs">
                        {syncError.syncedTargets.map((target) => (
                          <li key={globalRuleCoordinateKey(target)}>
                            {formatGlobalAgentRuleTargetLabel(target)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {syncError.failedTargets.length > 0 ? (
                    <div
                      data-testid="agent-rules-sync-error-failed"
                      className="space-y-1 ps-6 text-destructive"
                    >
                      <p className="text-2xs font-medium">
                        <T>Failed / not synced</T>
                      </p>
                      <ul className="list-disc space-y-0.5 ps-4 font-mono text-2xs">
                        {syncError.failedTargets.map((target) => (
                          <li key={globalRuleCoordinateKey(target)}>
                            {formatGlobalAgentRuleTargetLabel(target)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={syncing}
              onClick={() => setSyncOpen(false)}
            >
              <T>Cancel</T>
            </Button>
            {syncConflictState !== null ? (
              <Button
                type="button"
                variant="destructive"
                disabled={syncing}
                data-testid="agent-rules-sync-confirm-overwrite"
                onClick={() => void executeGlobalSync(true)}
              >
                {syncing ? <T>Syncing...</T> : <T>Overwrite and sync</T>}
              </Button>
            ) : (
              <Button
                type="button"
                variant="default"
                disabled={syncing || syncTargetKeys.size === 0}
                data-testid="agent-rules-sync-submit"
                onClick={() => void executeGlobalSync(false)}
              >
                {syncing ? <T>Syncing...</T> : <T>Sync now</T>}
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}

function GlobalRuleCard(props: {
  readonly coordinate: GlobalAgentRuleCoordinate;
  readonly summary: GlobalAgentRuleSummary | null;
  readonly selected: boolean;
  readonly hasDraft: boolean;
  readonly antigravityDraftFiles?:
    | { readonly "AGENTS.md": boolean; readonly "GEMINI.md": boolean }
    | undefined;
  readonly consistency: GlobalRuleConsistencyStatus;
  readonly timestampFormat: TimestampFormat;
  readonly antigravityFile: "AGENTS.md" | "GEMINI.md";
  readonly onSelect: () => void;
  readonly onSwitchAntigravityFile: (file: "AGENTS.md" | "GEMINI.md") => void;
}) {
  const gt = useGT();
  const exists = props.summary?.exists === true;

  return (
    <div
      data-testid={`global-rule-card-${props.coordinate.provider}`}
      data-selected={props.selected ? "true" : "false"}
      data-has-draft={props.hasDraft ? "true" : "false"}
      data-consistency={props.consistency}
      className={cn(
        "flex flex-col justify-between gap-2.5 rounded-xl border p-3.5 text-left transition-colors",
        props.selected
          ? "border-primary bg-primary/6"
          : "border-border bg-card hover:border-border/80 hover:bg-accent/30",
      )}
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            data-testid={`global-rule-select-${props.coordinate.provider}`}
            onClick={props.onSelect}
            className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left outline-none focus-visible:underline"
          >
            <span className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <span>{agentRuleProviderLabel(props.coordinate.provider)}</span>
              <span className="font-mono text-2xs font-normal text-muted-foreground">
                {props.coordinate.file}
              </span>
            </span>
          </button>

          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
            {props.hasDraft ? (
              <Badge
                variant="warning"
                size="sm"
                data-testid={`global-rule-draft-${props.coordinate.provider}`}
              >
                <T>Unsaved</T>
              </Badge>
            ) : null}
            {props.consistency === "synced" ? (
              <Badge
                variant="success"
                size="sm"
                data-testid={`global-rule-consistency-${props.coordinate.provider}`}
              >
                <CheckCircle2Icon aria-hidden className="size-3" />
                <T>Synced</T>
              </Badge>
            ) : props.consistency === "differs" ? (
              <Badge
                variant="warning"
                size="sm"
                data-testid={`global-rule-consistency-${props.coordinate.provider}`}
              >
                <T>Differs</T>
              </Badge>
            ) : exists ? (
              <Badge
                variant="secondary"
                size="sm"
                data-testid={`global-rule-consistency-${props.coordinate.provider}`}
              >
                <T>Configured</T>
              </Badge>
            ) : (
              <Badge
                variant="outline"
                size="sm"
                data-testid={`global-rule-consistency-${props.coordinate.provider}`}
              >
                <T>Not configured</T>
              </Badge>
            )}
          </div>
        </div>

        {props.coordinate.provider === "antigravity" ? (
          <div className="flex items-center gap-1">
            {(["AGENTS.md", "GEMINI.md"] as const).map((file) => {
              const active = props.antigravityFile === file;
              const fileHasDraft = props.antigravityDraftFiles?.[file] === true;
              return (
                <button
                  key={file}
                  type="button"
                  data-testid={`antigravity-file-${file}`}
                  data-has-draft={fileHasDraft ? "true" : "false"}
                  aria-pressed={active}
                  onClick={() => props.onSwitchAntigravityFile(file)}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-2xs transition-colors",
                    active
                      ? "border-primary/60 bg-primary/12 font-medium text-foreground"
                      : "border-border/75 bg-background/60 text-muted-foreground hover:text-foreground",
                  )}
                >
                  {fileHasDraft ? (
                    <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
                  ) : null}
                  <span>{file}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {props.summary?.hasOverride ? (
          <div
            data-testid="codex-override-notice"
            className="inline-flex items-center gap-1 rounded-md border border-warning/40 bg-warning/10 px-2 py-0.5 text-2xs text-warning-foreground"
          >
            <InfoIcon aria-hidden className="size-3 shrink-0" />
            <T>AGENTS.override.md present</T>
          </div>
        ) : null}
      </div>

      <button
        type="button"
        onClick={props.onSelect}
        className="flex cursor-pointer flex-col gap-1 border-t border-border/60 pt-2 text-left outline-none"
      >
        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
          <span>
            {exists && props.summary
              ? gt("{size} · {lines} lines", {
                  size: formatRuleSize(props.summary.sizeBytes),
                  lines: props.summary.lineCount,
                })
              : gt("Not created yet")}
          </span>
          {props.summary?.updatedAt ? (
            <span className="truncate">
              {formatDateTimeTimestamp(props.summary.updatedAt, props.timestampFormat)}
            </span>
          ) : null}
        </div>
        {props.summary?.displayPath ? (
          <span className="truncate font-mono text-2xs text-muted-foreground/85">
            {props.summary.displayPath}
          </span>
        ) : null}
      </button>
    </div>
  );
}

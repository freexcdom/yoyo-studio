import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  estimateRoleProfileTokens,
  ROLE_PROFILE_INJECT_MAX_CHARS,
  ROLE_PROFILE_MAX_BYTES,
  type EnvironmentId,
  type RoleProfileDocument,
  type RoleProfileKind,
  type ThreadId,
} from "@t3tools/contracts";
import { useLocation, useRouter } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  BotIcon,
  BrainIcon,
  Edit3Icon,
  EyeIcon,
  FilePlus2Icon,
  GitBranchIcon,
  ListPlusIcon,
  LockIcon,
  RefreshCwIcon,
  SaveIcon,
  Settings2Icon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { useServerConfigs, useThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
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
import { toastManager } from "../ui/toast";
import { appendWorktreeDelegateProtocol } from "../chat/worktreeDelegateHandoff";
import { isLatchedStandaloneRoomsWindow, isStandaloneRoomsLocation } from "../rooms/roomsEntrance";
import {
  closeRoleProfileDialog,
  roleProfileDialogAtom,
  type RoleProfileDialogRequest,
} from "./roleProfileDialogState";
import {
  buildRoleProfileTemplate,
  exceedsRoleProfileInjectLimit,
  exceedsRoleProfileMaxBytes,
  formatRoleProfileSize,
  parseRoleProfileError,
  roleProfileDocKey,
  roleProfileFileName,
  roleProfileThreadKey,
  utf8RoleProfileByteLength,
} from "./roleProfileLogic";

export interface RoleProfileDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle?: string | undefined;
  readonly initialKind?: RoleProfileKind | undefined;
  readonly onOpenThreadSettings?: (() => void) | undefined;
}

type EditorViewMode = "edit" | "preview";

interface RoleProfileDraftEntry {
  readonly content: string;
  readonly baseHash: string | null;
  readonly revision: number;
}

interface PendingDeleteTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly kind: RoleProfileKind;
  readonly expectedHash: string;
}

const ROLE_PROFILE_KINDS: readonly RoleProfileKind[] = ["soul", "memory"];
const ROLE_PROFILE_MAX_KIB = Math.round(ROLE_PROFILE_MAX_BYTES / 1024);

export function RoleProfileDialog({
  open,
  onOpenChange,
  environmentId,
  threadId,
  threadTitle,
  initialKind = "soul",
  onOpenThreadSettings,
}: RoleProfileDialogProps) {
  const gt = useGT();
  const serverConfigs = useServerConfigs();
  const serverConfig = serverConfigs.get(environmentId);
  const supportsRoleProfiles = serverConfig?.environment.capabilities.roleProfiles === true;
  const supportsRoleProfileAutoDraft =
    serverConfig?.environment.capabilities.roleProfileAutoDraft === true;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const readRoleProfile = useAtomCommand(serverEnvironment.readRoleProfile, {
    label: "read role profile",
    reportFailure: false,
  });
  const writeRoleProfile = useAtomCommand(serverEnvironment.writeRoleProfile, {
    label: "write role profile",
    reportFailure: false,
  });
  const deleteRoleProfile = useAtomCommand(serverEnvironment.deleteRoleProfile, {
    label: "delete role profile",
    reportFailure: false,
  });
  const distillRoleMemory = useAtomCommand(serverEnvironment.distillRoleMemory, {
    label: "distill role memory",
    reportFailure: false,
  });
  const autoDraftRoleSoul = useAtomCommand(serverEnvironment.autoDraftRoleSoul, {
    label: "auto-draft role SOUL.md",
    reportFailure: false,
  });

  const [activeKind, setActiveKind] = useState<RoleProfileKind>(initialKind);
  const [viewMode, setViewMode] = useState<EditorViewMode>("edit");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [settledReadKey, setSettledReadKey] = useState<string | null>(null);
  const [settledBySaveNonceByKey, setSettledBySaveNonceByKey] = useState<
    Readonly<Record<string, number>>
  >({});

  const [loadedByKey, setLoadedByKey] = useState<Readonly<Record<string, RoleProfileDocument>>>({});
  const [writableByThreadKey, setWritableByThreadKey] = useState<Readonly<Record<string, boolean>>>(
    {},
  );
  const [autoDistillByThreadKey, setAutoDistillByThreadKey] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [readErrorsByKey, setReadErrorsByKey] = useState<Readonly<Record<string, string>>>({});
  const [draftsByKey, setDraftsByKey] = useState<Readonly<Record<string, RoleProfileDraftEntry>>>(
    {},
  );
  const draftsRef = useRef<Readonly<Record<string, RoleProfileDraftEntry>>>({});
  const [conflictsByKey, setConflictsByKey] = useState<Readonly<Record<string, number>>>({});
  const [savingByKey, setSavingByKey] = useState<Readonly<Record<string, number>>>({});
  const [deletingByKey, setDeletingByKey] = useState<Readonly<Record<string, number>>>({});
  const [distillingByThreadKey, setDistillingByThreadKey] = useState<
    Readonly<Record<string, number>>
  >({});
  const [autoDraftingByThreadKey, setAutoDraftingByThreadKey] = useState<
    Readonly<Record<string, number>>
  >({});
  const [pendingDeleteTarget, setPendingDeleteTarget] = useState<PendingDeleteTarget | null>(null);
  const pendingDeleteTargetRef = useRef<PendingDeleteTarget | null>(null);

  function updatePendingDeleteTarget(next: PendingDeleteTarget | null) {
    pendingDeleteTargetRef.current = next;
    setPendingDeleteTarget(next);
  }

  const readRequestSeqRef = useRef(0);
  const minValidReadSeqByKeyRef = useRef<Record<string, number>>({});
  const saveRequestSeqRef = useRef(0);
  const latestSaveSeqByKeyRef = useRef<Record<string, number>>({});
  const autoDraftRequestSeqRef = useRef(0);
  const latestAutoDraftSeqByKeyRef = useRef<Record<string, number>>({});
  const docVersionSeqRef = useRef(0);
  const latestDocVersionByKeyRef = useRef<Record<string, number>>({});
  const activeThreadKeyRef = useRef(roleProfileThreadKey(environmentId, threadId));

  function bumpDocVersion(key: string) {
    const next = docVersionSeqRef.current + 1;
    docVersionSeqRef.current = next;
    latestDocVersionByKeyRef.current[key] = next;
  }

  const threadKey = roleProfileThreadKey(environmentId, threadId);
  const soulKey = roleProfileDocKey(environmentId, threadId, "soul");
  const memoryKey = roleProfileDocKey(environmentId, threadId, "memory");
  const activeKey = roleProfileDocKey(environmentId, threadId, activeKind);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks active environment/thread key so late async auto-draft replies are dropped after switching threads
  useEffect(() => {
    activeThreadKeyRef.current = threadKey;
  }, [threadKey]);

  const currentReadKey = open && supportsRoleProfiles ? `${threadKey}:${reloadNonce}` : null;

  const invokeRead = useEffectEvent(
    (targetEnvironmentId: EnvironmentId, targetThreadId: ThreadId) =>
      readRoleProfile({
        environmentId: targetEnvironmentId,
        input: { threadId: targetThreadId },
      }),
  );

  const handleProfileLoaded = useEffectEvent(
    (
      requestKey: string,
      requestSeq: number,
      targetEnvironmentId: EnvironmentId,
      targetThreadId: ThreadId,
      result: Awaited<ReturnType<typeof readRoleProfile>>,
    ) => {
      setSettledReadKey(requestKey);
      const targetThreadKey = roleProfileThreadKey(targetEnvironmentId, targetThreadId);
      const docKeys = ROLE_PROFILE_KINDS.map((kind) => ({
        kind,
        key: roleProfileDocKey(targetEnvironmentId, targetThreadId, kind),
      }));

      setSettledBySaveNonceByKey((previous) => {
        let changed = false;
        const next = { ...previous };
        for (const { key } of docKeys) {
          if (next[key] !== undefined) {
            delete next[key];
            changed = true;
          }
        }
        return changed ? next : previous;
      });

      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const parsed = parseRoleProfileError(squashAtomCommandFailure(result));
        for (const { key } of docKeys) {
          if (requestSeq > (minValidReadSeqByKeyRef.current[key] ?? 0)) {
            bumpDocVersion(key);
          }
        }
        setReadErrorsByKey((previous) => {
          const next = { ...previous };
          for (const { key } of docKeys) {
            if (requestSeq <= (minValidReadSeqByKeyRef.current[key] ?? 0)) continue;
            next[key] = parsed.message;
          }
          return next;
        });
        setLoadedByKey((previous) => {
          let changed = false;
          const next = { ...previous };
          for (const { key } of docKeys) {
            if (requestSeq <= (minValidReadSeqByKeyRef.current[key] ?? 0)) continue;
            if (next[key] !== undefined) {
              delete next[key];
              changed = true;
            }
          }
          return changed ? next : previous;
        });
        if (pendingDeleteTargetRef.current !== null) {
          const pendingKey = roleProfileDocKey(
            pendingDeleteTargetRef.current.environmentId,
            pendingDeleteTargetRef.current.threadId,
            pendingDeleteTargetRef.current.kind,
          );
          if (
            docKeys.some(({ key }) => key === pendingKey) &&
            requestSeq > (minValidReadSeqByKeyRef.current[pendingKey] ?? 0)
          ) {
            updatePendingDeleteTarget(null);
          }
        }
        return;
      }

      const payload = result.value;
      for (const { key } of docKeys) {
        if (requestSeq > (minValidReadSeqByKeyRef.current[key] ?? 0)) {
          bumpDocVersion(key);
        }
      }
      if (pendingDeleteTargetRef.current !== null) {
        const pending = pendingDeleteTargetRef.current;
        const pendingKey = roleProfileDocKey(pending.environmentId, pending.threadId, pending.kind);
        if (pending.environmentId !== targetEnvironmentId || pending.threadId !== targetThreadId) {
          updatePendingDeleteTarget(null);
        } else if (requestSeq > (minValidReadSeqByKeyRef.current[pendingKey] ?? 0)) {
          const refreshedDoc = pending.kind === "soul" ? payload.soul : payload.memory;
          if (
            !payload.writable ||
            !refreshedDoc.exists ||
            refreshedDoc.contentHash !== pending.expectedHash
          ) {
            updatePendingDeleteTarget(null);
          }
        }
      }
      setWritableByThreadKey((previous) => ({
        ...previous,
        [targetThreadKey]: payload.writable,
      }));
      setAutoDistillByThreadKey((previous) => ({
        ...previous,
        [targetThreadKey]: payload.autoDistillEnabled,
      }));
      setReadErrorsByKey((previous) => {
        let changed = false;
        const next = { ...previous };
        for (const { key } of docKeys) {
          if (requestSeq <= (minValidReadSeqByKeyRef.current[key] ?? 0)) continue;
          if (next[key] !== undefined) {
            delete next[key];
            changed = true;
          }
        }
        return changed ? next : previous;
      });
      setLoadedByKey((previous) => {
        const next = { ...previous };
        for (const { kind, key } of docKeys) {
          if (requestSeq <= (minValidReadSeqByKeyRef.current[key] ?? 0)) continue;
          next[key] = kind === "soul" ? payload.soul : payload.memory;
        }
        return next;
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches thread SOUL.md and MEMORY.md when dialog opens, target thread changes, or user reloads
  useEffect(() => {
    if (!open || !supportsRoleProfiles || currentReadKey === null) return;
    const requestSeq = readRequestSeqRef.current + 1;
    readRequestSeqRef.current = requestSeq;
    let cancelled = false;
    void invokeRead(environmentId, threadId).then((result) => {
      if (cancelled) return;
      handleProfileLoaded(currentReadKey, requestSeq, environmentId, threadId, result);
    });
    return () => {
      cancelled = true;
    };
  }, [currentReadKey, environmentId, open, supportsRoleProfiles, threadId]);

  const soulDoc = loadedByKey[soulKey];
  const memoryDoc = loadedByKey[memoryKey];
  const activeDoc = loadedByKey[activeKey];
  const activeReadError = readErrorsByKey[activeKey] ?? null;
  const isReadLoading =
    currentReadKey !== null &&
    settledReadKey !== currentReadKey &&
    settledBySaveNonceByKey[activeKey] !== reloadNonce &&
    activeDoc === undefined;
  const isActiveLoaded = activeDoc !== undefined && activeReadError === null;

  const threadWritable = writableByThreadKey[threadKey] ?? true;
  const isWritable = isActiveLoaded && threadWritable && canOperate;
  const autoDistillEnabled =
    autoDistillByThreadKey[threadKey] ?? serverConfig?.settings.roleMemoryAutoDistill ?? false;

  const activeDraft = draftsByKey[activeKey];
  const draftHashDrifted =
    isActiveLoaded && activeDraft !== undefined && activeDraft.baseHash !== activeDoc.contentHash;
  const hasActiveConflict = conflictsByKey[activeKey] !== undefined || draftHashDrifted;
  const activeSaving = (savingByKey[activeKey] ?? 0) > 0;
  const activeDeleting = (deletingByKey[activeKey] ?? 0) > 0;
  const isDistilling = (distillingByThreadKey[threadKey] ?? 0) > 0;
  const isAutoDraftingSoul = (autoDraftingByThreadKey[threadKey] ?? 0) > 0;

  const draftContent =
    activeDraft !== undefined ? activeDraft.content : isActiveLoaded ? activeDoc.content : "";
  const isDirty =
    isActiveLoaded &&
    activeDraft !== undefined &&
    (activeDraft.content !== activeDoc.content || draftHashDrifted);

  const memoryDraft = draftsByKey[memoryKey];
  const memoryDirty =
    memoryDoc !== undefined &&
    memoryDraft !== undefined &&
    (memoryDraft.content !== memoryDoc.content || memoryDraft.baseHash !== memoryDoc.contentHash);

  const soulDraft = draftsByKey[soulKey];
  const soulDirty =
    soulDoc !== undefined &&
    soulDraft !== undefined &&
    (soulDraft.content !== soulDoc.content || soulDraft.baseHash !== soulDoc.contentHash);

  const draftBytes = utf8RoleProfileByteLength(draftContent);
  const draftTooLarge = exceedsRoleProfileMaxBytes(draftContent);
  const draftExceedsInjectLimit = exceedsRoleProfileInjectLimit(draftContent);
  const draftEstimatedTokens = estimateRoleProfileTokens(draftContent);

  const activeDeleteTarget =
    pendingDeleteTarget !== null &&
    isWritable &&
    isActiveLoaded &&
    activeDoc.exists &&
    activeDoc.contentHash !== null &&
    pendingDeleteTarget.environmentId === environmentId &&
    pendingDeleteTarget.threadId === threadId &&
    pendingDeleteTarget.kind === activeKind &&
    pendingDeleteTarget.expectedHash === activeDoc.contentHash &&
    (activeDraft === undefined || activeDraft.baseHash === pendingDeleteTarget.expectedHash)
      ? pendingDeleteTarget
      : null;

  function setDocDraftByKey(key: string, nextContent: string, baseHash: string | null) {
    bumpDocVersion(key);
    const previous = draftsRef.current[key];
    const nextEntry: RoleProfileDraftEntry = {
      content: nextContent,
      baseHash: previous !== undefined ? previous.baseHash : baseHash,
      revision: (previous?.revision ?? 0) + 1,
    };
    const nextMap = { ...draftsRef.current, [key]: nextEntry };
    draftsRef.current = nextMap;
    setDraftsByKey(nextMap);
  }

  function setDocDraft(kind: RoleProfileKind, nextContent: string, baseHash: string | null) {
    setDocDraftByKey(roleProfileDocKey(environmentId, threadId, kind), nextContent, baseHash);
  }

  function rebaseDocDraft(key: string, expectedRevision: number, nextBaseHash: string | null) {
    const existing = draftsRef.current[key];
    if (!existing) return;
    if (existing.revision === expectedRevision) {
      const nextMap = { ...draftsRef.current };
      delete nextMap[key];
      draftsRef.current = nextMap;
      setDraftsByKey(nextMap);
      return;
    }
    const nextMap = {
      ...draftsRef.current,
      [key]: { ...existing, baseHash: nextBaseHash },
    };
    draftsRef.current = nextMap;
    setDraftsByKey(nextMap);
  }

  function invalidatePendingAutoDraft(key: string) {
    const nextSeq = autoDraftRequestSeqRef.current + 1;
    autoDraftRequestSeqRef.current = nextSeq;
    latestAutoDraftSeqByKeyRef.current[key] = nextSeq;
  }

  function clearDocDraft(key: string, expectedRevision?: number) {
    const existing = draftsRef.current[key];
    if (!existing) return;
    if (expectedRevision !== undefined && existing.revision !== expectedRevision) return;
    bumpDocVersion(key);
    invalidatePendingAutoDraft(key);
    const nextMap = { ...draftsRef.current };
    delete nextMap[key];
    draftsRef.current = nextMap;
    setDraftsByKey(nextMap);
  }

  function markConflict(key: string, revision: number) {
    bumpDocVersion(key);
    setConflictsByKey((previous) => ({ ...previous, [key]: revision }));
  }

  function clearConflict(key: string) {
    setConflictsByKey((previous) => {
      if (previous[key] === undefined) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }

  function handleSelectTab(nextKind: RoleProfileKind) {
    if (nextKind === activeKind) return;
    setActiveKind(nextKind);
    updatePendingDeleteTarget(null);
  }

  function handleOpenDeleteConfirm() {
    if (
      !isWritable ||
      !isActiveLoaded ||
      !activeDoc.exists ||
      activeDoc.contentHash === null ||
      draftHashDrifted
    ) {
      return;
    }
    updatePendingDeleteTarget({
      environmentId,
      threadId,
      kind: activeKind,
      expectedHash: activeDoc.contentHash,
    });
  }

  function handleDialogOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      updatePendingDeleteTarget(null);
    }
    onOpenChange(nextOpen);
  }

  function handleReloadAll() {
    if (!supportsRoleProfiles) return;
    setReloadNonce((value) => value + 1);
  }

  function handleReloadActiveAfterConflict() {
    clearDocDraft(activeKey);
    clearConflict(activeKey);
    setReloadNonce((value) => value + 1);
  }

  function handleInsertTemplate() {
    if (!isWritable || !isActiveLoaded) return;
    const template = buildRoleProfileTemplate(activeKind, threadTitle);
    setDocDraft(activeKind, template, activeDoc.contentHash);
    setViewMode("edit");
  }

  function handleInsertWorktreeProtocol() {
    if (activeKind !== "soul" || !isWritable || !isActiveLoaded || isReadLoading || activeSaving) {
      return;
    }
    const outcome = appendWorktreeDelegateProtocol(draftContent);
    if (outcome.status === "already_present") {
      toastManager.add({
        type: "info",
        title: gt("Worktree delegation protocol already included"),
        description: gt("SOUL.md already defines a worktree delegation working protocol."),
      });
      return;
    }
    if (outcome.status === "too_large") {
      toastManager.add({
        type: "error",
        title: gt("Cannot insert protocol"),
        description: gt(
          "Adding the worktree delegation protocol would exceed the {maxKib} KiB SOUL.md limit.",
          { maxKib: ROLE_PROFILE_MAX_KIB },
        ),
      });
      return;
    }
    setDocDraft("soul", outcome.content, activeDoc.contentHash);
    setViewMode("edit");
    toastManager.add({
      type: "success",
      title: gt("Worktree delegation protocol inserted"),
      description: gt("Review the draft and click Save to apply it to SOUL.md."),
    });
  }

  async function handleAutoDraftSoul() {
    if (
      activeKind !== "soul" ||
      !supportsRoleProfileAutoDraft ||
      !isWritable ||
      !isActiveLoaded ||
      isReadLoading ||
      activeSaving ||
      isAutoDraftingSoul
    ) {
      return;
    }
    const draftEnvId = environmentId;
    const draftThreadId = threadId;
    const draftThreadKey = threadKey;
    const draftSoulKey = soulKey;
    const baseHash = activeDoc.contentHash;
    const startDocVersion = latestDocVersionByKeyRef.current[draftSoulKey] ?? 0;
    const startReadSeq = readRequestSeqRef.current;
    const requestSeq = autoDraftRequestSeqRef.current + 1;
    autoDraftRequestSeqRef.current = requestSeq;
    latestAutoDraftSeqByKeyRef.current[draftSoulKey] = requestSeq;

    setAutoDraftingByThreadKey((previous) => ({
      ...previous,
      [draftThreadKey]: (previous[draftThreadKey] ?? 0) + 1,
    }));
    const result = await autoDraftRoleSoul({
      environmentId: draftEnvId,
      input: { threadId: draftThreadId },
    });
    setAutoDraftingByThreadKey((previous) => {
      const nextCount = Math.max(0, (previous[draftThreadKey] ?? 1) - 1);
      if (nextCount === 0) {
        const next = { ...previous };
        delete next[draftThreadKey];
        return next;
      }
      return { ...previous, [draftThreadKey]: nextCount };
    });

    if (
      latestAutoDraftSeqByKeyRef.current[draftSoulKey] !== requestSeq ||
      activeThreadKeyRef.current !== draftThreadKey
    ) {
      return;
    }

    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const parsed = parseRoleProfileError(squashAtomCommandFailure(result));
      toastManager.add({
        type: "error",
        title: gt("Failed to auto-draft SOUL.md"),
        description: parsed.message,
      });
      return;
    }

    // Drop late draft if SOUL.md was edited, saved, reloaded, cleared, or conflicted while in flight.
    if (
      (latestDocVersionByKeyRef.current[draftSoulKey] ?? 0) !== startDocVersion ||
      readRequestSeqRef.current !== startReadSeq
    ) {
      return;
    }

    setDocDraftByKey(draftSoulKey, result.value.content, baseHash);
    toastManager.add({
      type: "success",
      title: gt("SOUL.md draft generated"),
      description: gt("Review the draft and click Save to write it to disk."),
    });
  }

  async function handleSave() {
    if (!isWritable || !isActiveLoaded || draftTooLarge || activeSaving || !isDirty) return;
    const saveKind = activeKind;
    const saveKey = roleProfileDocKey(environmentId, threadId, saveKind);
    const saveContent = draftContent;
    const currentDraft = draftsRef.current[saveKey];
    const saveRevision = currentDraft?.revision ?? 0;
    const expectedHash = currentDraft !== undefined ? currentDraft.baseHash : activeDoc.contentHash;

    const requestSeq = saveRequestSeqRef.current + 1;
    saveRequestSeqRef.current = requestSeq;
    latestSaveSeqByKeyRef.current[saveKey] = requestSeq;
    // Invalidate any in-flight auto-draft immediately on Save so a late draft response
    // can never overwrite the user's hand-written content during or after a save attempt.
    invalidatePendingAutoDraft(saveKey);
    bumpDocVersion(saveKey);

    setSavingByKey((previous) => ({
      ...previous,
      [saveKey]: (previous[saveKey] ?? 0) + 1,
    }));
    clearConflict(saveKey);

    const result = await writeRoleProfile({
      environmentId,
      input: {
        threadId,
        kind: saveKind,
        content: saveContent,
        expectedHash,
      },
    });

    setSavingByKey((previous) => {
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
      const parsed = parseRoleProfileError(squashAtomCommandFailure(result));
      if (parsed.code === "conflict") {
        markConflict(saveKey, saveRevision);
      }
      toastManager.add({
        type: "error",
        title: gt("Failed to save {file}", { file: roleProfileFileName(saveKind) }),
        description: parsed.message,
      });
      return;
    }

    if (latestSaveSeqByKeyRef.current[saveKey] !== requestSeq) return;
    bumpDocVersion(saveKey);
    minValidReadSeqByKeyRef.current[saveKey] = readRequestSeqRef.current;
    clearConflict(saveKey);
    rebaseDocDraft(saveKey, saveRevision, result.value.document.contentHash);
    setReadErrorsByKey((previous) => {
      if (previous[saveKey] === undefined) return previous;
      const next = { ...previous };
      delete next[saveKey];
      return next;
    });
    setSettledBySaveNonceByKey((previous) => ({ ...previous, [saveKey]: reloadNonce }));
    setLoadedByKey((previous) => ({
      ...previous,
      [saveKey]: result.value.document,
    }));
    if (
      pendingDeleteTargetRef.current !== null &&
      roleProfileDocKey(
        pendingDeleteTargetRef.current.environmentId,
        pendingDeleteTargetRef.current.threadId,
        pendingDeleteTargetRef.current.kind,
      ) === saveKey
    ) {
      updatePendingDeleteTarget(null);
    }
    toastManager.add({
      type: "success",
      title: gt("{file} saved", { file: roleProfileFileName(saveKind) }),
    });
  }

  async function handleConfirmDelete(target: PendingDeleteTarget) {
    const currentPending = pendingDeleteTargetRef.current;
    if (
      currentPending === null ||
      currentPending.environmentId !== target.environmentId ||
      currentPending.threadId !== target.threadId ||
      currentPending.kind !== target.kind ||
      currentPending.expectedHash !== target.expectedHash
    ) {
      return;
    }
    const deleteKey = roleProfileDocKey(target.environmentId, target.threadId, target.kind);
    if ((deletingByKey[deleteKey] ?? 0) > 0) return;
    const currentDraft = draftsRef.current[deleteKey];
    const deleteRevision = currentDraft?.revision ?? 0;
    if (currentDraft !== undefined && currentDraft.baseHash !== target.expectedHash) {
      updatePendingDeleteTarget(null);
      return;
    }

    invalidatePendingAutoDraft(deleteKey);
    bumpDocVersion(deleteKey);

    setDeletingByKey((previous) => ({
      ...previous,
      [deleteKey]: (previous[deleteKey] ?? 0) + 1,
    }));
    const result = await deleteRoleProfile({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        kind: target.kind,
        expectedHash: target.expectedHash,
      },
    });
    setDeletingByKey((previous) => {
      const nextCount = Math.max(0, (previous[deleteKey] ?? 1) - 1);
      if (nextCount === 0) {
        const next = { ...previous };
        delete next[deleteKey];
        return next;
      }
      return { ...previous, [deleteKey]: nextCount };
    });
    updatePendingDeleteTarget(null);

    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const parsed = parseRoleProfileError(squashAtomCommandFailure(result));
      if (parsed.code === "conflict") {
        markConflict(deleteKey, deleteRevision);
      }
      toastManager.add({
        type: "error",
        title: gt("Failed to clear {file}", { file: roleProfileFileName(target.kind) }),
        description: parsed.message,
      });
      return;
    }

    bumpDocVersion(deleteKey);
    minValidReadSeqByKeyRef.current[deleteKey] = readRequestSeqRef.current;
    clearConflict(deleteKey);
    clearDocDraft(deleteKey, deleteRevision);
    setReadErrorsByKey((previous) => {
      if (previous[deleteKey] === undefined) return previous;
      const next = { ...previous };
      delete next[deleteKey];
      return next;
    });
    setSettledBySaveNonceByKey((previous) => ({ ...previous, [deleteKey]: reloadNonce }));
    setLoadedByKey((previous) => ({
      ...previous,
      [deleteKey]: {
        kind: target.kind,
        exists: false,
        content: "",
        contentHash: null,
        sizeBytes: 0,
        updatedAt: null,
        estimatedTokens: 0,
      },
    }));
    toastManager.add({
      type: "success",
      title: gt("{file} cleared", { file: roleProfileFileName(target.kind) }),
    });
  }

  async function handleDistillMemory() {
    if (!threadWritable || !canOperate || isDistilling || memoryDirty || memoryDoc === undefined) {
      return;
    }
    const distillEnvironmentId = environmentId;
    const distillThreadId = threadId;
    const distillThreadKey = threadKey;
    const distillMemoryKey = memoryKey;
    const distillStartVersion = latestDocVersionByKeyRef.current[distillMemoryKey] ?? 0;
    const distillStartReadSeq = readRequestSeqRef.current;

    setDistillingByThreadKey((previous) => ({
      ...previous,
      [distillThreadKey]: (previous[distillThreadKey] ?? 0) + 1,
    }));
    const result = await distillRoleMemory({
      environmentId: distillEnvironmentId,
      input: { threadId: distillThreadId },
    });
    setDistillingByThreadKey((previous) => {
      const nextCount = Math.max(0, (previous[distillThreadKey] ?? 1) - 1);
      if (nextCount === 0) {
        const next = { ...previous };
        delete next[distillThreadKey];
        return next;
      }
      return { ...previous, [distillThreadKey]: nextCount };
    });

    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const parsed = parseRoleProfileError(squashAtomCommandFailure(result));
      toastManager.add({
        type: "error",
        title: gt("Failed to distill memory"),
        description: parsed.message,
      });
      return;
    }

    const currentVersion = latestDocVersionByKeyRef.current[distillMemoryKey] ?? 0;
    const docChangedDuringDistill =
      currentVersion !== distillStartVersion || readRequestSeqRef.current !== distillStartReadSeq;
    if (docChangedDuringDistill) {
      if (result.value.appended) {
        setReloadNonce((value) => value + 1);
      }
      return;
    }

    bumpDocVersion(distillMemoryKey);
    minValidReadSeqByKeyRef.current[distillMemoryKey] = readRequestSeqRef.current;
    clearConflict(distillMemoryKey);
    setReadErrorsByKey((previous) => {
      if (previous[distillMemoryKey] === undefined) return previous;
      const next = { ...previous };
      delete next[distillMemoryKey];
      return next;
    });
    setSettledBySaveNonceByKey((previous) => ({ ...previous, [distillMemoryKey]: reloadNonce }));
    const hadPendingDelete = pendingDeleteTargetRef.current !== null;
    if (hadPendingDelete) {
      updatePendingDeleteTarget(null);
    }
    setLoadedByKey((previous) => ({
      ...previous,
      [distillMemoryKey]: result.value.document,
    }));
    if (!hadPendingDelete) {
      setActiveKind("memory");
    }

    if (result.value.appended) {
      toastManager.add({
        type: "success",
        title: gt("Memory distilled"),
        description: gt(
          "{count, plural, one {Appended {count} completed run to MEMORY.md.} other {Appended {count} completed runs to MEMORY.md.}}",
          { count: result.value.distilledRunCount },
        ),
      });
    } else if (result.value.skippedReason === "capacity_full") {
      toastManager.add({
        type: "warning",
        title: gt("MEMORY.md is full"),
        description: gt(
          "Not enough space left in MEMORY.md ({maxKib} KiB limit). Free up some space and try distilling again.",
          { maxKib: ROLE_PROFILE_MAX_KIB },
        ),
      });
    } else {
      toastManager.add({
        type: "info",
        title: gt("MEMORY.md is up to date"),
        description: gt("No new completed runs since the last distillation."),
      });
    }
  }

  const maxKib = ROLE_PROFILE_MAX_KIB;

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
            <div className="flex min-w-0 items-center gap-2">
              <BookOpenIcon aria-hidden className="size-4 shrink-0 text-primary" />
              <DialogTitle>
                <span className="block truncate">
                  {threadTitle ? (
                    <T>
                      Role profile & memory: <Var>{threadTitle}</Var>
                    </T>
                  ) : (
                    <T>Role profile & memory</T>
                  )}
                </span>
              </DialogTitle>
            </div>
            {!threadWritable ? (
              <Badge variant="outline" size="sm" data-testid="role-profile-readonly-badge">
                <LockIcon aria-hidden className="size-3" />
                <T>Read-only</T>
              </Badge>
            ) : null}
          </div>
          <DialogDescription>
            <T>
              SOUL.md defines this thread's standing role and rules; MEMORY.md stores durable
              long-term memory injected automatically into each fresh session.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-3">
            {!supportsRoleProfiles ? (
              <div
                data-testid="role-profile-unsupported"
                className="rounded-lg border border-border bg-muted/40 p-4 text-sm text-muted-foreground"
              >
                <T>
                  This server version does not support persistent role profiles (SOUL.md /
                  MEMORY.md). Update the environment server to enable them.
                </T>
              </div>
            ) : (
              <>
                {/* Tabs + Mode + Distill toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2">
                  <div
                    role="tablist"
                    aria-label={gt("Role profile documents")}
                    className="flex items-center gap-1"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeKind === "soul"}
                      data-testid="role-profile-tab-soul"
                      onClick={() => handleSelectTab("soul")}
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                        activeKind === "soul"
                          ? "bg-primary/12 text-primary"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                      )}
                    >
                      <BookOpenIcon aria-hidden className="size-3.5" />
                      {/* oxlint-disable-next-line t3code/no-untranslated-copy -- literal filename */}
                      <span>SOUL.md</span>
                      {soulDoc?.exists ? (
                        <span className="rounded-full bg-success/15 px-1.5 py-0.25 text-3xs text-success">
                          {gt("Saved")}
                        </span>
                      ) : null}
                      {soulDirty ? (
                        <span
                          aria-label={gt("Unsaved changes")}
                          className="size-1.5 rounded-full bg-warning"
                        />
                      ) : null}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeKind === "memory"}
                      data-testid="role-profile-tab-memory"
                      onClick={() => handleSelectTab("memory")}
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                        activeKind === "memory"
                          ? "bg-primary/12 text-primary"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                      )}
                    >
                      <BrainIcon aria-hidden className="size-3.5" />
                      {/* oxlint-disable-next-line t3code/no-untranslated-copy -- literal filename */}
                      <span>MEMORY.md</span>
                      {memoryDoc?.exists ? (
                        <span className="rounded-full bg-success/15 px-1.5 py-0.25 text-3xs text-success">
                          {gt("Saved")}
                        </span>
                      ) : null}
                      {memoryDirty ? (
                        <span
                          aria-label={gt("Unsaved changes")}
                          className="size-1.5 rounded-full bg-warning"
                        />
                      ) : null}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="xs"
                      variant={viewMode === "edit" ? "secondary" : "ghost"}
                      data-testid="role-profile-mode-edit"
                      onClick={() => setViewMode("edit")}
                    >
                      <Edit3Icon aria-hidden className="size-3" />
                      <T>Edit</T>
                    </Button>
                    <Button
                      size="xs"
                      variant={viewMode === "preview" ? "secondary" : "ghost"}
                      data-testid="role-profile-mode-preview"
                      onClick={() => setViewMode("preview")}
                    >
                      <EyeIcon aria-hidden className="size-3" />
                      <T>Preview</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      data-testid="role-profile-reload"
                      onClick={handleReloadAll}
                      disabled={isReadLoading}
                    >
                      <RefreshCwIcon aria-hidden className="size-3" />
                      <T>Reload</T>
                    </Button>
                    {activeKind === "soul" ? (
                      <>
                        {supportsRoleProfileAutoDraft ? (
                          <Button
                            size="xs"
                            variant="outline"
                            data-testid="role-profile-auto-draft-soul"
                            onClick={() => {
                              void handleAutoDraftSoul();
                            }}
                            disabled={
                              !threadWritable ||
                              !canOperate ||
                              isReadLoading ||
                              !isActiveLoaded ||
                              activeSaving ||
                              isAutoDraftingSoul
                            }
                            title={gt(
                              "Generate a structured SOUL.md draft from this thread's title and recent completed runs without overwriting disk.",
                            )}
                          >
                            <BotIcon aria-hidden className="size-3" />
                            {isAutoDraftingSoul ? <T>Drafting…</T> : <T>Auto-draft from session</T>}
                          </Button>
                        ) : null}
                        <Button
                          size="xs"
                          variant="outline"
                          data-testid="role-profile-insert-worktree-protocol"
                          onClick={handleInsertWorktreeProtocol}
                          disabled={
                            !threadWritable ||
                            !canOperate ||
                            isReadLoading ||
                            !isActiveLoaded ||
                            activeSaving
                          }
                          title={gt(
                            "Append the lightweight main chat + isolated worktree delegation protocol to SOUL.md.",
                          )}
                        >
                          <GitBranchIcon aria-hidden className="size-3" />
                          <T>Insert Worktree Protocol</T>
                        </Button>
                      </>
                    ) : null}
                    <Button
                      size="xs"
                      variant="outline"
                      data-testid="role-profile-distill"
                      onClick={() => {
                        void handleDistillMemory();
                      }}
                      disabled={
                        !threadWritable ||
                        !canOperate ||
                        isDistilling ||
                        memoryDirty ||
                        memoryDoc === undefined
                      }
                      title={
                        memoryDirty
                          ? gt("Save or discard your MEMORY.md edits before distilling.")
                          : gt("Incrementally append conclusions from recent completed runs.")
                      }
                    >
                      <ListPlusIcon aria-hidden className="size-3" />
                      {isDistilling ? <T>Distilling…</T> : <T>Distill memory now</T>}
                    </Button>
                  </div>
                </div>

                {/* Read-only notice */}
                {isActiveLoaded && (!threadWritable || !canOperate) ? (
                  <div
                    data-testid="role-profile-readonly-notice"
                    className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                  >
                    <LockIcon aria-hidden className="size-3.5 shrink-0" />
                    <span>
                      {!threadWritable
                        ? gt(
                            "This thread is archived. Role profile documents are read-only and cannot be modified or deleted.",
                          )
                        : gt("This connection has read-only access and cannot edit role profiles.")}
                    </span>
                  </div>
                ) : null}

                {/* Conflict drift banner */}
                {hasActiveConflict ? (
                  <div
                    data-testid="role-profile-conflict-banner"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
                  >
                    <div className="flex items-center gap-2">
                      <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0" />
                      <span>
                        <T>
                          <Var>{roleProfileFileName(activeKind)}</Var> changed on disk since you
                          started editing. Reload to avoid overwriting external updates.
                        </T>
                      </span>
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      data-testid="role-profile-conflict-reload"
                      onClick={handleReloadActiveAfterConflict}
                    >
                      <RefreshCwIcon aria-hidden className="size-3" />
                      <T>Reload from disk</T>
                    </Button>
                  </div>
                ) : null}

                {/* Loading / Error / Editor body — NEVER render editable empty textarea before read succeeds */}
                {activeReadError !== null ? (
                  <div
                    data-testid="role-profile-read-error"
                    className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive"
                  >
                    <p className="font-medium">
                      <T>
                        Could not load <Var>{roleProfileFileName(activeKind)}</Var>
                      </T>
                    </p>
                    <p>{activeReadError}</p>
                    <Button size="xs" variant="outline" onClick={handleReloadAll}>
                      <RefreshCwIcon aria-hidden className="size-3" />
                      <T>Retry</T>
                    </Button>
                  </div>
                ) : isReadLoading || !isActiveLoaded ? (
                  <div
                    data-testid="role-profile-loading"
                    className="rounded-lg border border-border/60 bg-muted/20 p-6 text-center text-xs text-muted-foreground"
                  >
                    <T>
                      Loading <Var>{roleProfileFileName(activeKind)}</Var>…
                    </T>
                  </div>
                ) : (
                  <>
                    {/* Metadata & budget strip */}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-2 tabular-nums">
                        <span data-testid="role-profile-token-estimate">
                          <T>
                            ~<Var>{draftEstimatedTokens.toLocaleString()}</Var> tokens
                          </T>
                        </span>
                        <span>·</span>
                        <span
                          data-testid="role-profile-byte-count"
                          className={cn(draftTooLarge && "font-medium text-destructive")}
                        >
                          {formatRoleProfileSize(draftBytes)} /{" "}
                          {formatRoleProfileSize(ROLE_PROFILE_MAX_BYTES)}
                        </span>
                        {draftExceedsInjectLimit ? (
                          <Badge variant="warning" size="sm">
                            <T>
                              Truncated to{" "}
                              <Var>{ROLE_PROFILE_INJECT_MAX_CHARS.toLocaleString()}</Var> chars on
                              fresh session
                            </T>
                          </Badge>
                        ) : null}
                      </div>
                      {!activeDoc.exists && draftContent.trim().length === 0 && isWritable ? (
                        <Button
                          size="xs"
                          variant="outline"
                          data-testid="role-profile-insert-template"
                          onClick={handleInsertTemplate}
                        >
                          <FilePlus2Icon aria-hidden className="size-3" />
                          <T>Insert starter template</T>
                        </Button>
                      ) : null}
                    </div>

                    {viewMode === "edit" ? (
                      <textarea
                        data-testid="role-profile-textarea"
                        aria-label={gt("{file} content", {
                          file: roleProfileFileName(activeKind),
                        })}
                        value={draftContent}
                        readOnly={!isWritable}
                        onChange={(event) => {
                          if (!isWritable) return;
                          setDocDraft(activeKind, event.currentTarget.value, activeDoc.contentHash);
                        }}
                        placeholder={
                          activeKind === "soul"
                            ? gt(
                                "Define this role's responsibilities, principles, and working protocol…",
                              )
                            : gt("Record durable long-term memory, conventions, and key decisions…")
                        }
                        className="min-h-52 w-full resize-y rounded-lg border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      />
                    ) : (
                      <div
                        data-testid="role-profile-preview"
                        className="min-h-52 rounded-lg border border-border bg-card/40 p-4 text-sm"
                      >
                        {draftContent.trim().length === 0 ? (
                          <p className="text-xs text-muted-foreground">
                            <T>
                              <Var>{roleProfileFileName(activeKind)}</Var> is currently empty.
                            </T>
                          </p>
                        ) : (
                          <ChatMarkdown text={draftContent} cwd={undefined} />
                        )}
                      </div>
                    )}

                    {draftTooLarge ? (
                      <p className="text-xs text-destructive" data-testid="role-profile-size-error">
                        <T>
                          Content exceeds the <Var>{maxKib}</Var> KiB limit. Trim it before saving.
                        </T>
                      </p>
                    ) : null}

                    {/* Inline delete confirmation bar */}
                    {activeDeleteTarget !== null ? (
                      <div
                        data-testid="role-profile-delete-confirm"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs"
                      >
                        <span className="text-destructive">
                          <T>
                            Clear <Var>{roleProfileFileName(activeDeleteTarget.kind)}</Var> from
                            disk? This removes its persisted content for this thread.
                          </T>
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => updatePendingDeleteTarget(null)}
                            disabled={activeDeleting}
                          >
                            <T>Cancel</T>
                          </Button>
                          <Button
                            size="xs"
                            variant="destructive"
                            data-testid="role-profile-delete-confirm-button"
                            onClick={() => {
                              void handleConfirmDelete(activeDeleteTarget);
                            }}
                            disabled={activeDeleting}
                          >
                            {activeDeleting ? <T>Clearing…</T> : <T>Confirm clear</T>}
                          </Button>
                        </div>
                      </div>
                    ) : null}

                    {/* Primary save / clear actions */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div>
                        {activeDoc.exists && isWritable ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            data-testid="role-profile-delete-trigger"
                            onClick={handleOpenDeleteConfirm}
                            disabled={activeDeleting || activeSaving || draftHashDrifted}
                          >
                            <Trash2Icon aria-hidden className="size-3.5" />
                            <T>Clear file</T>
                          </Button>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-2">
                        {isDirty ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            data-testid="role-profile-discard"
                            onClick={() => {
                              clearDocDraft(activeKey);
                              clearConflict(activeKey);
                            }}
                            disabled={activeSaving}
                          >
                            <T>Discard</T>
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="default"
                          data-testid="role-profile-save"
                          onClick={() => {
                            void handleSave();
                          }}
                          disabled={!isWritable || !isDirty || draftTooLarge || activeSaving}
                        >
                          <SaveIcon aria-hidden className="size-3.5" />
                          {activeSaving ? <T>Saving…</T> : <T>Save</T>}
                        </Button>
                      </div>
                    </div>
                  </>
                )}
              </>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
              <span data-testid="role-profile-auto-distill-status">
                {autoDistillEnabled
                  ? gt("Auto-distill on idle lighten: On")
                  : gt("Auto-distill on idle lighten: Off")}
              </span>
              {onOpenThreadSettings ? (
                <Button
                  size="xs"
                  variant="ghost"
                  data-testid="role-profile-open-thread-settings"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenThreadSettings();
                  }}
                >
                  <Settings2Icon aria-hidden className="size-3" />
                  <T>Thread settings</T>
                </Button>
              ) : null}
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RoleProfileDialogHostContent({ request }: { readonly request: RoleProfileDialogRequest }) {
  const router = useRouter();
  const isStandaloneRooms = useLocation({
    select: (location) =>
      isLatchedStandaloneRoomsWindow() ||
      isStandaloneRoomsLocation(location.pathname, location.search),
  });
  const thread = useThreadShell(request.threadRef);
  const canOpenRouteInMainWindow =
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.openRouteInMainWindow === "function";
  const onOpenThreadSettings = isStandaloneRooms
    ? canOpenRouteInMainWindow
      ? () => {
          void window.desktopBridge
            ?.openRouteInMainWindow?.({ kind: "settings", section: "threads" })
            .catch(() => undefined);
        }
      : undefined
    : () => {
        void router.navigate({ to: "/settings/threads" });
      };
  return (
    <RoleProfileDialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeRoleProfileDialog();
      }}
      environmentId={request.threadRef.environmentId}
      threadId={request.threadRef.threadId}
      threadTitle={request.threadTitle ?? thread?.title}
      initialKind={request.initialKind}
      onOpenThreadSettings={onOpenThreadSettings}
    />
  );
}

export function RoleProfileDialogHost() {
  const request = useAtomValue(roleProfileDialogAtom);
  if (request === null) return null;
  return (
    <RoleProfileDialogHostContent
      key={`${request.threadRef.environmentId}:${request.threadRef.threadId}:${request.initialKind ?? "soul"}`}
      request={request}
    />
  );
}

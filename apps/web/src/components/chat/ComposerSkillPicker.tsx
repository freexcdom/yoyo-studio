import { resolveSkillInvokeToken } from "@t3tools/client-runtime/providerSkills";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type AgentSkillActivationMode,
  type EnvironmentId,
  type ListAgentSkillsResult,
  type ManagedAgentSkillSummary,
  type ProjectId,
  type ProviderDriverKind,
  type ServerProviderSkill,
  type ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { withThreadToolOverride } from "@t3tools/shared/agentTools";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BookOpenIcon, ExternalLinkIcon, PinIcon, SearchIcon, StarIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  agentSkillCategoryLabel,
  collectSkillCategoryFacets,
  mergeManagedSkillsForDisplay,
  resolveEffectiveSkillMode,
  resolveSkillCategory,
  resolveSkillHumanSummary,
  resolveSkillHumanTitle,
} from "../settings/agentSkillsLogic";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";

export interface ComposerSkillPickerProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly threadToolOverrides: ThreadToolOverrides | undefined;
  readonly providerSkills: ReadonlyArray<ServerProviderSkill>;
  readonly activeProviderDriver?: ProviderDriverKind | null | undefined;
  readonly size?: "sm" | "xs";
  readonly hidden?: boolean;
  readonly disabled?: boolean;
  readonly onInsertSkill: (skillName: string) => void;
}

const PROVIDERS_SUPPORTING_THREAD_SKILL_PIN = new Set<string>(["codex", "claudeAgent", "opencode"]);

interface PickerSkillEntry {
  readonly key: string;
  readonly invokeName: string;
  readonly overrideName: string;
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly whenToUse: string;
  readonly category: string;
  readonly tags: ReadonlyArray<string>;
  readonly starred: boolean;
  readonly effectiveMode: AgentSkillActivationMode;
  readonly settingsEnabled: boolean;
  readonly threadOverride: boolean | undefined;
  readonly canPinOnActiveProvider: boolean;
  readonly driverSupportsPin: boolean;
}

interface ThreadOverrideQueue {
  tail: Promise<void>;
  committedOverrides: ThreadToolOverrides | undefined;
  settledStalePropKey: string | null;
  pendingMutations: ReadonlyArray<{
    readonly id: number;
    readonly key: string;
    readonly apply: (base: ThreadToolOverrides | undefined) => ThreadToolOverrides | undefined;
  }>;
}

const EMPTY_PENDING_KEYS: ReadonlySet<string> = new Set();

function normalizeSkillKey(value: string): string {
  return value.trim().toLowerCase();
}

function serializeThreadSkillOverrides(overrides: ThreadToolOverrides | undefined): string {
  const entries = Object.entries(overrides?.skills ?? {})
    .map(([name, on]) => [normalizeSkillKey(name), on] as const)
    .filter(([key]) => key.length > 0)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return entries.length === 0 ? "" : JSON.stringify(entries);
}

export function ComposerSkillPicker({
  environmentId,
  projectId,
  threadId,
  threadToolOverrides,
  providerSkills,
  activeProviderDriver,
  size = "sm",
  hidden = false,
  disabled = false,
  onInsertSkill,
}: ComposerSkillPickerProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const serverConfigs = useServerConfigs();
  const serverConfig = serverConfigs.get(environmentId);
  const supportsSkillsPanel = serverConfig?.environment?.capabilities?.agentSkillsPanel === true;
  const canSetThreadTools = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(hidden);
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [loadedList, setLoadedList] = useState<{
    readonly environmentId: EnvironmentId;
    readonly data: ListAgentSkillsResult;
  } | null>(null);
  const [settledEnvId, setSettledEnvId] = useState<EnvironmentId | null>(null);
  const [optimisticState, setOptimisticState] = useState<{
    readonly threadId: ThreadId;
    readonly overrides: ThreadToolOverrides | undefined;
    readonly pendingKeys: ReadonlySet<string>;
    readonly stalePropKey: string | null;
  } | null>(null);
  const overrideQueuesRef = useRef<Map<ThreadId, ThreadOverrideQueue>>(new Map());
  const mutationNonceRef = useRef(0);
  const loading = open && supportsSkillsPanel && settledEnvId !== environmentId;

  const listAgentSkills = useAtomCommand(serverEnvironment.listAgentSkills, {
    label: "composer skill picker list",
    reportFailure: false,
  });
  const setThreadToolOverrides = useAtomCommand(threadEnvironment.setToolOverrides, {
    label: "composer toggle skill for thread",
    reportFailure: false,
  });

  const loadCatalog = useEffectEvent((targetEnvironmentId: EnvironmentId) =>
    listAgentSkills({ environmentId: targetEnvironmentId, input: {} }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lazy-loads skill catalog metadata only when the composer skill popover opens
  useEffect(() => {
    if (!open || !supportsSkillsPanel) return;
    let cancelled = false;
    void loadCatalog(environmentId).then((result) => {
      if (cancelled) return;
      setSettledEnvId(environmentId);
      if (result._tag === "Success") {
        setLoadedList({ environmentId, data: result.value });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, open, supportsSkillsPanel]);

  const serverPropKey = serializeThreadSkillOverrides(threadToolOverrides);
  const hasUnreconciledOptimistic =
    optimisticState !== null &&
    optimisticState.threadId === threadId &&
    (optimisticState.pendingKeys.size > 0 ||
      (optimisticState.stalePropKey !== null &&
        optimisticState.stalePropKey === serverPropKey &&
        serializeThreadSkillOverrides(optimisticState.overrides) !== serverPropKey));

  const effectiveThreadToolOverrides = hasUnreconciledOptimistic
    ? optimisticState.overrides
    : threadToolOverrides;
  const pendingOverrideKeys =
    optimisticState !== null && optimisticState.threadId === threadId
      ? optimisticState.pendingKeys
      : null;

  const threadOverrideByKey = new Map<string, boolean>();
  for (const [name, on] of Object.entries(effectiveThreadToolOverrides?.skills ?? {})) {
    const key = normalizeSkillKey(name);
    if (key.length > 0) threadOverrideByKey.set(key, on);
  }
  const pinnedOnThreadCount = [...threadOverrideByKey.values()].filter((on) => on).length;

  const driverSupportsPin =
    !activeProviderDriver || PROVIDERS_SUPPORTING_THREAD_SKILL_PIN.has(activeProviderDriver);
  const providerSkillByKey = new Map<string, ServerProviderSkill>();
  for (const skill of providerSkills) {
    const nameKey = normalizeSkillKey(skill.name);
    if (nameKey.length > 0 && !providerSkillByKey.has(nameKey)) {
      providerSkillByKey.set(nameKey, skill);
    }
    const tokenKey = normalizeSkillKey(resolveSkillInvokeToken(skill));
    if (tokenKey.length > 0 && !providerSkillByKey.has(tokenKey)) {
      providerSkillByKey.set(tokenKey, skill);
    }
  }

  const catalogData = loadedList?.environmentId === environmentId ? loadedList.data : null;

  const mergedCatalogSkills: ReadonlyArray<ManagedAgentSkillSummary> = catalogData
    ? mergeManagedSkillsForDisplay(catalogData.skills)
        .map((item) => item.primary)
        .filter(
          (skill) =>
            skill.scope !== "project" || (projectId !== null && skill.projectId === projectId),
        )
        .toSorted((a, b) => {
          const scopeRank = (scope: ManagedAgentSkillSummary["scope"]) =>
            scope === "project" ? 0 : scope === "global" ? 1 : 2;
          return scopeRank(a.scope) - scopeRank(b.scope);
        })
    : [];

  const entries: PickerSkillEntry[] = (() => {
    const result: PickerSkillEntry[] = [];
    const seenKeys = new Set<string>();

    // Prefer rich Skills Hub entries (human title, Chinese summary, categories, stars, 3-state).
    for (const skill of mergedCatalogSkills) {
      const effectiveMode = resolveEffectiveSkillMode(skill, projectId);
      const nameKey = normalizeSkillKey(skill.name);
      const slugKey = normalizeSkillKey(skill.slug);
      if (seenKeys.has(nameKey) || seenKeys.has(slugKey)) continue;
      seenKeys.add(nameKey);
      seenKeys.add(slugKey);
      const matchedProviderSkill =
        providerSkillByKey.get(nameKey) ?? providerSkillByKey.get(slugKey);
      const overrideName = matchedProviderSkill?.name ?? skill.name;
      const overrideKey = normalizeSkillKey(overrideName);
      const threadOverride =
        threadOverrideByKey.get(overrideKey) ??
        threadOverrideByKey.get(nameKey) ??
        threadOverrideByKey.get(slugKey);
      // Hide hard-disabled skills unless explicitly pinned on this thread.
      if (effectiveMode === "disabled" && threadOverride !== true) {
        continue;
      }
      result.push({
        key: skill.id,
        invokeName: resolveSkillInvokeToken({ name: skill.name, slug: skill.slug }),
        overrideName,
        slug: skill.slug,
        title: resolveSkillHumanTitle(skill),
        summary: resolveSkillHumanSummary(skill),
        whenToUse: skill.catalogMeta?.whenToUse?.trim() ?? "",
        category: resolveSkillCategory(skill),
        tags: skill.catalogMeta?.tags ?? [],
        starred: skill.catalogMeta?.starred === true,
        effectiveMode,
        settingsEnabled: effectiveMode === "auto",
        threadOverride,
        canPinOnActiveProvider: matchedProviderSkill !== undefined && driverSupportsPin,
        driverSupportsPin,
      });
    }

    // Fallback/supplement with live provider skills (works before catalog finishes or on older servers).
    for (const skill of providerSkills) {
      if (skill.userInvocable === false) continue;
      const nameKey = normalizeSkillKey(skill.name);
      const invokeToken = resolveSkillInvokeToken(skill);
      const tokenKey = normalizeSkillKey(invokeToken);
      if (seenKeys.has(nameKey) || seenKeys.has(tokenKey)) continue;
      const threadOverride = threadOverrideByKey.get(nameKey) ?? threadOverrideByKey.get(tokenKey);
      if (!skill.enabled && skill.standbyByPolicy !== true && threadOverride !== true) {
        continue;
      }
      seenKeys.add(nameKey);
      seenKeys.add(tokenKey);
      const effectiveMode: AgentSkillActivationMode = skill.standbyByPolicy
        ? "standby"
        : skill.enabled
          ? "auto"
          : "disabled";
      result.push({
        key: `provider:${skill.name}`,
        invokeName: invokeToken,
        overrideName: skill.name,
        slug: invokeToken,
        title: skill.displayName?.trim() || skill.name,
        summary: skill.shortDescription?.trim() || skill.description?.trim() || "",
        whenToUse: "",
        category: "other",
        tags: [],
        starred: false,
        effectiveMode,
        settingsEnabled: effectiveMode === "auto",
        threadOverride,
        canPinOnActiveProvider: driverSupportsPin,
        driverSupportsPin,
      });
    }

    return result.toSorted((a, b) => {
      const aPinned = a.threadOverride === true ? 0 : 1;
      const bPinned = b.threadOverride === true ? 0 : 1;
      if (aPinned !== bPinned) return aPinned - bPinned;
      const starDiff = (a.starred ? 0 : 1) - (b.starred ? 0 : 1);
      if (starDiff !== 0) return starDiff;
      const modeOrder = (mode: AgentSkillActivationMode) =>
        mode === "auto" ? 0 : mode === "standby" ? 1 : 2;
      const modeDiff = modeOrder(a.effectiveMode) - modeOrder(b.effectiveMode);
      if (modeDiff !== 0) return modeDiff;
      return a.title.localeCompare(b.title);
    });
  })();

  const categoryFacets = collectSkillCategoryFacets(
    mergedCatalogSkills.filter(
      (skill) => resolveEffectiveSkillMode(skill, projectId) !== "disabled",
    ),
    projectId,
  );

  const normalizedQuery = query.trim().toLowerCase();
  const filteredEntries = entries.filter((entry) => {
    if (categoryFilter === "starred") {
      if (!entry.starred) return false;
    } else if (categoryFilter !== "all") {
      if (entry.category !== categoryFilter) return false;
    }
    if (normalizedQuery.length === 0) return true;
    return (
      entry.title.toLowerCase().includes(normalizedQuery) ||
      entry.invokeName.toLowerCase().includes(normalizedQuery) ||
      entry.slug.toLowerCase().includes(normalizedQuery) ||
      entry.summary.toLowerCase().includes(normalizedQuery) ||
      entry.whenToUse.toLowerCase().includes(normalizedQuery) ||
      entry.category.toLowerCase().includes(normalizedQuery) ||
      entry.tags.some((tag) => tag.toLowerCase().includes(normalizedQuery))
    );
  });

  const autoCount = entries.filter((entry) => entry.effectiveMode === "auto").length;
  const standbyCount = entries.filter((entry) => entry.effectiveMode === "standby").length;

  function formatCategoryDisplay(category: string): string {
    const label = agentSkillCategoryLabel(category);
    return label ? m(label) : category;
  }

  function handleUseOnce(entry: PickerSkillEntry) {
    onInsertSkill(entry.invokeName);
    setOpen(false);
  }

  function syncOptimisticFromQueue(targetThreadId: ThreadId, queue: ThreadOverrideQueue) {
    if (queue.pendingMutations.length === 0) {
      const committedKey = serializeThreadSkillOverrides(queue.committedOverrides);
      if (queue.settledStalePropKey === null || committedKey === queue.settledStalePropKey) {
        queue.settledStalePropKey = null;
        setOptimisticState((prev) => (prev?.threadId === targetThreadId ? null : prev));
        return;
      }
      // Keep locally committed state visible until server projection updates `threadToolOverrides`.
      setOptimisticState({
        threadId: targetThreadId,
        overrides: queue.committedOverrides,
        pendingKeys: EMPTY_PENDING_KEYS,
        stalePropKey: queue.settledStalePropKey,
      });
      return;
    }
    let projected = queue.committedOverrides;
    const keys = new Set<string>();
    for (const mutation of queue.pendingMutations) {
      projected = mutation.apply(projected);
      keys.add(mutation.key);
    }
    setOptimisticState({
      threadId: targetThreadId,
      overrides: projected,
      pendingKeys: keys,
      stalePropKey: queue.settledStalePropKey,
    });
  }

  function handleToggleThreadPin(entry: PickerSkillEntry) {
    if (!threadId || !canSetThreadTools) return;
    if (!entry.canPinOnActiveProvider && entry.threadOverride === undefined) return;

    const targetThreadId = threadId;
    const targetEnvironmentId = environmentId;
    const currentPropKey = serializeThreadSkillOverrides(threadToolOverrides);
    const currentEffective =
      entry.threadOverride !== undefined ? entry.threadOverride : entry.settingsEnabled;
    const nextOn = !currentEffective;
    const mutationId = (mutationNonceRef.current += 1);
    const applyMutation = (base: ThreadToolOverrides | undefined) =>
      withThreadToolOverride(base, "skills", entry.overrideName, nextOn, entry.settingsEnabled);

    let queue = overrideQueuesRef.current.get(targetThreadId);
    const queueAwaitingServerEcho =
      queue !== undefined &&
      queue.pendingMutations.length === 0 &&
      queue.settledStalePropKey !== null &&
      queue.settledStalePropKey === currentPropKey &&
      serializeThreadSkillOverrides(queue.committedOverrides) !== currentPropKey;
    if (!queue) {
      queue = {
        tail: Promise.resolve(),
        committedOverrides: threadToolOverrides,
        settledStalePropKey: currentPropKey,
        pendingMutations: [],
      };
      overrideQueuesRef.current.set(targetThreadId, queue);
    } else if (queue.pendingMutations.length === 0 && !queueAwaitingServerEcho) {
      queue.committedOverrides = threadToolOverrides;
      queue.settledStalePropKey = currentPropKey;
    }

    const activeQueue = queue;
    activeQueue.pendingMutations = [
      ...activeQueue.pendingMutations,
      { id: mutationId, key: entry.key, apply: applyMutation },
    ];
    syncOptimisticFromQueue(targetThreadId, activeQueue);

    activeQueue.tail = activeQueue.tail.then(async () => {
      const nextOverrides = applyMutation(activeQueue.committedOverrides);
      const result = await setThreadToolOverrides({
        environmentId: targetEnvironmentId,
        input: {
          threadId: targetThreadId,
          toolOverrides: nextOverrides,
        },
      });
      activeQueue.pendingMutations = activeQueue.pendingMutations.filter(
        (item) => item.id !== mutationId,
      );
      if (result._tag === "Success") {
        activeQueue.committedOverrides = nextOverrides;
      } else if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt("Couldn't update thread skill setting"),
        });
      }
      syncOptimisticFromQueue(targetThreadId, activeQueue);
    });
  }

  function handleOpenSkillsHub() {
    setOpen(false);
    void navigate({
      to: "/skills",
      search: {
        environmentId,
        ...(projectId ? { projectId } : {}),
      },
    });
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <ComposerControl
                  size={size}
                  disabled={disabled}
                  data-testid="composer-skill-picker-trigger"
                  aria-label={gt("Choose a skill to use")}
                  className={cn(pinnedOnThreadCount > 0 && "text-primary")}
                />
              }
            />
          }
        >
          <ComposerControlIcon
            icon={BookOpenIcon}
            size={size}
            {...(pinnedOnThreadCount > 0 ? { className: "text-primary" } : {})}
          />
          <span data-composer-control-label>
            {pinnedOnThreadCount > 0
              ? gt("Skills ({count})", { count: pinnedOnThreadCount })
              : gt("Skills")}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {gt("Browse and invoke skills by name or category (including 0-token standby skills)")}
        </TooltipPopup>
      </Tooltip>

      <PopoverPopup
        side="top"
        align="start"
        padding="none"
        {...composerFloatingLayerProps}
        data-testid="composer-skill-picker-popover"
        className="w-[min(92vw,26rem)]"
      >
        <div className="flex max-h-[26rem] flex-col">
          {/* Header */}
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <BookOpenIcon aria-hidden className="size-3.5 text-primary" />
              <T>Pick a skill</T>
              <span className="text-3xs font-normal text-muted-foreground tabular-nums">
                {gt("Auto {auto} · Standby {standby}", {
                  auto: autoCount,
                  standby: standbyCount,
                })}
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="composer-skill-picker-open-hub"
              onClick={handleOpenSkillsHub}
            >
              <T>Skills Hub</T>
              <ExternalLinkIcon aria-hidden className="size-3" />
            </Button>
          </div>

          {/* Search & categories */}
          <div className="space-y-2 border-b border-border/50 px-3 py-2">
            <InputGroup>
              <InputGroupAddon align="inline-start">
                <SearchIcon aria-hidden className="size-3.5 text-muted-foreground" />
              </InputGroupAddon>
              <InputGroupInput
                autoFocus
                data-testid="composer-skill-picker-search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={gt("Search by title, category, or description…")}
                aria-label={gt("Search skills")}
              />
            </InputGroup>

            {categoryFacets.categories.length > 0 || categoryFacets.starredCount > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  data-testid="composer-skill-picker-cat-all"
                  onClick={() => setCategoryFilter("all")}
                  className={cn(
                    "inline-flex h-5.5 cursor-pointer items-center rounded-full border px-2 text-3xs font-medium transition-colors",
                    categoryFilter === "all"
                      ? "border-primary/40 bg-primary/10 text-foreground"
                      : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
                  )}
                >
                  <T>All</T>
                </button>
                {categoryFacets.starredCount > 0 ? (
                  <button
                    type="button"
                    data-testid="composer-skill-picker-cat-starred"
                    onClick={() =>
                      setCategoryFilter((prev) => (prev === "starred" ? "all" : "starred"))
                    }
                    className={cn(
                      "inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-full border px-2 text-3xs font-medium transition-colors",
                      categoryFilter === "starred"
                        ? "border-warning/50 bg-warning/12 text-foreground"
                        : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <StarIcon aria-hidden className="size-2.5 fill-current text-warning" />
                    <T>Starred</T>
                  </button>
                ) : null}
                {categoryFacets.categories.map((facet) => (
                  <button
                    key={facet.key}
                    type="button"
                    data-testid={`composer-skill-picker-cat-${facet.key}`}
                    onClick={() =>
                      setCategoryFilter((prev) => (prev === facet.key ? "all" : facet.key))
                    }
                    className={cn(
                      "inline-flex h-5.5 cursor-pointer items-center rounded-full border px-2 text-3xs font-medium transition-colors",
                      categoryFilter === facet.key
                        ? "border-primary/40 bg-primary/10 text-foreground"
                        : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {formatCategoryDisplay(facet.key)}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {/* Skill list */}
          <div className="min-h-0 flex-1 divide-y divide-border/50 overflow-y-auto">
            {filteredEntries.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                {loading ? (
                  <T>Loading skills…</T>
                ) : entries.length === 0 ? (
                  <div className="space-y-2">
                    <p>
                      <T>No active or standby skills yet.</T>
                    </p>
                    <Button size="xs" variant="outline" onClick={handleOpenSkillsHub}>
                      <T>Import or manage skills</T>
                    </Button>
                  </div>
                ) : (
                  <T>No skills match your search.</T>
                )}
              </div>
            ) : (
              filteredEntries.map((entry) => {
                const isThreadPinnedOn = entry.threadOverride === true;
                const isThreadMutedOff = entry.threadOverride === false;
                const showSlug =
                  entry.title.toLowerCase() !== entry.slug.toLowerCase() &&
                  entry.title.toLowerCase() !== entry.invokeName.toLowerCase();

                return (
                  <div
                    key={entry.key}
                    data-testid={`composer-skill-item-${entry.slug}`}
                    className="flex items-start justify-between gap-2 px-3 py-2 transition-colors hover:bg-muted/35"
                  >
                    <button
                      type="button"
                      data-testid={`composer-skill-use-once-${entry.slug}`}
                      onClick={() => handleUseOnce(entry)}
                      className="min-w-0 flex-1 cursor-pointer text-left outline-none"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        {entry.starred ? (
                          <StarIcon
                            aria-hidden
                            className="size-3 shrink-0 fill-current text-warning"
                          />
                        ) : null}
                        <span className="truncate text-xs font-medium text-foreground">
                          {entry.title}
                        </span>
                        {showSlug ? (
                          <span className="truncate font-mono text-3xs text-muted-foreground">
                            {entry.slug}
                          </span>
                        ) : null}
                        {isThreadPinnedOn ? (
                          <Badge variant="info" size="sm">
                            <T>On in thread</T>
                          </Badge>
                        ) : isThreadMutedOff ? (
                          <Badge variant="outline" size="sm">
                            <T>Off in thread</T>
                          </Badge>
                        ) : entry.effectiveMode === "standby" ? (
                          <Badge variant="secondary" size="sm">
                            <T>Standby · 0 tok</T>
                          </Badge>
                        ) : (
                          <Badge variant="success" size="sm">
                            <T>Auto</T>
                          </Badge>
                        )}
                      </div>
                      {entry.summary ? (
                        <p className="mt-0.5 line-clamp-2 text-2xs leading-snug text-muted-foreground">
                          {entry.summary}
                        </p>
                      ) : null}
                    </button>

                    <div className="flex shrink-0 items-center gap-1 pt-0.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`composer-skill-insert-btn-${entry.slug}`}
                        onClick={() => handleUseOnce(entry)}
                      >
                        <T>Use once</T>
                      </Button>
                      {threadId && canSetThreadTools ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                type="button"
                                size="icon-xs"
                                variant={isThreadPinnedOn ? "secondary" : "ghost"}
                                disabled={
                                  Boolean(pendingOverrideKeys?.has(entry.key)) ||
                                  (!entry.canPinOnActiveProvider &&
                                    entry.threadOverride === undefined)
                                }
                                data-testid={`composer-skill-thread-pin-${entry.slug}`}
                                aria-label={
                                  isThreadPinnedOn
                                    ? gt("Stop pinning {skill} in this thread", {
                                        skill: entry.title,
                                      })
                                    : gt("Enable {skill} for this thread", {
                                        skill: entry.title,
                                      })
                                }
                                onClick={() => handleToggleThreadPin(entry)}
                              />
                            }
                          >
                            <PinIcon
                              aria-hidden
                              className={cn(
                                "size-3",
                                isThreadPinnedOn ? "text-primary" : "text-muted-foreground",
                              )}
                            />
                          </TooltipTrigger>
                          <TooltipPopup side="top">
                            {!entry.canPinOnActiveProvider && entry.threadOverride === undefined
                              ? !entry.driverSupportsPin
                                ? gt("This model loads skills on demand. Click Use once to invoke.")
                                : gt(
                                    "Not installed in this model's folder. Use once or sync in Skills Hub.",
                                  )
                              : isThreadPinnedOn
                                ? gt("Enabled for this thread (click to reset)")
                                : entry.effectiveMode === "standby"
                                  ? gt("Pin on for this thread")
                                  : isThreadMutedOff
                                    ? gt("Re-enable for this thread")
                                    : gt("Mute for this thread")}
                          </TooltipPopup>
                        </Tooltip>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Footer helper */}
          <div className="border-t border-border/60 bg-muted/20 px-3 py-1.5 text-3xs text-muted-foreground">
            <T>
              Standby skills cost 0 tokens until invoked. Click any skill to load it for this turn,
              or pin it for this thread.
            </T>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

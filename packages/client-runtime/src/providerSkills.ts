import {
  type EnvironmentId,
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { mergeProjectDisabledSkills } from "@t3tools/shared/projectSettings";
import { Atom } from "effect/reactivity";

import { deadlineStore } from "./clock.ts";
import { type AtomCommand, runAtomCommand } from "./state/runtime.ts";

export type ProviderSkillSourceKind = "app" | "repo" | "project" | "personal" | "system" | "other";

function normalizePathSeparators(pathValue: string): string {
  return pathValue.replaceAll("\\", "/");
}

export function dedupeProviderSkillsByName(
  skills: ReadonlyArray<ServerProviderSkill>,
): ServerProviderSkill[] {
  const seenNames = new Set<string>();
  return skills.filter((skill) => {
    const normalizedName = skill.name.trim().toLowerCase();
    if (seenNames.has(normalizedName)) {
      return false;
    }
    seenNames.add(normalizedName);
    return true;
  });
}

const INVOCABLE_SKILL_TOKEN_REGEX =
  /^(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?$)(?=[a-zA-Z0-9:_-]*[a-zA-Z])[a-zA-Z0-9][a-zA-Z0-9:_-]{0,63}$/;

export function isInvocableSkillToken(value: string): boolean {
  return INVOCABLE_SKILL_TOKEN_REGEX.test(value);
}

/**
 * Resolves a single-token `$skill` identifier that both providers and server-side
 * standby expansion parse unambiguously. Falls back to the skill's stable folder slug
 * when the display/YAML name contains spaces or unsupported punctuation.
 */
export function resolveSkillInvokeToken(skill: {
  readonly name: string;
  readonly slug?: string | null | undefined;
  readonly path?: string | null | undefined;
}): string {
  const trimmedName = skill.name.trim();
  if (isInvocableSkillToken(trimmedName)) {
    return trimmedName;
  }
  const trimmedSlug = skill.slug?.trim();
  if (trimmedSlug && isInvocableSkillToken(trimmedSlug)) {
    return trimmedSlug;
  }
  const pathSlug = skill.path ? extractProviderSkillFolderSlug(skill.path) : null;
  if (pathSlug && isInvocableSkillToken(pathSlug)) {
    return pathSlug;
  }
  return trimmedSlug || trimmedName;
}

/**
 * Exclude disabled and agent-only skills (Claude Code's `user-invocable: false`).
 * Skills held in 0-token standby (`standbyByPolicy: true`) remain user-invocable on demand.
 */
export function isProviderSkillUserInvocable(
  skill: Pick<ServerProviderSkill, "enabled" | "userInvocable" | "standbyByPolicy">,
): boolean {
  return (skill.enabled || skill.standbyByPolicy === true) && skill.userInvocable !== false;
}

export function getProviderSkillsForSlashMenu(
  skills: ReadonlyArray<ServerProviderSkill>,
  showSkillsInSlashMenu: boolean,
): ServerProviderSkill[] {
  return showSkillsInSlashMenu
    ? dedupeProviderSkillsByName(skills.filter(isProviderSkillUserInvocable))
    : [];
}

export function getProviderSlashCommandsForSlashMenu(
  slashCommands: ReadonlyArray<ServerProviderSlashCommand>,
  visibleSkills: ReadonlyArray<ServerProviderSkill>,
): ServerProviderSlashCommand[] {
  const skillNames = new Set(visibleSkills.map((skill) => skill.name.trim().toLowerCase()));
  return slashCommands.filter((command) => !skillNames.has(command.name.trim().toLowerCase()));
}

export function resolveProviderSkillSourceKind(
  skill: Pick<ServerProviderSkill, "path" | "scope">,
): ProviderSkillSourceKind {
  const normalizedPath = normalizePathSeparators(skill.path);
  if (normalizedPath.includes("/.codex/plugins/") || normalizedPath.includes("/.agents/plugins/")) {
    return "app";
  }

  const normalizedScope = skill.scope?.trim().toLowerCase();
  switch (normalizedScope) {
    case "repo":
    case "repository":
      return "repo";
    case "project":
    case "workspace":
    case "local":
      return "project";
    case "user":
    case "personal":
      return "personal";
    case "system":
      return "system";
    case undefined:
    case "":
      return "other";
    default:
      return "other";
  }
}

function resolveProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string | null | undefined,
) {
  if (!cwd) return undefined;
  return provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
}

export function hasCompleteProviderWorkspaceSnapshot(
  provider: ServerProvider | null | undefined,
  cwd: string | null | undefined,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(snapshot && !isProviderWorkspaceSnapshotPending(snapshot));
}

function hasCurrentProviderWorkspaceSnapshot(
  provider: ServerProvider | null | undefined,
  cwd: string | null | undefined,
  nowMs: number,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(
    snapshot &&
    !isProviderWorkspaceSnapshotPending(snapshot) &&
    isProviderWorkspaceSnapshotCurrent(snapshot, nowMs),
  );
}

export interface ResolveProviderSkillsOptions {
  readonly settings?:
    | Partial<
        Pick<
          ServerSettings,
          | "disabledSkills"
          | "projectSettingsOverrides"
          | "disabledGlobalSkillNames"
          | "standbyGlobalSkillNames"
          | "disabledSkillsByProject"
          | "standbySkillsByProject"
          | "autoSkillsByProject"
        >
      >
    | null
    | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly projects?:
    | ReadonlyArray<{
        readonly id?: ProjectId | undefined;
        readonly projectId?: ProjectId | undefined;
        readonly workspaceRoot: string;
        readonly deletedAt?: unknown;
      }>
    | undefined;
  /** All providers in the environment so same-named skills aggregate paths identically to server tools.list. */
  readonly providers?: ReadonlyArray<ServerProvider> | null | undefined;
  /** Thread-level skill switches, applied by native skill name on top of settings policy. */
  readonly toolOverrides?: ThreadToolOverrides | null | undefined;
}

function extractProviderSkillFolderSlug(skillPath: string): string | null {
  const normalized = normalizePathSeparators(skillPath).trim().replace(/\/+$/, "");
  if (!normalized) return null;
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2) return null;
  const last = segments[segments.length - 1]?.toLowerCase();
  if (last !== "skill.md") return null;
  const parent = segments[segments.length - 2]?.trim();
  return parent && parent.length > 0 ? parent.toLowerCase() : null;
}

function isSkillMatchedBySet(
  skill: Pick<ServerProviderSkill, "name" | "path">,
  disabledSet: ReadonlySet<string>,
): boolean {
  if (disabledSet.size === 0) return false;
  const normalizedName = skill.name.trim().toLowerCase();
  if (normalizedName.length > 0 && disabledSet.has(normalizedName)) {
    return true;
  }
  const folderSlug = extractProviderSkillFolderSlug(skill.path);
  return folderSlug !== null && disabledSet.has(folderSlug);
}

function resolveProjectIdForSkills(
  cwd: string | null | undefined,
  options: ResolveProviderSkillsOptions | undefined,
): ProjectId | null {
  if (options?.projectId) {
    return options.projectId;
  }
  if (!cwd || !options?.projects || options.projects.length === 0) {
    return null;
  }
  let bestId: ProjectId | null = null;
  let bestLength = -1;
  for (const project of options.projects) {
    if (project.deletedAt != null) continue;
    const candidateId = project.id ?? project.projectId;
    if (!candidateId || !project.workspaceRoot) continue;
    if (!isSameOrInsideProjectPath(project.workspaceRoot, cwd)) continue;
    const rootLength = normalizeProjectPathForComparison(project.workspaceRoot).length;
    if (rootLength > bestLength) {
      bestLength = rootLength;
      bestId = candidateId;
    }
  }
  return bestId;
}

function applySkillDisablePolicy(
  provider: ServerProvider,
  skills: ServerProvider["skills"],
  cwd: string | null | undefined,
  options: ResolveProviderSkillsOptions | undefined,
): ServerProvider["skills"] {
  if (skills.length === 0) {
    return skills;
  }
  const settings = options?.settings;
  const projectId = resolveProjectIdForSkills(cwd, options);

  const hardDisabledSet = new Set<string>();
  const globalStandbySet = new Set<string>();
  const projectStandbySet = new Set<string>();
  const projectAutoSet = new Set<string>();
  const addNormalized = (target: Set<string>, entries: ReadonlyArray<string> | undefined) => {
    if (!entries) return;
    for (const name of entries) {
      const normalized = name.trim().toLowerCase();
      if (normalized.length > 0) {
        target.add(normalized);
      }
    }
  };
  if (settings) {
    addNormalized(hardDisabledSet, settings.disabledGlobalSkillNames);
    addNormalized(globalStandbySet, settings.standbyGlobalSkillNames);
    if (projectId) {
      addNormalized(hardDisabledSet, settings.disabledSkillsByProject?.[projectId]);
      addNormalized(projectStandbySet, settings.standbySkillsByProject?.[projectId]);
      addNormalized(projectAutoSet, settings.autoSkillsByProject?.[projectId]);
    }
    const projectDisabled = mergeProjectDisabledSkills(
      settings.disabledSkills ?? [],
      projectId ? settings.projectSettingsOverrides?.[projectId]?.disabledSkills : undefined,
    );
    addNormalized(hardDisabledSet, projectDisabled);
  }

  const threadOverrideByName = new Map<string, boolean>();
  for (const [name, on] of Object.entries(options?.toolOverrides?.skills ?? {})) {
    const normalized = name.trim().toLowerCase();
    if (normalized.length > 0) {
      threadOverrideByName.set(normalized, on);
    }
  }

  const hasPolicyFlaggedSkill = skills.some(
    (skill) => skill.disabledByPolicy === true || skill.standbyByPolicy === true,
  );
  if (
    hardDisabledSet.size === 0 &&
    globalStandbySet.size === 0 &&
    projectStandbySet.size === 0 &&
    projectAutoSet.size === 0 &&
    threadOverrideByName.size === 0 &&
    !hasPolicyFlaggedSkill
  ) {
    return skills;
  }

  // Aggregate paths for same-named skills across all providers in the workspace so completions
  // match server-side resolveAgentTools/listAgentTools regardless of selected provider or ordering.
  const allProviders: ServerProvider[] = [];
  if (options?.providers && options.providers.length > 0) {
    for (const candidate of options.providers) {
      allProviders.push(candidate);
    }
    if (!allProviders.includes(provider)) {
      allProviders.push(provider);
    }
  } else {
    allProviders.push(provider);
  }

  const pathsByNameKey = new Map<string, Set<string>>();
  for (const candidateProvider of allProviders) {
    const candidateSkills =
      resolveProviderWorkspaceSnapshot(candidateProvider, cwd)?.skills ?? candidateProvider.skills;
    for (const candidateSkill of candidateSkills) {
      if (!candidateSkill.enabled && candidateSkill.disabledByPolicy !== true) {
        continue;
      }
      const key = candidateSkill.name.trim().toLowerCase();
      if (key.length === 0) continue;
      let pathSet = pathsByNameKey.get(key);
      if (!pathSet) {
        pathSet = new Set<string>();
        pathsByNameKey.set(key, pathSet);
      }
      pathSet.add(candidateSkill.path);
    }
  }

  const matchesAggregatedSet = (
    skill: ServerProviderSkill,
    aggregatedPaths: ReadonlySet<string> | undefined,
    set: ReadonlySet<string>,
  ): boolean => {
    if (set.size === 0) return false;
    if (isSkillMatchedBySet(skill, set)) return true;
    if (!aggregatedPaths) return false;
    for (const pathValue of aggregatedPaths) {
      const slug = extractProviderSkillFolderSlug(pathValue);
      if (slug !== null && set.has(slug)) {
        return true;
      }
    }
    return false;
  };

  let changed = false;
  const filtered = skills.map((skill) => {
    // Only skills transitioned true -> false by T3 policy (`disabledByPolicy: true`) can be
    // re-enabled by thread overrides or policy removal; provider-native disables always stay off.
    if (!skill.enabled && skill.disabledByPolicy !== true) {
      return skill;
    }
    const normalizedName = skill.name.trim().toLowerCase();
    const aggregatedPaths = pathsByNameKey.get(normalizedName);
    const settingsDisabled = matchesAggregatedSet(skill, aggregatedPaths, hardDisabledSet);
    const settingsStandby =
      !settingsDisabled &&
      (matchesAggregatedSet(skill, aggregatedPaths, projectStandbySet) ||
        (!matchesAggregatedSet(skill, aggregatedPaths, projectAutoSet) &&
          matchesAggregatedSet(skill, aggregatedPaths, globalStandbySet)));
    const explicitOverride = threadOverrideByName.get(normalizedName);
    const finalEnabled =
      explicitOverride !== undefined ? explicitOverride : !settingsDisabled && !settingsStandby;
    const finalStandby = explicitOverride === undefined && settingsStandby;
    const currentStandby = skill.standbyByPolicy === true;
    if (skill.enabled === finalEnabled && currentStandby === finalStandby) {
      return skill;
    }
    changed = true;
    if (finalStandby) {
      return { ...skill, enabled: false, disabledByPolicy: true, standbyByPolicy: true };
    }
    const { standbyByPolicy: _removedStandby, ...rest } = skill;
    return { ...rest, enabled: finalEnabled };
  });
  return changed ? filtered : skills;
}

export function resolveProviderSkillsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
  options?: ResolveProviderSkillsOptions,
): ServerProvider["skills"] {
  const baseSkills = resolveProviderWorkspaceSnapshot(provider, cwd)?.skills ?? provider.skills;
  return applySkillDisablePolicy(provider, baseSkills, cwd, options);
}

export function resolveProviderSlashCommandsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["slashCommands"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.slashCommands ?? provider.slashCommands;
}

/** A project's own provider config can add models that only its workspace snapshot lists. */
function resolveProviderModelsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["models"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.models ?? provider.models;
}

/** Providers keep their identity unless the cwd has its own catalog. */
export function resolveProvidersForCwd<P extends ServerProvider>(
  providers: ReadonlyArray<P>,
  cwd: string | null | undefined,
): ReadonlyArray<P> {
  const resolved = providers.map((provider) => {
    const models = resolveProviderModelsForCwd(provider, cwd);
    return models === provider.models ? provider : { ...provider, models };
  });
  return resolved.every((provider, index) => provider === providers[index]) ? providers : resolved;
}

const WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS = 10_000;
// A cwd that never scans, such as a deleted worktree, would otherwise retry forever.
const WORKSPACE_SNAPSHOT_MAX_ATTEMPTS = 3;

export interface ProviderWorkspaceSnapshotRefreshState {
  /**
   * When the last scan was requested. A request inside the TTL is not
   * repeated, so a client clock ahead of the server's cannot loop rescans.
   */
  readonly requestedAt: number | null;
  /** A failed scan is not retried before this time. */
  readonly retryNotBefore: number | null;
  /** Failed scans within the current request TTL. */
  readonly failedAttempts: number;
  readonly hadSnapshot: boolean;
  /** The server published a partial snapshot and is still discovering. */
  readonly snapshotPending: boolean;
}

const initialProviderWorkspaceSnapshotRefreshState: ProviderWorkspaceSnapshotRefreshState = {
  requestedAt: null,
  retryNotBefore: null,
  failedAttempts: 0,
  hadSnapshot: false,
  snapshotPending: false,
};

/**
 * Decides whether a composer looking at `cwd` should ask the server to rescan
 * the provider's workspace, and when to look again if a retry is due while the
 * server still reports the scan as pending.
 */
function planProviderWorkspaceSnapshotRefresh(
  previous: ProviderWorkspaceSnapshotRefreshState,
  provider: ServerProvider | null | undefined,
  cwd: string,
  now: number,
): {
  readonly state: ProviderWorkspaceSnapshotRefreshState;
  readonly refresh: boolean;
  readonly recheckAt: number | null;
} {
  const hasSnapshot = hasCompleteProviderWorkspaceSnapshot(provider, cwd);
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  const pending = Boolean(snapshot && isProviderWorkspaceSnapshotPending(snapshot));
  // Losing a snapshot (the server dropped it) lifts both the TTL and the retry
  // cooldown so the scan happens at once.
  const lost = previous.hadSnapshot && !hasSnapshot;
  const requestedAt = lost ? null : previous.requestedAt;
  const retryNotBefore =
    lost || (previous.retryNotBefore !== null && now >= previous.retryNotBefore)
      ? null
      : previous.retryNotBefore;
  const state = {
    requestedAt,
    retryNotBefore,
    failedAttempts:
      lost || (requestedAt !== null && now - requestedAt >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS)
        ? 0
        : previous.failedAttempts,
    hadSnapshot: hasSnapshot,
    snapshotPending: pending,
  };
  const refresh =
    (requestedAt === null || now - requestedAt >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS) &&
    !hasCurrentProviderWorkspaceSnapshot(provider, cwd, now) &&
    retryNotBefore === null;
  if (refresh) {
    return { state: { ...state, requestedAt: now }, refresh: true, recheckAt: null };
  }
  return { state, refresh: false, recheckAt: pending ? retryNotBefore : null };
}

/**
 * A scan that failed, or finished without a complete snapshot, cools down
 * before retrying. After the last attempt the request marker stays, so only
 * the TTL (or a snapshot loss) lets the next scan through.
 */
function failProviderWorkspaceSnapshotRefresh(
  state: ProviderWorkspaceSnapshotRefreshState,
  requestedAt: number,
  now: number,
  cooldownMs = WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS,
): ProviderWorkspaceSnapshotRefreshState {
  // A newer request, or a snapshot loss, already superseded this one.
  if (state.requestedAt !== requestedAt) return state;
  const failedAttempts = state.failedAttempts + 1;
  if (failedAttempts >= WORKSPACE_SNAPSHOT_MAX_ATTEMPTS) return { ...state, failedAttempts };
  return {
    ...state,
    requestedAt: null,
    retryNotBefore: cooldownMs === 0 ? null : now + cooldownMs,
    failedAttempts,
  };
}

/**
 * A scan is in flight, or the server is still discovering, for a cwd without a
 * complete snapshot, so its skills and commands may still arrive. A failed scan
 * clears `requestedAt`, and exhausted attempts end it, so this cannot stay true
 * for a scan that will not finish.
 */
export function isProviderWorkspaceSnapshotScanning(
  state: ProviderWorkspaceSnapshotRefreshState | undefined,
): boolean {
  return (
    state !== undefined &&
    (state.requestedAt !== null || state.snapshotPending) &&
    !state.hadSnapshot &&
    state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS
  );
}

type WorkspaceSnapshotStatus = "absent" | "pending" | "complete";

function resolveWorkspaceSnapshotStatus(
  provider: ServerProvider | undefined,
  cwd: string,
): WorkspaceSnapshotStatus {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  if (!snapshot) return "absent";
  return isProviderWorkspaceSnapshotPending(snapshot) ? "pending" : "complete";
}

interface ProviderWorkspaceSnapshotRefreshTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}

/**
 * Keeps one environment/provider/cwd workspace snapshot fresh while mounted:
 * reading scans when it is missing or stale, and refreshing re-checks (the
 * composer does as the user types). It owns the retry timer, so the timer dies
 * with the last subscriber.
 */
export function createProviderWorkspaceSnapshotRefreshAtomFamily(input: {
  readonly providers: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ServerProvider> | null>;
  readonly refreshProviders: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly instanceId: ProviderInstanceId; readonly cwd: string };
    },
    { readonly providers: ReadonlyArray<ServerProvider> },
    unknown
  >;
}) {
  // Plain-object keys compare structurally (Effect `Equal`/`Hash`).
  const family = Atom.family((target: ProviderWorkspaceSnapshotRefreshTarget) => {
    const { environmentId, instanceId, cwd } = target;
    const key = `${environmentId}:${instanceId}:${cwd}`;
    const findProvider = (providers: ReadonlyArray<ServerProvider> | null) =>
      providers?.find((provider) => provider.instanceId === instanceId);
    const statusAtom = Atom.make((get) =>
      resolveWorkspaceSnapshotStatus(findProvider(get(input.providers(environmentId))), cwd),
    ).pipe(Atom.withLabel(`provider-workspace-snapshot-status:${key}`));
    type Update = (
      state: ProviderWorkspaceSnapshotRefreshState,
    ) => ProviderWorkspaceSnapshotRefreshState;
    const refreshAtom: Atom.Writable<ProviderWorkspaceSnapshotRefreshState, Update> = Atom.writable(
      (get): ProviderWorkspaceSnapshotRefreshState => {
        get(statusAtom);
        // `once`: unrelated provider updates must not trigger a check.
        const provider = findProvider(get.once(input.providers(environmentId)));
        // @effect-diagnostics-next-line globalDate:off
        const now = Date.now();
        const previous = get.self<ProviderWorkspaceSnapshotRefreshState>();
        const plan = planProviderWorkspaceSnapshotRefresh(
          previous._tag === "Some" ? previous.value : initialProviderWorkspaceSnapshotRefreshState,
          provider,
          cwd,
          now,
        );
        if (plan.recheckAt !== null) {
          get.addFinalizer(deadlineStore(plan.recheckAt).subscribe(() => get.refreshSelf()));
        }
        if (!plan.refresh) return plan.state;
        const registry = get.registry;
        // Outlives this build on purpose: a rebuild must not drop the retry.
        // Once nothing subscribes, the retry state dies with the node; writing
        // would recreate and rebuild it, which scans again with no subscriber.
        const retry = (cooldownMs?: number) => {
          const node = registry.getNodes().get(refreshAtom);
          if (node === undefined || node.canBeRemoved) return;
          registry.set(refreshAtom, (state) =>
            // @effect-diagnostics-next-line globalDate:off
            failProviderWorkspaceSnapshotRefresh(state, now, Date.now(), cooldownMs),
          );
        };
        const retryLater = () => retry();
        void runAtomCommand(
          registry,
          input.refreshProviders,
          { environmentId, input: { instanceId, cwd } },
          { reportFailure: false },
        ).then((result) => {
          const refreshedProvider =
            result._tag === "Success" ? findProvider(result.value.providers) : undefined;
          const snapshot =
            refreshedProvider && resolveProviderWorkspaceSnapshot(refreshedProvider, cwd);
          // A new server timestamp proves progress even when the client clock is ahead.
          // @effect-diagnostics-next-line globalDate:off
          const completedAt = Date.now();
          const refreshed =
            hasCompleteProviderWorkspaceSnapshot(refreshedProvider, cwd) &&
            (hasCurrentProviderWorkspaceSnapshot(refreshedProvider, cwd, completedAt) ||
              snapshot?.checkedAt !==
                (provider && resolveProviderWorkspaceSnapshot(provider, cwd))?.checkedAt);
          if (!refreshed) return retryLater();
          // A reply is dropped when the provider changed while it was in flight, such as a
          // SessionStart rescan; ask again at once for the snapshot that change produced.
          const held = findProvider(registry.get(input.providers(environmentId)));
          if (!hasCompleteProviderWorkspaceSnapshot(held, cwd)) retry(0);
        }, retryLater);
        return plan.state;
      },
      (ctx, update: Update) => {
        ctx.setSelf(update(ctx.get(refreshAtom)));
        ctx.refreshSelf();
      },
    ).pipe(Atom.withLabel(`provider-workspace-snapshot-refresh:${key}`));
    return refreshAtom;
  });
  return (
    target: ProviderWorkspaceSnapshotRefreshTarget,
  ): Atom.Atom<ProviderWorkspaceSnapshotRefreshState> =>
    family({ environmentId: target.environmentId, instanceId: target.instanceId, cwd: target.cwd });
}

import type { EnvironmentId, ProjectId, RepositoryIdentity } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

export interface SourceControlWatchlistState {
  readonly mode: "watched" | "all";
  readonly projectKeys: ReadonlyArray<string>;
  readonly includeUpstream: boolean;
}

export interface WatchableProject {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly title: string;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

const STORAGE_KEY = "t3.sourceControl.watchlist.v1";
const MAX_WATCHED_PROJECTS = 200;

const DEFAULT_WATCHLIST_STATE: SourceControlWatchlistState = {
  mode: "watched",
  projectKeys: [],
  includeUpstream: false,
};

const WatchlistSchema = Schema.Struct({
  mode: Schema.Literals(["watched", "all"]),
  projectKeys: Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(
    Schema.isMaxLength(MAX_WATCHED_PROJECTS),
  ),
  includeUpstream: Schema.Boolean,
});

const decodeWatchlist = Schema.decodeUnknownOption(WatchlistSchema);

type WatchlistStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): WatchlistStorage | undefined {
  return typeof window === "undefined" ? undefined : window.localStorage;
}

export function watchlistProjectKey(project: {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
}): string {
  return `${project.environmentId}:${project.id}`;
}

function normalizeWatchlistState(state: SourceControlWatchlistState): SourceControlWatchlistState {
  const uniqueKeys = [...new Set(state.projectKeys.filter((key) => key.length > 0))].slice(
    0,
    MAX_WATCHED_PROJECTS,
  );
  return {
    mode: state.mode,
    projectKeys: uniqueKeys,
    includeUpstream: state.includeUpstream,
  };
}

export function readSourceControlWatchlist(
  storage?: WatchlistStorage,
): SourceControlWatchlistState {
  try {
    const raw = (storage ?? defaultStorage())?.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_WATCHLIST_STATE;
    const decoded = decodeWatchlist(JSON.parse(raw));
    return decoded._tag === "Some"
      ? normalizeWatchlistState(decoded.value)
      : DEFAULT_WATCHLIST_STATE;
  } catch {
    return DEFAULT_WATCHLIST_STATE;
  }
}

export function writeSourceControlWatchlist(
  state: SourceControlWatchlistState,
  storage?: WatchlistStorage,
): SourceControlWatchlistState {
  const normalized = normalizeWatchlistState(state);
  try {
    (storage ?? defaultStorage())?.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Storage can be full or unavailable; keep the in-memory update.
  }
  return normalized;
}

export function toggleWatchedProject(
  state: SourceControlWatchlistState,
  projectKey: string,
): SourceControlWatchlistState {
  const hasKey = state.projectKeys.includes(projectKey);
  const projectKeys = hasKey
    ? state.projectKeys.filter((key) => key !== projectKey)
    : [...state.projectKeys, projectKey];
  return normalizeWatchlistState({
    ...state,
    mode: "watched",
    projectKeys,
  });
}

export function setWatchlistMode(
  state: SourceControlWatchlistState,
  mode: "watched" | "all",
): SourceControlWatchlistState {
  return normalizeWatchlistState({ ...state, mode });
}

export function setIncludeUpstream(
  state: SourceControlWatchlistState,
  includeUpstream: boolean,
): SourceControlWatchlistState {
  return normalizeWatchlistState({ ...state, includeUpstream });
}

export function resolveEffectiveWatchlistProjects<
  T extends { readonly environmentId: EnvironmentId; readonly id: ProjectId },
>(projects: ReadonlyArray<T>, watchlist: SourceControlWatchlistState): ReadonlyArray<T> {
  if (watchlist.mode === "all") return projects;
  if (watchlist.projectKeys.length === 0) return [];
  const watched = new Set(watchlist.projectKeys);
  return projects.filter((project) => watched.has(watchlistProjectKey(project)));
}

function ownOriginRepositoryName(identity: RepositoryIdentity | null | undefined): string | null {
  const origin = identity?.origin;
  if (!origin) return null;
  const fromDisplay = origin.displayName?.trim();
  if (fromDisplay) return fromDisplay;
  const fromCanonical = origin.canonicalKey.split("/").slice(1).join("/").trim();
  return fromCanonical || null;
}

export function isForkProject(
  project: { readonly repositoryIdentity?: RepositoryIdentity | null | undefined } | undefined,
): boolean {
  return ownOriginRepositoryName(project?.repositoryIdentity) !== null;
}

/**
 * Returns true when an issue scope or PR repository belongs to the upstream parent of a forked
 * project rather than the user's own `origin` repository.
 */
export function isForkUpstreamRepository(
  project: { readonly repositoryIdentity?: RepositoryIdentity | null | undefined } | undefined,
  repositoryOrScope: string,
): boolean {
  const ownOrigin = ownOriginRepositoryName(project?.repositoryIdentity);
  if (ownOrigin === null) return false;
  return repositoryOrScope.trim().toLowerCase() !== ownOrigin.toLowerCase();
}

export function projectWatchlistSubtitle(
  project: { readonly repositoryIdentity?: RepositoryIdentity | null | undefined },
  includeUpstream: boolean,
): { readonly primaryRepo: string | null; readonly upstreamRepo: string | null } {
  const identity = project.repositoryIdentity;
  if (!identity) return { primaryRepo: null, upstreamRepo: null };
  const ownOrigin = ownOriginRepositoryName(identity);
  const resolvedPrimary =
    identity.displayName?.trim() ||
    identity.canonicalKey.split("/").slice(1).join("/").trim() ||
    null;
  if (ownOrigin !== null) {
    return {
      primaryRepo: ownOrigin,
      upstreamRepo:
        !includeUpstream &&
        resolvedPrimary !== null &&
        resolvedPrimary.toLowerCase() !== ownOrigin.toLowerCase()
          ? resolvedPrimary
          : null,
    };
  }
  return { primaryRepo: resolvedPrimary, upstreamRepo: null };
}

let cachedState: SourceControlWatchlistState | null = null;
const listeners = new Set<() => void>();
let storageListenerAttached = false;

function getSnapshot(): SourceControlWatchlistState {
  if (cachedState === null) {
    cachedState = readSourceControlWatchlist();
  }
  return cachedState;
}

function emitChange(): void {
  for (const listener of listeners) listener();
}

function attachStorageListener(): void {
  if (storageListenerAttached || typeof window === "undefined") return;
  storageListenerAttached = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== STORAGE_KEY) return;
    cachedState = readSourceControlWatchlist();
    emitChange();
  });
}

function subscribe(listener: () => void): () => void {
  attachStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function commitWatchlistState(
  updater: (current: SourceControlWatchlistState) => SourceControlWatchlistState,
): void {
  cachedState = writeSourceControlWatchlist(updater(getSnapshot()));
  emitChange();
}

export function useSourceControlWatchlist() {
  const state = useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_WATCHLIST_STATE);
  return {
    state,
    toggleProject: (projectKey: string) =>
      commitWatchlistState((current) => toggleWatchedProject(current, projectKey)),
    setMode: (mode: "watched" | "all") =>
      commitWatchlistState((current) => setWatchlistMode(current, mode)),
    setIncludeUpstream: (includeUpstream: boolean) =>
      commitWatchlistState((current) => setIncludeUpstream(current, includeUpstream)),
  };
}

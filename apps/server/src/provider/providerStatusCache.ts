import {
  type ProviderInstanceId,
  type ServerProvider,
  ServerProvider as ServerProviderSchema,
} from "@t3tools/contracts";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

const ProviderStatusCacheEntrySchema = Schema.Struct({
  ...ServerProviderSchema.fields,
  _modelRetentionKey: Schema.optionalKey(Schema.String),
});

const decodeProviderStatusCacheEntry = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProviderStatusCacheEntrySchema),
);

export interface ProviderStatusCacheEntry {
  readonly provider: ServerProvider;
  readonly modelRetentionKey?: string | undefined;
}

const mergeProviderModels = (
  fallbackModels: ReadonlyArray<ServerProvider["models"][number]>,
  cachedModels: ReadonlyArray<ServerProvider["models"][number]>,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const fallbackSlugs = new Set(fallbackModels.map((model) => model.slug));
  // Settings already supply current custom models; cached rows could resurrect removed ones.
  return [
    ...fallbackModels,
    ...cachedModels.filter((model) => !model.isCustom && !fallbackSlugs.has(model.slug)),
  ];
};

const BUILT_IN_DRIVER_ORDER: ReadonlyArray<string> = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "opencode",
  "antigravity",
  "fx",
  "kiro",
];

const driverRank = (driver: string): number => {
  const index = BUILT_IN_DRIVER_ORDER.indexOf(driver);
  return index === -1 ? BUILT_IN_DRIVER_ORDER.length : index;
};

export const orderProviderSnapshots = (
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> =>
  [...providers].toSorted(
    (left, right) =>
      driverRank(left.driver) - driverRank(right.driver) ||
      left.driver.localeCompare(right.driver) ||
      (left.displayName ?? "").localeCompare(right.displayName ?? "") ||
      left.instanceId.localeCompare(right.instanceId),
  );

const differsWhenDefined = (
  left: string | null | undefined,
  right: string | null | undefined,
): boolean => left !== undefined && right !== undefined && left !== right;

export const isCachedProviderCorrelated = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
  readonly cachedModelRetentionKey?: string | undefined;
  readonly fallbackModelRetentionKey?: string | undefined;
}): boolean =>
  input.cachedProvider.instanceId === input.fallbackProvider.instanceId &&
  input.cachedProvider.driver === input.fallbackProvider.driver &&
  !differsWhenDefined(
    input.cachedProvider.continuation?.groupKey,
    input.fallbackProvider.continuation?.groupKey,
  ) &&
  !differsWhenDefined(
    input.cachedProvider.runtimePaths?.homePath,
    input.fallbackProvider.runtimePaths?.homePath,
  ) &&
  !differsWhenDefined(
    input.cachedProvider.runtimePaths?.shadowHomePath,
    input.fallbackProvider.runtimePaths?.shadowHomePath,
  ) &&
  (input.cachedModelRetentionKey === undefined && input.fallbackModelRetentionKey === undefined
    ? true
    : input.cachedModelRetentionKey === input.fallbackModelRetentionKey);

export const hydrateCachedProvider = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
  readonly cachedModelRetentionKey?: string | undefined;
  readonly fallbackModelRetentionKey?: string | undefined;
}): ServerProvider => {
  if (!isCachedProviderCorrelated(input)) {
    return input.fallbackProvider;
  }

  if (
    !input.fallbackProvider.enabled ||
    input.cachedProvider.enabled !== input.fallbackProvider.enabled
  ) {
    return input.fallbackProvider;
  }

  const { message: _fallbackMessage, ...fallbackWithoutMessage } = input.fallbackProvider;
  const hydratedProvider: ServerProvider = {
    ...fallbackWithoutMessage,
    models: mergeProviderModels(input.fallbackProvider.models, input.cachedProvider.models),
    installed: input.cachedProvider.installed,
    version: input.cachedProvider.version,
    status: input.cachedProvider.status,
    auth: input.cachedProvider.auth,
    checkedAt: input.cachedProvider.checkedAt,
    slashCommands: input.cachedProvider.slashCommands,
    skills: input.cachedProvider.skills,
  };

  return input.cachedProvider.message
    ? { ...hydratedProvider, message: input.cachedProvider.message }
    : hydratedProvider;
};

/** Require matching instanceId and driver before hydration; filenames alone cannot authorize routing. */
export const resolveProviderStatusCachePath = Effect.fn("resolveProviderStatusCachePath")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
  }): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    return path.join(input.cacheDir, `${input.instanceId}.json`);
  },
);

export const readProviderStatusCacheEntry = Effect.fn(
  "providerStatusCache.readProviderStatusCacheEntry",
)(function* (
  filePath: string,
): Effect.fn.Return<ProviderStatusCacheEntry | undefined, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return undefined;
  }

  const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  return yield* decodeProviderStatusCacheEntry(trimmed).pipe(
    Effect.map(({ _modelRetentionKey, ...provider }): ProviderStatusCacheEntry => ({
      provider,
      ...(_modelRetentionKey !== undefined ? { modelRetentionKey: _modelRetentionKey } : {}),
    })),
    Effect.matchCauseEffect({
      onFailure: (cause) =>
        Effect.logWarning("failed to parse provider status cache, ignoring", {
          path: filePath,
          errorTag: causeErrorTag(cause),
        }).pipe(Effect.as(undefined)),
      onSuccess: Effect.succeed,
    }),
  );
});

export const readProviderStatusCache = Effect.fn("providerStatusCache.readProviderStatusCache")(
  function* (filePath: string) {
    const entry = yield* readProviderStatusCacheEntry(filePath);
    return entry?.provider;
  },
);

export const writeProviderStatusCache = (input: {
  readonly filePath: string;
  readonly provider: ServerProvider;
  readonly modelRetentionKey?: string | undefined;
}) => {
  const { updateState: _updateState, ...cacheableProvider } = input.provider;
  const serialized =
    input.modelRetentionKey !== undefined
      ? { ...cacheableProvider, _modelRetentionKey: input.modelRetentionKey }
      : cacheableProvider;
  return writeFileStringAtomically({
    filePath: input.filePath,
    contents: `${JSON.stringify(serialized, null, 2)}\n`,
  });
};

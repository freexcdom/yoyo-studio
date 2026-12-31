import {
  DEFAULT_SERVER_SETTINGS,
  hasPlaintextMcpUrlCredentials,
  type McpServerConfig,
  type McpServerName,
  type McpServerProjectOverride,
  type McpServerVariable,
  ModelSelection,
  ProjectId,
  ProjectScript,
  keepUnknownOverrideKeys,
  ProjectSettingsOverrides,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  redactMcpServerUrl,
  defaultInstanceIdForDriver,
  isProviderDriverKind,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  ResponseStreamingMode,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  type ManagedPolicySummary,
  globalIdleCompaction,
  isSecretReference,
  type SecretReference,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as ServerConfig from "./config.ts";
import { type DeepPartial, deepMerge } from "@t3tools/shared/Struct";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import { isCodexBoostExpired } from "@t3tools/shared/codexBoost";
import {
  applyServerSettingsPatch,
  deriveLegacyProjectOverrides,
  fallbackTextGenerationModelSelection,
  isModelSelectionProviderEnabled,
} from "@t3tools/shared/serverSettings";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import { secretProviderDefinitions } from "./secrets/secretProviderDefinitions.ts";
import { watchDirectoryReplacements } from "./watchDirectoryReplacements.ts";
import {
  readSecretFieldValues,
  sourceControlHostSecretName,
} from "./sourceControl/sourceControlHostSecrets.ts";
import { namesEnvironmentVariables } from "./mcp/mcpEnvironmentReferences.ts";
import {
  forgetMissingMcpServerSecrets,
  materializeMcpServerSecrets,
  mcpServerSecretNames,
  planMcpServerSecrets,
  redactMcpServerSecrets,
} from "./mcpServerSecrets.ts";

import {
  mapSettingsSecrets,
  mapSettingsSecretValues,
  withoutRemovedSecretProviderReferences,
  withoutRedirectedSimlockTokens,
  SECRET_REDACTED,
  type SettingsSecret,
} from "./settingsSecrets.ts";

export {
  resolveReviewGuideModelSelection,
  resolveSourceControlWriterModelSelection,
} from "@t3tools/shared/serverSettings";

const encodeServerSettings = Schema.encodeEffect(ServerSettings);
const encodeServerSettingsJson = Schema.encodeUnknownEffect(fromJsonStringPretty(ServerSettings));
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Conflicting flags resolve to false to preserve user disables.
const foldProviderInstanceEnabledFlags = (settings: ServerSettings): ServerSettings => {
  let changed = false;
  const providerInstances: Record<string, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    const config = instance.config;
    // Leave malformed flags for driver schema validation rather than silently repairing them.
    if (
      config === null ||
      typeof config !== "object" ||
      Array.isArray(config) ||
      typeof (config as { readonly enabled?: unknown }).enabled !== "boolean"
    ) {
      providerInstances[instanceId] = instance;
      continue;
    }
    const { enabled: configEnabled, ...restConfig } = config as Record<string, unknown> & {
      readonly enabled: boolean;
    };
    const resolved =
      instance.enabled === false || configEnabled === false
        ? false
        : (instance.enabled ?? configEnabled);
    changed = true;
    providerInstances[instanceId] = {
      ...instance,
      enabled: resolved,
      config: restConfig,
    } satisfies ProviderInstanceConfig;
  }
  if (!changed) {
    return settings;
  }
  return {
    ...settings,
    providerInstances: providerInstances as ServerSettings["providerInstances"],
  };
};

const normalizeServerSettings = (
  settings: ServerSettings,
): Effect.Effect<ServerSettings, ServerSettingsError> =>
  encodeServerSettings(settings).pipe(
    Effect.flatMap(decodeServerSettings),
    Effect.map(foldProviderInstanceEnabledFlags),
    Effect.map((next) => withIdleCompaction(next, globalIdleCompaction(next))),
    Effect.map((next) => ({ ...next, ...deriveLegacyProjectOverrides(next) })),
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath: "<memory>",
          operation: "normalize",
          cause,
        }),
    ),
  );

export function redactServerSettingsForClient(
  settings: ServerSettings,
  client: { readonly secretReferences: boolean },
): ServerSettings {
  const redacted = mapSettingsSecrets(settings, (secret) =>
    secret.sensitive
      ? { value: "", redacted: secret.redacted || secret.value.length > 0 }
      : { value: secret.value, redacted: false },
  );
  // Older clients decode secret fields as strings and fail on a reference, so they see a saved secret.
  const shaped = client.secretReferences
    ? redacted
    : mapSettingsSecretValues(redacted, (value) =>
        isSecretReference(value) ? SECRET_REDACTED : value,
      );
  return redactMcpServerSecrets({
    ...shaped,
    secretProviders: withoutUnknownSecretProviderConfigs(shaped),
  });
}

/** A client shown a reference as a saved secret sends that marker back; it keeps the reference. */
function withEchoedSecretReferences(current: ServerSettings, next: ServerSettings): ServerSettings {
  const references = new Map<string, SecretReference>();
  mapSettingsSecretValues(current, (value, secretName) => {
    if (isSecretReference(value)) references.set(secretName, value);
    return value;
  });
  if (references.size === 0) return next;
  return mapSettingsSecretValues(next, (value, secretName) =>
    value === SECRET_REDACTED ? (references.get(secretName) ?? value) : value,
  );
}

// A newer kind's config may hold credentials this build cannot recognize, so it never leaves the server.
function withoutUnknownSecretProviderConfigs(
  settings: ServerSettings,
): ServerSettings["secretProviders"] {
  return Object.fromEntries(
    Object.entries(settings.secretProviders).map(([id, entry]) => {
      if (secretProviderConfigGuards.has(entry.kind)) return [id, entry];
      const { config: _config, ...envelope } = entry;
      return [id, envelope];
    }),
  ) as ServerSettings["secretProviders"];
}

export function applyProviderInstanceMutation(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
): ServerSettings {
  const providerInstances = { ...settings.providerInstances };
  if (mutation.operation === "upsert" || mutation.operation === "create") {
    providerInstances[mutation.instanceId] = mutation.instance;
  } else {
    delete providerInstances[mutation.instanceId];
  }
  return { ...settings, providerInstances };
}

/** `settings` with one server in a project's overrides set, or removed with `null`; the rest is kept. */
function setProjectMcpServer(
  settings: ServerSettings,
  projectId: ProjectId,
  name: McpServerName,
  server: McpServerProjectOverride | null,
): ServerSettings {
  const entry = settings.projectSettingsOverrides[projectId];
  const { [name]: _replaced, ...others } = entry?.mcpServers ?? {};
  return {
    ...settings,
    projectSettingsOverrides: {
      ...settings.projectSettingsOverrides,
      [projectId]: {
        ...entry,
        mcpServers: server === null ? others : { ...others, [name]: server },
      },
    },
  };
}

const secretProviderConfigGuards = new Map(
  secretProviderDefinitions.definitions.map((definition) => [
    definition.kind as string,
    Schema.is(definition.configSchema),
  ]),
);

function mcpVariablesEqual(
  left: ReadonlyArray<McpServerVariable>,
  right: ReadonlyArray<McpServerVariable>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every((a, index) => {
    const b = right[index]!;
    return (
      a.name === b.name &&
      a.value === b.value &&
      a.sensitive === b.sensitive &&
      (a.valueRedacted === true) === (b.valueRedacted === true) &&
      b.storedAs === undefined
    );
  });
}

function mcpOAuthEqual(
  left: Extract<McpServerConfig["transport"], { type: "http" }>["oauth"],
  right: Extract<McpServerConfig["transport"], { type: "http" }>["oauth"],
): boolean {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  if (left.clientId !== right.clientId) return false;
  const a = left.clientSecret;
  const b = right.clientSecret;
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.value === b.value &&
    a.sensitive === b.sensitive &&
    (a.valueRedacted === true) === (b.valueRedacted === true) &&
    b.storedAs === undefined
  );
}

function mcpServerEntryEquals(
  stored: McpServerConfig | McpServerProjectOverride,
  candidate: McpServerConfig | McpServerProjectOverride,
): boolean {
  if (stored.enabled !== candidate.enabled) return false;
  const storedTransport = stored.transport;
  const candidateTransport = candidate.transport;
  if (storedTransport === undefined && candidateTransport === undefined) return true;
  if (storedTransport === undefined || candidateTransport === undefined) return false;
  if (storedTransport.type !== candidateTransport.type) return false;
  if (storedTransport.type === "stdio" && candidateTransport.type === "stdio") {
    return (
      storedTransport.command === candidateTransport.command &&
      storedTransport.args.length === candidateTransport.args.length &&
      storedTransport.args.every((arg, index) => arg === candidateTransport.args[index]) &&
      mcpVariablesEqual(storedTransport.env, candidateTransport.env)
    );
  }
  if (storedTransport.type === "http" && candidateTransport.type === "http") {
    return (
      storedTransport.url === candidateTransport.url &&
      mcpVariablesEqual(storedTransport.headers, candidateTransport.headers) &&
      mcpOAuthEqual(storedTransport.oauth, candidateTransport.oauth)
    );
  }
  return false;
}

function mcpServerEntryMatchesStored(
  currentEntry: McpServerConfig | McpServerProjectOverride | undefined,
  redactedEntry: McpServerConfig | McpServerProjectOverride | undefined,
  candidate: McpServerConfig | McpServerProjectOverride,
): boolean {
  return (
    (redactedEntry !== undefined && mcpServerEntryEquals(redactedEntry, candidate)) ||
    (currentEntry !== undefined && mcpServerEntryEquals(currentEntry, candidate))
  );
}

/**
 * Computes the effective settings patch for scope authorization by stripping echoed
 * MCP server entries that match the current stored configuration (raw or redacted),
 * while preserving any actual MCP additions, modifications, or deletions.
 */
export function effectivePatchForAuthorization(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const redactedCurrent = redactMcpServerSecrets(current);
  let nextMcpServers = patch.mcpServers;
  if (patch.mcpServers !== undefined) {
    const diffEntries = Object.entries(patch.mcpServers).filter(
      ([name, entry]) =>
        entry === null ||
        !mcpServerEntryMatchesStored(
          current.mcpServers[name],
          redactedCurrent.mcpServers[name],
          entry,
        ),
    );
    nextMcpServers =
      diffEntries.length === 0
        ? undefined
        : (Object.fromEntries(diffEntries) as typeof patch.mcpServers);
  }

  let nextProjectOverrides = patch.projectSettingsOverrides;
  if (patch.projectSettingsOverrides !== undefined) {
    nextProjectOverrides = Object.fromEntries(
      Object.entries(patch.projectSettingsOverrides).map(([projectId, entry]) => {
        const currentProjectServers =
          current.projectSettingsOverrides[projectId as ProjectId]?.mcpServers ?? {};
        const redactedProjectServers =
          redactedCurrent.projectSettingsOverrides[projectId as ProjectId]?.mcpServers ?? {};
        if (entry === null) {
          const deletedOwnedServers = Object.entries(currentProjectServers).filter(
            ([, server]) => server.transport !== undefined,
          );
          if (deletedOwnedServers.length === 0) return [projectId, null];
          return [
            projectId,
            { mcpServers: Object.fromEntries(deletedOwnedServers) } as ProjectSettingsOverrides,
          ];
        }
        const patchProjectServers = entry.mcpServers ?? {};
        const diffServers: Array<readonly [string, McpServerProjectOverride]> = [];
        for (const [name, currentServer] of Object.entries(currentProjectServers)) {
          if (!Object.hasOwn(patchProjectServers, name) && currentServer.transport !== undefined) {
            diffServers.push([name, currentServer]);
          }
        }
        for (const [name, patchServer] of Object.entries(patchProjectServers)) {
          const currentServer = currentProjectServers[name];
          const redactedServer = redactedProjectServers[name];
          if (mcpServerEntryMatchesStored(currentServer, redactedServer, patchServer)) {
            continue;
          }
          // Replacing a project's own transport with a switch-only entry removes its transport.
          if (patchServer.transport === undefined && currentServer?.transport !== undefined) {
            diffServers.push([name, currentServer]);
          } else {
            diffServers.push([name, patchServer]);
          }
        }
        const { mcpServers: _omit, ...restEntry } = entry;
        return [
          projectId,
          diffServers.length === 0
            ? restEntry
            : { ...restEntry, mcpServers: Object.fromEntries(diffServers) },
        ];
      }),
    ) as typeof patch.projectSettingsOverrides;
  }

  const { mcpServers: _omitMcp, projectSettingsOverrides: _omitProjects, ...restPatch } = patch;
  return {
    ...restPatch,
    ...(nextMcpServers === undefined ? {} : { mcpServers: nextMcpServers }),
    ...(nextProjectOverrides === undefined
      ? {}
      : { projectSettingsOverrides: nextProjectOverrides }),
  };
}

/** Restores stored HTTP MCP URLs when a client echoes back the redacted view unchanged. */
function restoreRedactedMcpServerUrls(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  const restoreEntry = <Entry extends McpServerConfig | McpServerProjectOverride>(
    previous: Entry | undefined,
    candidate: Entry,
  ): Entry => {
    if (previous?.transport?.type !== "http" || candidate.transport?.type !== "http") {
      return candidate;
    }
    const previousUrl = previous.transport.url;
    if (
      candidate.transport.url !== previousUrl &&
      candidate.transport.url === redactMcpServerUrl(previousUrl)
    ) {
      return {
        ...candidate,
        transport: { ...candidate.transport, url: previousUrl },
      };
    }
    return candidate;
  };
  let changed = false;
  const mcpServers = Object.fromEntries(
    Object.entries(next.mcpServers).map(([name, entry]) => {
      const restored = restoreEntry(current.mcpServers[name], entry);
      if (restored !== entry) changed = true;
      return [name, restored];
    }),
  ) as ServerSettings["mcpServers"];
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(next.projectSettingsOverrides).map(([projectId, overrides]) => {
      if (overrides.mcpServers === undefined) return [projectId, overrides];
      const prevServers = current.projectSettingsOverrides[projectId as ProjectId]?.mcpServers;
      let projectChanged = false;
      const restoredServers = Object.fromEntries(
        Object.entries(overrides.mcpServers).map(([name, entry]) => {
          const restored = restoreEntry(prevServers?.[name], entry);
          if (restored !== entry) projectChanged = true;
          return [name, restored];
        }),
      );
      if (!projectChanged) return [projectId, overrides];
      changed = true;
      return [projectId, { ...overrides, mcpServers: restoredServers }];
    }),
  ) as ServerSettings["projectSettingsOverrides"];
  return changed ? { ...next, mcpServers, projectSettingsOverrides } : next;
}

function ensureMcpServerUrlWritesAllowed(
  current: ServerSettings,
  next: ServerSettings,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  const checkEntry = (
    previous: { readonly transport?: McpServerConfig["transport"] } | undefined,
    candidate: { readonly transport?: McpServerConfig["transport"] },
    label: string,
  ): Effect.Effect<void, ServerSettingsError> | undefined => {
    if (candidate.transport?.type !== "http") return undefined;
    const prevUrl = previous?.transport?.type === "http" ? previous.transport.url : undefined;
    if (prevUrl === candidate.transport.url) return undefined;
    if (!hasPlaintextMcpUrlCredentials(candidate.transport.url)) return undefined;
    return Effect.fail(
      new ServerSettingsError({
        settingsPath,
        operation: "write-file",
        cause: new Error(
          `Plaintext credentials are not allowed in MCP server URL (${label}). Pass credentials in headers as a secret or use an environment variable reference such as \${ENV_VAR}.`,
        ),
      }),
    );
  };
  for (const [name, server] of Object.entries(next.mcpServers)) {
    const failure = checkEntry(current.mcpServers[name], server, name);
    if (failure !== undefined) return failure;
  }
  for (const [projectId, overrides] of Object.entries(next.projectSettingsOverrides)) {
    const prevProjectServers = current.projectSettingsOverrides[projectId as ProjectId]?.mcpServers;
    for (const [name, server] of Object.entries(overrides.mcpServers ?? {})) {
      const failure = checkEntry(prevProjectServers?.[name], server, `${projectId}/${name}`);
      if (failure !== undefined) return failure;
    }
  }
  return Effect.void;
}

// Rejects a kind this server has not loaded rather than storing a config it cannot check.
function ensureSecretProviderWritesAllowed(
  patch: ServerSettingsPatch,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  for (const [id, entry] of Object.entries(patch.secretProviders ?? {})) {
    if (entry === null) continue;
    const isConfig = secretProviderConfigGuards.get(entry.kind);
    const problem =
      isConfig === undefined
        ? `Unsupported secret provider kind: ${entry.kind}.`
        : isConfig(entry.config)
          ? undefined
          : `Invalid ${entry.kind} config for secret provider ${id}.`;
    if (problem !== undefined) {
      return Effect.fail(
        new ServerSettingsError({
          settingsPath,
          operation: "write-secret-provider",
          cause: new Error(problem),
        }),
      );
    }
  }
  return Effect.void;
}

function ensureProviderInstanceMutationAllowed(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  if (
    mutation.operation === "create" &&
    Object.hasOwn(settings.providerInstances, mutation.instanceId)
  ) {
    return Effect.fail(
      new ServerSettingsError({
        settingsPath,
        operation: "create-provider-instance",
        providerInstanceId: mutation.instanceId,
      }),
    );
  }
  return Effect.void;
}

const isInstanceUsageAccessAllowed = (
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): boolean => {
  const entry = settings.providerInstances[instanceId];
  if (entry === undefined || entry.usageAccess !== "allowed") {
    return false;
  }
  if (resolveProviderInstanceEnabled(entry)) {
    return true;
  }
  return Object.values(settings.projectSettingsOverrides).some(
    (overrides) => overrides?.providerInstances?.[instanceId]?.enabled === true,
  );
};

const revokedUsageAccessInstanceIds = (
  previous: ServerSettings,
  next: ServerSettings,
): ReadonlyArray<ProviderInstanceId> => {
  const revoked: Array<ProviderInstanceId> = [];
  for (const id of Object.keys(previous.providerInstances)) {
    const instanceId = id as ProviderInstanceId;
    if (
      isInstanceUsageAccessAllowed(previous, instanceId) &&
      !isInstanceUsageAccessAllowed(next, instanceId)
    ) {
      revoked.push(instanceId);
    }
  }
  return revoked;
};

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  {
    readonly start: Effect.Effect<void, ServerSettingsError>;

    readonly ready: Effect.Effect<void, ServerSettingsError>;

    /** The administrator's policy as clients see it; absent when unmanaged. */
    readonly managedPolicy?: ManagedPolicySummary | undefined;

    readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly updateSettings: (
      patch: ServerSettingsPatch,
      options?: {
        readonly beforeCommit?:
          | Effect.Effect<boolean>
          | ((current: ServerSettings) => Effect.Effect<boolean>);
      },
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    /** Atomically computes and persists a settings patch from the latest snapshot under the write lock. */
    readonly updateSettingsFromLatest?: (
      computePatch: (current: ServerSettings) => ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    /** Atomically clears codexBoostMode under the write lock only if it is still expired. */
    readonly disableExpiredCodexBoost: (
      nowMs?: number,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly updateProviderInstance: (
      mutation: ProviderInstanceMutation,
      patch?: ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    /** One MCP server in a project's overrides, set on the latest settings so no other change is lost. */
    readonly updateProjectMcpServer: (
      projectId: ProjectId,
      name: McpServerName,
      server: McpServerProjectOverride | null,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly withSettingsSnapshot: <A, E, R>(
      use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ServerSettingsError, R>;

    readonly streamChanges: Stream.Stream<ServerSettings>;

    /** Subscribe before reading a snapshot to retain changes before lazy stream startup. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;

    /** Process-unique boot id paired with `usageAccessRevocationGeneration` so restarts reset client-side high-water marks. */
    readonly usageAccessRevocationBootId?: string;

    /** Monotonic counter bumped synchronously whenever any instance loses `usageAccess === "allowed"`. */
    readonly usageAccessRevocationGeneration?: Effect.Effect<number>;

    /** Per-instance authoritative revocation generation bumped synchronously on any revocation. */
    readonly getUsageAccessRevocationGeneration?: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<number>;

    /** Atomic read of an instance's live usageAccess flag and revocation generation from the same authoritative settings source. */
    readonly getUsageAccessState?: (instanceId: ProviderInstanceId) => Effect.Effect<{
      readonly allowed: boolean;
      readonly revocationGeneration: number;
    }>;

    /** Monotonic per-process revision bumped on every settings change. */
    readonly settingsRevision?: Effect.Effect<number>;

    /** Atomic read of current authoritative settings paired with its revision, revocation generation, and boot id. */
    readonly getVersionedSettingsSnapshot?: Effect.Effect<{
      readonly settings: ServerSettings;
      readonly settingsRevision: number;
      readonly usageAccessRevocationGeneration: number;
      readonly usageAccessRevocationBootId: string;
    }>;
  }
>()("t3/serverSettings/ServerSettingsService") {
  static readonly layerTest = (
    overrides: DeepPartial<ServerSettings> = {},
    managedPolicy?: ManagedPolicySummary,
    options?: { readonly usageAccessRevocationBootId?: string },
  ) => layerTest(overrides, managedPolicy, options);
}

interface SettingsChangeUsageAccessVersion {
  readonly settingsRevision: number;
  readonly usageAccessRevocationGeneration: number;
  readonly usageAccessRevocationBootId: string;
}

interface VersionedServerSettingsChange extends SettingsChangeUsageAccessVersion {
  readonly settings: ServerSettings;
}

const settingsChangeVersions = new WeakMap<ServerSettings, SettingsChangeUsageAccessVersion>();

const tagSettingsChangeVersion = (
  settings: ServerSettings,
  version: SettingsChangeUsageAccessVersion,
): ServerSettings => {
  settingsChangeVersions.set(settings, version);
  return settings;
};

/** Reads the revocation generation and boot id atomically bound when a settings change was emitted. */
export const readSettingsChangeVersion = (
  settings: ServerSettings,
): SettingsChangeUsageAccessVersion | undefined => settingsChangeVersions.get(settings);

let nextRevocationBootSequence = 0;

const nextUsageAccessRevocationBootId = Effect.gen(function* () {
  const bootTimeMs = yield* Clock.currentTimeMillis;
  const bootNonce = yield* Random.nextInt;
  nextRevocationBootSequence += 1;
  return `${bootTimeMs.toString(36)}-${nextRevocationBootSequence.toString(36)}-${Math.abs(bootNonce).toString(36)}`;
});

const makeTest = Effect.fn("serverSettings.makeTest")(function* (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
  options?: { readonly usageAccessRevocationBootId?: string },
) {
  const { automaticGitFetchInterval, providerHealthRefreshInterval, ...overridesForMerge } =
    overrides;
  const merged = deepMerge(DEFAULT_SERVER_SETTINGS, overridesForMerge);
  const initialSettings = yield* normalizeServerSettings({
    ...merged,
    ...(automaticGitFetchInterval !== undefined
      ? { automaticGitFetchInterval: automaticGitFetchInterval as Duration.Duration }
      : {}),
    ...(providerHealthRefreshInterval !== undefined
      ? { providerHealthRefreshInterval: providerHealthRefreshInterval as Duration.Duration }
      : {}),
  });
  const currentSettingsRef = yield* Ref.make<ServerSettings>(initialSettings);
  const writeSemaphore = yield* Semaphore.make(1);
  const changesPubSub = yield* PubSub.unbounded<VersionedServerSettingsChange>();
  const usageAccessRevocationBootId =
    options?.usageAccessRevocationBootId ?? (yield* nextUsageAccessRevocationBootId);
  let settingsRevision = 0;
  let usageAccessRevocationGeneration = 0;
  const usageAccessRevocationByInstance = new Map<ProviderInstanceId, number>();
  const getSettings = Ref.get(currentSettingsRef).pipe(Effect.map(resolveTextGenerationProvider));

  const updateTestSettings = (
    update: (current: ServerSettings) => Effect.Effect<ServerSettings, ServerSettingsError>,
    options?: {
      readonly beforeCommit?:
        | Effect.Effect<boolean>
        | ((current: ServerSettings) => Effect.Effect<boolean>);
    },
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const previous = yield* Ref.get(currentSettingsRef);
        const updated = restoreRedactedMcpServerUrls(previous, yield* update(previous));
        const nextSettings = yield* normalizeServerSettings(updated);
        yield* ensureMcpServerUrlWritesAllowed(previous, nextSettings, "test settings");
        const beforeCommitEffect =
          options?.beforeCommit === undefined
            ? undefined
            : typeof options.beforeCommit === "function"
              ? options.beforeCommit(previous)
              : options.beforeCommit;
        if (beforeCommitEffect !== undefined && !(yield* beforeCommitEffect)) {
          return yield* new ServerSettingsError({
            settingsPath: "test settings",
            operation: "write-file",
            cause: new Error("Settings write aborted by beforeCommit guard."),
          });
        }
        settingsRevision += 1;
        const revokedIds = revokedUsageAccessInstanceIds(previous, nextSettings);
        if (revokedIds.length > 0) {
          usageAccessRevocationGeneration += 1;
          for (const id of revokedIds) {
            usageAccessRevocationByInstance.set(
              id,
              (usageAccessRevocationByInstance.get(id) ?? 0) + 1,
            );
          }
        }
        yield* Ref.set(currentSettingsRef, nextSettings);
        const resolved = resolveTextGenerationProvider(nextSettings);
        yield* PubSub.publish(changesPubSub, {
          settings: resolved,
          settingsRevision,
          usageAccessRevocationGeneration,
          usageAccessRevocationBootId,
        });
        return resolved;
      }),
    );

  return {
    managedPolicy,
    start: Effect.void,
    ready: Effect.void,
    getSettings,
    updateSettings: (patch, options) =>
      updateTestSettings(
        (currentSettings) => Effect.succeed(applyServerSettingsPatch(currentSettings, patch)),
        options,
      ),
    updateSettingsFromLatest: (computePatch) =>
      updateTestSettings((currentSettings) =>
        Effect.succeed(applyServerSettingsPatch(currentSettings, computePatch(currentSettings))),
      ),
    disableExpiredCodexBoost: (nowMs) =>
      updateTestSettings((currentSettings) =>
        Effect.gen(function* () {
          const checkNowMs = nowMs ?? (yield* Clock.currentTimeMillis);
          if (!isCodexBoostExpired(currentSettings.codexBoostMode, checkNowMs)) {
            return currentSettings;
          }
          return {
            ...currentSettings,
            codexBoostMode: {
              enabled: false,
              tier: currentSettings.codexBoostMode.tier,
              autoDisableAt: null,
            },
          };
        }),
      ),
    updateProviderInstance: (mutation, patch = {}) =>
      updateTestSettings((currentSettings) =>
        Effect.gen(function* () {
          yield* ensureProviderInstanceMutationAllowed(currentSettings, mutation, "test settings");
          const patched = applyServerSettingsPatch(currentSettings, patch);
          return applyProviderInstanceMutation(patched, mutation);
        }),
      ),
    updateProjectMcpServer: (projectId, name, server) =>
      updateTestSettings((currentSettings) =>
        Effect.succeed(setProjectMcpServer(currentSettings, projectId, name, server)),
      ),
    withSettingsSnapshot: (use) =>
      writeSemaphore.withPermits(1)(getSettings.pipe(Effect.flatMap(use))),
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub).pipe(
        Stream.map(
          ({
            settings,
            settingsRevision: revision,
            usageAccessRevocationGeneration: generation,
            usageAccessRevocationBootId: bootId,
          }) =>
            tagSettingsChangeVersion(
              { ...settings },
              {
                settingsRevision: revision,
                usageAccessRevocationGeneration: generation,
                usageAccessRevocationBootId: bootId,
              },
            ),
        ),
      );
    },
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) =>
          Stream.fromSubscription(subscription).pipe(
            Stream.map(
              ({
                settings,
                settingsRevision: revision,
                usageAccessRevocationGeneration: generation,
                usageAccessRevocationBootId: bootId,
              }) =>
                tagSettingsChangeVersion(
                  { ...settings },
                  {
                    settingsRevision: revision,
                    usageAccessRevocationGeneration: generation,
                    usageAccessRevocationBootId: bootId,
                  },
                ),
            ),
          ),
        ),
      );
    },
    usageAccessRevocationBootId,
    usageAccessRevocationGeneration: Effect.sync(() => usageAccessRevocationGeneration),
    settingsRevision: Effect.sync(() => settingsRevision),
    getUsageAccessRevocationGeneration: (instanceId) =>
      Effect.sync(() => usageAccessRevocationByInstance.get(instanceId) ?? 0),
    getUsageAccessState: (instanceId) =>
      Ref.get(currentSettingsRef).pipe(
        Effect.map((settings) => ({
          allowed: isInstanceUsageAccessAllowed(settings, instanceId),
          revocationGeneration: usageAccessRevocationByInstance.get(instanceId) ?? 0,
        })),
      ),
    getVersionedSettingsSnapshot: Ref.get(currentSettingsRef).pipe(
      Effect.map((settings) => ({
        settings: resolveTextGenerationProvider(settings),
        settingsRevision,
        usageAccessRevocationGeneration,
        usageAccessRevocationBootId,
      })),
    ),
  } satisfies ServerSettingsService["Service"];
});

/** Test settings; `managedPolicy` only tells consumers a policy applies, it does not lock values. */
export const layerTest = (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
  options?: { readonly usageAccessRevocationBootId?: string },
) => Layer.effect(ServerSettingsService, makeTest(overrides, managedPolicy, options));

// Accept retired token delivery only on load so one old value cannot reset all settings.
const PersistedResponseStreamingMode = Schema.Union([
  ResponseStreamingMode,
  Schema.Literal("token"),
]).pipe(
  Schema.decodeTo(
    ResponseStreamingMode,
    SchemaTransformation.transform({
      decode: (mode) => (mode === "token" ? "paragraph" : mode),
      encode: (mode) => mode,
    }),
  ),
);
const PersistedServerSettings = Schema.Struct({
  ...ServerSettings.fields,
  responseStreamingMode: PersistedResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    keepUnknownOverrideKeys(
      Schema.Struct({
        ...ProjectSettingsOverrides.fields,
        responseStreamingMode: Schema.optionalKey(PersistedResponseStreamingMode),
      }),
    ),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
// Parse first and decode second, so a managed policy can fill its defaults in between.
const decodeSettingsFileJsonExit = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));
const decodePersistedServerSettingsExit = Schema.decodeUnknownExit(PersistedServerSettings);

/**
 * The settings on disk with the managed policy laid over them, read without the service: no
 * database, no write, no legacy migration. A missing or unreadable file reads as the defaults.
 */
export const readServerSettingsFromDisk = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const { settings: managed } = yield* ManagedPolicy.ManagedPolicy;
  const raw = yield* fs.readFileString(settingsPath).pipe(Effect.option);
  return managed.applyLocks(
    Option.isNone(raw) ? managed.defaults : decodeSettingsFile(raw.value, managed).settings,
  );
}).pipe(Effect.withSpan("ServerSettings.readServerSettingsFromDisk"));
const LegacyProviderSettingsJson = fromLenientJson(
  Schema.Struct({
    providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    bitbucket: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    github: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeLegacyProviderSettingsJsonExit = Schema.decodeUnknownExit(LegacyProviderSettingsJson);

/**
 * An MCP server written the way other agents' configs and server docs write one, as
 * `{command, args, env}` or `{url, headers, oauth}`, read as T3's shape. Its env, headers and
 * OAuth client secret count as secrets, so the load moves them to the secret store and rewrites
 * the entry.
 */
function readMcpServerSnippet(entry: unknown): unknown {
  if (!Predicate.isObject(entry) || "transport" in entry) return entry;
  const variables = (values: unknown) =>
    Predicate.isObject(values)
      ? Object.entries(values).map(([name, value]) => ({
          name,
          value,
          // A value naming an environment variable holds no secret, so it stays as written.
          sensitive: typeof value !== "string" || !namesEnvironmentVariables(value),
        }))
      : values;
  const enabled = "enabled" in entry ? { enabled: entry.enabled } : {};
  if (typeof entry.command === "string") {
    const { args, env } = entry;
    const transport = { type: "stdio", command: entry.command, args, env: variables(env) };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  // Google's docs and some editors write `serverUrl`.
  const url = typeof entry.url === "string" ? entry.url : entry.serverUrl;
  if (typeof url === "string") {
    const { oauth } = entry;
    const transport = {
      type: "http",
      url,
      headers: variables(entry.headers),
      oauth:
        Predicate.isObject(oauth) && typeof oauth.clientSecret === "string"
          ? { ...oauth, clientSecret: { value: oauth.clientSecret } }
          : oauth,
    };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  return entry;
}

const withoutUndefined = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

function readMcpServerSnippets(file: unknown): unknown {
  if (!Predicate.isObject(file)) return file;
  const servers = (value: unknown) =>
    Predicate.isObject(value)
      ? Object.fromEntries(
          Object.entries(value).map(([name, entry]) => [name, readMcpServerSnippet(entry)]),
        )
      : value;
  const projects = file.projectSettingsOverrides;
  return withoutUndefined({
    ...file,
    mcpServers: servers(file.mcpServers),
    projectSettingsOverrides: Predicate.isObject(projects)
      ? Object.fromEntries(
          Object.entries(projects).map(([id, overrides]) => [
            id,
            Predicate.isObject(overrides) && overrides.mcpServers !== undefined
              ? { ...overrides, mcpServers: servers(overrides.mcpServers) }
              : overrides,
          ]),
        )
      : projects,
  });
}

/** Drops legacy single-vendor `engineering` overrides before strict schema decoding on disk reads. */
function stripLegacySingleVendorComputeModeEngineering(file: unknown): unknown {
  if (!Predicate.isObject(file)) return file;
  const profiles = file.computeModeProfiles;
  if (!Predicate.isObject(profiles)) return file;
  let changed = false;
  const nextProfiles: Record<string, unknown> = { ...profiles };
  for (const mode of ["google_only", "codex_only"] as const) {
    const entry = profiles[mode];
    if (Predicate.isObject(entry) && "engineering" in entry) {
      const { engineering: _legacyEngineering, ...rest } = entry;
      if (Object.keys(rest).length === 0) {
        delete nextProfiles[mode];
      } else {
        nextProfiles[mode] = rest;
      }
      changed = true;
    }
  }
  return changed ? { ...file, computeModeProfiles: nextProfiles } : file;
}

/**
 * A settings file as the server reads it: its settings, or the defaults when the file or its
 * legacy fields are rejected, with the cause. Pure, so the CLI reads files as the server does.
 */
function decodeSettingsFile(
  raw: string,
  managed: ManagedPolicy.ManagedPolicy["Service"]["settings"],
) {
  const parsed = decodeSettingsFileJsonExit(raw);
  const decoded = Exit.isFailure(parsed)
    ? parsed
    : decodePersistedServerSettingsExit(
        managed.withDefaults(
          stripLegacySingleVendorComputeModeEngineering(readMcpServerSnippets(parsed.value)),
        ),
      );
  const legacy = decodeLegacyProviderSettingsJsonExit(raw);
  const failure = Exit.isFailure(decoded)
    ? decoded.cause
    : Exit.isFailure(legacy)
      ? legacy.cause
      : undefined;
  const settings: ServerSettings =
    Exit.isSuccess(decoded) && failure === undefined
      ? decoded.value
      : // The file may hold an opt-out we can no longer read; never resume threads on a guess.
        {
          ...managed.defaults,
          continueThreadsAfterServerUpdate: false,
          usageHistoryRetentionDays: "unlimited",
        };
  return { settings, legacy: Exit.isSuccess(legacy) ? legacy.value : undefined, failure };
}

const LEGACY_BITBUCKET_SECRET_NAMES: Readonly<Record<string, string>> = {
  accessToken: "bitbucket-access-token",
  apiToken: "bitbucket-api-token",
};
const legacyGitHubTokenSecretName = (host: string) =>
  `github-token-${Buffer.from(host.trim().toLowerCase(), "utf8").toString("base64url")}`;

function migrateLegacySourceControlSettings(
  settings: ServerSettings,
  legacy: {
    readonly bitbucket?: Readonly<Record<string, unknown>> | undefined;
    readonly github?: Readonly<Record<string, unknown>> | undefined;
  },
): {
  readonly settings: ServerSettings;
  readonly secretMoves: ReadonlyArray<{ readonly from: string; readonly to: string }>;
} {
  const sourceControlHosts = { ...settings.sourceControlHosts };
  const secretMoves: Array<{ readonly from: string; readonly to: string }> = [];
  if (legacy.bitbucket !== undefined && sourceControlHosts.bitbucket === undefined) {
    sourceControlHosts.bitbucket = legacy.bitbucket;
    for (const [field, from] of Object.entries(LEGACY_BITBUCKET_SECRET_NAMES)) {
      if (legacy.bitbucket[field] !== SECRET_REDACTED) continue;
      secretMoves.push({
        from,
        to: sourceControlHostSecretName({ kind: "bitbucket", field, serverHost: null }),
      });
    }
  }
  if (legacy.github !== undefined && sourceControlHosts.github === undefined) {
    sourceControlHosts.github = legacy.github;
    for (const [serverHost, value] of readSecretFieldValues(legacy.github.tokens)) {
      if (serverHost === null || value !== SECRET_REDACTED) continue;
      secretMoves.push({
        from: legacyGitHubTokenSecretName(serverHost),
        to: sourceControlHostSecretName({ kind: "github", field: "tokens", serverHost }),
      });
    }
  }
  return { settings: { ...settings, sourceControlHosts }, secretMoves };
}

const HISTORY_RESTORED_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  ["cursor", "grok", "opencode"].map((driver) => ProviderDriverKind.make(driver)),
);

function migrateLegacyProviderSettings(
  settings: ServerSettings,
  legacyProviders: Readonly<Record<string, unknown>>,
  providerHistory: ReadonlyArray<{
    readonly providerName: string;
    readonly providerInstanceId: string | null;
  }>,
): ServerSettings {
  const usedProviders = new Set<string>(providerHistory.map(({ providerName }) => providerName));
  const usedProviderInstances = new Set<string>(
    providerHistory.map(
      ({ providerName, providerInstanceId }) => providerInstanceId ?? providerName,
    ),
  );

  const providerInstances: Record<ProviderInstanceId, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances) as Array<
    [ProviderInstanceId, ProviderInstanceConfig]
  >) {
    providerInstances[instanceId] =
      instance.enabled === undefined &&
      HISTORY_RESTORED_DRIVERS.has(instance.driver) &&
      usedProviderInstances.has(instanceId)
        ? { ...instance, enabled: true }
        : instance;
  }

  const legacyEntries = new Map(Object.entries(legacyProviders));
  for (const driver of HISTORY_RESTORED_DRIVERS) {
    if (!legacyEntries.has(driver)) legacyEntries.set(driver, {});
  }
  for (const [kind, blob] of legacyEntries) {
    if (!isProviderDriverKind(kind) || blob === null || typeof blob !== "object") continue;
    if (Array.isArray(blob)) continue;
    const driver = kind;
    const instanceId = defaultInstanceIdForDriver(driver);
    if (Object.hasOwn(providerInstances, instanceId)) continue;

    const { enabled: rawEnabled, ...config } = blob as Record<string, unknown>;
    const explicitEnabled = typeof rawEnabled === "boolean" ? rawEnabled : undefined;
    const enabled =
      explicitEnabled ??
      (HISTORY_RESTORED_DRIVERS.has(driver) && usedProviders.has(driver) ? true : undefined);
    const driverDefault = resolveProviderInstanceEnabled({ driver, config: {} });
    if (Object.keys(config).length === 0 && (enabled === undefined || enabled === driverDefault)) {
      continue;
    }
    providerInstances[instanceId] = {
      driver,
      ...(enabled === undefined ? {} : { enabled }),
      config,
    } satisfies ProviderInstanceConfig;
  }

  return {
    ...settings,
    providerInstances,
  };
}

const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");

function selectionSupportsTextGeneration(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  return settings.providerInstances[selection.instanceId]?.driver !== ACP_REGISTRY_DRIVER;
}

type DriverAllowed = (driver: ProviderDriverKind) => boolean;
const anyDriver: DriverAllowed = () => true;

function resolveTextGenerationProvider(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed = anyDriver,
): ServerSettings {
  const selection = settings.textGenerationModelSelection;
  return isModelSelectionProviderEnabled(settings, selection) &&
    selectionSupportsTextGeneration(settings, selection) &&
    isDriverAllowed(
      settings.providerInstances[selection.instanceId]?.driver ??
        ProviderDriverKind.make(selection.instanceId),
    )
    ? settings
    : fallbackTextGenerationProvider(settings, isDriverAllowed);
}

function fallbackTextGenerationProvider(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed,
): ServerSettings {
  const fallback = fallbackTextGenerationModelSelection(
    settings.providerInstances,
    (instanceId, driver) =>
      // A default instance id can be configured with another driver.
      isDriverAllowed(settings.providerInstances[instanceId]?.driver ?? driver) &&
      resolveProviderInstanceEnabled(
        settings.providerInstances[instanceId] ?? { driver, config: {} },
      ),
    { defaultModelSelection: settings.defaultModelSelection },
  );
  return fallback === null ? settings : { ...settings, textGenerationModelSelection: fallback };
}

const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "textGenerationModelSelection",
  "fallbackModelSelection",
  "pullRequestMergeMethod",
  // Empty by default, these hold one whole value, which a managed policy can default.
  ...Object.entries(DEFAULT_SERVER_SETTINGS).flatMap(([key, value]) =>
    value === null ? [key] : [],
  ),
]);

function stripDefaultServerSettings(current: unknown, defaults: unknown): unknown | undefined {
  if (Array.isArray(current) || Array.isArray(defaults)) {
    return Equal.equals(current, defaults) ? undefined : current;
  }

  if (
    current !== null &&
    defaults !== null &&
    typeof current === "object" &&
    typeof defaults === "object"
  ) {
    const currentRecord = current as Record<string, unknown>;
    const defaultsRecord = defaults as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    for (const key of Object.keys(currentRecord)) {
      if (ATOMIC_SETTINGS_KEYS.has(key)) {
        if (!Equal.equals(currentRecord[key], defaultsRecord[key])) {
          next[key] = currentRecord[key];
        }
      } else {
        const stripped = stripDefaultServerSettings(currentRecord[key], defaultsRecord[key]);
        if (stripped !== undefined) {
          next[key] = stripped;
        }
      }
    }

    return Object.keys(next).length > 0 ? next : undefined;
  }

  return Object.is(current, defaults) ? undefined : current;
}

const decodeProjectScriptsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);
const decodeModelSelectionJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(ModelSelection)),
);

interface LegacyProjectSettingsRow {
  readonly projectId: string;
  readonly defaultModelSelection: string | null;
  readonly defaultThreadEnvMode: string | null;
  readonly autoPull: number;
  readonly scripts: string;
}

// projectSettingsFolded prevents restarts from undoing later UI resets.
function foldLegacyProjectSettings(
  settings: ServerSettings,
  rows: ReadonlyArray<LegacyProjectSettingsRow>,
): ServerSettings {
  if (settings.projectSettingsFolded) return settings;
  if (
    rows.length === 0 &&
    Object.keys(settings.projectAgentBrowserAccessOverrides).length === 0 &&
    Object.keys(settings.projectAutoPullOverrides).length === 0 &&
    Object.keys(settings.projectScriptOverrides).length === 0
  ) {
    return settings;
  }
  const entries: Record<string, ProjectSettingsOverrides> = {
    ...settings.projectSettingsOverrides,
  };
  const set = <K extends keyof ProjectSettingsOverrides>(
    projectId: string,
    key: K,
    value: ProjectSettingsOverrides[K] | undefined,
  ) => {
    if (value === undefined) return;
    const entry = entries[projectId] ?? {};
    if (Object.hasOwn(entry, key)) return;
    entries[projectId] = { ...entry, [key]: value };
  };
  for (const [projectId, value] of Object.entries(settings.projectAgentBrowserAccessOverrides)) {
    set(projectId, "enableAgentBrowserAccess", value);
  }
  for (const [projectId, value] of Object.entries(settings.projectAutoPullOverrides)) {
    set(projectId, "defaultAutoPull", value);
  }
  // A stored null resets to machine defaults, so the project's aggregate scripts must not resurface.
  const resetScripts = new Set<string>();
  for (const [projectId, value] of Object.entries(settings.projectScriptOverrides)) {
    if (value === null) resetScripts.add(projectId);
    else set(projectId, "defaultProjectScripts", value);
  }
  for (const row of rows) {
    const model = decodeModelSelectionJson(row.defaultModelSelection ?? "null");
    if (Option.isSome(model) && model.value !== null) {
      set(row.projectId, "defaultModelSelection", model.value);
    }
    if (row.defaultThreadEnvMode === "local" || row.defaultThreadEnvMode === "worktree") {
      set(row.projectId, "defaultThreadEnvMode", row.defaultThreadEnvMode);
    }
    if (row.autoPull === 1) set(row.projectId, "defaultAutoPull", true);
    const scripts = decodeProjectScriptsJson(row.scripts);
    if (Option.isSome(scripts) && scripts.value.length > 0 && !resetScripts.has(row.projectId)) {
      set(row.projectId, "defaultProjectScripts", scripts.value);
    }
  }
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(entries).filter(([, entry]) => Object.keys(entry).length > 0),
  );
  return {
    ...settings,
    projectSettingsOverrides,
    projectSettingsFolded: true,
    ...deriveLegacyProjectOverrides({ projectSettingsOverrides }),
  };
}

const make = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const sql = yield* SqlClient.SqlClient;
  const {
    settings: managed,
    providers: managedProviders,
    summary: managedPolicy,
  } = yield* ManagedPolicy.ManagedPolicy;
  // Locks are laid over every settings value that leaves this service, never persisted.
  const toEffective = (settings: ServerSettings) =>
    resolveTextGenerationProvider(
      managedProviders.applyLimits(managed.applyLocks(settings)),
      managedProviders.isDriverAllowed,
    );
  const writeSemaphore = yield* Semaphore.make(1);
  const cacheKey = "settings" as const;
  const changesPubSub = yield* PubSub.unbounded<VersionedServerSettingsChange>();
  const usageAccessRevocationBootId = yield* nextUsageAccessRevocationBootId;
  let lastSettingsForRevocation: ServerSettings | null = null;
  let settingsRevision = 0;
  let usageAccessRevocationGeneration = 0;
  const usageAccessRevocationByInstance = new Map<ProviderInstanceId, number>();
  const trackRevocation = (next: ServerSettings, previous?: ServerSettings) => {
    const baseline = previous ?? lastSettingsForRevocation;
    if (baseline !== null) {
      const revokedIds = revokedUsageAccessInstanceIds(baseline, next);
      if (revokedIds.length > 0) {
        usageAccessRevocationGeneration += 1;
        for (const id of revokedIds) {
          usageAccessRevocationByInstance.set(
            id,
            (usageAccessRevocationByInstance.get(id) ?? 0) + 1,
          );
        }
      }
    }
    lastSettingsForRevocation = next;
  };
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, ServerSettingsError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const emitChange = (settings: ServerSettings, previous?: ServerSettings) =>
    Effect.sync(() => {
      settingsRevision += 1;
      trackRevocation(settings, previous);
      return {
        settings,
        settingsRevision,
        usageAccessRevocationGeneration,
        usageAccessRevocationBootId,
      } satisfies VersionedServerSettingsChange;
    }).pipe(Effect.flatMap((change) => PubSub.publish(changesPubSub, change).pipe(Effect.asVoid)));

  const readConfigExists = fs.exists(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "check-exists",
          cause,
        }),
    ),
  );

  const readRawConfig = fs.readFileString(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "read-file",
          cause,
        }),
    ),
  );

  // The file before this write, parsed; only read when policy defaults need it.
  const readStoredSettings = Effect.gen(function* () {
    if (!(yield* readConfigExists)) return undefined;
    const parsed = decodeSettingsFileJsonExit(yield* readRawConfig);
    return Exit.isSuccess(parsed)
      ? stripLegacySingleVendorComputeModeEngineering(parsed.value)
      : undefined;
  });

  const writeSettingsAtomically = Effect.fnUntraced(
    function* (settings: ServerSettings) {
      const stripped = stripDefaultServerSettings(settings, managed.defaults) ?? {};
      const sparseSettingsJson = yield* encodeServerSettingsJson(
        managed.keepStored === undefined
          ? stripped
          : managed.keepStored(stripped, settings, yield* readStoredSettings, (key) =>
              ATOMIC_SETTINGS_KEYS.has(key),
            ),
      );

      return yield* writeFileStringAtomically({
        filePath: settingsPath,
        contents: `${sparseSettingsJson}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
    },
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "write-file",
          cause,
        }),
    ),
  );

  const moveInlineSettingsSecrets = Effect.fn("serverSettings.moveInlineSettingsSecrets")(
    function* (settings: ServerSettings) {
      const pending: SettingsSecret[] = [];
      mapSettingsSecrets(settings, (secret) => {
        if (secret.kind === "field" && !secret.redacted && secret.value.length > 0) {
          pending.push(secret);
        }
        return secret;
      });
      const moved = new Set<string>();
      for (const secret of pending) {
        const stored = yield* secretStore
          .set(secret.secretName, textEncoder.encode(secret.value))
          .pipe(
            Effect.as(true),
            Effect.catch(() =>
              Effect.logWarning("failed to move a settings secret into the secret store").pipe(
                Effect.as(false),
              ),
            ),
          );
        if (stored) moved.add(secret.secretName);
      }
      const withMoved =
        moved.size === 0
          ? settings
          : mapSettingsSecrets(settings, (secret) =>
              moved.has(secret.secretName) ? { value: "", redacted: true } : secret,
            );
      // MCP values written into the file by hand move too; on a failure they stay for the next load.
      const mcp = planMcpServerSecrets(withMoved, withMoved);
      const writes = mcp.changes.flatMap((change) => (change.kind === "write" ? [change] : []));
      const mcpStored =
        writes.length > 0 &&
        (yield* Effect.forEach(
          writes,
          (write) => secretStore.set(write.secretName, textEncoder.encode(write.value)),
          { discard: true },
        ).pipe(
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning("failed to move an MCP server secret into the secret store").pipe(
              Effect.as(false),
            ),
          ),
        ));
      const withMcpMoved = mcpStored ? mcp.settings : withMoved;
      // A redacted value with nothing stored (a server renamed by hand) shows as empty, so the
      // file stops claiming a secret the server can't send. A failed read counts as stored.
      const stored = new Set<string>();
      for (const secretName of mcpServerSecretNames(withMcpMoved)) {
        const value = yield* secretStore.get(secretName).pipe(Effect.option);
        if (Option.isNone(value) || Option.isSome(value.value)) stored.add(secretName);
      }
      const checked = forgetMissingMcpServerSecrets(withMcpMoved, stored);
      if (checked.missing.length > 0) {
        yield* Effect.logWarning("MCP server secrets missing from the secret store", {
          variables: checked.missing,
        });
      }
      return checked.settings;
    },
  );

  const loadSettingsFromDisk = Effect.gen(function* () {
    let settings = managed.defaults;
    let legacyProviders: Readonly<Record<string, unknown>> | undefined;
    let legacySourceControl: Parameters<typeof migrateLegacySourceControlSettings>[1] = {};
    let parseFailure = Option.none<unknown>();

    if (yield* readConfigExists) {
      const file = decodeSettingsFile(yield* readRawConfig, managed);
      if (file.legacy !== undefined) {
        legacyProviders = file.legacy.providers;
        legacySourceControl = { bitbucket: file.legacy.bitbucket, github: file.legacy.github };
      }
      settings = file.settings;
      if (file.failure !== undefined) {
        parseFailure = Option.some(Cause.squash(file.failure));
        yield* Effect.logWarning("failed to parse settings.json, using defaults", {
          path: settingsPath,
          issues: Cause.pretty(file.failure),
          cause: file.failure,
        });
      }
    }
    // Settings saved by a server that kept the mode in `compactIdleThreads` move
    // it to `idleCompaction`, so that switch goes to clients as a boolean. The
    // defaults gain the field too, which tells clients this server reads modes.
    settings = withIdleCompaction(settings, globalIdleCompaction(settings));

    // A file that failed to decode must stay on disk for the user to repair.
    const settingsFileTrusted = Option.isNone(parseFailure);
    const providerHistory = yield* sql<{
      readonly providerName: string;
      readonly providerInstanceId: string | null;
    }>`
      SELECT DISTINCT
        provider_name AS "providerName",
        provider_instance_id AS "providerInstanceId"
      FROM projection_thread_sessions
      WHERE provider_name IN ('cursor', 'grok', 'opencode')
      UNION
      SELECT DISTINCT
        provider_name AS "providerName",
        provider_instance_id AS "providerInstanceId"
      FROM provider_session_runtime
      WHERE provider_name IN ('cursor', 'grok', 'opencode')
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "read-provider-history",
            cause,
          }),
      ),
    );

    const legacyProjectRows =
      settings.projectSettingsFolded || !settingsFileTrusted
        ? []
        : yield* sql<LegacyProjectSettingsRow>`
          SELECT
            project_id AS "projectId",
            default_model_selection_json AS "defaultModelSelection",
            default_thread_env_mode AS "defaultThreadEnvMode",
            auto_pull AS "autoPull",
            scripts_json AS "scripts"
          FROM projection_projects
          WHERE deleted_at IS NULL
        `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-project-settings",
                  cause,
                }),
            ),
          );

    const loaded = foldProviderInstanceEnabledFlags(
      legacyProviders === undefined
        ? settings
        : migrateLegacyProviderSettings(settings, legacyProviders, providerHistory),
    );
    const folded = settingsFileTrusted
      ? foldLegacyProjectSettings(loaded, legacyProjectRows)
      : loaded;
    // Remove retired keys only after copying secrets and writing the new file; failures retry on next load.
    const legacySecretsCopied = yield* Effect.forEach(
      settingsFileTrusted
        ? migrateLegacySourceControlSettings(folded, legacySourceControl).secretMoves
        : [],
      (move) =>
        secretStore.get(move.from).pipe(
          Effect.flatMap((secret) =>
            Option.isNone(secret) ? Effect.void : secretStore.set(move.to, secret.value),
          ),
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning("failed to copy a source control secret to its new name", {
              secretName: move.to,
            }).pipe(Effect.as(false)),
          ),
        ),
    ).pipe(Effect.map((copied) => copied.every(Boolean)));
    const hasLegacySourceControl =
      settingsFileTrusted &&
      legacySecretsCopied &&
      (legacySourceControl.bitbucket !== undefined || legacySourceControl.github !== undefined);
    const sourceControlMigration = hasLegacySourceControl
      ? migrateLegacySourceControlSettings(folded, legacySourceControl)
      : { settings: folded, secretMoves: [] };
    const migrated = settingsFileTrusted
      ? yield* moveInlineSettingsSecrets(sourceControlMigration.settings)
      : folded;
    if (
      migrated !== loaded ||
      (settingsFileTrusted && legacyProviders !== undefined) ||
      hasLegacySourceControl
    ) {
      yield* writeSettingsAtomically(migrated);
      for (const move of sourceControlMigration.secretMoves) {
        yield* secretStore.remove(move.from).pipe(Effect.ignore);
      }
    }
    if (lastSettingsForRevocation === null) {
      lastSettingsForRevocation = migrated;
    }
    return { settings: migrated, parseFailure };
  });

  const settingsCache = yield* Cache.makeWith((_key: typeof cacheKey) => loadSettingsFromDisk, {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });

  const getSettingsFromCache = Cache.get(settingsCache, cacheKey).pipe(
    Effect.map((loaded) => loaded.settings),
  );
  const reloadSettings = Cache.invalidate(settingsCache, cacheKey).pipe(
    Effect.andThen(Cache.get(settingsCache, cacheKey)),
  );

  const materializeSettingsSecrets = Effect.fn("serverSettings.materializeSettingsSecrets")(
    function* (settings: ServerSettings): Effect.fn.Return<ServerSettings, ServerSettingsError> {
      const storedSecrets = new Map<string, string>();
      const pending = new Map<string, SettingsSecret>();
      mapSettingsSecrets(settings, (secret) => {
        if (secret.sensitive && secret.redacted) pending.set(secret.secretName, secret);
        return secret;
      });
      for (const secret of pending.values()) {
        const value = yield* secretStore.get(secret.secretName).pipe(
          Effect.mapError(
            (cause) =>
              new ServerSettingsError({
                settingsPath,
                operation: "read-secret",
                providerInstanceId: secret.providerInstanceId,
                environmentVariable: secret.environmentVariable,
                cause,
              }),
          ),
        );
        storedSecrets.set(
          secret.secretName,
          Option.isSome(value) ? textDecoder.decode(value.value) : "",
        );
      }
      const mcpSecrets = new Map<string, string>();
      for (const secretName of mcpServerSecretNames(settings)) {
        const value = yield* secretStore
          .get(secretName)
          .pipe(
            Effect.mapError(
              (cause) => new ServerSettingsError({ settingsPath, operation: "read-secret", cause }),
            ),
          );
        if (Option.isSome(value)) mcpSecrets.set(secretName, textDecoder.decode(value.value));
      }
      return materializeMcpServerSecrets(
        mapSettingsSecrets(settings, (secret) => ({
          value:
            secret.sensitive && secret.redacted
              ? (storedSecrets.get(secret.secretName) ?? "")
              : secret.value,
          redacted: secret.sensitive && secret.kind === "environment" && secret.redacted,
        })),
        mcpSecrets,
      );
    },
  );

  // Background sweeps read settings every few seconds; reading secret files each time is wasted.
  // Every secret write rewrites the settings file, so a new cached object implies fresh secrets.
  // A read that overlaps a secret write may see files a rollback then restores, so it is not kept.
  let materialized: { readonly source: ServerSettings; readonly value: ServerSettings } | null =
    null;
  let secretWriteGeneration = 0;
  const invalidateMaterialized = Effect.sync(() => {
    secretWriteGeneration++;
    materialized = null;
  });
  const getMaterializedSettings = getSettingsFromCache.pipe(
    Effect.flatMap((source) => {
      if (materialized?.source === source) return Effect.succeed(materialized.value);
      const generation = secretWriteGeneration;
      return materializeSettingsSecrets(source).pipe(
        Effect.map(toEffective),
        Effect.tap((value) =>
          Effect.sync(() => {
            if (generation === secretWriteGeneration) materialized = { source, value };
          }),
        ),
      );
    }),
  );

  const materializeChanges = (changes: Stream.Stream<VersionedServerSettingsChange>) =>
    changes.pipe(
      Stream.mapEffect(
        ({
          settings,
          settingsRevision: revision,
          usageAccessRevocationGeneration: generation,
          usageAccessRevocationBootId: bootId,
        }) =>
          materializeSettingsSecrets(settings).pipe(
            Effect.catch((error: ServerSettingsError) =>
              Effect.logWarning("failed to materialize settings secrets", {
                operation: error.operation,
                providerInstanceId: error.providerInstanceId,
                environmentVariable: error.environmentVariable,
                cause: error.cause,
              }).pipe(Effect.as(settings)),
            ),
            Effect.map((materialized) =>
              tagSettingsChangeVersion(
                { ...toEffective(materialized) },
                {
                  settingsRevision: revision,
                  usageAccessRevocationGeneration: generation,
                  usageAccessRevocationBootId: bootId,
                },
              ),
            ),
          ),
      ),
    );

  type SecretChange = {
    readonly secretName: string;
    readonly providerInstanceId?: string;
    readonly environmentVariable?: string;
  } & (
    | { readonly kind: "write"; readonly value: Uint8Array }
    // A renamed MCP server or variable: the value moves to the new name.
    | { readonly kind: "copy"; readonly from: string }
    | { readonly kind: "remove"; readonly operation: "remove-secret" | "remove-stale-secret" }
  );

  const persistSettingsSecrets = (current: ServerSettings, next: ServerSettings) =>
    Effect.sync(() => {
      // Only sensitive rows own a stored secret; a plain duplicate must not hide one from cleanup.
      const previous = new Map<string, SettingsSecret>();
      const inlineValues = new Map<string, string>();
      mapSettingsSecrets(current, (secret) => {
        if (!secret.sensitive) return secret;
        previous.set(secret.secretName, secret);
        if (!secret.redacted && secret.value.length > 0) {
          inlineValues.set(secret.secretName, secret.value);
        }
        return secret;
      });
      const changes: SecretChange[] = [];
      const nextSecretNames = new Set<string>();
      const keptSecretNames = new Set<string>();
      const writtenSecretNames = new Set<string>();
      const inlineWrites = new Map<string, SecretChange>();
      const settings = mapSettingsSecrets(withEchoedSecretReferences(current, next), (secret) => {
        const metadata = {
          secretName: secret.secretName,
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        };
        if (!secret.sensitive) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: secret.value, redacted: false };
        }
        if (secret.redacted) {
          keptSecretNames.add(secret.secretName);
          nextSecretNames.add(secret.secretName);
          const inlineValue = inlineValues.get(secret.secretName);
          if (inlineValue !== undefined) {
            inlineWrites.set(secret.secretName, {
              ...metadata,
              kind: "write",
              value: textEncoder.encode(inlineValue),
            });
          }
          return { value: "", redacted: true };
        }
        if (secret.value.length === 0) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: "", redacted: false };
        }
        nextSecretNames.add(secret.secretName);
        writtenSecretNames.add(secret.secretName);
        changes.push({ ...metadata, kind: "write", value: textEncoder.encode(secret.value) });
        return { value: "", redacted: true };
      });
      // A legacy inline value only moves to the store when no row in this save replaces it.
      for (const [secretName, change] of inlineWrites) {
        if (!writtenSecretNames.has(secretName)) changes.push(change);
      }
      for (const secret of previous.values()) {
        if (nextSecretNames.has(secret.secretName)) continue;
        if (changes.some((change) => change.secretName === secret.secretName)) continue;
        changes.push({
          kind: "remove",
          secretName: secret.secretName,
          operation: "remove-stale-secret",
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        });
      }
      // A redacted row still claims its stored secret, so a duplicate row must not remove it.
      const kept = changes.filter(
        (change) => change.kind === "write" || !keptSecretNames.has(change.secretName),
      );
      // MCP server variables keep their own secret names, which follow a rename.
      const mcp = planMcpServerSecrets(current, settings);
      for (const change of mcp.changes) {
        kept.push(
          change.kind === "write"
            ? {
                kind: "write",
                secretName: change.secretName,
                value: textEncoder.encode(change.value),
              }
            : change.kind === "copy"
              ? { kind: "copy", secretName: change.secretName, from: change.from }
              : { kind: "remove", secretName: change.secretName, operation: "remove-secret" },
        );
      }
      return { settings: mcp.settings, changes: kept };
    });

  const rollbackSettingsSecretWrites = (
    writes: ReadonlyArray<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }>,
  ) =>
    Effect.forEach(
      writes.toReversed(),
      (write) =>
        (Option.isSome(write.previousValue)
          ? secretStore.set(write.secretName, write.previousValue.value)
          : secretStore.remove(write.secretName)
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("failed to roll back settings secret", {
              providerInstanceId: write.providerInstanceId,
              environmentVariable: write.environmentVariable,
              cause,
            }),
          ),
        ),
      { discard: true },
    );

  const readSettingsSecret = (change: SecretChange, secretName: string) =>
    secretStore.get(secretName).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "read-secret",
            providerInstanceId: change.providerInstanceId,
            environmentVariable: change.environmentVariable,
            cause,
          }),
      ),
    );

  const prepareSettingsSecretChanges = Effect.fn("ServerSettings.prepareSettingsSecretChanges")(
    function* (changes: ReadonlyArray<SecretChange>) {
      // Read every copy source and rollback snapshot before beforeCommit runs, so there is
      // zero async secretStore.get gap between beforeCommit succeeding and secretStore.set.
      const copied = new Map(
        yield* Effect.forEach(
          changes.filter((change) => change.kind === "copy"),
          (change) =>
            readSettingsSecret(change, change.from).pipe(
              Effect.map((source) => [change.secretName, source] as const),
            ),
        ),
      );
      return yield* Effect.forEach(changes, (change) =>
        readSettingsSecret(change, change.secretName).pipe(
          Effect.map((previousValue) => ({
            change,
            previousValue,
            copiedSource:
              change.kind === "copy"
                ? (copied.get(change.secretName) ?? Option.none())
                : Option.none(),
          })),
        ),
      );
    },
  );

  const applyPreparedSettingsSecretChanges = (
    prepared: ReadonlyArray<{
      readonly change: SecretChange;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly copiedSource: Option.Option<Uint8Array>;
    }>,
  ) => {
    const applied: Array<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }> = [];
    const rollback = Effect.suspend(() => rollbackSettingsSecretWrites(applied));
    return Effect.forEach(
      prepared,
      ({ change, previousValue, copiedSource }) =>
        Effect.gen(function* () {
          let value: Uint8Array | undefined;
          if (change.kind === "write") value = change.value;
          if (change.kind === "copy" && Option.isSome(copiedSource)) {
            // With nothing to copy, the target is removed: its value belongs to the replaced config.
            value = copiedSource.value;
          }
          // A store operation may mutate before reporting an error (for example chmod after rename).
          applied.push({ ...change, previousValue });
          yield* (
            value !== undefined
              ? secretStore.set(change.secretName, value)
              : secretStore.remove(change.secretName)
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation:
                    change.kind === "remove"
                      ? change.operation
                      : value === undefined
                        ? "remove-secret"
                        : "write-secret",
                  providerInstanceId: change.providerInstanceId,
                  environmentVariable: change.environmentVariable,
                  cause,
                }),
            ),
          );
        }),
      { discard: true },
    ).pipe(
      Effect.tapError(() => rollback),
      Effect.as(rollback),
    );
  };

  const updateAndPersistSettings = (
    patchOrCompute: ServerSettingsPatch | ((current: ServerSettings) => ServerSettingsPatch),
    update: (
      current: ServerSettings,
      patch: ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>,
    options?: {
      readonly skipWhenUnchanged?: boolean;
      readonly beforeCommit?:
        | Effect.Effect<boolean>
        | ((current: ServerSettings) => Effect.Effect<boolean>);
    },
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const { settings: current, parseFailure } = yield* reloadSettings;
        if (Option.isSome(parseFailure)) {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "read-file",
            cause: parseFailure.value,
          });
        }
        const patch =
          typeof patchOrCompute === "function" ? patchOrCompute(current) : patchOrCompute;
        // An older client echoes a reference as the redacted marker; restore it before vetting so
        // a removed provider's reference is cleared below rather than restored by persistence.
        const updated = restoreRedactedMcpServerUrls(
          current,
          withoutRedirectedSimlockTokens(
            current,
            withEchoedSecretReferences(current, yield* update(current, patch)),
          ),
        );
        if (options?.skipWhenUnchanged && Equal.equals(current, updated)) {
          return toEffective(yield* materializeSettingsSecrets(current));
        }
        // Vet before secrets: a variable the policy hides from clients is not one they removed.
        const normalizedUpdated = yield* normalizeServerSettings(updated);
        yield* ensureMcpServerUrlWritesAllowed(current, normalizedUpdated, settingsPath);
        const vetted = managed.vetWrite(current, normalizedUpdated, patch);
        if (vetted._tag === "Locked") {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "write-managed-setting",
            managedSetting: vetted.path,
            managedBy: managedPolicy?.organization,
          });
        }
        const vettedProviders = managedProviders.vetWrite(current, vetted.settings);
        if (vettedProviders._tag === "Locked") {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "write-managed-setting",
            managedSetting: vettedProviders.path,
            managedBy: managedPolicy?.organization,
          });
        }
        if (vettedProviders._tag === "Disallowed") {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "use-disallowed-provider",
            providerInstanceId: vettedProviders.instanceId,
            providerLabel: vettedProviders.label,
            managedBy: managedPolicy?.organization,
          });
        }
        // After vetting, which can keep stored variables a policy hides from clients.
        const persisted = yield* persistSettingsSecrets(
          current,
          withoutRemovedSecretProviderReferences(current, vettedProviders.settings),
        );
        const next = yield* normalizeServerSettings(persisted.settings);
        // Read rollback snapshots before running beforeCommit so there is zero async read gap
        // between beforeCommit succeeding and secretStore.set mutating the store.
        const preparedSecretChanges = yield* prepareSettingsSecretChanges(persisted.changes);
        const beforeCommitEffect =
          options?.beforeCommit === undefined
            ? undefined
            : typeof options.beforeCommit === "function"
              ? options.beforeCommit(current)
              : options.beforeCommit;
        if (beforeCommitEffect !== undefined && !(yield* beforeCommitEffect)) {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "write-file",
            cause: new Error("Settings write aborted by beforeCommit guard."),
          });
        }
        const materializedNext = yield* Effect.uninterruptibleMask(() =>
          Effect.gen(function* () {
            yield* invalidateMaterialized;
            const rollbackSecretChanges =
              yield* applyPreparedSettingsSecretChanges(preparedSecretChanges);
            const materializedExit = yield* Effect.exit(materializeSettingsSecrets(next));
            if (Exit.isFailure(materializedExit)) {
              yield* rollbackSecretChanges;
              return yield* Effect.failCause(materializedExit.cause);
            }
            const writeExit = yield* Effect.exit(writeSettingsAtomically(next));
            if (Exit.isFailure(writeExit)) {
              yield* rollbackSecretChanges;
              return yield* Effect.failCause(writeExit.cause);
            }
            return materializedExit.value;
          }).pipe(Effect.ensuring(invalidateMaterialized)),
        );
        yield* Cache.set(settingsCache, cacheKey, { settings: next, parseFailure: Option.none() });
        const resolved = toEffective(materializedNext);
        materialized = { source: next, value: resolved };
        yield* emitChange(next, current);
        yield* syncCodexBoostAutoDisableTimer(next);
        return resolved;
      }),
    );

  const MAX_BOOST_SINGLE_SLEEP_MS = 2_147_483_647;
  let boostAutoDisableGeneration = 0;
  const boostAutoDisableTimerRef = yield* Ref.make<{
    readonly token: number;
    readonly targetAutoDisableAt: string;
    readonly fiber: Fiber.Fiber<void, never> | null;
  } | null>(null);

  const disableExpiredCodexBoostLocked = Effect.fn("serverSettings.disableExpiredCodexBoost")(
    function* (nowMs?: number, expectedAutoDisableAt?: string) {
      return yield* updateAndPersistSettings(
        { codexBoostMode: { enabled: false, autoDisableAt: null } },
        (current) =>
          Effect.gen(function* () {
            const checkNowMs = nowMs ?? (yield* Clock.currentTimeMillis);
            if (
              expectedAutoDisableAt !== undefined &&
              current.codexBoostMode.autoDisableAt !== expectedAutoDisableAt
            ) {
              return current;
            }
            if (!isCodexBoostExpired(current.codexBoostMode, checkNowMs)) {
              return current;
            }
            return {
              ...current,
              codexBoostMode: {
                enabled: false,
                tier: current.codexBoostMode.tier,
                autoDisableAt: null,
              },
            };
          }),
        { skipWhenUnchanged: true },
      );
    },
  );

  const disableExpiredCodexBoostFromTimer = Effect.fn(
    "serverSettings.disableExpiredCodexBoostFromTimer",
  )(
    function* (expectedAutoDisableAt: string) {
      const cached = yield* getSettingsFromCache;
      const nowMs = yield* Clock.currentTimeMillis;
      if (
        !cached.codexBoostMode.enabled ||
        cached.codexBoostMode.autoDisableAt !== expectedAutoDisableAt ||
        !isCodexBoostExpired(cached.codexBoostMode, nowMs)
      ) {
        return;
      }
      yield* disableExpiredCodexBoostLocked(undefined, expectedAutoDisableAt);
    },
    Effect.ignoreCause({ log: true }),
  );

  const syncCodexBoostAutoDisableTimer = Effect.fn("serverSettings.syncCodexBoostAutoDisableTimer")(
    function* (settings: ServerSettings) {
      const targetAutoDisableAt =
        settings.codexBoostMode.enabled && typeof settings.codexBoostMode.autoDisableAt === "string"
          ? settings.codexBoostMode.autoDisableAt
          : null;
      const existing = yield* Ref.get(boostAutoDisableTimerRef);
      if (targetAutoDisableAt === null) {
        if (existing === null) return;
        yield* Ref.set(boostAutoDisableTimerRef, null);
        if (existing.fiber !== null) {
          yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
        }
        return;
      }
      if (existing !== null && existing.targetAutoDisableAt === targetAutoDisableAt) {
        return;
      }
      if (existing !== null) {
        yield* Ref.set(boostAutoDisableTimerRef, null);
        if (existing.fiber !== null) {
          yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
        }
      }
      const token = ++boostAutoDisableGeneration;
      const trimmedDeadline = targetAutoDisableAt.trim();
      const deadlineMs = trimmedDeadline.length > 0 ? Date.parse(trimmedDeadline) : Number.NaN;
      yield* Ref.set(boostAutoDisableTimerRef, { token, targetAutoDisableAt, fiber: null });
      const fiber = yield* Effect.gen(function* () {
        if (Number.isFinite(deadlineMs)) {
          while (true) {
            const remainingMs = deadlineMs - (yield* Clock.currentTimeMillis);
            if (remainingMs <= 0) break;
            yield* Effect.sleep(Duration.millis(Math.min(remainingMs, MAX_BOOST_SINGLE_SLEEP_MS)));
          }
        }
        const stillCurrent = yield* Ref.modify(boostAutoDisableTimerRef, (current) =>
          current?.token === token ? ([true, null] as const) : ([false, current] as const),
        );
        if (!stillCurrent) return;
        yield* disableExpiredCodexBoostFromTimer(targetAutoDisableAt);
      }).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(watcherScope));
      yield* Ref.update(boostAutoDisableTimerRef, (current) =>
        current?.token === token ? { ...current, fiber } : current,
      );
    },
  );

  const withSettingsSnapshot: ServerSettingsService["Service"]["withSettingsSnapshot"] = (use) =>
    writeSemaphore.withPermits(1)(getMaterializedSettings.pipe(Effect.flatMap(use)));

  const revalidateAndEmit = writeSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const { settings } = yield* reloadSettings;
      yield* emitChange(settings);
      yield* syncCodexBoostAutoDisableTimer(settings);
    }),
  );

  // `ready` completes once the watch is registered, or once it fails to be.
  const watchFileChanges = (filePath: string, ready: Deferred.Deferred<void>) => {
    const directory = pathService.dirname(filePath);
    const fileName = pathService.basename(filePath);
    const resolvedFilePath = pathService.resolve(filePath);
    const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
    return fs.watch(directory, { onReady: markReady }).pipe(
      Stream.filter(
        (event) =>
          event.path === fileName ||
          event.path === filePath ||
          pathService.resolve(directory, event.path) === resolvedFilePath,
      ),
      Stream.as(undefined),
      Stream.ensuring(Effect.sync(markReady)),
    );
  };

  // A directory watch follows the directory's inode, so when the target's
  // directory is renamed away and another takes its path, watch the new one.
  const watchLinkTargetChanges = (linkTargetPath: string, ready: Deferred.Deferred<void>) =>
    watchDirectoryReplacements(
      (parentReady) => watchFileChanges(pathService.dirname(linkTargetPath), parentReady),
      Stream.unwrap(
        Effect.gen(function* () {
          const registered = yield* Deferred.make<void>();
          return Stream.merge(
            watchFileChanges(linkTargetPath, registered).pipe(Stream.ignoreCause({ log: true })),
            // Startup reloads once ready. Later watches trigger their own reload.
            Stream.fromEffect(
              Deferred.await(registered).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
            ).pipe(
              Stream.filter((completedStartup) => !completedStartup),
              Stream.as(undefined),
            ),
          );
        }),
      ),
    );

  const startWatcher = Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "prepare-directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    // Watch symlink targets' directories for rewrites; re-resolve link changes to follow repointing.
    const watchLinkTarget = Effect.gen(function* () {
      const linkTargetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
      if (linkTargetPath === pathService.resolve(settingsPath)) {
        return Option.none<string>();
      }
      yield* fs
        .makeDirectory(pathService.dirname(linkTargetPath), { recursive: true })
        .pipe(Effect.ignore({ log: true }));
      return Option.some(linkTargetPath);
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()));

    const settingsReady = yield* Deferred.make<void>();
    const linkTargetReady = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const [settingsEvents, resolveEvents] = yield* watchFileChanges(
        settingsPath,
        settingsReady,
      ).pipe(
        Stream.ignoreCause({ log: true }),
        Stream.broadcastN({ n: 2, capacity: 1, strategy: "sliding" }),
      );
      // Buffer settings path changes while resolving the first target.
      const linkTargetEvents = Stream.fromEffect(
        Deferred.await(settingsReady).pipe(Effect.andThen(watchLinkTarget)),
      ).pipe(
        Stream.concat(resolveEvents.pipe(Stream.mapEffect(() => watchLinkTarget))),
        Stream.changes,
        Stream.switchMap(
          Option.match({
            onNone: () =>
              Stream.fromEffect(Deferred.succeed(linkTargetReady, undefined)).pipe(Stream.drain),
            onSome: (linkTargetPath) => watchLinkTargetChanges(linkTargetPath, linkTargetReady),
          }),
        ),
      );

      // Saves emit multiple events; fs.watch may fire before content is flushed.
      yield* Stream.merge(settingsEvents, linkTargetEvents).pipe(
        Stream.debounce(Duration.millis(100)),
        Stream.runForEach(() => revalidateAndEmitSafely),
      );
    }).pipe(
      Effect.scoped,
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(linkTargetReady, undefined)),
      Effect.forkIn(watcherScope),
    );
    // Edits made once `start` returns must reach a registered watch.
    yield* Deferred.await(linkTargetReady);
  });

  const start = Effect.gen(function* () {
    const shouldStart = yield* Ref.modify(startedRef, (started) => [!started, true]);
    if (!shouldStart) {
      return yield* Deferred.await(startedDeferred);
    }

    const startup = Effect.gen(function* () {
      yield* startWatcher;
      const { settings } = yield* reloadSettings;
      yield* syncCodexBoostAutoDisableTimer(settings);
    });

    const startupExit = yield* Effect.exit(startup);
    if (startupExit._tag === "Failure") {
      yield* Deferred.failCause(startedDeferred, startupExit.cause).pipe(Effect.orDie);
      return yield* Effect.failCause(startupExit.cause);
    }

    yield* Deferred.succeed(startedDeferred, undefined).pipe(Effect.orDie);
  });

  return {
    managedPolicy,
    start,
    ready: Deferred.await(startedDeferred),
    getSettings: getMaterializedSettings,
    updateSettings: (patch, options) =>
      updateAndPersistSettings(
        patch,
        (current, resolvedPatch) =>
          ensureSecretProviderWritesAllowed(resolvedPatch, settingsPath).pipe(
            Effect.as(applyServerSettingsPatch(current, resolvedPatch)),
          ),
        options,
      ),
    updateSettingsFromLatest: (computePatch) =>
      updateAndPersistSettings(computePatch, (current, resolvedPatch) =>
        ensureSecretProviderWritesAllowed(resolvedPatch, settingsPath).pipe(
          Effect.as(applyServerSettingsPatch(current, resolvedPatch)),
        ),
      ),
    disableExpiredCodexBoost: (nowMs) => disableExpiredCodexBoostLocked(nowMs),
    updateProviderInstance: (mutation, patch = {}) =>
      updateAndPersistSettings(patch, (current) =>
        Effect.gen(function* () {
          yield* ensureSecretProviderWritesAllowed(patch, settingsPath);
          yield* ensureProviderInstanceMutationAllowed(current, mutation, settingsPath);
          const patched = applyServerSettingsPatch(current, patch);
          return applyProviderInstanceMutation(patched, mutation);
        }),
      ),
    updateProjectMcpServer: (projectId, name, server) =>
      updateAndPersistSettings({}, (current) =>
        Effect.succeed(setProjectMcpServer(current, projectId, name, server)),
      ),
    withSettingsSnapshot,
    get streamChanges() {
      return materializeChanges(Stream.fromPubSub(changesPubSub));
    },
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) => materializeChanges(Stream.fromSubscription(subscription))),
      );
    },
    usageAccessRevocationBootId,
    usageAccessRevocationGeneration: Effect.sync(() => usageAccessRevocationGeneration),
    settingsRevision: Effect.sync(() => settingsRevision),
    getUsageAccessRevocationGeneration: (instanceId) =>
      Effect.sync(() => usageAccessRevocationByInstance.get(instanceId) ?? 0),
    getUsageAccessState: (instanceId) =>
      Effect.suspend(() => {
        if (lastSettingsForRevocation !== null) {
          return Effect.succeed({
            allowed: isInstanceUsageAccessAllowed(
              toEffective(lastSettingsForRevocation),
              instanceId,
            ),
            revocationGeneration: usageAccessRevocationByInstance.get(instanceId) ?? 0,
          });
        }
        return getSettingsFromCache.pipe(
          Effect.map((settings) => ({
            allowed: isInstanceUsageAccessAllowed(toEffective(settings), instanceId),
            revocationGeneration: usageAccessRevocationByInstance.get(instanceId) ?? 0,
          })),
          Effect.orElseSucceed(() => ({
            allowed: false,
            revocationGeneration: usageAccessRevocationByInstance.get(instanceId) ?? 0,
          })),
        );
      }),
    getVersionedSettingsSnapshot: Effect.suspend(() => {
      if (lastSettingsForRevocation !== null) {
        return Effect.succeed({
          settings: toEffective(lastSettingsForRevocation),
          settingsRevision,
          usageAccessRevocationGeneration,
          usageAccessRevocationBootId,
        });
      }
      return getSettingsFromCache.pipe(
        Effect.map((settings) => ({
          settings: toEffective(settings),
          settingsRevision,
          usageAccessRevocationGeneration,
          usageAccessRevocationBootId,
        })),
        Effect.orElseSucceed(() => ({
          settings: toEffective(DEFAULT_SERVER_SETTINGS),
          settingsRevision,
          usageAccessRevocationGeneration,
          usageAccessRevocationBootId,
        })),
      );
    }),
  } satisfies ServerSettingsService["Service"];
});

export const layer = Layer.effect(ServerSettingsService, make);

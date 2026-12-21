// Context tags are runtime singletons; drivers need multiple instances.
import type {
  ModelCapabilities,
  ProviderConsumeResetCreditOutcome,
  AcpRegistryListSessionsResult,
  AcpRegistryListProvidersResult,
  AcpRegistryOperationError,
  AcpRegistrySetProviderInput,
  ProviderDriverKind,
  ResolvedProviderInstanceEnvironment,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderWorkspaceSnapshot,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type * as ProviderAdapter from "./ProviderAdapter.ts";
import type { ProviderAuthController } from "./auth.ts";
import type { ProviderDriverError } from "./errors.ts";
import type { ManagedServerProvider } from "./snapshot.ts";
import type { ProviderTextGeneration } from "./textGeneration.ts";
import type { ProviderUsageReader } from "./usage.ts";

const SNAPSHOT_DISALLOW_RETENTION = Symbol.for("t3/provider/disallowModelRetention");
const snapshotRetentionKeys = new WeakMap<object, string>();
const snapshotUsageAccountKeys = new WeakMap<object, string>();
const snapshotCustomModelFallbackCapabilities = new WeakMap<object, ModelCapabilities | null>();
const snapshotUsageAccessGenerations = new WeakMap<object, number>();
const snapshotInstanceOwners = new WeakMap<object, object>();
const snapshotDisallowRetention = new WeakSet<object>();

/** Associates a provider snapshot with the retention key active when it was probed. */
export function tagSnapshotRetentionKey<T extends object>(
  provider: T,
  retentionKey: string | undefined,
): T {
  if (retentionKey !== undefined) {
    snapshotRetentionKeys.set(provider, retentionKey);
  }
  return provider;
}

/** Reads the retention key that produced `provider`, if tagged by its driver. */
export function readSnapshotRetentionKey(provider: object): string | undefined {
  return snapshotRetentionKeys.get(provider);
}

export function tagSnapshotUsageAccountKey<T extends object>(provider: T, key: string): T {
  snapshotUsageAccountKeys.set(provider, key);
  return provider;
}

export function readSnapshotUsageAccountKey(provider: object): string | undefined {
  return snapshotUsageAccountKeys.get(provider);
}

/** Associates a provider snapshot with the raw fallback capabilities used for bare custom models. */
export function tagSnapshotCustomModelFallbackCapabilities<T extends object>(
  provider: T,
  capabilities: ModelCapabilities | null | undefined,
): T {
  if (capabilities !== undefined) {
    snapshotCustomModelFallbackCapabilities.set(provider, capabilities);
  }
  return provider;
}

/** Reads the raw custom-model fallback capabilities tagged on `provider`, if any. */
export function readSnapshotCustomModelFallbackCapabilities(
  provider: object,
): ModelCapabilities | null | undefined {
  return snapshotCustomModelFallbackCapabilities.get(provider);
}

/** Associates a provider snapshot with the authoritative usageAccess generation active when produced. */
export function tagSnapshotUsageAccessGeneration<T extends object>(
  provider: T,
  generation: number | undefined,
): T {
  if (generation !== undefined) {
    snapshotUsageAccessGenerations.set(provider, generation);
  }
  return provider;
}

/** Reads the authoritative usageAccess generation tagged on `provider`, if any. */
export function readSnapshotUsageAccessGeneration(provider: object): number | undefined {
  return snapshotUsageAccessGenerations.get(provider);
}

/** Associates a provider snapshot with the live ProviderInstance object that produced it. */
export function tagSnapshotInstanceOwner<T extends object>(
  provider: T,
  owner: object | undefined,
): T {
  if (owner !== undefined) {
    snapshotInstanceOwners.set(provider, owner);
  }
  return provider;
}

/** Reads the live ProviderInstance object that produced `provider`, if tagged. */
export function readSnapshotInstanceOwner(provider: object): object | undefined {
  return snapshotInstanceOwners.get(provider);
}

/**
 * Marks a snapshot whose route/endpoint could not be verified (e.g. config/read failed)
 * so downstream merges must not carry over previously cached built-in models.
 */
export function markSnapshotDisallowModelRetention<T extends object>(provider: T): T {
  snapshotDisallowRetention.add(provider);
  Object.defineProperty(provider, SNAPSHOT_DISALLOW_RETENTION, {
    value: true,
    enumerable: true,
    configurable: true,
  });
  return provider;
}

/** True when `provider` explicitly disallows retaining previous built-in models. */
export function shouldDisallowSnapshotModelRetention(provider: object): boolean {
  return (
    snapshotDisallowRetention.has(provider) ||
    Reflect.get(provider, SNAPSHOT_DISALLOW_RETENTION) === true
  );
}

/** Propagates internal snapshot provenance (retention key, custom fallback & disallow-retention flag) across clones. */
export function copySnapshotProvenance<T extends object>(source: object, target: T): T {
  if (source === target) return target;
  const retentionKey = readSnapshotRetentionKey(source);
  if (retentionKey !== undefined) {
    snapshotRetentionKeys.set(target, retentionKey);
  }
  const usageAccountKey = readSnapshotUsageAccountKey(source);
  if (usageAccountKey !== undefined) {
    snapshotUsageAccountKeys.set(target, usageAccountKey);
  }
  const customFallback = readSnapshotCustomModelFallbackCapabilities(source);
  if (customFallback !== undefined) {
    snapshotCustomModelFallbackCapabilities.set(target, customFallback);
  }
  const usageAccessGen = readSnapshotUsageAccessGeneration(source);
  if (usageAccessGen !== undefined) {
    snapshotUsageAccessGenerations.set(target, usageAccessGen);
  }
  const instanceOwner = readSnapshotInstanceOwner(source);
  if (instanceOwner !== undefined) {
    snapshotInstanceOwners.set(target, instanceOwner);
  }
  if (shouldDisallowSnapshotModelRetention(source)) {
    markSnapshotDisallowModelRetention(target);
  }
  return target;
}

export interface ProviderDriverMetadata {
  readonly displayName: string;
  /** Defaults to true; false rejects multiple instances of a global resource. */
  readonly supportsMultipleInstances?: boolean;
  readonly hasDefaultInstance?: boolean;
}

export type ProviderWorkspaceSnapshot = ServerProvider &
  Pick<ServerProviderWorkspaceSnapshot, "slashCommandsPending" | "optionDescriptors"> & {
    /** Set only when the directory's catalog differs from the machine snapshot's. */
    readonly workspaceModels?: ServerProviderWorkspaceSnapshot["models"];
    /** The directory's catalog could not be read, so keep the models found before. */
    readonly workspaceModelsPending?: boolean;
  };

export interface ProviderInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly continuationIdentity: ProviderContinuationIdentity;
  /** Changes when binary/home/mode config changes so stale models are not retained across rebuilds or restarts. */
  readonly modelRetentionKey?: string | undefined;
  /** Optional dynamic retention key (e.g. including auth.json fingerprint) checked before model retention or cache hydration. */
  readonly resolveModelRetentionKey?: Effect.Effect<string> | undefined;
  readonly displayName: string | undefined;
  readonly accentColor?: string | undefined;
  readonly enabled: boolean;
  readonly snapshot: ManagedServerProvider;
  readonly snapshotForCwd?: (
    cwd: string,
  ) => Effect.Effect<ProviderWorkspaceSnapshot, ProviderDriverError>;
  /**
   * Cwds whose workspace skills may have changed. The registry rescans only cwds already
   * requested. The stream must end when the instance is torn down.
   */
  readonly workspaceRescans?: Stream.Stream<string>;
  readonly refreshModels?: () => Effect.Effect<void, ProviderDriverError>;
  readonly invalidateCaches?: Effect.Effect<void>;
  /** Moves a long-lived service onto a newly updated binary before its version is read back. */
  readonly afterUpdate?: Effect.Effect<void, ProviderDriverError>;
  readonly consumeResetCredit?: (
    creditId: string | undefined,
  ) => Effect.Effect<ProviderConsumeResetCreditOutcome, ProviderDriverError>;
  readonly orchestrationAdapter: ProviderAdapter.ProviderAdapterV2["Service"];
  readonly textGeneration: ProviderTextGeneration;
  readonly auth?: ProviderAuthController;
  readonly acpSessionManagement?: {
    readonly listSessions: (input: {
      readonly cwd: string;
      readonly cursor?: string;
    }) => Effect.Effect<AcpRegistryListSessionsResult, AcpRegistryOperationError>;
    readonly logout: (cwd: string) => Effect.Effect<void, AcpRegistryOperationError>;
    readonly deleteSession: (input: {
      readonly cwd: string;
      readonly sessionId: string;
    }) => Effect.Effect<void, AcpRegistryOperationError>;
    readonly listProviders: (
      cwd: string,
    ) => Effect.Effect<AcpRegistryListProvidersResult, AcpRegistryOperationError>;
    readonly setProvider: (
      input: Omit<AcpRegistrySetProviderInput, "instanceId" | "projectId"> & {
        readonly cwd: string;
      },
    ) => Effect.Effect<void, AcpRegistryOperationError>;
    readonly disableProvider: (input: {
      readonly cwd: string;
      readonly providerId: string;
    }) => Effect.Effect<void, AcpRegistryOperationError>;
  };
}

export interface ProviderContinuationIdentity {
  readonly driverKind: ProviderDriverKind;
  readonly continuationKey: string;
}

export function defaultProviderContinuationIdentity(input: {
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
}): ProviderContinuationIdentity {
  return {
    driverKind: input.driverKind,
    continuationKey: `${input.driverKind}:instance:${input.instanceId}`,
  };
}

export interface ProviderDriverCreateInput<Config> {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string | undefined;
  readonly accentColor?: string | undefined;
  readonly environment: ResolvedProviderInstanceEnvironment;
  readonly enabled: boolean;
  /**
   * Whether the user lets T3 read this provider's usage files and sign-in. Absent means not
   * allowed. Read it on each probe: it changes without recreating the instance.
   */
  readonly usageAccess?: Effect.Effect<boolean>;
  /**
   * Monotonic generation incremented whenever `usageAccess` changes on this live instance.
   * Probes bind to the generation active at start so a revoked or stale probe never writes back.
   */
  readonly usageAccessGeneration?: Effect.Effect<number>;
  readonly config: Config;
}

/** create calls with different instanceId/config must share no mutable state. */
export interface ProviderDriver<Config, R = never, UsageR = never> {
  readonly driverKind: ProviderDriverKind;
  readonly metadata: ProviderDriverMetadata;
  // Codec keeps DecodingServices = never; Schema would widen it through AnyProviderDriver.
  readonly configSchema: Schema.Codec<Config, unknown>;
  readonly defaultConfig: () => Config;
  /** Failures become unavailable snapshots; never throw defects. */
  readonly create: (
    input: ProviderDriverCreateInput<Config>,
  ) => Effect.Effect<ProviderInstance, ProviderDriverError, R | Scope.Scope>;
  readonly usage?: ProviderUsageReader<Config, UsageR>;
}

export type AnyProviderDriver<R = never, UsageR = unknown> = ProviderDriver<any, R, UsageR>;

export type ProviderUsageReaderEnv<Driver> =
  Driver extends ProviderDriver<any, any, infer UsageR> ? UsageR : never;

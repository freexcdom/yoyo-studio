import type {
  ProviderUsageLimitsUpdate,
  ServerProvider,
  ServerProviderUsageLimits,
  ServerSettingsError,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type { ProviderMaintenanceCapabilities } from "./maintenance.ts";

/** authLabel names the plan, for drivers whose usage report carries it. */
export type ProviderUsageLimitsReport = ProviderUsageLimitsUpdate & {
  readonly checkedAt: string;
  readonly authLabel?: string;
  /** A full reading replaces sparse windows and clears a previous probe failure. */
  readonly complete?: boolean;
  /**
   * Authoritative full probe result (windows or `unavailable`), resolved via
   * `resolveUsageLimitsAfterProbe` without re-sorting driver-ordered windows.
   */
  readonly probed?: ServerProviderUsageLimits;
  /** The user withdrew usage access: drop every window and ask for access again. */
  readonly needsUsageAccess?: true;
};

/** True acknowledges an observation the caller can deduplicate. */
export type ProviderUsageLimitsReporter = (
  update: ProviderUsageLimitsReport,
) => Effect.Effect<boolean>;

export interface ManagedServerProvider {
  /** Cached; pass { fresh: true } before executing updates. */
  readonly resolveMaintenance: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<ProviderMaintenanceCapabilities>;
  readonly getSnapshot: Effect.Effect<ServerProvider>;
  /**
   * Re-projects a cached snapshot (e.g. from `ProviderRegistry`) against live authoritative
   * `usageAccess` state so revoked fields are stripped immediately without waiting for `reconcile` or `refresh`.
   */
  readonly sanitizeSnapshot?: (snapshot: ServerProvider) => Effect.Effect<ServerProvider>;
  /** True while getSnapshot still returns the placeholder from before the first completed check. */
  readonly isAwaitingFirstCheck?: Effect.Effect<boolean>;
  readonly refresh: Effect.Effect<ServerProvider>;
  /** `fresh` marks a user's refresh, which skips a provider's own limit on how often it reads. */
  readonly refreshUsage?: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<void, ServerSettingsError>;
  /**
   * Notifies the provider immediately when `usageAccess` toggles on a live instance so revocation
   * clears cached usage without waiting on an in-flight probe and re-grants trigger a fresh read.
   */
  readonly onUsageAccessChanged?: (allowed: boolean) => Effect.Effect<void, ServerSettingsError>;
  readonly streamChanges: Stream.Stream<ServerProvider>;
  /**
   * Merge windows by ID, update any credit balance, and set any authLabel.
   */
  readonly applyUsageLimits: (update: ProviderUsageLimitsReport) => Effect.Effect<void>;
}

import { useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  AuthSettingsWriteScope,
  type AntigravityLocalUsageThresholds,
  type AntigravityOfficialQuotaSnapshot,
  type AntigravityRateLimitCooldown,
  type AntigravityUsageStatus,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AntigravityUsageStatusWithAuthKey } from "@t3tools/client-runtime/state/server";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import {
  isAntigravityCooldownActive,
  normalizeThresholdsForPatch,
  resolveCooldownExpiresAtMs,
} from "../lib/antigravityUsage.logic";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";
import { readEnvironmentScope, useEnvironmentScope } from "./session";
import { useAtomCommand } from "./use-atom-command";

const EMPTY_ANTIGRAVITY_STATUS_ATOM = Atom.make(
  AsyncResult.initial<AntigravityUsageStatusWithAuthKey>(),
).pipe(Atom.withLabel("web-antigravity-usage-status-with-auth-key:empty"));

const EMPTY_AUTH_KEY_ATOM = Atom.make("").pipe(
  Atom.withLabel("web-antigravity-usage-auth-key:empty"),
);

const EMPTY_SETTINGS_ATOM = Atom.make<ServerSettings | null>(null).pipe(
  Atom.withLabel("web-antigravity-usage-settings:empty"),
);

function resolveAntigravityAccessScopeKey(
  settings: ServerSettings | null,
  instanceId: ProviderInstanceId | null,
): string {
  if (settings === null) return "unloaded";
  if (instanceId !== null) {
    const entry = settings.providerInstances[instanceId];
    if (entry === undefined) return `missing:${instanceId}`;
    return `${instanceId}:${entry.enabled ?? true}:${entry.usageAccess ?? "unset"}`;
  }
  return Object.entries(settings.providerInstances)
    .filter(([, entry]) => entry.driver === "antigravity")
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, entry]) => `${id}:${entry.enabled ?? true}:${entry.usageAccess ?? "unset"}`)
    .join("|");
}

function isAntigravityUsageAccessExplicitlyDenied(
  settings: ServerSettings | null,
  instanceId: ProviderInstanceId | null,
): boolean {
  if (settings === null) return false;
  if (instanceId !== null) {
    const entry = settings.providerInstances[instanceId];
    if (entry === undefined) return false;
    return entry.usageAccess !== "allowed";
  }
  const configured = Object.entries(settings.providerInstances).filter(
    ([, entry]) => entry.driver === "antigravity",
  );
  if (configured.length === 0) return false;
  return configured.every(([, entry]) => entry.usageAccess !== "allowed");
}

const COOLDOWN_TICK_INTERVAL_MS = 15_000;

function statusTarget(environmentId: EnvironmentId, instanceId?: ProviderInstanceId | null) {
  return {
    environmentId,
    input: instanceId ? { instanceId } : {},
  };
}

/**
 * Refreshes the local-estimate Antigravity usage status (and cached last manual snapshot)
 * without ever invoking the official `agy /usage` CLI.
 */
export function refreshAntigravityUsageStatus(
  environmentId: EnvironmentId,
  instanceId?: ProviderInstanceId | null,
): void {
  if (!readEnvironmentScope(environmentId, AuthDiagnosticsReadScope)) {
    return;
  }
  appAtomRegistry.refresh(
    serverEnvironment.antigravityUsageStatusWithAuthKey(statusTarget(environmentId, instanceId)),
  );
}

/**
 * Reads local Antigravity usage status (offline 5h/7d estimate, passive 429 cooldown,
 * and last user-triggered official snapshot). Never triggers `checkAntigravityOfficialQuota`.
 */
export function useAntigravityUsageStatus(input: {
  readonly environmentId: EnvironmentId | null;
  readonly instanceId?: ProviderInstanceId | null | undefined;
  readonly enabled?: boolean | undefined;
}) {
  const { environmentId, instanceId = null, enabled = true } = input;
  const messages = useMessages();
  const canReadDiagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const active = enabled && environmentId !== null && canReadDiagnostics;
  const currentAuthKey = useAtomValue(
    active
      ? serverEnvironment.antigravityUsageAuthKeyAtom({ environmentId, instanceId })
      : EMPTY_AUTH_KEY_ATOM,
  );
  const result = useAtomValue(
    active
      ? serverEnvironment.antigravityUsageStatusWithAuthKey(statusTarget(environmentId, instanceId))
      : EMPTY_ANTIGRAVITY_STATUS_ATOM,
  );
  const tagged = AsyncResult.getOrElse(result, () => null);
  const matchesCurrentAuth = tagged !== null && tagged.authKey === currentAuthKey;
  const status = active && matchesCurrentAuth ? tagged.status : null;
  const isInitialLoading =
    active &&
    (result._tag === "Initial" ||
      (!matchesCurrentAuth && (result._tag === "Success" || result.waiting)));
  const readError =
    active && result._tag === "Failure" && !result.waiting && status === null
      ? messages(msg("Could not load Antigravity usage."))
      : null;

  return {
    status,
    authKey: currentAuthKey,
    canReadDiagnostics,
    isInitialLoading,
    readError,
  };
}

/**
 * Advances a low-frequency timestamp only while an Antigravity cooldown is active,
 * and stops immediately once the cooldown expires to avoid idle repaints.
 */
export function useAntigravityCooldownNow(
  cooldown: AntigravityRateLimitCooldown | null | undefined,
  baseNow: number,
): number {
  const [tickNow, setTickNow] = useState(baseNow);
  const effectiveNow = Math.max(baseNow, tickNow);
  const expiresAtMs = cooldown ? resolveCooldownExpiresAtMs(cooldown) : null;
  const active = isAntigravityCooldownActive(cooldown, effectiveNow);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to a bounded low-frequency interval while a cooldown countdown is active and clears it upon expiry
  useEffect(() => {
    if (!active || expiresAtMs === null) {
      return;
    }
    const timer = globalThis.setInterval(() => {
      const current = Date.now();
      setTickNow(current);
      if (current >= expiresAtMs) {
        globalThis.clearInterval(timer);
      }
    }, COOLDOWN_TICK_INTERVAL_MS);
    return () => globalThis.clearInterval(timer);
  }, [active, expiresAtMs]);

  return effectiveNow;
}

export function useAntigravityUsageController(input: {
  readonly environmentId: EnvironmentId | null;
  readonly instanceId?: ProviderInstanceId | null | undefined;
  readonly officialQuotaInstanceId?: ProviderInstanceId | null | undefined;
  readonly officialQuotaEnabled?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}) {
  const {
    environmentId,
    instanceId = null,
    officialQuotaInstanceId,
    officialQuotaEnabled = true,
    enabled = true,
  } = input;
  const resolvedOfficialInstanceId = officialQuotaInstanceId ?? instanceId;
  const useSeparateOfficialQuery =
    enabled && officialQuotaEnabled && resolvedOfficialInstanceId !== instanceId;
  const messages = useMessages();
  const {
    status,
    authKey: statusAuthKey,
    canReadDiagnostics,
    isInitialLoading,
    readError,
  } = useAntigravityUsageStatus({
    environmentId,
    instanceId,
    enabled,
  });
  const {
    status: officialStatus,
    authKey: officialStatusAuthKey,
    isInitialLoading: isOfficialStatusLoading,
    readError: officialStatusReadError,
  } = useAntigravityUsageStatus({
    environmentId,
    instanceId: resolvedOfficialInstanceId,
    enabled: useSeparateOfficialQuery,
  });
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const settings = useAtomValue(
    enabled && environmentId !== null
      ? serverEnvironment.settingsValueAtom(environmentId)
      : EMPTY_SETTINGS_ATOM,
  );
  const checkCommand = useAtomCommand(serverEnvironment.checkAntigravityOfficialQuota, {
    label: "antigravity official quota check",
    reportFailure: false,
  });
  const updateSettingsCommand = useAtomCommand(serverEnvironment.updateSettings, {
    label: "antigravity threshold update",
    reportFailure: false,
  });

  const officialLoading = useSeparateOfficialQuery
    ? isOfficialStatusLoading && officialStatus === null
    : isInitialLoading && status === null;
  const officialReadError = useSeparateOfficialQuery ? officialStatusReadError : readError;
  const rawOfficialManualCheck = useSeparateOfficialQuery
    ? (officialStatus?.manualCheck ?? null)
    : (status?.manualCheck ?? null);
  const targetUsageAccessDenied = isAntigravityUsageAccessExplicitlyDenied(
    settings,
    resolvedOfficialInstanceId,
  );
  const officialManualCheck =
    targetUsageAccessDenied && rawOfficialManualCheck?.available !== false
      ? {
          available: false,
          mode: "interactive-terminal" as const,
          executablePath: null,
          version: null,
          interactiveCommand: null,
          reason: "Allow usage access for this Antigravity instance to check official quota.",
        }
      : rawOfficialManualCheck;
  const manualUnavailable = officialManualCheck !== null && !officialManualCheck.available;
  const officialAuthKey = useSeparateOfficialQuery ? officialStatusAuthKey : statusAuthKey;
  const officialScopeKey =
    environmentId === null
      ? "none"
      : `${environmentId}\0${resolvedOfficialInstanceId ?? ""}\0${resolveAntigravityAccessScopeKey(settings, resolvedOfficialInstanceId)}\0${officialAuthKey}\0${manualUnavailable ? "unavailable" : "available"}`;

  const [prevScopeKey, setPrevScopeKey] = useState(officialScopeKey);
  const [scopeGeneration, setScopeGeneration] = useState(0);
  const [isCheckingOfficial, setIsCheckingOfficial] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [latestSnapshotOverride, setLatestSnapshotOverride] = useState<{
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId | null;
    readonly scopeKey: string;
    readonly generation: number;
    readonly baseServerStatus: AntigravityUsageStatus | null;
    readonly snapshot: AntigravityOfficialQuotaSnapshot;
  } | null>(null);
  const [isSavingThresholds, setIsSavingThresholds] = useState(false);
  const [thresholdSaveError, setThresholdSaveError] = useState<string | null>(null);

  if (prevScopeKey !== officialScopeKey) {
    setPrevScopeKey(officialScopeKey);
    setScopeGeneration((current) => current + 1);
    setLatestSnapshotOverride(null);
    setIsCheckingOfficial(false);
    setCheckError(null);
  }

  const liveScopeRef = useRef({
    mounted: true,
    scopeKey: officialScopeKey,
    generation: scopeGeneration,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- exposes current scope generation across in-flight async manual quota checks
  useEffect(() => {
    liveScopeRef.current = {
      mounted: true,
      scopeKey: officialScopeKey,
      generation: scopeGeneration,
    };
  }, [officialScopeKey, scopeGeneration]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks unmounted controller so settled async manual quota checks are discarded
  useEffect(() => {
    return () => {
      liveScopeRef.current = {
        ...liveScopeRef.current,
        mounted: false,
      };
    };
  }, []);

  const activeServerStatus = useSeparateOfficialQuery ? officialStatus : status;
  const effectiveManualQuota = (() => {
    if (targetUsageAccessDenied || manualUnavailable) {
      return null;
    }
    const serverSnapshot = activeServerStatus?.lastManualQuota ?? null;
    if (
      latestSnapshotOverride === null ||
      environmentId === null ||
      latestSnapshotOverride.environmentId !== environmentId ||
      latestSnapshotOverride.instanceId !== resolvedOfficialInstanceId ||
      latestSnapshotOverride.scopeKey !== officialScopeKey ||
      latestSnapshotOverride.generation !== scopeGeneration
    ) {
      return serverSnapshot;
    }
    // Once a newer server status arrives (including lastManualQuota: null), trust the server.
    if (activeServerStatus !== latestSnapshotOverride.baseServerStatus) {
      return serverSnapshot;
    }
    if (serverSnapshot === null) {
      return latestSnapshotOverride.snapshot;
    }
    const serverMs = Date.parse(serverSnapshot.checkedAt);
    const overrideMs = Date.parse(latestSnapshotOverride.snapshot.checkedAt);
    return Number.isFinite(overrideMs) && (!Number.isFinite(serverMs) || overrideMs >= serverMs)
      ? latestSnapshotOverride.snapshot
      : serverSnapshot;
  })();

  const effectiveStatus: AntigravityUsageStatus | null =
    status !== null
      ? {
          ...status,
          lastManualQuota: effectiveManualQuota,
        }
      : null;

  const refreshOfficialStatus = () => {
    if (environmentId === null) {
      return;
    }
    setLatestSnapshotOverride(null);
    refreshAntigravityUsageStatus(environmentId, resolvedOfficialInstanceId);
  };

  const runManualOfficialCheck = async (): Promise<AntigravityOfficialQuotaSnapshot | null> => {
    if (
      environmentId === null ||
      isCheckingOfficial ||
      targetUsageAccessDenied ||
      manualUnavailable ||
      !readEnvironmentScope(environmentId, AuthDiagnosticsReadScope)
    ) {
      return null;
    }
    const requestScopeKey = officialScopeKey;
    const requestGeneration = scopeGeneration;
    const requestBaseServerStatus = activeServerStatus;
    setIsCheckingOfficial(true);
    setCheckError(null);
    const result = await checkCommand(statusTarget(environmentId, resolvedOfficialInstanceId));
    if (
      !liveScopeRef.current.mounted ||
      liveScopeRef.current.scopeKey !== requestScopeKey ||
      liveScopeRef.current.generation !== requestGeneration
    ) {
      return null;
    }
    setIsCheckingOfficial(false);
    if (result._tag === "Success") {
      setLatestSnapshotOverride({
        environmentId,
        instanceId: resolvedOfficialInstanceId,
        scopeKey: requestScopeKey,
        generation: requestGeneration,
        baseServerStatus: requestBaseServerStatus,
        snapshot: result.value,
      });
      refreshAntigravityUsageStatus(environmentId, resolvedOfficialInstanceId);
      return result.value;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setCheckError(
        error instanceof Error && error.message.trim()
          ? error.message
          : messages(msg("Could not check official Antigravity quota.")),
      );
    }
    return null;
  };

  const saveThresholds = async (thresholds: AntigravityLocalUsageThresholds): Promise<boolean> => {
    if (
      environmentId === null ||
      isSavingThresholds ||
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope)
    ) {
      return false;
    }
    setIsSavingThresholds(true);
    setThresholdSaveError(null);
    const result = await updateSettingsCommand({
      environmentId,
      input: {
        patch: {
          antigravityLocalUsageThresholds: normalizeThresholdsForPatch(thresholds),
        },
      },
    });
    setIsSavingThresholds(false);
    if (result._tag === "Success") {
      refreshAntigravityUsageStatus(environmentId, instanceId);
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThresholdSaveError(
        error instanceof Error && error.message.trim()
          ? error.message
          : messages(msg("Could not save local warning thresholds.")),
      );
    }
    return false;
  };

  return {
    status: effectiveStatus,
    isInitialLoading,
    readError,
    officialLoading,
    officialReadError,
    officialManualCheck,
    officialLastManualQuota: effectiveManualQuota,
    refreshOfficialStatus,
    canReadDiagnostics,
    canWriteSettings,
    isCheckingOfficial,
    checkError,
    runManualOfficialCheck,
    isSavingThresholds,
    thresholdSaveError,
    saveThresholds,
  };
}

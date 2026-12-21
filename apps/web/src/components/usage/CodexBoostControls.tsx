import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  type CodexBoostModeSettings,
  type CodexBoostModeSettingsPatch,
  type CodexBoostTier,
  type EnvironmentId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  isCodexBoostActive,
  isCodexBoostExpired,
  resolveCodexBoostModeTier,
  resolveEarliestCodexResetAt,
  type CodexBoostProviderLike,
} from "@t3tools/shared/codexBoost";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { ClockIcon, ZapIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import {
  updateClientSettings,
  useClientSettings,
  usePrimarySettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Checkbox } from "../ui/checkbox";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";

const NULL_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null);
const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];

function toCodexBoostProviders(providers: ReadonlyArray<ServerProvider>) {
  return providers.map((provider) => ({
    driver: provider.driver,
    enabled: provider.enabled,
    usageLimits: provider.usageLimits ?? null,
  }));
}

function hasExpiredCodexResetWindow(
  providers: ReadonlyArray<CodexBoostProviderLike>,
  nowMs: number,
): boolean {
  if (!Number.isFinite(nowMs) || resolveEarliestCodexResetAt(providers, nowMs) !== null) {
    return false;
  }
  for (const provider of providers) {
    if (provider.driver !== "codex" || provider.enabled === false) {
      continue;
    }
    const windows = provider.usageLimits?.windows;
    if (!windows) {
      continue;
    }
    for (const window of windows) {
      if (typeof window.resetsAt !== "string") {
        continue;
      }
      const trimmed = window.resetsAt.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const parsedMs = Date.parse(trimmed);
      if (Number.isFinite(parsedMs) && parsedMs <= nowMs) {
        return true;
      }
    }
  }
  return false;
}

export function shouldShowCodexBoostControl(
  providers: ReadonlyArray<Pick<ServerProvider, "driver" | "enabled">>,
  boostMode: CodexBoostModeSettings | null | undefined,
): boolean {
  if (boostMode?.enabled === true) {
    return true;
  }
  return providers.some((provider) => provider.driver === "codex" && provider.enabled);
}

export function resolveCodexBoostAutoDisable(
  preferAutoDisable: boolean,
  earliestResetAt: string | null,
): boolean {
  return preferAutoDisable && earliestResetAt !== null;
}

export type CodexBoostControlMode = "off" | CodexBoostTier;

export function CodexBoostTierSegmentedControl({
  value,
  disabled,
  offLabel,
  testIdPrefix,
  onSelect,
}: {
  readonly value: CodexBoostControlMode | null;
  readonly disabled?: boolean | undefined;
  readonly offLabel?: string | undefined;
  readonly testIdPrefix: string;
  readonly onSelect: (next: CodexBoostControlMode) => void;
}) {
  const gt = useGT();
  return (
    <ToggleGroup
      data-testid={testIdPrefix}
      variant="segmented"
      size="segmented"
      disabled={disabled}
      aria-label={gt("Codex Boost tier")}
      value={value !== null ? [value] : []}
      onValueChange={(nextValues) => {
        const next = nextValues[0];
        if (next !== "off" && next !== "fast" && next !== "ultrafast") return;
        if (next === value) return;
        onSelect(next);
      }}
    >
      <ToggleGroupItem value="off" disabled={disabled} data-testid={`${testIdPrefix}-off`}>
        {offLabel ?? gt("Standard", { $context: "response speed" })}
      </ToggleGroupItem>
      <ToggleGroupItem value="fast" disabled={disabled} data-testid={`${testIdPrefix}-fast`}>
        {gt("Fast", { $context: "response speed" })}
      </ToggleGroupItem>
      <ToggleGroupItem
        value="ultrafast"
        disabled={disabled}
        data-testid={`${testIdPrefix}-ultrafast`}
      >
        {gt("Ultrafast", { $context: "response speed" })}
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

interface CodexBoostWriteCallbacks {
  readonly onSaved?: (saved: CodexBoostModeSettings) => void;
  readonly onFailed?: () => void;
}

export function useCodexBoostState(
  environmentId: EnvironmentId | null,
  options?: {
    readonly now?: number | undefined;
    readonly providersOverride?: ReadonlyArray<ServerProvider> | undefined;
    readonly boostModeOverride?: CodexBoostModeSettings | undefined;
  },
) {
  const gt = useGT();
  const serverConfig = useAtomValue(
    environmentId !== null
      ? serverEnvironment.configValueAtom(environmentId)
      : NULL_SERVER_CONFIG_ATOM,
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const nowMinuteIso = useNowMinute();

  const boostMode =
    serverConfig?.settings?.codexBoostMode ??
    options?.boostModeOverride ??
    DEFAULT_SERVER_SETTINGS.codexBoostMode;
  const tier = resolveCodexBoostModeTier(boostMode);
  const providers = options?.providersOverride ?? serverConfig?.providers ?? EMPTY_PROVIDERS;
  const boostProviders = toCodexBoostProviders(providers);
  const effectiveNow = options?.now ?? Date.parse(nowMinuteIso);
  const active = isCodexBoostActive(boostMode, effectiveNow);
  const expired = isCodexBoostExpired(boostMode, effectiveNow);
  const hasEnabledCodex = providers.some(
    (provider) => provider.driver === "codex" && provider.enabled,
  );
  const visible = shouldShowCodexBoostControl(providers, boostMode);
  const earliestResetAt = resolveEarliestCodexResetAt(boostProviders, effectiveNow);
  const hasExpiredResetWindow = hasExpiredCodexResetWindow(boostProviders, effectiveNow);

  const commitBoostPatch = (
    patch: CodexBoostModeSettingsPatch,
    fallbackSaved: CodexBoostModeSettings,
    callbacks?: CodexBoostWriteCallbacks,
  ): boolean => {
    const hasCallbacks = callbacks?.onSaved !== undefined || callbacks?.onFailed !== undefined;
    updateSettings(
      {
        codexBoostMode: patch,
      },
      hasCallbacks
        ? {
            ...(callbacks?.onSaved
              ? {
                  onSaved: (serverSettings) =>
                    callbacks.onSaved?.(serverSettings?.codexBoostMode ?? fallbackSaved),
                }
              : {}),
            ...(callbacks?.onFailed ? { onFailed: callbacks.onFailed } : {}),
          }
        : undefined,
    );
    return true;
  };

  const enableBoost = (
    preferAutoDisable: boolean,
    options?: CodexBoostWriteCallbacks & {
      readonly tier?: CodexBoostTier | undefined;
    },
  ): boolean => {
    if (environmentId === null || !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      return false;
    }
    const submitNowMs = Date.now();
    const nextTier = options?.tier ?? tier;
    const nextAutoDisableAt = preferAutoDisable
      ? resolveEarliestCodexResetAt(boostProviders, submitNowMs)
      : null;
    const currentlyExpired = isCodexBoostExpired(boostMode, submitNowMs);
    if (
      preferAutoDisable &&
      nextAutoDisableAt === null &&
      (earliestResetAt !== null ||
        currentlyExpired ||
        hasExpiredCodexResetWindow(boostProviders, submitNowMs))
    ) {
      toastManager.add({
        type: "warning",
        title: gt("Codex quota reset time expired"),
        description: gt(
          "Refresh usage limits for a new reset time, or turn off auto-disable to enable Boost manually.",
        ),
      });
      options?.onFailed?.();
      return false;
    }
    const saved: CodexBoostModeSettings = {
      enabled: true,
      tier: nextTier,
      autoDisableAt: nextAutoDisableAt,
    };
    return commitBoostPatch(saved, saved, options);
  };

  const switchBoostTier = (
    nextTier: CodexBoostTier,
    preferAutoDisable: boolean,
    callbacks?: CodexBoostWriteCallbacks,
  ): boolean => {
    if (environmentId === null || !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      return false;
    }
    if (isCodexBoostActive(boostMode, Date.now())) {
      const fallbackSaved: CodexBoostModeSettings = {
        enabled: true,
        tier: nextTier,
        autoDisableAt: boostMode.autoDisableAt,
      };
      return commitBoostPatch({ tier: nextTier }, fallbackSaved, callbacks);
    }
    return enableBoost(preferAutoDisable, {
      tier: nextTier,
      ...callbacks,
    });
  };

  const disableBoost = (callbacks?: CodexBoostWriteCallbacks): boolean => {
    if (environmentId === null || !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      return false;
    }
    const fallbackSaved: CodexBoostModeSettings = {
      enabled: false,
      tier,
      autoDisableAt: null,
    };
    return commitBoostPatch({ enabled: false, autoDisableAt: null }, fallbackSaved, callbacks);
  };

  return {
    boostMode,
    tier,
    providers,
    active,
    expired,
    hasEnabledCodex,
    visible,
    earliestResetAt,
    hasExpiredResetWindow,
    canWriteSettings,
    enableBoost,
    switchBoostTier,
    disableBoost,
  };
}

export function CodexBoostCard({
  environmentId,
  environmentLabel,
  providers,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly now: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const autoDisablePref = useClientSettings((settings) => settings.codexBoostAutoDisableAtReset);
  const {
    boostMode,
    tier,
    active,
    expired,
    hasEnabledCodex,
    visible,
    earliestResetAt,
    hasExpiredResetWindow,
    canWriteSettings,
    enableBoost,
    switchBoostTier,
    disableBoost,
  } = useCodexBoostState(environmentId, { now, providersOverride: providers });

  if (!visible) {
    return null;
  }

  const activeMode: CodexBoostControlMode | null = active ? tier : boostMode.enabled ? null : "off";
  const autoDisableChecked = active
    ? boostMode.autoDisableAt !== null
    : expired || hasExpiredResetWindow
      ? autoDisablePref
      : resolveCodexBoostAutoDisable(autoDisablePref, earliestResetAt);
  const formattedAutoDisableAt = boostMode.autoDisableAt
    ? formatUpcomingTimestamp(boostMode.autoDisableAt, timestampFormat, now, undefined, messages)
    : null;
  const formattedNextResetAt = earliestResetAt
    ? formatUpcomingTimestamp(earliestResetAt, timestampFormat, now, undefined, messages)
    : null;

  const handleSelectMode = (next: CodexBoostControlMode) => {
    if (next === "off") {
      disableBoost();
    } else {
      switchBoostTier(next, autoDisablePref);
    }
  };

  const handleAutoDisableChange = (checked: boolean) => {
    void updateClientSettings({ codexBoostAutoDisableAtReset: checked });
    if (isCodexBoostActive(boostMode, Date.now())) {
      enableBoost(checked);
    }
  };

  return (
    <section
      data-testid="codex-boost-card"
      data-codex-boost-active={active ? "true" : "false"}
      data-codex-boost-tier={active ? tier : undefined}
      className={cn(
        "flex flex-col gap-3 rounded-xl border p-4 transition-colors",
        active ? "border-warning/40 bg-warning/5" : "border-border bg-card/60",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <ZapIcon
              aria-hidden="true"
              className={cn(
                "size-4 shrink-0",
                active ? "fill-current text-warning-foreground" : "text-muted-foreground",
              )}
            />
            <h3 className="font-medium text-sm text-foreground">
              <T>Codex Boost mode</T>
            </h3>
            {environmentLabel ? (
              <Badge variant="outline" size="sm">
                {environmentLabel}
              </Badge>
            ) : null}
            {active ? (
              <Badge variant="warning" size="sm" data-testid="codex-boost-status-badge">
                {tier === "fast" ? (
                  <T context="codex boost status">Fast active</T>
                ) : (
                  <T context="codex boost status">Ultrafast active</T>
                )}
              </Badge>
            ) : boostMode.enabled && expired ? (
              <Badge variant="secondary" size="sm" data-testid="codex-boost-status-badge">
                <T context="codex boost status">Resetting</T>
              </Badge>
            ) : (
              <Badge variant="secondary" size="sm" data-testid="codex-boost-status-badge">
                <T context="codex boost status">Off</T>
              </Badge>
            )}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            <T>
              Choose a global speed tier for the next turn of all Codex threads: Fast upgrades every
              Codex thread to Fast; Ultrafast upgrades gpt-6.2-sol to Ultrafast (other supported
              Codex models fall back to Fast). Per-thread speed settings stay untouched and resume
              on Standard.
            </T>
          </p>
        </div>

        <CodexBoostTierSegmentedControl
          value={activeMode}
          disabled={!canWriteSettings}
          testIdPrefix="codex-boost-tier"
          onSelect={handleSelectMode}
        />
      </div>

      <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-xs">
        {earliestResetAt !== null || expired || hasExpiredResetWindow ? (
          <label
            className={cn(
              "flex items-center gap-2 text-foreground",
              canWriteSettings ? "cursor-pointer" : "cursor-not-allowed opacity-70",
            )}
          >
            <Checkbox
              data-testid="codex-boost-auto-disable"
              checked={autoDisableChecked}
              disabled={!canWriteSettings}
              onCheckedChange={(checked) => handleAutoDisableChange(Boolean(checked))}
            />
            <span className="min-w-0 flex-1">
              <T>Auto-return to Standard when quota resets</T>
            </span>
            {formattedAutoDisableAt && active ? (
              <span
                data-testid="codex-boost-scheduled-time"
                className="inline-flex shrink-0 items-center gap-1 text-warning-foreground tabular-nums"
              >
                <ClockIcon className="size-3 shrink-0" aria-hidden="true" />
                {gt("Auto-off {time}", { time: formattedAutoDisableAt })}
              </span>
            ) : formattedNextResetAt ? (
              <span
                data-testid="codex-boost-next-reset"
                className="shrink-0 text-muted-foreground tabular-nums"
              >
                {gt("Next reset: {time}", { time: formattedNextResetAt })}
              </span>
            ) : null}
          </label>
        ) : (
          <div
            data-testid="codex-boost-no-reset-note"
            className="flex items-center gap-1.5 text-muted-foreground"
          >
            <ClockIcon className="size-3.5 shrink-0 opacity-75" aria-hidden="true" />
            <span>
              {formattedAutoDisableAt && active ? (
                gt("Scheduled to auto-return to Standard at {time}.", {
                  time: formattedAutoDisableAt,
                })
              ) : (
                <T>
                  No upcoming Codex quota reset time detected. Boost stays on until turned off
                  manually.
                </T>
              )}
            </span>
          </div>
        )}

        {boostMode.enabled && !hasEnabledCodex ? (
          <p data-testid="codex-boost-offline-note" className="text-muted-foreground">
            <T>
              Codex is currently offline or disabled, but Boost is still turned on. You can turn it
              off anytime.
            </T>
          </p>
        ) : null}

        {!canWriteSettings ? (
          <p data-testid="codex-boost-permission-note" className="text-muted-foreground">
            <T>Settings write permission is required to change Codex Boost mode.</T>
          </p>
        ) : null}
      </div>
    </section>
  );
}

export function CodexBoostInlineToggle({
  environmentId,
  now,
  reportHasCodex,
}: {
  readonly environmentId: EnvironmentId;
  readonly now: number;
  readonly reportHasCodex: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const autoDisablePref = useClientSettings((settings) => settings.codexBoostAutoDisableAtReset);
  const {
    boostMode,
    tier,
    active,
    expired,
    visible,
    earliestResetAt,
    hasExpiredResetWindow,
    canWriteSettings,
    switchBoostTier,
    disableBoost,
  } = useCodexBoostState(environmentId, { now });

  if (!visible || (!reportHasCodex && !boostMode.enabled)) {
    return null;
  }

  const activeMode: CodexBoostControlMode | null = active ? tier : boostMode.enabled ? null : "off";
  const formattedAutoDisableAt = boostMode.autoDisableAt
    ? formatUpcomingTimestamp(boostMode.autoDisableAt, timestampFormat, now, undefined, messages)
    : null;
  const formattedNextResetAt = earliestResetAt
    ? formatUpcomingTimestamp(earliestResetAt, timestampFormat, now, undefined, messages)
    : null;

  return (
    <div
      data-testid="composer-usage-codex-boost"
      data-codex-boost-tier={active ? tier : undefined}
      className={cn(
        "mt-1 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-xs",
        active ? "border-warning/40 bg-warning/8" : "border-border/70 bg-muted/30",
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <ZapIcon
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0",
              active ? "fill-current text-warning-foreground" : "text-muted-foreground",
            )}
          />
          <span>
            <T>Codex Boost mode</T>
          </span>
          {active ? (
            <Badge variant="warning" size="sm">
              {tier === "fast" ? (
                <T context="codex boost status">Fast active</T>
              ) : (
                <T context="codex boost status">Ultrafast active</T>
              )}
            </Badge>
          ) : null}
        </div>
        {active ? (
          <span className="text-muted-foreground tabular-nums">
            {formattedAutoDisableAt ? (
              gt("Auto-turns off at {time}", { time: formattedAutoDisableAt })
            ) : (
              <T>Stays on until turned off manually.</T>
            )}
          </span>
        ) : earliestResetAt !== null || expired || hasExpiredResetWindow ? (
          <label
            className={cn(
              "inline-flex items-center gap-1.5 text-muted-foreground",
              canWriteSettings ? "cursor-pointer" : "cursor-not-allowed opacity-70",
            )}
          >
            <Checkbox
              data-testid="composer-usage-codex-boost-auto-disable"
              checked={autoDisablePref}
              disabled={!canWriteSettings}
              onCheckedChange={(checked) => {
                void updateClientSettings({ codexBoostAutoDisableAtReset: Boolean(checked) });
              }}
            />
            <span className="tabular-nums">
              {formattedNextResetAt
                ? gt("Auto-off at reset ({time})", { time: formattedNextResetAt })
                : gt("Auto-off at quota reset")}
            </span>
          </label>
        ) : (
          <span className="text-muted-foreground">
            <T>No reset time detected. Stays on until turned off manually.</T>
          </span>
        )}
      </div>

      <CodexBoostTierSegmentedControl
        value={activeMode}
        disabled={!canWriteSettings}
        testIdPrefix="composer-usage-codex-boost-tier"
        onSelect={(next) => {
          if (next === "off") {
            disableBoost();
          } else {
            switchBoostTier(next, autoDisablePref);
          }
        }}
      />
    </div>
  );
}

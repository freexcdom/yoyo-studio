import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  type ComputeMode,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { SettingResetButton, SettingsRow } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { toastManager } from "~/components/ui/toast";
import { useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { COMPUTE_MODE_ORDER, isComputeMode } from "./computeMode.logic";

const NULL_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null);

export const COMPUTE_MODE_SHORT_LABELS: Record<ComputeMode, string> = {
  mixed: msg("Mixed", { $context: "global compute routing mode" }),
  google_only: msg("Google only", { $context: "global compute routing mode" }),
  codex_only: msg("Codex only", { $context: "global compute routing mode" }),
};

const COMPUTE_MODE_FULL_LABELS: Record<ComputeMode, string> = {
  mixed: msg("Mixed (default)", { $context: "global compute routing mode" }),
  google_only: msg("Google only (save Codex)", { $context: "global compute routing mode" }),
  codex_only: msg("Codex only (save Google)", { $context: "global compute routing mode" }),
};

const COMPUTE_MODE_DEV_LABELS: Record<ComputeMode, string> = {
  mixed: msg("UI/Orchestration: Gemini 4 Neon · Heavy engineering: Codex gpt-6.2-sol (default)"),
  google_only: msg("Fullstack & orchestration: Gemini 4 Neon (no waiting on Codex)"),
  codex_only: msg("Fullstack & orchestration: Codex gpt-6.2-sol (high, default)"),
};

const COMPUTE_MODE_REVIEW_LABELS: Record<ComputeMode, string> = {
  mixed: msg("Cross-vendor fresh review (Neon ↔ Codex gpt-6.2-sol)"),
  google_only: msg("Fresh independent Gemini Helium (or Opus 5.5 for heavy work)"),
  codex_only: msg("Fresh independent Codex gpt-6.3-astra (or fresh gpt-6.2-sol for light work)"),
};

const COMPUTE_MODE_DOT_CLASS: Record<ComputeMode, string> = {
  mixed: "bg-success",
  google_only: "bg-info",
  codex_only: "bg-warning",
};

export function useComputeModeMeta(mode: ComputeMode) {
  const m = useMessages();
  return {
    mode,
    shortLabel: m(COMPUTE_MODE_SHORT_LABELS[mode]),
    fullLabel: m(COMPUTE_MODE_FULL_LABELS[mode]),
    devSummary: m(COMPUTE_MODE_DEV_LABELS[mode]),
    reviewSummary: m(COMPUTE_MODE_REVIEW_LABELS[mode]),
    dotClassName: COMPUTE_MODE_DOT_CLASS[mode],
  };
}

export function ComputeModeSegmentedControl({
  value,
  disabled,
  testIdPrefix,
  onSelect,
}: {
  readonly value: ComputeMode | null;
  readonly disabled?: boolean | undefined;
  readonly testIdPrefix: string;
  readonly onSelect: (next: ComputeMode) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <ToggleGroup
      data-testid={testIdPrefix}
      variant="segmented"
      size="segmented"
      disabled={disabled}
      aria-label={gt("Global compute mode")}
      value={value !== null ? [value] : []}
      onValueChange={(nextValues) => {
        const next = nextValues[0];
        if (!isComputeMode(next)) return;
        if (next === value) return;
        onSelect(next);
      }}
    >
      {COMPUTE_MODE_ORDER.map((mode) => (
        <ToggleGroupItem
          key={mode}
          value={mode}
          disabled={disabled}
          data-testid={`${testIdPrefix}-${mode}`}
        >
          <span
            aria-hidden
            className={cn("size-2 shrink-0 rounded-full", COMPUTE_MODE_DOT_CLASS[mode])}
          />
          <span>{m(COMPUTE_MODE_SHORT_LABELS[mode])}</span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

interface PendingComputeModeWrite {
  readonly mode: ComputeMode;
  readonly seq: number;
}

export function useEnvironmentComputeMode(
  environmentId: EnvironmentId | null,
  options?: {
    readonly computeModeOverride?: ComputeMode | undefined;
    readonly notifyOnSave?: boolean | undefined;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const serverConfig = useAtomValue(
    environmentId !== null
      ? serverEnvironment.configValueAtom(environmentId)
      : NULL_SERVER_CONFIG_ATOM,
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [pendingWritesByEnv, setPendingWritesByEnv] = useState<
    Readonly<Record<string, PendingComputeModeWrite>>
  >({});
  const requestSeqRef = useRef(0);

  const persistedMode =
    serverConfig?.settings?.computeMode ??
    options?.computeModeOverride ??
    DEFAULT_SERVER_SETTINGS.computeMode;
  const pendingForCurrentEnv =
    environmentId !== null ? (pendingWritesByEnv[environmentId] ?? null) : null;
  const effectiveMode = pendingForCurrentEnv?.mode ?? persistedMode;

  const clearPendingWrite = (targetEnvId: EnvironmentId, seq: number) => {
    setPendingWritesByEnv((current) => {
      if (current[targetEnvId]?.seq !== seq) return current;
      const next: Record<string, PendingComputeModeWrite> = {};
      for (const [key, value] of Object.entries(current)) {
        if (key !== targetEnvId) next[key] = value;
      }
      return next;
    });
  };

  const setComputeMode = (next: ComputeMode): boolean => {
    if (environmentId === null || !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      return false;
    }
    if (pendingForCurrentEnv !== null || next === effectiveMode) return false;
    const targetEnvId = environmentId;
    const seq = ++requestSeqRef.current;
    setPendingWritesByEnv((current) => ({
      ...current,
      [targetEnvId]: { mode: next, seq },
    }));
    updateSettings(
      { computeMode: next },
      {
        onSaved: (saved) => {
          clearPendingWrite(targetEnvId, seq);
          if (saved !== undefined && saved.computeMode !== next) {
            toastManager.add({
              type: "warning",
              title: gt("Compute mode was not saved"),
              description: gt(
                "This environment does not support compute mode yet. Update the server.",
              ),
            });
            return;
          }
          if (options?.notifyOnSave !== false) {
            toastManager.add({
              type: "info",
              title: gt("Compute mode set to {mode}", {
                mode: m(COMPUTE_MODE_SHORT_LABELS[next]),
              }),
              description: gt("Applies silently on the next turn across all projects."),
            });
          }
        },
        onFailed: () => {
          clearPendingWrite(targetEnvId, seq);
        },
      },
    );
    return true;
  };

  return {
    computeMode: effectiveMode,
    canWriteSettings: environmentId !== null && canWriteSettings,
    pending: pendingForCurrentEnv !== null,
    setComputeMode,
  };
}

export function ComputeModeSettingsRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const mixed = useScopedSettingsMixed(["computeMode"]);
  const updateSettings = useUpdateScopedSettings();
  const activeMeta = useComputeModeMeta(settings.computeMode);

  return (
    <SettingsRow
      serverScoped
      {...setting("compute-mode")}
      settingKeys={["computeMode"]}
      description={
        mixed ? (
          <T>Different environments currently use different compute modes.</T>
        ) : (
          <span className="flex flex-col gap-0.5">
            <span>{activeMeta.devSummary}</span>
            <span>{activeMeta.reviewSummary}</span>
            <span>
              <T>
                Injected silently into server runtime instructions so user chat messages stay clean
                on every client (including iOS).
              </T>
            </span>
          </span>
        )
      }
      resetAction={
        !mixed && settings.computeMode !== DEFAULT_SERVER_SETTINGS.computeMode ? (
          <SettingResetButton
            ariaLabel={gt("Reset compute mode to default")}
            onClick={() => updateSettings({ computeMode: DEFAULT_SERVER_SETTINGS.computeMode })}
          />
        ) : null
      }
      control={
        <ComputeModeSegmentedControl
          value={mixed ? null : settings.computeMode}
          testIdPrefix="settings-compute-mode"
          onSelect={(next) => updateSettings({ computeMode: next })}
        />
      }
    />
  );
}

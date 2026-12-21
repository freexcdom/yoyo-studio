import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  isCustomComputeModeProfile,
  isManagedSettingPath,
  resolveComputeModeProfile,
  type ComputeMode,
  type ComputeModeModelSlot,
  type ComputeModeProfile,
  type ComputeModeProfiles,
  type EnvironmentId,
  type ManagedPolicySummary,
  type ServerConfig,
  type ServerProvider,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { pendingScopedWritesAtom } from "~/components/settings/scopedSettings";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import { SettingResetButton, SettingsRow } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { toastManager } from "~/components/ui/toast";
import { useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import {
  providersByEnvironmentIgnoringCheckedAtAtom,
  providersIgnoringCheckedAtAtom,
  serverEnvironment,
} from "~/state/server";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "~/state/session";
import {
  areComputeModeSlotsEqual,
  areResolvedComputeModeProfilesEqual,
  areSameComputeModeTarget,
  COMPUTE_MODE_DEFAULT_EFFORT_VALUE,
  COMPUTE_MODE_FOLLOW_PRIMARY_VALUE,
  COMPUTE_MODE_ORDER,
  decodeComputeModeModelValue,
  encodeComputeModeModelValue,
  ensureEffortChoicesForSlot,
  ensureModelChoicesForSlot,
  findComputeModeModelOption,
  isComputeMode,
  listSelectableComputeModeModels,
  listSharedSelectableComputeModeModels,
  mergePendingComputeModeProfile,
  resolveEffortForModelChange,
  type SelectableComputeModeModel,
} from "./computeMode.logic";

const NULL_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null);
const EMPTY_PROVIDERS_ATOM = Atom.make<ReadonlyArray<ServerProvider>>([]);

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

const DEFAULT_EFFORT_LABEL = msg("Default", { $context: "model reasoning effort level" });

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  minimal: msg("Minimal", { $context: "model reasoning effort level" }),
  low: msg("Low", { $context: "model reasoning effort level" }),
  medium: msg("Medium", { $context: "model reasoning effort level" }),
  high: msg("High", { $context: "model reasoning effort level" }),
  xhigh: msg("Extra High", { $context: "model reasoning effort level" }),
  max: msg("Max", { $context: "model reasoning effort level" }),
  ultra: msg("Ultra", { $context: "model reasoning effort level" }),
};

const COMPUTE_MODE_DOT_CLASS: Record<ComputeMode, string> = {
  mixed: "bg-success",
  google_only: "bg-info",
  codex_only: "bg-warning",
};

function formatEffortLabel(
  effortId: string | undefined,
  fallbackLabel: string | undefined,
  translate: (message: string) => string,
): string {
  if (!effortId) return "";
  const message = EFFORT_LABELS[effortId];
  if (message !== undefined) return translate(message);
  return fallbackLabel ?? effortId;
}

function formatExplicitEffortLabel(
  effortId: string,
  fallbackLabel: string | undefined,
  defaultOptionLabel: string,
  translate: (message: string) => string,
): string {
  const base = formatEffortLabel(effortId, fallbackLabel, translate);
  if (base.trim().toLowerCase() === defaultOptionLabel.trim().toLowerCase()) {
    return base === effortId ? `"${effortId}"` : `${base} (${effortId})`;
  }
  return base;
}

function formatSlotSummary(
  slot: ComputeModeModelSlot,
  options: readonly SelectableComputeModeModel[],
  translate: (message: string) => string,
): string {
  const matched = findComputeModeModelOption(options, slot);
  const modelName = matched?.modelLabel ?? slot.model;
  if (!slot.effort) return modelName;
  const effortChoice = matched?.effortOptions.find((choice) => choice.id === slot.effort);
  const effortLabel = formatEffortLabel(slot.effort, effortChoice?.label, translate);
  return `${modelName} · ${effortLabel}`;
}

export function useComputeModeMeta(
  mode: ComputeMode,
  profiles?: ComputeModeProfiles | null,
  selectableModels: readonly SelectableComputeModeModel[] = [],
) {
  const gt = useGT();
  const m = useMessages();
  const resolved = resolveComputeModeProfile(mode, profiles);
  const primaryText = formatSlotSummary(resolved.primary, selectableModels, m);
  const engineeringText =
    resolved.engineering !== null
      ? formatSlotSummary(resolved.engineering, selectableModels, m)
      : null;
  const reviewText = formatSlotSummary(resolved.review, selectableModels, m);
  const devSummary =
    engineeringText !== null
      ? gt("Primary: {primary} · Engineering: {engineering}", {
          primary: primaryText,
          engineering: engineeringText,
        })
      : gt("Primary: {primary}", { primary: primaryText });
  const reviewSummary = gt("Independent review: {review}", { review: reviewText });

  return {
    mode,
    resolvedProfile: resolved,
    isCustomized: isCustomComputeModeProfile(mode, profiles),
    shortLabel: m(COMPUTE_MODE_SHORT_LABELS[mode]),
    fullLabel: m(COMPUTE_MODE_FULL_LABELS[mode]),
    devSummary,
    reviewSummary,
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

function ComputeModeSlotRow({
  label,
  slot,
  allowFollowPrimary,
  selectableModels,
  restrictToSelectable = false,
  disabled,
  testIdPrefix,
  onChangeSlot,
}: {
  readonly label: string;
  readonly slot: ComputeModeModelSlot | null;
  readonly allowFollowPrimary?: boolean | undefined;
  readonly selectableModels: readonly SelectableComputeModeModel[];
  readonly restrictToSelectable?: boolean | undefined;
  readonly disabled: boolean;
  readonly testIdPrefix: string;
  readonly onChangeSlot: (next: ComputeModeModelSlot | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const modelChoices =
    slot !== null ? ensureModelChoicesForSlot(selectableModels, slot) : selectableModels;
  const selectableMatch =
    slot !== null ? findComputeModeModelOption(selectableModels, slot) : undefined;
  const matchedOption = slot !== null ? findComputeModeModelOption(modelChoices, slot) : undefined;
  const selectedModelValue =
    slot === null
      ? COMPUTE_MODE_FOLLOW_PRIMARY_VALUE
      : (matchedOption?.value ?? encodeComputeModeModelValue(slot));
  const effortChoices = slot !== null ? ensureEffortChoicesForSlot(matchedOption, slot.effort) : [];
  const defaultOptionLabel = m(DEFAULT_EFFORT_LABEL);
  const selectedEffortValue = slot?.effort ?? COMPUTE_MODE_DEFAULT_EFFORT_VALUE;
  const selectedEffortChoice =
    selectedEffortValue === COMPUTE_MODE_DEFAULT_EFFORT_VALUE
      ? undefined
      : effortChoices.find((choice) => choice.id === selectedEffortValue);
  const effortDisabled =
    disabled ||
    effortChoices.length === 0 ||
    (restrictToSelectable && slot !== null && selectableMatch === undefined);

  return (
    <div className="flex flex-col gap-1">
      <span className="text-3xs font-medium text-muted-foreground">{label}</span>
      <div className="flex items-center gap-1.5">
        <Select
          value={selectedModelValue}
          disabled={disabled}
          onValueChange={(nextValue) => {
            if (typeof nextValue !== "string" || nextValue === selectedModelValue) return;
            if (nextValue === COMPUTE_MODE_FOLLOW_PRIMARY_VALUE) {
              onChangeSlot(null);
              return;
            }
            const decoded = decodeComputeModeModelValue(nextValue);
            if (!decoded) return;
            const targetOption = modelChoices.find((option) => option.value === nextValue);
            const nextEffort = resolveEffortForModelChange(targetOption, slot?.effort);
            onChangeSlot({
              ...(decoded.providerInstanceId
                ? { providerInstanceId: decoded.providerInstanceId }
                : {}),
              model: decoded.model,
              ...(nextEffort ? { effort: nextEffort } : {}),
            });
          }}
        >
          <SelectTrigger
            size="xs"
            className="min-w-0 flex-1"
            data-testid={`${testIdPrefix}-model`}
            aria-label={gt("{role} model", { role: label })}
          >
            <SelectValue>
              {slot === null
                ? gt("Follow primary")
                : matchedOption
                  ? matchedOption.providerLabel
                    ? `${matchedOption.modelLabel} (${matchedOption.providerLabel})`
                    : matchedOption.modelLabel
                  : slot.model}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {allowFollowPrimary ? (
              <SelectItem value={COMPUTE_MODE_FOLLOW_PRIMARY_VALUE}>
                {gt("Follow primary")}
              </SelectItem>
            ) : null}
            {modelChoices.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.providerLabel
                  ? `${option.modelLabel} (${option.providerLabel})`
                  : option.modelLabel}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>

        {slot !== null ? (
          <Select
            value={selectedEffortValue}
            disabled={effortDisabled}
            onValueChange={(nextEffort) => {
              if (
                typeof nextEffort !== "string" ||
                nextEffort.trim().length === 0 ||
                nextEffort === selectedEffortValue
              ) {
                return;
              }
              if (nextEffort === COMPUTE_MODE_DEFAULT_EFFORT_VALUE) {
                onChangeSlot({
                  ...(slot.providerInstanceId
                    ? { providerInstanceId: slot.providerInstanceId }
                    : {}),
                  model: slot.model,
                });
                return;
              }
              onChangeSlot({
                ...(slot.providerInstanceId ? { providerInstanceId: slot.providerInstanceId } : {}),
                model: slot.model,
                effort: nextEffort,
              });
            }}
          >
            <SelectTrigger
              size="xs"
              className="w-24 min-w-0 shrink-0"
              data-testid={`${testIdPrefix}-effort`}
              aria-label={gt("{role} intelligence level", { role: label })}
            >
              <SelectValue>
                {selectedEffortValue === COMPUTE_MODE_DEFAULT_EFFORT_VALUE
                  ? defaultOptionLabel
                  : formatExplicitEffortLabel(
                      selectedEffortValue,
                      selectedEffortChoice?.label,
                      defaultOptionLabel,
                      m,
                    )}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={COMPUTE_MODE_DEFAULT_EFFORT_VALUE}>
                {defaultOptionLabel}
              </SelectItem>
              {effortChoices.map((choice) => (
                <SelectItem key={choice.id} value={choice.id}>
                  {formatExplicitEffortLabel(choice.id, choice.label, defaultOptionLabel, m)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
      </div>
    </div>
  );
}

function toComputeModeProfilesPatch(
  mode: ComputeMode,
  profile: ComputeModeProfile | null,
): NonNullable<ServerSettingsPatch["computeModeProfiles"]> {
  if (profile === null) {
    return { [mode]: null };
  }
  if (mode === "mixed") {
    return { mixed: profile };
  }
  const { engineering: _ignored, ...singleVendorProfile } = profile;
  return { [mode]: singleVendorProfile };
}

export function ComputeModeProfileEditor({
  mode,
  profiles,
  selectableModels,
  restrictToSelectable = false,
  disabled,
  hideReset,
  overlayResetKey = 0,
  testIdPrefix,
  onChangeProfile,
  onResetMode,
}: {
  readonly mode: ComputeMode;
  readonly profiles: ComputeModeProfiles | null | undefined;
  readonly selectableModels: readonly SelectableComputeModeModel[];
  readonly restrictToSelectable?: boolean | undefined;
  readonly disabled: boolean;
  readonly hideReset?: boolean | undefined;
  readonly overlayResetKey?: number | undefined;
  readonly testIdPrefix: string;
  readonly onChangeProfile: (mode: ComputeMode, nextProfile: ComputeModeProfile) => void;
  readonly onResetMode: (mode: ComputeMode) => void;
}) {
  const gt = useGT();
  const [pendingOverlay, setPendingOverlay] = useState<{
    readonly mode: ComputeMode;
    readonly baseProfiles: ComputeModeProfiles | null | undefined;
    readonly resetKey: number;
    readonly baseCleared: boolean;
    readonly patch: ComputeModeProfile | null;
  } | null>(null);
  const activeOverlay =
    pendingOverlay !== null &&
    pendingOverlay.mode === mode &&
    pendingOverlay.baseProfiles === profiles &&
    pendingOverlay.resetKey === overlayResetKey
      ? pendingOverlay
      : null;
  const normalizedProfiles = profiles ?? undefined;
  const effectiveProfiles =
    activeOverlay === null
      ? normalizedProfiles
      : activeOverlay.patch === null
        ? mergePendingComputeModeProfile(normalizedProfiles, { mode, profile: null })
        : activeOverlay.baseCleared
          ? mergePendingComputeModeProfile(
              mergePendingComputeModeProfile(normalizedProfiles, { mode, profile: null }),
              { mode, profile: activeOverlay.patch },
            )
          : mergePendingComputeModeProfile(normalizedProfiles, {
              mode,
              profile: activeOverlay.patch,
            });
  const resolved = resolveComputeModeProfile(mode, effectiveProfiles);
  const customized = isCustomComputeModeProfile(mode, effectiveProfiles);
  const sameReviewTarget = areSameComputeModeTarget(resolved.primary, resolved.review);

  const commitSlot = (
    slotKey: "primary" | "engineering" | "review",
    nextValue: ComputeModeModelSlot | null,
  ) => {
    // Send only the edited slot so concurrent edits to other slots on another client merge cleanly.
    const slotPatch: ComputeModeProfile =
      slotKey === "engineering"
        ? { engineering: nextValue }
        : slotKey === "primary"
          ? nextValue !== null
            ? { primary: nextValue }
            : {}
          : nextValue !== null
            ? { review: nextValue }
            : {};
    if (Object.keys(slotPatch).length === 0) return;
    const nextOverlayPatch: ComputeModeProfile =
      activeOverlay !== null && activeOverlay.patch !== null
        ? { ...activeOverlay.patch, ...slotPatch }
        : slotPatch;
    setPendingOverlay({
      mode,
      baseProfiles: profiles,
      resetKey: overlayResetKey,
      baseCleared: activeOverlay?.baseCleared ?? false,
      patch: nextOverlayPatch,
    });
    onChangeProfile(mode, slotPatch);
  };

  return (
    <div
      data-testid={`${testIdPrefix}-editor`}
      className="flex flex-col gap-2 rounded-lg border border-border/60 bg-background/60 p-2.5 text-2xs"
    >
      <ComputeModeSlotRow
        label={mode === "mixed" ? gt("Primary / UI & orchestration") : gt("Primary / Development")}
        slot={resolved.primary}
        selectableModels={selectableModels}
        restrictToSelectable={restrictToSelectable}
        disabled={disabled}
        testIdPrefix={`${testIdPrefix}-primary`}
        onChangeSlot={(next) => {
          if (next !== null) commitSlot("primary", next);
        }}
      />

      {mode === "mixed" ? (
        <ComputeModeSlotRow
          label={gt("Heavy engineering (optional)")}
          slot={resolved.engineering}
          allowFollowPrimary
          selectableModels={selectableModels}
          restrictToSelectable={restrictToSelectable}
          disabled={disabled}
          testIdPrefix={`${testIdPrefix}-engineering`}
          onChangeSlot={(next) => commitSlot("engineering", next)}
        />
      ) : null}

      <ComputeModeSlotRow
        label={gt("Independent adversarial review")}
        slot={resolved.review}
        selectableModels={selectableModels}
        restrictToSelectable={restrictToSelectable}
        disabled={disabled}
        testIdPrefix={`${testIdPrefix}-review`}
        onChangeSlot={(next) => {
          if (next !== null) commitSlot("review", next);
        }}
      />

      {sameReviewTarget ? (
        <p className="text-3xs leading-snug text-muted-foreground">
          <T>
            Tip: Review uses the same model as Primary; it will still run in a fresh independent
            context.
          </T>
        </p>
      ) : null}

      {customized && !hideReset ? (
        <div className="flex justify-end pt-0.5">
          <Button
            size="xs"
            variant="ghost"
            disabled={disabled}
            data-testid={`${testIdPrefix}-reset`}
            onClick={() => {
              setPendingOverlay({
                mode,
                baseProfiles: profiles,
                resetKey: overlayResetKey,
                baseCleared: true,
                patch: null,
              });
              onResetMode(mode);
            }}
          >
            <RotateCcwIcon aria-hidden className="size-3" />
            <span>
              <T>Reset to default</T>
            </span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

interface PendingComputeModeWrite {
  readonly mode?: ComputeMode | undefined;
  readonly profileUpdate?:
    | {
        readonly mode: ComputeMode;
        readonly profile: ComputeModeProfile | null;
      }
    | undefined;
  readonly seq: number;
}

interface SettledComputeModeSnapshot {
  readonly mode: ComputeMode;
  readonly profiles: ComputeModeProfiles;
  readonly settingsRevision?: number | undefined;
  readonly bootId?: string | undefined;
  readonly fromSavedRpc?: boolean | undefined;
}

interface SettledComputeModeState {
  readonly mode: ComputeMode;
  readonly profiles: ComputeModeProfiles;
  readonly settledOver: readonly SettledComputeModeSnapshot[];
  readonly baseBootId: string | undefined;
  readonly lastObservedRevision: number | undefined;
}

function sameComputeModeContent(
  left: SettledComputeModeSnapshot,
  right: SettledComputeModeSnapshot,
): boolean {
  if (left.mode !== right.mode) return false;
  return COMPUTE_MODE_ORDER.every((mode) =>
    areResolvedComputeModeProfilesEqual(
      resolveComputeModeProfile(mode, left.profiles),
      resolveComputeModeProfile(mode, right.profiles),
    ),
  );
}

function sameLiveSnapshot(
  left: SettledComputeModeSnapshot,
  right: SettledComputeModeSnapshot,
): boolean {
  return (
    left.settingsRevision === right.settingsRevision &&
    left.bootId === right.bootId &&
    sameComputeModeContent(left, right)
  );
}

function matchesExpectedLiveSnapshot(
  expected: SettledComputeModeSnapshot,
  live: SettledComputeModeSnapshot,
  baseBootId: string | undefined,
  baseRevision?: number | undefined,
  revisionOffset?: number | undefined,
): boolean {
  if (!sameComputeModeContent(expected, live)) return false;
  if (!expected.fromSavedRpc) {
    return expected.bootId === live.bootId && expected.settingsRevision === live.settingsRevision;
  }
  if (baseBootId !== undefined && live.bootId !== undefined && baseBootId !== live.bootId) {
    return false;
  }
  if (
    baseRevision !== undefined &&
    revisionOffset !== undefined &&
    live.settingsRevision !== undefined
  ) {
    return live.settingsRevision === baseRevision + revisionOffset;
  }
  return true;
}

interface InFlightComputeModeTracker {
  readonly seq: number;
  readonly expectedLagQueue: SettledComputeModeSnapshot[];
  cursor: number;
  lastSeen: SettledComputeModeSnapshot;
  baseBootId: string | undefined;
  sawLiveAdvance: boolean;
}

function createSettledComputeModeStore() {
  let state: Readonly<Record<string, SettledComputeModeState>> = {};
  let active = true;
  const inFlight = new Map<string, InFlightComputeModeTracker>();
  const atomSubscriptions = new Map<string, () => void>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const cleanupSubscriptionIfIdle = (envId: string) => {
    if (envId in state || inFlight.has(envId)) return;
    const unsub = atomSubscriptions.get(envId);
    if (unsub) {
      atomSubscriptions.delete(envId);
      unsub();
    }
  };

  const observeLiveSnapshot = (envId: string, liveSnapshot: SettledComputeModeSnapshot) => {
    if (!active) return;
    const activeInFlight = inFlight.get(envId);
    if (
      activeInFlight &&
      !activeInFlight.sawLiveAdvance &&
      !sameLiveSnapshot(activeInFlight.lastSeen, liveSnapshot)
    ) {
      let nextCursor = -1;
      for (let i = activeInFlight.cursor + 1; i < activeInFlight.expectedLagQueue.length; i += 1) {
        if (
          matchesExpectedLiveSnapshot(
            activeInFlight.expectedLagQueue[i]!,
            liveSnapshot,
            activeInFlight.baseBootId,
            activeInFlight.lastSeen.settingsRevision,
            i - activeInFlight.cursor,
          )
        ) {
          nextCursor = i;
          break;
        }
      }
      activeInFlight.lastSeen = liveSnapshot;
      if (nextCursor !== -1) {
        activeInFlight.cursor = nextCursor;
        activeInFlight.expectedLagQueue[nextCursor] = liveSnapshot;
        activeInFlight.baseBootId = liveSnapshot.bootId ?? activeInFlight.baseBootId;
      } else {
        activeInFlight.sawLiveAdvance = true;
      }
    }
    const entry = state[envId];
    if (entry) {
      let matchIndex = -1;
      for (let i = 0; i < entry.settledOver.length; i += 1) {
        if (
          matchesExpectedLiveSnapshot(
            entry.settledOver[i]!,
            liveSnapshot,
            entry.baseBootId,
            i === 0 ? undefined : entry.lastObservedRevision,
            i === 0 ? undefined : i,
          )
        ) {
          matchIndex = i;
          break;
        }
      }
      if (matchIndex === -1) {
        const next: Record<string, SettledComputeModeState> = {};
        for (const [key, value] of Object.entries(state)) {
          if (key !== envId) next[key] = value;
        }
        state = next;
        emit();
        cleanupSubscriptionIfIdle(envId);
      } else if (matchIndex > 0) {
        state = {
          ...state,
          [envId]: {
            ...entry,
            settledOver: [liveSnapshot, ...entry.settledOver.slice(matchIndex + 1)],
            baseBootId: liveSnapshot.bootId ?? entry.baseBootId,
            lastObservedRevision: liveSnapshot.settingsRevision ?? entry.lastObservedRevision,
          },
        };
        emit();
      }
    }
  };

  const ensureAtomSubscription = (
    envId: EnvironmentId,
    registry: React.ContextType<typeof RegistryContext>,
  ) => {
    if (!active || atomSubscriptions.has(envId)) return;
    const atom = serverEnvironment.configValueAtom(envId);
    if (!Atom.isAtom(atom)) return;
    const unsub = registry.subscribe(
      atom,
      (config) => {
        if (config === null) return;
        observeLiveSnapshot(envId, {
          mode: config.settings.computeMode,
          profiles: config.settings.computeModeProfiles,
          settingsRevision: config.settingsRevision,
          bootId: config.usageAccessRevocationBootId,
        });
      },
      { immediate: true },
    );
    if (active && (envId in state || inFlight.has(envId))) {
      atomSubscriptions.set(envId, unsub);
    } else {
      unsub();
    }
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    activate: (registry: React.ContextType<typeof RegistryContext>) => {
      active = true;
      for (const envId of new Set<string>([...Object.keys(state), ...inFlight.keys()])) {
        ensureAtomSubscription(envId as EnvironmentId, registry);
      }
    },
    startInFlight: (
      envId: EnvironmentId,
      seq: number,
      baseRaw: SettledComputeModeSnapshot,
      expectedLagQueue: readonly SettledComputeModeSnapshot[],
      registry: React.ContextType<typeof RegistryContext>,
    ) => {
      if (!active) return;
      const baseBootId = baseRaw.bootId;
      const matchIndex = expectedLagQueue.findIndex((snapshot, index) =>
        matchesExpectedLiveSnapshot(
          snapshot,
          baseRaw,
          baseBootId,
          index === 0 ? undefined : expectedLagQueue[0]?.settingsRevision,
          index === 0 ? undefined : index,
        ),
      );
      const normalizedQueue =
        matchIndex === -1 ? [baseRaw, ...expectedLagQueue] : [...expectedLagQueue];
      const cursor = matchIndex === -1 ? 0 : matchIndex;
      normalizedQueue[cursor] = baseRaw;
      inFlight.set(envId, {
        seq,
        expectedLagQueue: normalizedQueue,
        cursor,
        lastSeen: baseRaw,
        baseBootId,
        sawLiveAdvance: false,
      });
      ensureAtomSubscription(envId, registry);
    },
    consumeInFlight: (
      envId: string,
      seq: number,
    ): {
      readonly sawLiveAdvance: boolean;
      readonly remainingLagSnapshots: readonly SettledComputeModeSnapshot[] | null;
      readonly lastSeen: SettledComputeModeSnapshot | null;
    } => {
      const tracker = inFlight.get(envId);
      const result =
        tracker?.seq === seq
          ? {
              sawLiveAdvance: tracker.sawLiveAdvance,
              remainingLagSnapshots: tracker.expectedLagQueue.slice(tracker.cursor),
              lastSeen: tracker.lastSeen,
            }
          : { sawLiveAdvance: false, remainingLagSnapshots: null, lastSeen: null };
      if (tracker?.seq === seq) {
        inFlight.delete(envId);
      }
      cleanupSubscriptionIfIdle(envId);
      return result;
    },
    observeLiveSnapshot,
    setSettled: (
      envId: EnvironmentId,
      nextEntry: SettledComputeModeState | null,
      registry: React.ContextType<typeof RegistryContext>,
    ) => {
      if (!active) return;
      if (nextEntry === null) {
        if (envId in state) {
          const next: Record<string, SettledComputeModeState> = {};
          for (const [key, value] of Object.entries(state)) {
            if (key !== envId) next[key] = value;
          }
          state = next;
          emit();
        }
        cleanupSubscriptionIfIdle(envId);
        return;
      }
      state = { ...state, [envId]: nextEntry };
      emit();
      ensureAtomSubscription(envId, registry);
    },
    trackedEnvIds: (): readonly string[] => [
      ...new Set<string>([...Object.keys(state), ...inFlight.keys()]),
    ],
    dispose: () => {
      active = false;
      for (const unsub of atomSubscriptions.values()) unsub();
      atomSubscriptions.clear();
    },
  };
}

export function useEnvironmentComputeMode(
  environmentId: EnvironmentId | null,
  options?: {
    readonly computeModeOverride?: ComputeMode | undefined;
    readonly computeModeProfilesOverride?: ComputeModeProfiles | undefined;
    readonly settingsRevisionOverride?: number | undefined;
    readonly bootIdOverride?: string | undefined;
    readonly allEnvironmentSnapshotsOverride?:
      | ReadonlyMap<EnvironmentId, SettledComputeModeSnapshot>
      | undefined;
    readonly managedPolicyOverride?: ManagedPolicySummary | undefined;
    readonly providersOverride?: ReadonlyArray<ServerProvider> | undefined;
    readonly notifyOnSave?: boolean | undefined;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const serverConfig = useAtomValue(
    environmentId !== null
      ? serverEnvironment.configValueAtom(environmentId)
      : NULL_SERVER_CONFIG_ATOM,
  );
  const atomProviders = useAtomValue(
    environmentId !== null ? providersIgnoringCheckedAtAtom(environmentId) : EMPTY_PROVIDERS_ATOM,
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [pendingWritesByEnv, setPendingWritesByEnv] = useState<
    Readonly<Record<string, PendingComputeModeWrite>>
  >({});
  // Keeps RPC-confirmed compute mode settings as the baseline while the WebSocket config push lags.
  const [settledStore] = useState(createSettledComputeModeStore);
  const settledByEnv = useSyncExternalStore(
    settledStore.subscribe,
    settledStore.getSnapshot,
    settledStore.getSnapshot,
  );
  const [profileResetKey, setProfileResetKey] = useState(0);
  // Synchronous per-environment lock prevents back-to-back calls in one render from double-firing.
  const pendingWriteSeqByEnvRef = useRef(new Map<EnvironmentId, number>());
  const requestSeqRef = useRef(0);

  const rawPersistedMode =
    serverConfig?.settings?.computeMode ??
    options?.computeModeOverride ??
    DEFAULT_SERVER_SETTINGS.computeMode;
  const rawPersistedProfiles =
    serverConfig?.settings?.computeModeProfiles ??
    options?.computeModeProfilesOverride ??
    DEFAULT_SERVER_SETTINGS.computeModeProfiles;
  const rawSettingsRevision =
    serverConfig !== null ? serverConfig.settingsRevision : options?.settingsRevisionOverride;
  const rawBootId =
    serverConfig !== null ? serverConfig.usageAccessRevocationBootId : options?.bootIdOverride;
  const rawSnapshot: SettledComputeModeSnapshot = {
    mode: rawPersistedMode,
    profiles: rawPersistedProfiles,
    settingsRevision: rawSettingsRevision,
    bootId: rawBootId,
  };
  const settledForCurrentEnv =
    environmentId !== null ? (settledByEnv[environmentId] ?? null) : null;
  const activeSettled =
    settledForCurrentEnv !== null &&
    settledForCurrentEnv.settledOver.some((snapshot, index) =>
      matchesExpectedLiveSnapshot(
        snapshot,
        rawSnapshot,
        settledForCurrentEnv.baseBootId,
        index === 0 ? undefined : settledForCurrentEnv.lastObservedRevision,
        index === 0 ? undefined : index,
      ),
    )
      ? settledForCurrentEnv
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- activates and cleans up background environment subscriptions across mount/unmount
  useEffect(() => {
    settledStore.activate(registry);
    return () => settledStore.dispose();
  }, [settledStore, registry]);

  const allEnvironmentSnapshotsOverride = options?.allEnvironmentSnapshotsOverride;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles in-flight and settled baselines against caller-supplied multi-environment snapshots and current-env fallback
  useEffect(() => {
    const trackedIds = [
      ...new Set<string>([
        ...Object.keys(settledByEnv),
        ...Object.keys(pendingWritesByEnv),
        ...settledStore.trackedEnvIds(),
      ]),
    ];
    if (trackedIds.length === 0) return;
    if (allEnvironmentSnapshotsOverride !== undefined) {
      for (const envId of trackedIds) {
        const snapshot = allEnvironmentSnapshotsOverride.get(envId as EnvironmentId);
        if (snapshot !== undefined) {
          settledStore.observeLiveSnapshot(envId, snapshot);
        }
      }
    }
    if (environmentId !== null && trackedIds.includes(environmentId)) {
      settledStore.observeLiveSnapshot(environmentId, rawSnapshot);
    }
  }, [
    allEnvironmentSnapshotsOverride,
    settledByEnv,
    pendingWritesByEnv,
    environmentId,
    rawSnapshot,
    settledStore,
  ]);
  const persistedMode = activeSettled?.mode ?? rawPersistedMode;
  const persistedProfiles = activeSettled?.profiles ?? rawPersistedProfiles;
  const managedPolicy = serverConfig?.managedPolicy ?? options?.managedPolicyOverride;
  const pendingForCurrentEnv =
    environmentId !== null ? (pendingWritesByEnv[environmentId] ?? null) : null;
  const effectiveMode = pendingForCurrentEnv?.mode ?? persistedMode;
  const effectiveProfiles = mergePendingComputeModeProfile(
    persistedProfiles,
    pendingForCurrentEnv?.profileUpdate ?? null,
  );
  const modeLockedByManagedPolicy = isManagedSettingPath(managedPolicy, "computeMode");
  const isProfileLockedForMode = (mode: ComputeMode) =>
    isManagedSettingPath(managedPolicy, `computeModeProfiles.${mode}`);
  const profileLockedByManagedPolicy = isProfileLockedForMode(effectiveMode);
  const managedOrganization = managedPolicy?.organization ?? null;
  const effectiveProviders =
    options?.providersOverride !== undefined && options.providersOverride.length > 0
      ? options.providersOverride
      : atomProviders;
  const selectableModels = listSelectableComputeModeModels(effectiveProviders);

  const recordSettledSnapshot = (
    targetEnvId: EnvironmentId,
    saved: { readonly computeMode: ComputeMode; readonly computeModeProfiles: ComputeModeProfiles },
    baseRaw: SettledComputeModeSnapshot,
    priorSettled: SettledComputeModeState | null,
    inFlightResult: {
      readonly sawLiveAdvance: boolean;
      readonly remainingLagSnapshots: readonly SettledComputeModeSnapshot[] | null;
      readonly lastSeen: SettledComputeModeSnapshot | null;
    },
  ) => {
    if (inFlightResult.sawLiveAdvance) {
      settledStore.setSettled(targetEnvId, null, registry);
      return;
    }
    const savedSnapshot: SettledComputeModeSnapshot = {
      mode: saved.computeMode,
      profiles: saved.computeModeProfiles,
    };
    const candidates: readonly SettledComputeModeSnapshot[] =
      inFlightResult.remainingLagSnapshots ?? [
        ...(priorSettled?.settledOver ?? [baseRaw]),
        ...(priorSettled
          ? [{ mode: priorSettled.mode, profiles: priorSettled.profiles, fromSavedRpc: true }]
          : []),
      ];
    const nextSettledOver: SettledComputeModeSnapshot[] = [];
    for (const candidate of candidates) {
      const previous = nextSettledOver[nextSettledOver.length - 1];
      if (previous !== undefined && sameLiveSnapshot(previous, candidate)) {
        continue;
      }
      nextSettledOver.push(candidate);
    }
    while (
      nextSettledOver.length > 0 &&
      sameComputeModeContent(nextSettledOver[nextSettledOver.length - 1]!, savedSnapshot)
    ) {
      nextSettledOver.pop();
    }
    if (nextSettledOver.length === 0) {
      settledStore.setSettled(targetEnvId, null, registry);
      return;
    }
    const headLive = inFlightResult.lastSeen ?? baseRaw;
    settledStore.setSettled(
      targetEnvId,
      {
        mode: savedSnapshot.mode,
        profiles: savedSnapshot.profiles,
        settledOver: nextSettledOver,
        baseBootId: headLive.bootId ?? priorSettled?.baseBootId,
        lastObservedRevision: headLive.settingsRevision ?? priorSettled?.lastObservedRevision,
      },
      registry,
    );
  };

  const clearPendingWrite = (targetEnvId: EnvironmentId, seq: number, resetOverlay = false) => {
    if (pendingWriteSeqByEnvRef.current.get(targetEnvId) === seq) {
      pendingWriteSeqByEnvRef.current.delete(targetEnvId);
    }
    setPendingWritesByEnv((current) => {
      if (current[targetEnvId]?.seq !== seq) return current;
      const next: Record<string, PendingComputeModeWrite> = {};
      for (const [key, value] of Object.entries(current)) {
        if (key !== targetEnvId) next[key] = value;
      }
      return next;
    });
    if (resetOverlay) {
      setProfileResetKey((current) => current + 1);
    }
  };

  const setComputeMode = (next: ComputeMode): boolean => {
    if (
      environmentId === null ||
      modeLockedByManagedPolicy ||
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope)
    ) {
      return false;
    }
    if (
      pendingForCurrentEnv !== null ||
      pendingWriteSeqByEnvRef.current.has(environmentId) ||
      next === effectiveMode
    ) {
      return false;
    }
    const targetEnvId = environmentId;
    const baseRaw = rawSnapshot;
    const priorSettled = activeSettled;
    const expectedLagQueue: SettledComputeModeSnapshot[] = [
      ...(priorSettled?.settledOver ?? [baseRaw]),
      ...(priorSettled
        ? [{ mode: priorSettled.mode, profiles: priorSettled.profiles, fromSavedRpc: true }]
        : []),
    ];
    const seq = ++requestSeqRef.current;
    pendingWriteSeqByEnvRef.current.set(targetEnvId, seq);
    settledStore.startInFlight(targetEnvId, seq, baseRaw, expectedLagQueue, registry);
    setPendingWritesByEnv((current) => ({
      ...current,
      [targetEnvId]: { mode: next, seq },
    }));
    updateSettings(
      { computeMode: next },
      {
        onSaved: (saved) => {
          const inFlightResult = settledStore.consumeInFlight(targetEnvId, seq);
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
          if (saved !== undefined) {
            recordSettledSnapshot(targetEnvId, saved, baseRaw, priorSettled, inFlightResult);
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
          settledStore.consumeInFlight(targetEnvId, seq);
          clearPendingWrite(targetEnvId, seq);
        },
      },
    );
    return true;
  };

  const updateComputeModeProfile = (
    mode: ComputeMode,
    profile: ComputeModeProfile | null,
  ): boolean => {
    if (
      environmentId === null ||
      isProfileLockedForMode(mode) ||
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope)
    ) {
      return false;
    }
    if (pendingForCurrentEnv !== null || pendingWriteSeqByEnvRef.current.has(environmentId)) {
      return false;
    }
    const targetEnvId = environmentId;
    const baseRaw = rawSnapshot;
    const priorSettled = activeSettled;
    const expectedLagQueue: SettledComputeModeSnapshot[] = [
      ...(priorSettled?.settledOver ?? [baseRaw]),
      ...(priorSettled
        ? [{ mode: priorSettled.mode, profiles: priorSettled.profiles, fromSavedRpc: true }]
        : []),
    ];
    const seq = ++requestSeqRef.current;
    pendingWriteSeqByEnvRef.current.set(targetEnvId, seq);
    settledStore.startInFlight(targetEnvId, seq, baseRaw, expectedLagQueue, registry);
    setPendingWritesByEnv((current) => ({
      ...current,
      [targetEnvId]: { profileUpdate: { mode, profile }, seq },
    }));
    updateSettings(
      { computeModeProfiles: toComputeModeProfilesPatch(mode, profile) },
      {
        onSaved: (saved) => {
          const inFlightResult = settledStore.consumeInFlight(targetEnvId, seq);
          clearPendingWrite(targetEnvId, seq, true);
          if (saved !== undefined) {
            const savedResolved = resolveComputeModeProfile(mode, saved.computeModeProfiles);
            let dropped = false;
            if (profile === null) {
              dropped = !areResolvedComputeModeProfilesEqual(
                savedResolved,
                resolveComputeModeProfile(mode, {}),
              );
            } else {
              const expectedResolved = resolveComputeModeProfile(
                mode,
                mergePendingComputeModeProfile(undefined, { mode, profile }),
              );
              if (
                "primary" in profile &&
                !areComputeModeSlotsEqual(savedResolved.primary, expectedResolved.primary)
              ) {
                dropped = true;
              }
              if (
                mode === "mixed" &&
                "engineering" in profile &&
                !areComputeModeSlotsEqual(savedResolved.engineering, expectedResolved.engineering)
              ) {
                dropped = true;
              }
              if (
                "review" in profile &&
                !areComputeModeSlotsEqual(savedResolved.review, expectedResolved.review)
              ) {
                dropped = true;
              }
            }
            if (dropped) {
              toastManager.add({
                type: "warning",
                title: gt("Compute model pairing was not saved"),
                description: gt(
                  "This environment does not support custom compute mode profiles yet. Update the server.",
                ),
              });
              return;
            }
            recordSettledSnapshot(targetEnvId, saved, baseRaw, priorSettled, inFlightResult);
          }
          if (profile === null && options?.notifyOnSave !== false) {
            toastManager.add({
              type: "info",
              title: gt("Reset {mode} pairing to defaults", {
                mode: m(COMPUTE_MODE_SHORT_LABELS[mode]),
              }),
            });
          }
        },
        onFailed: () => {
          settledStore.consumeInFlight(targetEnvId, seq);
          clearPendingWrite(targetEnvId, seq, true);
        },
      },
    );
    return true;
  };

  return {
    computeMode: effectiveMode,
    computeModeProfiles: effectiveProfiles,
    selectableModels,
    canWriteSettings: environmentId !== null && canWriteSettings,
    canEditMode: environmentId !== null && canWriteSettings && !modeLockedByManagedPolicy,
    canEditProfile: environmentId !== null && canWriteSettings && !profileLockedByManagedPolicy,
    modeLockedByManagedPolicy,
    profileLockedByManagedPolicy,
    managedOrganization,
    pending: pendingForCurrentEnv !== null,
    profileResetKey,
    setComputeMode,
    updateComputeModeProfile,
  };
}

export function ComputeModeSettingsRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const modeMixed = useScopedSettingsMixed(["computeMode"]);
  const profilesMixed = useScopedSettingsMixed(["computeMode", "computeModeProfiles"]);
  const updateSettings = useUpdateScopedSettings();
  const writableIds = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  const canWriteSettings =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every((env) => writableIds.has(env.environmentId));
  const isModeLockedByManaged = connectedEnvironments.some((env) =>
    isManagedSettingPath(env.serverConfig?.managedPolicy, "computeMode"),
  );
  const isProfileLockedForMode = (mode: ComputeMode) =>
    connectedEnvironments.some((env) =>
      isManagedSettingPath(env.serverConfig?.managedPolicy, `computeModeProfiles.${mode}`),
    );
  const activeProfileLockedByManaged = isProfileLockedForMode(settings.computeMode);
  const activeProfileManagedBy = connectedEnvironments.find((env) =>
    isManagedSettingPath(
      env.serverConfig?.managedPolicy,
      `computeModeProfiles.${settings.computeMode}`,
    ),
  )?.serverConfig?.managedPolicy?.organization;
  const providersByEnv = useAtomValue(providersByEnvironmentIgnoringCheckedAtAtom);
  const isMultiEnvGlobalScope = scope.kind === "all" && connectedEnvironments.length > 1;
  const selectableModels = listSharedSelectableComputeModeModels(
    connectedEnvironments.map((env) => providersByEnv.get(env.environmentId) ?? []),
  );
  const activeMeta = useComputeModeMeta(
    settings.computeMode,
    settings.computeModeProfiles,
    selectableModels,
  );
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const canResetMode =
    !isModeLockedByManaged && settings.computeMode !== DEFAULT_SERVER_SETTINGS.computeMode;
  const resettableCustomModes = COMPUTE_MODE_ORDER.filter(
    (mode) =>
      isCustomComputeModeProfile(mode, settings.computeModeProfiles) &&
      !isProfileLockedForMode(mode),
  );
  const canReset = !profilesMixed && (canResetMode || resettableCustomModes.length > 0);
  const pendingWrites = useAtomValue(pendingScopedWritesAtom);
  const connectedEnvIds = new Set(connectedEnvironments.map((env) => env.environmentId));
  const hasPendingComputeModeWrite = pendingWrites.some(
    (write) =>
      write.settledOver === undefined &&
      connectedEnvIds.has(write.environmentId) &&
      (write.patch.computeMode !== undefined || write.patch.computeModeProfiles !== undefined),
  );
  const [overlayResetKey, setOverlayResetKey] = useState(0);
  const editorDisabled =
    isProjectScope ||
    profilesMixed ||
    activeProfileLockedByManaged ||
    !canWriteSettings ||
    connectedEnvironments.length === 0;

  return (
    <div className="flex flex-col gap-2.5">
      <SettingsRow
        serverScoped
        {...setting("compute-mode")}
        settingKeys={["computeMode"]}
        description={
          modeMixed ? (
            <T>Different environments currently use different compute modes.</T>
          ) : (
            <span className="flex flex-col gap-0.5">
              <span>{activeMeta.devSummary}</span>
              <span>{activeMeta.reviewSummary}</span>
              <span>
                <T>
                  Injected silently into server runtime instructions so user chat messages stay
                  clean on every client (including iOS).
                </T>
              </span>
            </span>
          )
        }
        resetAction={
          canReset ? (
            <SettingResetButton
              ariaLabel={gt("Reset compute mode to default")}
              disabled={hasPendingComputeModeWrite}
              onClick={() => {
                if (hasPendingComputeModeWrite) return;
                const profileResets: {
                  mixed?: null;
                  google_only?: null;
                  codex_only?: null;
                } = {};
                for (const mode of resettableCustomModes) {
                  profileResets[mode] = null;
                }
                const patch: ServerSettingsPatch = {
                  ...(canResetMode ? { computeMode: DEFAULT_SERVER_SETTINGS.computeMode } : {}),
                  ...(resettableCustomModes.length > 0
                    ? { computeModeProfiles: profileResets }
                    : {}),
                };
                setOverlayResetKey((current) => current + 1);
                updateSettings(patch);
              }}
            />
          ) : null
        }
        control={
          <ComputeModeSegmentedControl
            value={modeMixed ? null : settings.computeMode}
            disabled={hasPendingComputeModeWrite}
            testIdPrefix="settings-compute-mode"
            onSelect={(next) => {
              if (isModeLockedByManaged || hasPendingComputeModeWrite) return;
              updateSettings({ computeMode: next });
            }}
          />
        }
      />

      {!modeMixed ? (
        <div className="flex flex-col gap-1 ps-0 sm:ps-1">
          {!isProjectScope &&
          canWriteSettings &&
          activeProfileLockedByManaged &&
          activeProfileManagedBy ? (
            <p
              data-testid="settings-compute-mode-profile-managed-note"
              className="text-2xs text-muted-foreground"
            >
              {gt("Managed by {organization}.", { organization: activeProfileManagedBy })}
            </p>
          ) : null}
          <div className={cn(editorDisabled && "opacity-55")} inert={editorDisabled || undefined}>
            <ComputeModeProfileEditor
              mode={settings.computeMode}
              profiles={settings.computeModeProfiles}
              selectableModels={selectableModels}
              restrictToSelectable={isMultiEnvGlobalScope}
              disabled={editorDisabled || hasPendingComputeModeWrite}
              hideReset={editorDisabled}
              overlayResetKey={overlayResetKey}
              testIdPrefix="settings-compute-mode-profile"
              onChangeProfile={(mode, nextProfile) => {
                if (editorDisabled || hasPendingComputeModeWrite || isProfileLockedForMode(mode)) {
                  return;
                }
                updateSettings(
                  { computeModeProfiles: toComputeModeProfilesPatch(mode, nextProfile) },
                  { onFailed: () => setOverlayResetKey((current) => current + 1) },
                );
              }}
              onResetMode={(mode) => {
                if (editorDisabled || hasPendingComputeModeWrite || isProfileLockedForMode(mode)) {
                  return;
                }
                updateSettings(
                  { computeModeProfiles: { [mode]: null } },
                  { onFailed: () => setOverlayResetKey((current) => current + 1) },
                );
              }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

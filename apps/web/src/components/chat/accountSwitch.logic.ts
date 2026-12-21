import {
  DEFAULT_MODEL_BY_PROVIDER,
  isProviderAvailable,
  PROVIDER_DISPLAY_NAMES,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import {
  antigravityWindowLimitsModel,
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
  remainingPercent,
} from "@t3tools/shared/usageLimits";

import { getAppModelOptionsForInstance } from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  getDefaultProviderInstanceModel,
} from "../../providerInstances";
import { getProviderModelCapabilities } from "../../providerModels";
import type { AccountSwitchTarget } from "./ComposerUsageLimits";

export const ACCOUNT_SWITCH_LOW_QUOTA_THRESHOLD = 5;

export interface ProviderQuotaAssessment {
  readonly relevantRemainingPercent: number | null;
  readonly overallLowestRemainingPercent: number | null;
  readonly isExhausted: boolean;
  readonly resetsAt: string | null;
}

export interface BuiltAccountSwitchSelection {
  readonly selection: ModelSelection;
  readonly modelName: string;
  readonly preservedModel: boolean;
}

export interface AccountSwitchFailedError {
  readonly message?: string | null | undefined;
  readonly code?: string | null | undefined;
  readonly errorClass?: string | null | undefined;
  readonly resetAt?: string | null | undefined;
  readonly model?: string | null | undefined;
}

export interface AccountSwitchRecommendation {
  readonly currentAccountLabel: string;
  readonly currentInstanceId: ProviderInstanceId;
  readonly currentRemainingPercent: number | null;
  readonly isExhausted: boolean;
  readonly resetsAt: string | null;
  readonly dismissKey: string;
  readonly trigger: "exhausted" | "low" | "error";
  readonly target: AccountSwitchTarget;
  readonly targetSelection: ModelSelection;
  readonly preservedModel: boolean;
}

const CURSOR_AUTO_MODEL_PATTERN = /^(auto|default|grok|composer)/i;
const USAGE_LIMIT_ERROR_CODE_PATTERN =
  /rate[_-]?limit|usage[_-]?limit|quota|429|resource[_-]?exhausted|too[_-]?many[_-]?requests/i;
const USAGE_LIMIT_ERROR_MESSAGE_PATTERN =
  /\brate[\s_-]*limit(?:ed|s|ing)?\b|\busage[\s_-]*limit(?:ed|s|ing)?\b|\bquota(?:\s+(?:exceeded|exhausted|reached|limit|depleted))?\b|\bRESOURCE_EXHAUSTED\b|\bsubscription_sharing_(?:workplace_individual_)?usage_limit_exceeded\b|\b(?:http\s*)?429\b|\btoo\s+many\s+requests\b|\bout\s+of\s+(?:usage|quota|credits)\b|额度已用尽|额度不足|超出限额|达到上限|频率限制|请求过于频繁/i;

export function formatAccountSwitchLabel(
  provider: Pick<ServerProvider, "instanceId" | "driver" | "displayName">,
): string {
  const driverLabel = PROVIDER_DISPLAY_NAMES[provider.driver] ?? String(provider.driver);
  const custom = provider.displayName?.trim();
  if (custom && custom.toLowerCase() !== driverLabel.toLowerCase()) {
    return `${driverLabel} · ${custom}`;
  }
  const instanceId = String(provider.instanceId);
  if (instanceId !== String(provider.driver)) {
    return `${driverLabel} · ${instanceId}`;
  }
  return driverLabel;
}

export function isUsageLimitErrorMessage(
  message: string | null | undefined,
  code?: string | null | undefined,
  errorClass?: string | null | undefined,
): boolean {
  if (errorClass === "usage_limit") return true;
  if (code) {
    if (code === CHATGPT_USAGE_LIMIT_CODE || code === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE) {
      return true;
    }
    if (USAGE_LIMIT_ERROR_CODE_PATTERN.test(code)) return true;
  }
  return typeof message === "string" && USAGE_LIMIT_ERROR_MESSAGE_PATTERN.test(message);
}

function isWindowActive(window: ServerProviderUsageWindow, now: number): boolean {
  if (!window.resetsAt) return true;
  const parsed = Date.parse(window.resetsAt);
  return !Number.isFinite(parsed) || parsed > now;
}

function validFutureResetAt(window: ServerProviderUsageWindow, now: number): string | null {
  if (!window.resetsAt) return null;
  const parsed = Date.parse(window.resetsAt);
  return Number.isFinite(parsed) && parsed > now ? window.resetsAt : null;
}

function matchesAntigravityModelWindow(window: ServerProviderUsageWindow, model: string): boolean {
  const base = model.slice(model.lastIndexOf("/") + 1).toLowerCase();
  const family = base.match(/^(gemini|claude|gpt)(?:-|$)/)?.[1];
  const pool = window.id.toLowerCase().match(/^(gemini|claude|gpt|3p)(?:-|$)/)?.[1];
  if (pool === undefined || family === undefined) return true;
  if (family === "gemini") {
    return pool === "gemini" && antigravityWindowLimitsModel(window, model);
  }
  return pool === family || (pool === "3p" && (family === "claude" || family === "gpt"));
}

/**
 * Selects active usage windows that actually govern `model` on `provider`, following the same
 * per-driver quota rules as `packages/shared/src/usageLimits.ts`.
 */
function getRelevantUsageWindows(
  provider: ServerProvider,
  now: number,
  model?: string | null,
): readonly ServerProviderUsageWindow[] {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable !== undefined) return [];

  const allWindows = limits.windows;
  const normalizedModel = model?.trim() || undefined;
  const activeForModel = allWindows.filter(
    (window) =>
      isWindowActive(window, now) &&
      (normalizedModel === undefined ||
        window.modelIds === undefined ||
        window.modelIds.includes(normalizedModel)) &&
      (normalizedModel === undefined ||
        window.providerIds === undefined ||
        window.providerIds.includes(normalizedModel.split("/")[0] ?? "")),
  );

  switch (provider.driver) {
    case "codex": {
      const hasPlanWindows = allWindows.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return activeForModel.filter((window) => window.id !== "individual" || !hasPlanWindows);
    }
    case "antigravity": {
      if (normalizedModel === undefined) return activeForModel;
      return activeForModel.filter((window) =>
        matchesAntigravityModelWindow(window, normalizedModel),
      );
    }
    case "cursor": {
      if (normalizedModel === undefined) {
        const hasAuto = activeForModel.some((window) => window.id === "autoPercentUsed");
        const hasApi = activeForModel.some((window) => window.id === "apiPercentUsed");
        return hasAuto && hasApi
          ? activeForModel.filter((window) => window.id !== "totalPercentUsed")
          : activeForModel;
      }
      const api = activeForModel.find((window) => window.id === "apiPercentUsed");
      const auto = activeForModel.find((window) => window.id === "autoPercentUsed");
      if (CURSOR_AUTO_MODEL_PATTERN.test(normalizedModel)) {
        if (auto && api) return [auto, api];
        if (auto) return [auto];
        if (api) return [api];
        return activeForModel;
      }
      if (api) return [api];
      return activeForModel.filter((window) => window.id !== "autoPercentUsed");
    }
    case "opencode": {
      if (normalizedModel === undefined) return activeForModel;
      return activeForModel.filter(
        (window) => !window.id.startsWith("go_") || normalizedModel.startsWith("opencode-go/"),
      );
    }
    default:
      return activeForModel;
  }
}

export function assessProviderQuota(
  provider: ServerProvider,
  now = Date.now(),
  model?: string | null,
): ProviderQuotaAssessment {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable !== undefined) {
    return {
      relevantRemainingPercent: null,
      overallLowestRemainingPercent: null,
      isExhausted: false,
      resetsAt: null,
    };
  }

  const normalizedModel = model?.trim() || undefined;
  const relevantWindows = getRelevantUsageWindows(provider, now, normalizedModel);
  const overallWindows = getRelevantUsageWindows(provider, now, undefined);
  const overallLowestRemainingPercent =
    overallWindows.length > 0 ? Math.min(...overallWindows.map(remainingPercent)) : null;

  let relevantRemainingPercent: number | null = null;
  let exhausted: ServerProviderUsageWindow | undefined;
  if (relevantWindows.length > 0) {
    if (
      provider.driver === "cursor" &&
      normalizedModel !== undefined &&
      CURSOR_AUTO_MODEL_PATTERN.test(normalizedModel)
    ) {
      const auto = relevantWindows.find((window) => window.id === "autoPercentUsed");
      const api = relevantWindows.find((window) => window.id === "apiPercentUsed");
      if (auto && api) {
        relevantRemainingPercent = Math.max(remainingPercent(auto), remainingPercent(api));
        if ((auto.usedPercent ?? 0) >= 100 && (api.usedPercent ?? 0) >= 100) {
          const autoReset = validFutureResetAt(auto, now);
          const apiReset = validFutureResetAt(api, now);
          exhausted =
            autoReset && (!apiReset || Date.parse(autoReset) < Date.parse(apiReset)) ? auto : api;
        }
      } else if (auto || api) {
        // Cursor auto/default/grok/composer models can fall back across auto and api pools, so one
        // reported pool without the other cannot prove exhaustion or a combined remaining floor.
        relevantRemainingPercent = null;
        exhausted = undefined;
      } else {
        relevantRemainingPercent = Math.min(...relevantWindows.map(remainingPercent));
        exhausted = relevantWindows.find((window) => (window.usedPercent ?? 0) >= 100);
      }
    } else {
      relevantRemainingPercent = Math.min(...relevantWindows.map(remainingPercent));
      exhausted = relevantWindows.find((window) => (window.usedPercent ?? 0) >= 100);
    }
  }

  const isExhausted = exhausted !== undefined;

  let resetsAt: string | null = exhausted ? validFutureResetAt(exhausted, now) : null;
  if (resetsAt === null && relevantWindows.length > 0 && relevantRemainingPercent !== null) {
    const tightest = relevantWindows.filter(
      (window) => remainingPercent(window) === relevantRemainingPercent,
    );
    const futureResets = tightest
      .map((window) => validFutureResetAt(window, now))
      .filter((value): value is string => value !== null)
      .toSorted((left, right) => Date.parse(left) - Date.parse(right));
    resetsAt = futureResets[0] ?? null;
  }

  return {
    relevantRemainingPercent,
    overallLowestRemainingPercent,
    isExhausted,
    resetsAt,
  };
}

export function isAccountSwitchCandidateEligible(
  candidate: ServerProvider,
  options?: {
    readonly settings?: UnifiedSettings | undefined;
    readonly projectId?: ProjectId | null | undefined;
  },
): boolean {
  if (!candidate.enabled || !candidate.installed) return false;
  if (candidate.auth.status === "unauthenticated") return false;
  if (!isProviderAvailable(candidate)) return false;
  if (candidate.status === "error") return false;
  if (
    options?.settings &&
    !resolveProjectProviderInstanceEnabled(
      options.settings,
      options.projectId ?? null,
      candidate.instanceId,
    )
  ) {
    return false;
  }
  return true;
}

function sanitizeOptionsForTargetModel(input: {
  readonly targetProvider: ServerProvider;
  readonly targetModel: string;
  readonly currentDriver?: ProviderDriverKind | undefined;
  readonly currentOptions?: ReadonlyArray<ProviderOptionSelection> | undefined;
}): ReadonlyArray<ProviderOptionSelection> | undefined {
  const { targetProvider, targetModel, currentDriver, currentOptions } = input;
  if (!currentOptions || currentOptions.length === 0) return undefined;
  // Never carry options across different provider drivers; option semantics are driver-specific.
  if (currentDriver !== undefined && currentDriver !== targetProvider.driver) return undefined;

  const caps = getProviderModelCapabilities(
    targetProvider.models,
    targetModel,
    targetProvider.driver,
  );
  const descriptors = caps.optionDescriptors;
  if (!descriptors || descriptors.length === 0) return undefined;

  const cleaned: ProviderOptionSelection[] = [];
  for (const option of currentOptions) {
    const descriptor = descriptors.find((candidate) => candidate.id === option.id);
    if (!descriptor) continue;
    if (descriptor.type === "boolean") {
      if (typeof option.value === "boolean") {
        cleaned.push({ id: option.id, value: option.value });
      }
      continue;
    }
    if (
      typeof option.value === "string" &&
      (descriptor.options.length === 0 ||
        descriptor.options.some((choice) => choice.id === option.value))
    ) {
      cleaned.push({ id: option.id, value: option.value });
    }
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Safely constructs a target `ModelSelection` for `targetProvider`: preserves the current model
 * slug when supported (cleaning options incompatible with the target), otherwise selects the
 * target instance's default/first available model.
 */
export function buildAccountSwitchModelSelection(input: {
  readonly targetProvider: ServerProvider;
  readonly currentSelection: ModelSelection | null | undefined;
  readonly currentDriver?: ProviderDriverKind | undefined;
  readonly settings: UnifiedSettings;
  readonly providers: readonly ServerProvider[];
}): BuiltAccountSwitchSelection | null {
  const { targetProvider, currentSelection, currentDriver, settings, providers } = input;
  const entry = deriveProviderInstanceEntries([targetProvider])[0];
  const appOptions = entry
    ? getAppModelOptionsForInstance(settings, entry, null).filter((option) => !option.isUnavailable)
    : [];

  const currentModel = currentSelection?.model?.trim() || null;
  let resolvedModel: string | null = null;
  let preservedModel = false;

  if (currentModel) {
    const matched = resolveSelectableModel(targetProvider.driver, currentModel, appOptions);
    if (matched) {
      resolvedModel = matched;
      preservedModel = true;
    }
  }

  if (resolvedModel === null) {
    resolvedModel =
      appOptions.find((option) => option.isDefault)?.slug ??
      appOptions.find((option) => !option.isCustom)?.slug ??
      appOptions[0]?.slug ??
      getDefaultProviderInstanceModel(providers, targetProvider.instanceId) ??
      DEFAULT_MODEL_BY_PROVIDER[targetProvider.driver] ??
      null;
  }

  if (!resolvedModel) return null;

  const cleanedOptions = sanitizeOptionsForTargetModel({
    targetProvider,
    targetModel: resolvedModel,
    currentDriver,
    currentOptions: currentSelection?.options,
  });

  const selection: ModelSelection =
    cleanedOptions && cleanedOptions.length > 0
      ? {
          instanceId: targetProvider.instanceId,
          model: resolvedModel,
          options: [...cleanedOptions],
        }
      : { instanceId: targetProvider.instanceId, model: resolvedModel };

  const modelName =
    appOptions.find((option) => option.slug === resolvedModel)?.name ??
    targetProvider.models.find((model) => model.slug === resolvedModel)?.name ??
    formatModelSlugName(resolvedModel);

  return { selection, modelName, preservedModel };
}

function failedErrorAppliesToModel(
  provider: ServerProvider,
  failedModel: string | null | undefined,
  currentModel: string | null,
  now: number,
): boolean {
  const normalizedFailed = failedModel?.trim() || null;
  const normalizedCurrent = currentModel?.trim() || null;
  if (!normalizedFailed || !normalizedCurrent || normalizedFailed === normalizedCurrent) {
    return true;
  }

  switch (provider.driver) {
    case "antigravity": {
      const failedBase = normalizedFailed
        .slice(normalizedFailed.lastIndexOf("/") + 1)
        .toLowerCase();
      const currentBase = normalizedCurrent
        .slice(normalizedCurrent.lastIndexOf("/") + 1)
        .toLowerCase();
      if (
        /^(gemini|claude|gpt)(?:-|$)/.test(failedBase) &&
        /^(gemini|claude|gpt)(?:-|$)/.test(currentBase) &&
        !antigravityWindowLimitsModel({ id: failedBase }, currentBase)
      ) {
        return false;
      }
      break;
    }
    case "cursor": {
      if (
        !CURSOR_AUTO_MODEL_PATTERN.test(normalizedFailed) &&
        CURSOR_AUTO_MODEL_PATTERN.test(normalizedCurrent)
      ) {
        return false;
      }
      break;
    }
    case "opencode": {
      if (
        normalizedFailed.startsWith("opencode-go/") !== normalizedCurrent.startsWith("opencode-go/")
      ) {
        return false;
      }
      break;
    }
    default:
      break;
  }

  const failedWindows = getRelevantUsageWindows(provider, now, normalizedFailed);
  const currentWindows = getRelevantUsageWindows(provider, now, normalizedCurrent);
  if (failedWindows.length > 0 && currentWindows.length > 0) {
    const exhaustedFailedWindowIds = new Set(
      failedWindows.filter((window) => (window.usedPercent ?? 0) >= 100).map((window) => window.id),
    );
    if (exhaustedFailedWindowIds.size > 0) {
      if (!currentWindows.some((window) => exhaustedFailedWindowIds.has(window.id))) {
        return false;
      }
    } else {
      const failedWindowIds = new Set(failedWindows.map((window) => window.id));
      if (!currentWindows.some((window) => failedWindowIds.has(window.id))) {
        return false;
      }
    }
  }

  return true;
}

function isFailedUsageLimitErrorActive(
  failedError: AccountSwitchFailedError | null | undefined,
  now: number,
): boolean {
  if (!failedError) return false;
  if (!isUsageLimitErrorMessage(failedError.message, failedError.code, failedError.errorClass)) {
    return false;
  }
  if (failedError.resetAt) {
    const parsedResetAt = Date.parse(failedError.resetAt);
    if (Number.isFinite(parsedResetAt) && parsedResetAt <= now) {
      return false;
    }
  }
  return true;
}

export function resolveAccountSwitchRecommendation(input: {
  readonly currentProvider: ServerProvider | null | undefined;
  readonly currentSelection: ModelSelection | null | undefined;
  readonly providers: readonly ServerProvider[];
  readonly settings: UnifiedSettings;
  readonly projectId: ProjectId | null;
  readonly now: number;
  readonly failedError?: AccountSwitchFailedError | null | undefined;
  readonly canSwitchProviderInstance?: boolean | undefined;
  readonly lowQuotaThreshold?: number | undefined;
}): AccountSwitchRecommendation | null {
  const {
    currentProvider,
    currentSelection,
    providers,
    settings,
    projectId,
    now,
    failedError,
    canSwitchProviderInstance = true,
    lowQuotaThreshold = ACCOUNT_SWITCH_LOW_QUOTA_THRESHOLD,
  } = input;

  if (!currentProvider || !canSwitchProviderInstance) return null;

  const currentModel = currentSelection?.model?.trim() || null;
  const currentAssessment = assessProviderQuota(currentProvider, now, currentModel);
  const errorTriggered =
    isFailedUsageLimitErrorActive(failedError, now) &&
    failedErrorAppliesToModel(currentProvider, failedError?.model, currentModel, now);
  const isExhausted = currentAssessment.isExhausted || errorTriggered;
  const isLow =
    !isExhausted &&
    currentAssessment.relevantRemainingPercent !== null &&
    currentAssessment.relevantRemainingPercent <= lowQuotaThreshold;

  if (!isExhausted && !isLow) return null;

  interface RankedCandidate {
    readonly provider: ServerProvider;
    readonly sameDriver: boolean;
    readonly built: BuiltAccountSwitchSelection;
    readonly assessment: ProviderQuotaAssessment;
  }

  const ranked: RankedCandidate[] = [];
  for (const candidate of providers) {
    if (candidate.instanceId === currentProvider.instanceId) continue;
    if (!isAccountSwitchCandidateEligible(candidate, { settings, projectId })) continue;

    const built = buildAccountSwitchModelSelection({
      targetProvider: candidate,
      currentSelection,
      currentDriver: currentProvider.driver,
      settings,
      providers,
    });
    if (!built) continue;

    const assessment = assessProviderQuota(candidate, now, built.selection.model);
    if (assessment.isExhausted) continue;

    ranked.push({
      provider: candidate,
      sameDriver: candidate.driver === currentProvider.driver,
      built,
      assessment,
    });
  }

  if (ranked.length === 0) return null;

  ranked.sort((left, right) => {
    const sameDriverOrder = Number(right.sameDriver) - Number(left.sameDriver);
    if (sameDriverOrder !== 0) return sameDriverOrder;

    const leftRelevant = left.assessment.relevantRemainingPercent ?? -1;
    const rightRelevant = right.assessment.relevantRemainingPercent ?? -1;
    if (rightRelevant !== leftRelevant) return rightRelevant - leftRelevant;

    const leftOverall = left.assessment.overallLowestRemainingPercent ?? -1;
    const rightOverall = right.assessment.overallLowestRemainingPercent ?? -1;
    if (rightOverall !== leftOverall) return rightOverall - leftOverall;

    return String(left.provider.instanceId).localeCompare(String(right.provider.instanceId));
  });

  const best = ranked[0]!;
  const currentAccountLabel = formatAccountSwitchLabel(currentProvider);
  const targetAccountLabel = formatAccountSwitchLabel(best.provider);
  const failedResetAt =
    errorTriggered &&
    failedError?.resetAt &&
    Number.isFinite(Date.parse(failedError.resetAt)) &&
    Date.parse(failedError.resetAt) > now
      ? failedError.resetAt
      : null;
  const resetsAt = currentAssessment.resetsAt ?? failedResetAt;
  const dismissKey = `${currentProvider.instanceId}:${resetsAt ?? ""}:${isExhausted ? "exhausted" : "low"}`;

  return {
    currentAccountLabel,
    currentInstanceId: currentProvider.instanceId,
    currentRemainingPercent: currentAssessment.relevantRemainingPercent,
    isExhausted,
    resetsAt,
    dismissKey,
    trigger: currentAssessment.isExhausted ? "exhausted" : errorTriggered ? "error" : "low",
    target: {
      instanceId: best.provider.instanceId,
      driver: best.provider.driver,
      accountLabel: targetAccountLabel,
      accentColor: best.provider.accentColor,
      remainingPercent: best.assessment.relevantRemainingPercent,
      modelName: best.built.modelName,
      sameDriver: best.sameDriver,
    },
    targetSelection: best.built.selection,
    preservedModel: best.built.preservedModel,
  };
}

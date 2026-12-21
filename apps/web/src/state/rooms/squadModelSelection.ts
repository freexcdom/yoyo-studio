import {
  ProviderInstanceId,
  type ModelSelection,
  type ProjectId,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@t3tools/contracts";

import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "~/providerInstances";
import {
  normalizeSquadEffort,
  resolveRoleModelAvailability,
  type AvailableProviderModelEntry,
  type SquadModelSpec,
} from "./squadBlueprints";

/**
 * Projects live environment providers into the lightweight catalog consumed by
 * `DepartmentSquadWizardDialog` and `resolveRoleModelAvailability`.
 */
export function toAvailableProviderModelEntries(
  providers: readonly ServerProvider[],
  settings?: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> | null,
  projectId: ProjectId | null = null,
): readonly AvailableProviderModelEntry[] {
  const entries = settings
    ? providerInstanceEntriesFor(providers, settings, projectId)
    : providers.map((snapshot) => ({
        instanceId: snapshot.instanceId,
        driverKind: snapshot.driver,
        enabled: snapshot.enabled,
        installed: snapshot.installed,
        status: snapshot.status,
        isDefault: false,
        isAvailable: snapshot.availability !== "unavailable",
        displayName: snapshot.displayName ?? snapshot.driver,
        snapshot,
        models: snapshot.models,
      }));

  return entries
    .filter(
      (entry) => entry.enabled && (entry.models.length > 0 || isProviderInstancePickerReady(entry)),
    )
    .map((entry) => ({
      providerInstanceId: entry.instanceId,
      driverKind: entry.driverKind,
      enabled: entry.enabled && entry.isAvailable,
      models: entry.models.map((model) => ({
        id: model.slug,
        label: model.name || model.slug,
      })),
    }));
}

const REASONING_OPTION_IDS = new Set([
  "reasoningEffort",
  "effort",
  "thought_level",
  "thinking_level",
]);

const HIGH_OR_ABOVE_EFFORTS = new Set(["high", "xhigh", "max", "ultra", "ultrathink"]);

function findServerModel(
  serverProvider: ServerProvider | undefined,
  modelId: string,
): ServerProviderModel | undefined {
  if (!serverProvider) return undefined;
  return (
    serverProvider.models.find((model) => model.slug === modelId) ??
    serverProvider.models.find((model) => model.aliases?.includes(modelId))
  );
}

function findReasoningDescriptor(serverModel?: ServerProviderModel) {
  const descriptors = serverModel?.capabilities?.optionDescriptors;
  if (!descriptors || descriptors.length === 0) return undefined;
  const descriptor = descriptors.find(
    (entry) =>
      entry.type === "select" && (entry.role === "reasoning" || REASONING_OPTION_IDS.has(entry.id)),
  );
  return descriptor?.type === "select" ? descriptor : undefined;
}

function supportsHighFloor(serverModel?: ServerProviderModel): boolean {
  const reasoningDescriptor = findReasoningDescriptor(serverModel);
  if (!reasoningDescriptor) return true;
  return reasoningDescriptor.options.some((option) => HIGH_OR_ABOVE_EFFORTS.has(option.id));
}

function highFloorEffortLadder(effort: string | undefined): readonly string[] {
  if (effort === "max") return ["max", "xhigh", "high"];
  if (effort === "xhigh") return ["xhigh", "high"];
  return ["high", "xhigh", "max"];
}

type EffortResolution =
  | { readonly kind: "option"; readonly option: ProviderOptionSelection }
  | { readonly kind: "none" }
  | { readonly kind: "unsupported" };

function resolveEffortOption(
  driverKind: string,
  effort: string | undefined,
  serverModel: ServerProviderModel | undefined,
  requireRequestedEffort: boolean,
): EffortResolution {
  const descriptors = serverModel?.capabilities?.optionDescriptors;
  if (requireRequestedEffort) {
    if (!effort) return { kind: "none" };
    // Fail closed without live descriptors so Tier-1 never guesses unsupported effort values.
    if (descriptors === undefined) return { kind: "unsupported" };
    const reasoningDescriptor = findReasoningDescriptor(serverModel);
    if (!reasoningDescriptor) return { kind: "unsupported" };
    const exact = reasoningDescriptor.options.find((option) => option.id === effort);
    return exact
      ? { kind: "option", option: { id: reasoningDescriptor.id, value: exact.id } }
      : { kind: "unsupported" };
  }

  if (descriptors !== undefined) {
    const reasoningDescriptor = findReasoningDescriptor(serverModel);
    if (!reasoningDescriptor) return { kind: "none" };
    for (const candidate of highFloorEffortLadder(effort)) {
      const matched = reasoningDescriptor.options.find((option) => option.id === candidate);
      if (matched) {
        return { kind: "option", option: { id: reasoningDescriptor.id, value: matched.id } };
      }
    }
    return { kind: "unsupported" };
  }

  if (!effort) return { kind: "none" };
  const squadDriverKind: SquadModelSpec["driverKind"] =
    driverKind === "codex" || driverKind === "antigravity" || driverKind === "claudeAgent"
      ? driverKind
      : "codex";
  const normalizedEffort = normalizeSquadEffort(squadDriverKind, effort);
  const fallbackId =
    driverKind === "claudeAgent"
      ? "effort"
      : driverKind === "antigravity"
        ? "thought_level"
        : "reasoningEffort";
  return { kind: "option", option: { id: fallbackId, value: normalizedEffort } };
}

function buildServiceTierOption(
  driverKind: string,
  serviceTier: string | undefined,
  serverModel?: ServerProviderModel,
): ProviderOptionSelection | undefined {
  if (driverKind !== "codex") return undefined;
  const requestedTier = serviceTier ?? "default";
  const descriptors = serverModel?.capabilities?.optionDescriptors;
  if (!descriptors || descriptors.length === 0) return undefined;
  const tierDescriptor = descriptors.find(
    (descriptor) => descriptor.type === "select" && descriptor.id === "serviceTier",
  );
  if (!tierDescriptor || tierDescriptor.type !== "select") return undefined;
  const exact = tierDescriptor.options.find((option) => option.id === requestedTier);
  return exact ? { id: tierDescriptor.id, value: exact.id } : undefined;
}

export interface ResolveSquadModelSelectionOptions {
  readonly allowFallback?: boolean;
  readonly allowScarceFallback?: boolean;
  readonly requireRequestedEffort?: boolean;
}

/**
 * Resolves a blueprint `SquadModelSpec` against live providers into a wire-safe `ModelSelection`.
 */
export function resolveSquadModelSelection(
  spec: SquadModelSpec,
  availableProviders: readonly AvailableProviderModelEntry[],
  serverProviders?: readonly ServerProvider[],
  options?: ResolveSquadModelSelectionOptions,
): ModelSelection | null {
  const highFloorProviders =
    serverProviders && serverProviders.length > 0
      ? availableProviders.map((provider) => {
          const liveProvider = serverProviders.find(
            (candidate) => candidate.instanceId === provider.providerInstanceId,
          );
          if (!liveProvider) return provider;
          return {
            ...provider,
            models: provider.models.filter((model) =>
              supportsHighFloor(findServerModel(liveProvider, model.id)),
            ),
          };
        })
      : availableProviders;

  const availability = resolveRoleModelAvailability(
    spec,
    highFloorProviders,
    options?.allowScarceFallback !== undefined
      ? { allowScarceFallback: options.allowScarceFallback }
      : undefined,
  );
  if (availability.status === "fallback" && options?.allowFallback === false) {
    return null;
  }
  const instanceId =
    availability.status === "available"
      ? availability.matchedInstanceId
      : availability.status === "fallback"
        ? availability.fallbackInstanceId
        : null;
  const modelId =
    availability.status === "available"
      ? availability.matchedModelId
      : availability.status === "fallback"
        ? availability.fallbackModelId
        : null;
  if (!instanceId || !modelId) return null;

  const matchedProvider = availableProviders.find(
    (provider) => provider.providerInstanceId === instanceId,
  );
  const serverProvider = serverProviders?.find((provider) => provider.instanceId === instanceId);
  const serverModel = findServerModel(serverProvider, modelId);
  const resolvedDriverKind = matchedProvider?.driverKind ?? spec.driverKind;
  const providerOptions: ProviderOptionSelection[] = [];
  const effortResolution = resolveEffortOption(
    resolvedDriverKind,
    spec.effort,
    serverModel,
    options?.requireRequestedEffort === true,
  );
  if (effortResolution.kind === "unsupported") {
    return null;
  }
  if (effortResolution.kind === "option") {
    providerOptions.push(effortResolution.option);
  }
  const serviceTierOption = buildServiceTierOption(
    resolvedDriverKind,
    spec.serviceTier,
    serverModel,
  );
  if (serviceTierOption) {
    providerOptions.push(serviceTierOption);
  }

  return {
    instanceId: ProviderInstanceId.make(instanceId),
    model: modelId,
    ...(providerOptions.length > 0 ? { options: providerOptions } : {}),
  };
}

export function isWorkflowModelBelowHighFloor(
  selection: ModelSelection | null | undefined,
  serverProviders?: readonly ServerProvider[],
): boolean {
  if (!selection?.model) return false;
  const serverProvider = serverProviders?.find(
    (provider) => provider.instanceId === selection.instanceId,
  );
  const serverModel = findServerModel(serverProvider, selection.model);
  return serverModel !== undefined && !supportsHighFloor(serverModel);
}

/**
 * Pins auto-workflow turns to explicit Codex `serviceTier: "default"` and at least `"high"`
 * reasoning when live descriptors support them, preventing stale or legacy sub-high fallbacks.
 */
export function resolveWorkflowTurnModelOverride(
  selection: ModelSelection | null | undefined,
  serverProviders?: readonly ServerProvider[],
): ModelSelection | null {
  if (!selection?.model) return null;
  const serverProvider = serverProviders?.find(
    (provider) => provider.instanceId === selection.instanceId,
  );
  if (!serverProvider) return null;
  const serverModel = findServerModel(serverProvider, selection.model);
  if (!serverModel || !supportsHighFloor(serverModel)) return null;

  const existingOptions = Array.isArray(selection.options) ? selection.options : [];
  let nextOptions = [...existingOptions];
  let shouldEmitOverride = selection.model !== serverModel.slug;

  const reasoningDescriptor = findReasoningDescriptor(serverModel);
  if (reasoningDescriptor) {
    const existingReasoning = existingOptions.find(
      (option) =>
        (option.id === reasoningDescriptor.id || REASONING_OPTION_IDS.has(option.id)) &&
        typeof option.value === "string",
    );
    const existingValue =
      typeof existingReasoning?.value === "string" ? existingReasoning.value : undefined;
    const isAlreadyHighAndSupported =
      existingValue !== undefined &&
      HIGH_OR_ABOVE_EFFORTS.has(existingValue) &&
      reasoningDescriptor.options.some((option) => option.id === existingValue);

    const floorOption = isAlreadyHighAndSupported
      ? { id: reasoningDescriptor.id, value: existingValue }
      : (() => {
          for (const candidate of ["high", "xhigh", "max"] as const) {
            const matched = reasoningDescriptor.options.find((option) => option.id === candidate);
            if (matched) {
              return { id: reasoningDescriptor.id, value: matched.id };
            }
          }
          return undefined;
        })();

    if (floorOption) {
      const withoutReasoning = nextOptions.filter(
        (option) => option.id !== reasoningDescriptor.id && !REASONING_OPTION_IDS.has(option.id),
      );
      nextOptions = [...withoutReasoning, floorOption];
      shouldEmitOverride = true;
    }
  }

  if (serverProvider.driver === "codex") {
    const serviceTierOption = buildServiceTierOption("codex", "default", serverModel);
    if (serviceTierOption) {
      const withoutTier = nextOptions.filter((option) => option.id !== "serviceTier");
      nextOptions = [...withoutTier, serviceTierOption];
      shouldEmitOverride = true;
    }
  }

  if (!shouldEmitOverride) {
    return null;
  }

  return {
    ...selection,
    model: serverModel.slug,
    options: nextOptions,
  };
}

/**
 * Infers a `SquadModelSpec` from an existing thread's `ModelSelection` so Tier-1 escalation
 * can decide whether to bump `high -> xhigh` or legacy `medium/hydrogen -> high`.
 */
export function inferSquadModelSpecFromSelection(
  selection: ModelSelection | null | undefined,
  serverProviders?: readonly ServerProvider[],
): SquadModelSpec | undefined {
  if (!selection?.model) return undefined;
  const model = selection.model;
  const serverProvider = serverProviders?.find(
    (provider) => provider.instanceId === selection.instanceId,
  );
  const serverModel = findServerModel(serverProvider, model);
  const resolvedModel = serverModel?.slug ?? model;
  const driverKind: SquadModelSpec["driverKind"] =
    serverProvider?.driver === "codex"
      ? "codex"
      : serverProvider?.driver === "antigravity"
        ? "antigravity"
        : serverProvider?.driver === "claudeAgent"
          ? "claudeAgent"
          : resolvedModel.startsWith("gpt-") || selection.instanceId.toLowerCase().includes("codex")
            ? "codex"
            : selection.instanceId.toLowerCase().includes("claude")
              ? "claudeAgent"
              : "antigravity";

  const reasoningDescriptorId = findReasoningDescriptor(serverModel)?.id;
  const rawOptions = selection.options;
  let effort: string | undefined;
  let serviceTier: string | undefined;
  if (Array.isArray(rawOptions)) {
    const match = rawOptions.find(
      (option) =>
        ((reasoningDescriptorId !== undefined && option.id === reasoningDescriptorId) ||
          REASONING_OPTION_IDS.has(option.id)) &&
        typeof option.value === "string",
    );
    if (match && typeof match.value === "string") {
      effort = match.value;
    }
    if (driverKind === "codex") {
      const tierMatch = rawOptions.find(
        (option) => option.id === "serviceTier" && typeof option.value === "string",
      );
      if (tierMatch && typeof tierMatch.value === "string") {
        serviceTier = tierMatch.value;
      }
    }
  }

  return {
    driverKind,
    model: resolvedModel,
    displayName: effort ? `${resolvedModel} (${effort})` : resolvedModel,
    ...(effort ? { effort } : {}),
    ...(serviceTier ? { serviceTier } : {}),
  };
}

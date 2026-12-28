import {
  ProviderDriverKind,
  resolveComputeModeProfile,
  type ComputeMode,
  type ComputeModeModelSlot,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

export type ComputeModeGuardSettings = Pick<
  ServerSettings,
  "computeMode" | "computeModeProfiles"
> & {
  readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
};

type ProviderIdentity = Pick<ServerProvider, "instanceId" | "driver">;

const COMPUTE_MODE_LABELS: Record<ComputeMode, string> = {
  mixed: "Mixed",
  google_only: "Google Only",
  codex_only: "Codex Only",
};

export function singleVendorComputeModeDriver(mode: ComputeMode): ProviderDriverKind | null {
  switch (mode) {
    case "google_only":
      return ProviderDriverKind.make("antigravity");
    case "codex_only":
      return ProviderDriverKind.make("codex");
    case "mixed":
      return null;
  }
}

function configuredSingleVendorInstanceIds(
  settings: ComputeModeGuardSettings,
): ReadonlySet<string> {
  if (singleVendorComputeModeDriver(settings.computeMode) === null) {
    return new Set();
  }
  const profile = resolveComputeModeProfile(settings.computeMode, settings.computeModeProfiles);
  const instanceIds = new Set<string>();
  for (const slot of [profile.primary, profile.review]) {
    const instanceId = slot.providerInstanceId?.trim();
    if (instanceId && instanceId.length > 0) {
      instanceIds.add(instanceId);
    }
  }
  return instanceIds;
}

export function isProviderAllowedByComputeMode(
  settings: ComputeModeGuardSettings,
  provider: ProviderIdentity,
): boolean {
  const requiredDriver = singleVendorComputeModeDriver(settings.computeMode);
  if (requiredDriver === null) {
    return true;
  }
  if (provider.driver === requiredDriver) {
    return true;
  }
  return configuredSingleVendorInstanceIds(settings).has(provider.instanceId);
}

function resolveProviderIdentity(
  settings: ComputeModeGuardSettings,
  providers: ReadonlyArray<ProviderIdentity>,
  instanceId: string,
): ProviderIdentity | undefined {
  const matched = providers.find((provider) => provider.instanceId === instanceId);
  if (matched !== undefined) {
    return matched;
  }
  const configuredDriver =
    settings.providerInstances?.[instanceId as ServerProvider["instanceId"]]?.driver;
  if (configuredDriver === undefined) {
    return undefined;
  }
  return {
    instanceId: instanceId as ServerProvider["instanceId"],
    driver: configuredDriver,
  };
}

export function isDriverAllowedByComputeMode(
  settings: ComputeModeGuardSettings,
  driver: ProviderDriverKind,
  providers: ReadonlyArray<ProviderIdentity>,
): boolean {
  const requiredDriver = singleVendorComputeModeDriver(settings.computeMode);
  if (requiredDriver === null || driver === requiredDriver) {
    return true;
  }
  const configured = configuredSingleVendorInstanceIds(settings);
  for (const instanceId of configured) {
    const matched = resolveProviderIdentity(settings, providers, instanceId);
    if (matched !== undefined ? matched.driver === driver : instanceId === driver) {
      return true;
    }
  }
  return false;
}

function formatSlot(slot: ComputeModeModelSlot): string {
  const provider = slot.providerInstanceId?.trim() || "auto";
  const effort = slot.effort?.trim() || "default";
  return `{provider="${provider}", model="${slot.model}", effort="${effort}"}`;
}

function configuredSlotsSummary(settings: ComputeModeGuardSettings): string {
  const profile = resolveComputeModeProfile(settings.computeMode, settings.computeModeProfiles);
  return `primary=${formatSlot(profile.primary)}, review=${formatSlot(profile.review)}`;
}

export function computeModeProviderConstraint(
  settings: ComputeModeGuardSettings,
  provider: ProviderIdentity,
): string | null {
  if (isProviderAllowedByComputeMode(settings, provider)) {
    return null;
  }
  const mode = settings.computeMode;
  return `Blocked by global compute mode "${mode}" (${COMPUTE_MODE_LABELS[mode]}). Configured slots: ${configuredSlotsSummary(settings)}.`;
}

export type ComputeModeGuardAction = "delegate_task" | "t3_thread_launch" | "t3_thread_send";

function retryInstruction(action: ComputeModeGuardAction): string {
  switch (action) {
    case "delegate_task":
      return "Re-issue delegate_task using an allowed provider instead.";
    case "t3_thread_launch":
      return "Re-issue using an allowed provider instead.";
    case "t3_thread_send":
      return "Start a new delegate_task using an allowed provider instead.";
  }
}

export function computeModeDelegationRejectionMessage(
  settings: ComputeModeGuardSettings,
  requested: {
    readonly providerInstanceId?: string | undefined;
    readonly driverKind?: string | undefined;
    readonly action?: ComputeModeGuardAction | undefined;
  },
): string {
  const mode = settings.computeMode;
  const targetLabel =
    requested.providerInstanceId !== undefined && requested.driverKind !== undefined
      ? `provider "${requested.providerInstanceId}" (driver "${requested.driverKind}")`
      : requested.providerInstanceId !== undefined
        ? `provider "${requested.providerInstanceId}"`
        : requested.driverKind !== undefined
          ? `driver "${requested.driverKind}"`
          : "that provider";
  return (
    `Global compute mode is "${mode}" (${COMPUTE_MODE_LABELS[mode]}), which blocks delegating to ${targetLabel}. ` +
    `${retryInstruction(requested.action ?? "delegate_task")} Configured slots: ${configuredSlotsSummary(settings)}. ` +
    `Do not work around this; if the user explicitly wants ${targetLabel}, ask them to switch global compute mode to "mixed".`
  );
}

export function computeModeRequestedTargetViolation(
  settings: ComputeModeGuardSettings,
  input: {
    readonly providers: ReadonlyArray<ProviderIdentity>;
    readonly requestedInstanceId?: string | undefined;
    readonly requestedDriver?: ProviderDriverKind | undefined;
    readonly action?: ComputeModeGuardAction | undefined;
  },
): string | null {
  if (singleVendorComputeModeDriver(settings.computeMode) === null) {
    return null;
  }
  const { providers, requestedInstanceId, requestedDriver, action } = input;
  if (requestedInstanceId !== undefined) {
    const matched = resolveProviderIdentity(settings, providers, requestedInstanceId);
    if (matched !== undefined) {
      return isProviderAllowedByComputeMode(settings, matched)
        ? null
        : computeModeDelegationRejectionMessage(settings, {
            providerInstanceId: matched.instanceId,
            driverKind: matched.driver,
            action,
          });
    }
    if (
      requestedDriver !== undefined &&
      !isDriverAllowedByComputeMode(settings, requestedDriver, providers) &&
      !configuredSingleVendorInstanceIds(settings).has(requestedInstanceId)
    ) {
      return computeModeDelegationRejectionMessage(settings, {
        providerInstanceId: requestedInstanceId,
        driverKind: requestedDriver,
        action,
      });
    }
    return null;
  }
  if (
    requestedDriver !== undefined &&
    !isDriverAllowedByComputeMode(settings, requestedDriver, providers)
  ) {
    return computeModeDelegationRejectionMessage(settings, {
      driverKind: requestedDriver,
      action,
    });
  }
  return null;
}

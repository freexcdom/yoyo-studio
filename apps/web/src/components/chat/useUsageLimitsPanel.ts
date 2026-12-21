import { msg, useMessages } from "gt-react";
import { m } from "~/i18n/messages";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { collectProviderUsageLimits, hasProviderUsageLimits } from "@t3tools/shared/usageLimits";
import { useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { toastManager } from "../ui/toast";
import { antigravityUsageBannerItem, usageLimitsBannerItem } from "./ComposerUsageLimits";

/** Keep opened data live. Retain hidden panels during reconnect; clear when quota-spending work resumes. */
export function useUsageLimitsPanel(input: {
  readonly environmentId: EnvironmentId;
  readonly threadKey: string;
  readonly panelKey: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providerDriver: ServerProvider["driver"] | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly switchDisabled?: boolean | undefined;
  readonly onSwitchAccount?: ((instanceId: ProviderInstanceId) => void) | undefined;
}) {
  const {
    environmentId,
    threadKey,
    panelKey,
    providerInstanceId,
    model,
    providerDriver,
    providers,
    sources,
    switchDisabled,
    onSwitchAccount,
  } = input;
  const messages = useMessages();
  const [panel, setPanel] = useState<{
    readonly key: string;
    readonly threadKey: string;
    readonly now: number;
  } | null>(null);
  if (panel !== null && panelKey !== null && panel.key !== panelKey) {
    setPanel(null);
  }
  const isAntigravity = providerDriver === "antigravity";
  const activeProvider =
    providerInstanceId !== null
      ? providers.find((provider) => provider.instanceId === providerInstanceId)
      : undefined;
  const report =
    !isAntigravity &&
    panel !== null &&
    panelKey !== null &&
    panel.key === panelKey &&
    providerInstanceId !== null
      ? collectProviderUsageLimits(providerInstanceId, providers, sources, panel.now, model)
      : null;
  const banner =
    panel !== null && panelKey !== null && panel.key === panelKey
      ? isAntigravity
        ? antigravityUsageBannerItem({
            id: `usage-limits:${panel.key}:${panel.now}`,
            environmentId,
            instanceId: providerInstanceId,
            displayName: activeProvider?.displayName,
            now: panel.now,
            onDismiss: () => setPanel(null),
            resolve: messages,
          })
        : report !== null
          ? // A fresh id per opening: the stack keeps the last dismissed id as "exiting".
            usageLimitsBannerItem(
              `usage-limits:${panel.key}:${panel.now}`,
              report,
              environmentId,
              () => setPanel(null),
              messages,
              {
                activeInstanceId: providerInstanceId,
                switchDisabled,
                onSwitchAccount,
              },
            )
          : null
      : null;
  // Intercept /usage-limits only when Limits has selected-provider data (or Antigravity local/manual panel).
  const offered =
    providerDriver !== null &&
    (isAntigravity || hasProviderUsageLimits(providerDriver, providers, sources));

  const open = useStableCallback(() => {
    const now = Date.now();
    if (isAntigravity && panelKey !== null) {
      setPanel({ key: panelKey, threadKey, now });
      return true;
    }
    const nextReport =
      providerInstanceId !== null && panelKey !== null
        ? collectProviderUsageLimits(providerInstanceId, providers, sources, now, model)
        : null;
    if (nextReport && panelKey !== null) {
      setPanel({ key: panelKey, threadKey, now });
      return true;
    }
    setPanel(null);
    toastManager.add({
      type: "info",
      title: m(msg("Usage limits are unavailable for this provider")),
    });
    return false;
  });
  // Async responses may clear only their originating thread's panel.
  const clearFor = useStableCallback((originThreadKey: string) =>
    setPanel((current) =>
      current !== null && current.threadKey === originThreadKey ? null : current,
    ),
  );

  return { banner, offered, open, clearFor };
}

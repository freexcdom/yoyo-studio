import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  UsageLimitsReport,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { formatCount, formatTokens } from "@t3tools/shared/usageFormat";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ArrowRightLeftIcon, ExternalLinkIcon, GaugeIcon } from "lucide-react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { m, type MessageResolver } from "../../i18n/messages";
import {
  evaluateLocalThreshold,
  formatCooldownRemainingParts,
  isAntigravityCooldownActive,
} from "../../lib/antigravityUsage.logic";
import { ensureLocalApi } from "../../localApi";
import {
  useAntigravityCooldownNow,
  useAntigravityUsageController,
} from "../../state/antigravityUsage";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { CodexBoostInlineToggle } from "../usage/CodexBoostControls";
import { RemainingCredits } from "../usage/UsageCredits";
import { barColor, LimitWindows, ResetCredits } from "../usage/UsageLimits";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export interface AccountSwitchTarget {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ServerProvider["driver"];
  readonly accountLabel: string;
  readonly accentColor?: string | undefined;
  readonly remainingPercent: number | null;
  readonly modelName?: string | undefined;
  readonly sameDriver: boolean;
}

export interface AccountSwitchBannerInput {
  readonly id: string;
  readonly currentAccountLabel: string;
  readonly currentRemainingPercent: number | null;
  readonly isExhausted: boolean;
  readonly resetsAt: string | null;
  readonly timestampFormat: TimestampFormat;
  readonly recommendedTarget: AccountSwitchTarget;
  readonly disabled?: boolean | undefined;
  readonly onSwitch: () => void;
  readonly onDismiss: () => void;
  readonly resolve?: MessageResolver | undefined;
}

export interface UsageLimitsBannerOptions {
  readonly activeInstanceId?: ProviderInstanceId | null | undefined;
  readonly switchDisabled?: boolean | undefined;
  readonly onSwitchAccount?: ((instanceId: ProviderInstanceId) => void) | undefined;
}

function accountLabel(account: UsageLimitsReport["accounts"][number]): string {
  if (!account.instanceId) return account.label;
  const driver = providerClients.get(account.driver)?.label ?? String(account.driver);
  const instance =
    account.displayName?.trim() ||
    (String(account.instanceId) !== String(account.driver) ? account.instanceId : "");
  return instance && instance.toLowerCase() !== driver.toLowerCase()
    ? `${driver} · ${instance}`
    : driver;
}

function AccountSummary({ account }: { readonly account: UsageLimitsReport["accounts"][number] }) {
  const gt = useGT();
  const label = accountLabel(account);
  return (
    <>
      {label.includes("@") ? (
        <RedactedSensitiveText
          key={label}
          value={label}
          ariaLabel={gt("Toggle account label visibility")}
          revealTooltip={gt("Click to reveal account")}
          hideTooltip={gt("Click to hide account")}
          className="max-w-full truncate align-bottom font-sans text-xs leading-normal"
        />
      ) : (
        label
      )}
      {account.plan ? ` · ${account.plan}` : null}
    </>
  );
}

export function usageLimitsBannerItem(
  id: string,
  report: UsageLimitsReport,
  environmentId: EnvironmentId,
  onDismiss: () => void,
  resolve: MessageResolver = m,
  options?: UsageLimitsBannerOptions,
): ComposerBannerStackItem {
  const [first] = report.accounts;
  const single = report.accounts.length === 1 && first ? first : null;
  const summary = single ? (
    <AccountSummary account={single} />
  ) : (
    resolve(
      msg("{count, plural, one {{count} account} other {{count} accounts}}", {
        count: report.accounts.length,
      }),
    )
  );
  return {
    id,
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg("Usage limits")),
    description: summary,
    dismissLabel: resolve(msg("Dismiss usage limits")),
    onDismiss,
    children: (
      <UsageLimitsBannerBody
        report={report}
        environmentId={environmentId}
        activeInstanceId={options?.activeInstanceId}
        switchDisabled={options?.switchDisabled}
        onSwitchAccount={options?.onSwitchAccount}
      />
    ),
  };
}

export function accountSwitchBannerItem({
  id,
  currentAccountLabel,
  currentRemainingPercent,
  isExhausted,
  resetsAt,
  timestampFormat,
  recommendedTarget,
  disabled = false,
  onSwitch,
  onDismiss,
  resolve = m,
}: AccountSwitchBannerInput): ComposerBannerStackItem {
  const title = isExhausted
    ? resolve(msg("{account} is out of usage", { account: currentAccountLabel }))
    : currentRemainingPercent !== null
      ? resolve(
          msg("{account} is running low ({percent}% left)", {
            account: currentAccountLabel,
            percent: currentRemainingPercent,
          }),
        )
      : resolve(msg("{account} is running low", { account: currentAccountLabel }));

  const descriptionParts: string[] = [];
  if (isExhausted && currentRemainingPercent !== null && currentRemainingPercent > 0) {
    descriptionParts.push(resolve(msg("{percent}% left", { percent: currentRemainingPercent })));
  }
  if (resetsAt) {
    descriptionParts.push(
      resolve(
        msg("Resets {time}", {
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, Date.now(), undefined, resolve),
        }),
      ),
    );
  }
  if (!recommendedTarget.sameDriver && recommendedTarget.modelName) {
    descriptionParts.push(resolve(msg("Will use {model}", { model: recommendedTarget.modelName })));
  }

  const targetDotColor =
    normalizeProviderAccentColor(recommendedTarget.accentColor) ??
    barColor(recommendedTarget.driver);
  const switchLabel =
    recommendedTarget.remainingPercent !== null
      ? resolve(
          msg("Switch to {account} ({remaining}% left)", {
            account: recommendedTarget.accountLabel,
            remaining: recommendedTarget.remainingPercent,
          }),
        )
      : resolve(msg("Switch to {account}", { account: recommendedTarget.accountLabel }));

  return {
    id,
    variant: isExhausted ? "warning" : "info",
    icon: <GaugeIcon />,
    title,
    ...(descriptionParts.length > 0 ? { description: descriptionParts.join(" · ") } : {}),
    actions: (
      <Button
        size="xs"
        variant="default"
        disabled={disabled}
        data-account-switch-action={recommendedTarget.instanceId}
        onClick={onSwitch}
      >
        <ArrowRightLeftIcon aria-hidden className="size-3 shrink-0" />
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: targetDotColor }}
        />
        <span className="truncate">{switchLabel}</span>
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss account switch suggestion")),
    onDismiss,
  };
}

export function modelFallbackBannerItem(
  {
    fallbackModelName,
    defaultProviderName,
    defaultModelName,
    resetsAt,
    timestampFormat,
    onUseDefault,
    onDismiss,
  }: {
    readonly fallbackModelName: string;
    readonly defaultProviderName: string;
    readonly defaultModelName: string;
    readonly resetsAt: string | null;
    readonly timestampFormat: TimestampFormat;
    readonly onUseDefault: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = m,
): ComposerBannerStackItem {
  return {
    id: "fallback-model",
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg("Using {model}", { model: fallbackModelName })),
    description: resetsAt
      ? resolve(
          msg("{provider} is out of usage · resets {time}", {
            provider: defaultProviderName,
            time: formatUpcomingTimestamp(
              resetsAt,
              timestampFormat,
              Date.now(),
              undefined,
              resolve,
            ),
          }),
        )
      : resolve(msg("{provider} is out of usage", { provider: defaultProviderName })),
    actions: (
      <Button size="xs" variant="ghost" onClick={onUseDefault}>
        {resolve(msg("Use {model}", { model: defaultModelName }))}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss fallback model notice")),
    onDismiss,
  };
}

function UsageLimitsBannerBody({
  report,
  environmentId,
  activeInstanceId,
  switchDisabled = false,
  onSwitchAccount,
}: {
  readonly report: UsageLimitsReport;
  readonly environmentId: EnvironmentId;
  readonly activeInstanceId?: ProviderInstanceId | null | undefined;
  readonly switchDisabled?: boolean | undefined;
  readonly onSwitchAccount?: ((instanceId: ProviderInstanceId) => void) | undefined;
}) {
  const messages = useMessages();
  const now = Date.parse(report.createdAt);
  const showSwitchControls = report.accounts.length > 1 && onSwitchAccount !== undefined;

  return (
    <ComposerBanner.Scroll>
      <ComposerBanner.Body className="flex flex-col gap-2 pt-1 pb-1.5 pe-2">
        {report.accounts.map((account) => {
          const resetCreditInput =
            account.resetCreditInput ??
            (account.instanceId ? { instanceId: account.instanceId } : undefined);
          const notice = limitsNotice(account.limits, messages);
          const externalUsage = account.limits.externalUsage;
          const accountInstanceId = account.instanceId;
          const isCurrent =
            accountInstanceId !== undefined &&
            activeInstanceId !== null &&
            activeInstanceId !== undefined &&
            accountInstanceId === activeInstanceId;
          return (
            <div key={account.id} className="flex min-w-0 flex-col gap-1">
              {report.accounts.length > 1 ? (
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-xs text-muted-foreground">
                    <AccountSummary account={account} />
                  </span>
                  {showSwitchControls && accountInstanceId !== undefined ? (
                    isCurrent ? (
                      <span
                        data-usage-account-current={accountInstanceId}
                        className="shrink-0 rounded-full bg-primary/12 px-1.5 py-0.5 text-3xs font-medium text-primary"
                      >
                        <T>Current</T>
                      </span>
                    ) : (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={switchDisabled}
                        data-usage-account-switch={accountInstanceId}
                        onClick={() => onSwitchAccount(accountInstanceId)}
                      >
                        <ArrowRightLeftIcon aria-hidden className="size-3" />
                        <T>Switch</T>
                      </Button>
                    )
                  ) : null}
                </div>
              ) : null}
              {notice ? (
                <span className="text-xs text-muted-foreground">{notice}</span>
              ) : (
                <LimitWindows
                  compact
                  driver={account.driver}
                  accentColor={account.accentColor}
                  windows={account.limits.windows}
                  now={now}
                />
              )}
              {!notice && account.driver === "codex" ? (
                <RemainingCredits credits={account.limits.credits} />
              ) : null}
              {externalUsage ? (
                <Button
                  size="sm"
                  variant="link"
                  className="self-start"
                  onClick={() => void ensureLocalApi().shell.openExternal(externalUsage.url)}
                >
                  <T>Manage usage</T>
                </Button>
              ) : null}
              {resetCreditInput && account.limits.resetCredits ? (
                <ResetCredits
                  environmentId={environmentId}
                  input={resetCreditInput}
                  credits={account.limits.resetCredits}
                  now={now}
                />
              ) : null}
            </div>
          );
        })}
        {report.notices.map((notice) => (
          <span key={notice} className="text-xs text-muted-foreground">
            {notice}
          </span>
        ))}
        <CodexBoostInlineToggle
          environmentId={environmentId}
          now={now}
          reportHasCodex={report.accounts.some((account) => account.driver === "codex")}
        />
      </ComposerBanner.Body>
    </ComposerBanner.Scroll>
  );
}

export function antigravityUsageBannerItem(input: {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly instanceId?: ProviderInstanceId | null | undefined;
  readonly displayName?: string | undefined;
  readonly now: number;
  readonly onDismiss: () => void;
  readonly resolve?: MessageResolver | undefined;
}): ComposerBannerStackItem {
  const resolve = input.resolve ?? m;
  const label =
    input.displayName && input.displayName.toLowerCase() !== "antigravity"
      ? `Antigravity · ${input.displayName}`
      : "Antigravity";
  return {
    id: input.id,
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg("Usage limits")),
    description: label,
    dismissLabel: resolve(msg("Dismiss usage limits")),
    onDismiss: input.onDismiss,
    children: (
      <AntigravityUsageBannerBody
        environmentId={input.environmentId}
        instanceId={input.instanceId}
        now={input.now}
      />
    ),
  };
}

function AntigravityUsageBannerBody({
  environmentId,
  instanceId,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId?: ProviderInstanceId | null | undefined;
  readonly now: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const {
    status,
    isInitialLoading,
    canReadDiagnostics,
    isCheckingOfficial,
    checkError,
    runManualOfficialCheck,
  } = useAntigravityUsageController({
    environmentId,
    instanceId,
    enabled: true,
  });

  const liveNow = useAntigravityCooldownNow(status?.cooldown, now);
  const cooldownActive = isAntigravityCooldownActive(status?.cooldown, liveNow);
  const remaining = formatCooldownRemainingParts(status?.cooldown, liveNow);
  const remainingLabel =
    remaining === null
      ? null
      : remaining.lessThanMinute
        ? gt("< 1m")
        : remaining.hours > 0 && remaining.minutes > 0
          ? gt("{hours}h {minutes}m", { hours: remaining.hours, minutes: remaining.minutes })
          : remaining.hours > 0
            ? gt("{hours}h", { hours: remaining.hours })
            : gt("{minutes}m", { minutes: remaining.minutes });
  const local5hThreshold = status
    ? evaluateLocalThreshold(status.rolling5h.totalTokens, status.thresholds.rolling5hTokens)
    : null;
  const officialSnapshot = status?.lastManualQuota ?? null;
  const officialBuckets =
    officialSnapshot?.status === "ok"
      ? officialSnapshot.groups.flatMap((group) =>
          group.buckets.map((bucket) => ({
            key: `${group.name}:${bucket.id}`,
            label:
              officialSnapshot.groups.length > 1 ? `${group.name} · ${bucket.name}` : bucket.name,
            remainingPercent: Math.min(100, Math.max(0, Math.round(bucket.remainingPercent))),
          })),
        )
      : [];
  const checkDisabled =
    !canReadDiagnostics || isCheckingOfficial || (status !== null && !status.manualCheck.available);

  return (
    <ComposerBanner.Scroll>
      <ComposerBanner.Body
        className="flex flex-col gap-2 pt-1 pb-1.5 pe-2"
        data-testid="antigravity-composer-usage"
      >
        {!canReadDiagnostics ? (
          <span className="text-xs text-muted-foreground">
            <T>Diagnostics read permission is required to view Antigravity usage and quota.</T>
          </span>
        ) : isInitialLoading && status === null ? (
          <span className="text-xs text-muted-foreground">
            <T>Loading local Antigravity usage…</T>
          </span>
        ) : (
          <>
            {cooldownActive && status?.cooldown ? (
              <div
                className="flex items-center gap-1.5 text-xs text-warning-foreground"
                data-testid="antigravity-composer-cooldown"
              >
                <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" aria-hidden />
                <span>
                  {remainingLabel
                    ? gt("Official rate limit active · estimated recovery in {remaining}", {
                        remaining: remainingLabel,
                      })
                    : gt("Official rate limit active")}
                </span>
              </div>
            ) : null}

            {officialBuckets.length > 0 && officialSnapshot ? (
              <div className="flex flex-col gap-1 text-xs">
                <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                  <Badge variant="outline" size="sm">
                    <T>Official quota</T>
                  </Badge>
                  <span className="tabular-nums">
                    {gt("Checked {time}", {
                      time: formatUpcomingTimestamp(
                        officialSnapshot.checkedAt,
                        timestampFormat,
                        liveNow,
                        undefined,
                        messages,
                      ),
                    })}
                  </span>
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1">
                  {officialBuckets.map((bucket) => (
                    <span key={bucket.key} className="tabular-nums text-foreground">
                      <span className="text-muted-foreground">{bucket.label}:</span>{" "}
                      <span className="font-medium">
                        {gt("{remaining}% left", { remaining: bucket.remainingPercent })}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            ) : officialSnapshot && officialSnapshot.status !== "ok" ? (
              <span className="text-xs text-muted-foreground">
                {officialSnapshot.errorMessage ??
                  gt("Sign in to the standalone agy CLI in your terminal first, then try again.")}
              </span>
            ) : null}

            {status ? (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge variant="secondary" size="sm">
                  <T>Offline estimate</T>
                </Badge>
                <span className="tabular-nums">
                  {gt("Past 5h: {tokens} ({calls} calls)", {
                    tokens: formatTokens(status.rolling5h.totalTokens),
                    calls: formatCount(status.rolling5h.calls),
                  })}
                </span>
                {local5hThreshold?.tone === "exceeded" ? (
                  <Badge variant="error" size="sm">
                    <T>Threshold reached</T>
                  </Badge>
                ) : local5hThreshold?.tone === "warning" ? (
                  <Badge variant="warning" size="sm">
                    <T>Near threshold</T>
                  </Badge>
                ) : null}
              </div>
            ) : null}

            {checkError ? <span className="text-xs text-destructive">{checkError}</span> : null}

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <Button
                size="xs"
                variant="outline"
                type="button"
                disabled={checkDisabled}
                aria-busy={isCheckingOfficial}
                data-testid="antigravity-composer-check-btn"
                onClick={() => void runManualOfficialCheck()}
              >
                <RefreshIcon size="xs" refreshing={isCheckingOfficial} />
                <span>
                  {isCheckingOfficial
                    ? gt("Checking…")
                    : officialSnapshot
                      ? gt("Refresh official quota")
                      : gt("Check official quota")}
                </span>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                type="button"
                onClick={() => void navigate({ to: "/usage" })}
              >
                <ExternalLinkIcon className="size-3" aria-hidden />
                <span>
                  <T>Open usage page</T>
                </span>
              </Button>
            </div>
          </>
        )}
      </ComposerBanner.Body>
    </ComposerBanner.Scroll>
  );
}

import {
  ProviderDriverKind,
  type AntigravityLocalWindowUsage,
  type AntigravityOfficialQuotaSnapshot,
  type AntigravityRateLimitCooldown,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { formatCount, formatTokens } from "@t3tools/shared/usageFormat";
import { T, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import {
  ANTIGRAVITY_THRESHOLD_PRESETS,
  evaluateLocalThreshold,
  formatCooldownRemainingParts,
  formatTokenThresholdInput,
  hasLocalAntigravityData,
  isAntigravityCooldownActive,
  parseTokenThresholdInput,
} from "../../lib/antigravityUsage.logic";
import { cn } from "../../lib/utils";
import {
  useAntigravityCooldownNow,
  useAntigravityUsageController,
} from "../../state/antigravityUsage";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { RefreshIcon } from "../ui/refresh-icon";
import { Skeleton } from "../ui/skeleton";
import { barColor } from "./UsageLimits";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

function CopyCommandSnippet({ command }: { readonly command: string }) {
  const gt = useGT();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    const clipboard = globalThis.navigator?.clipboard;
    if (typeof clipboard?.writeText !== "function") return;
    void clipboard.writeText(command).then(() => {
      setCopied(true);
      globalThis.setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <div className="flex items-center gap-2 rounded-lg border bg-muted/40 px-2.5 py-1.5">
      <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{command}</code>
      <Button
        size="xs"
        variant="ghost"
        type="button"
        onClick={handleCopy}
        aria-label={copied ? gt("Copied command") : gt("Copy command")}
      >
        {copied ? (
          <CheckIcon className="size-3" aria-hidden />
        ) : (
          <CopyIcon className="size-3" aria-hidden />
        )}
        <span>{copied ? gt("Copied") : gt("Copy")}</span>
      </Button>
    </div>
  );
}

function CooldownBanner({
  cooldown,
  now,
}: {
  readonly cooldown: AntigravityRateLimitCooldown;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const remaining = formatCooldownRemainingParts(cooldown, now);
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
  const resetTimestamp = cooldown.resetAt
    ? formatUpcomingTimestamp(cooldown.resetAt, timestampFormat, now, undefined, m)
    : null;

  return (
    <Alert variant="warning" controlAlignment="first-line" data-testid="antigravity-cooldown-alert">
      <AlertTriangleIcon aria-hidden />
      <AlertTitle>
        {remainingLabel
          ? gt("Official rate limit active · estimated recovery in {remaining}", {
              remaining: remainingLabel,
            })
          : gt("Official rate limit active")}
      </AlertTitle>
      <AlertDescription>
        <div className="space-y-1">
          {resetTimestamp ? (
            <p className="text-xs">
              {gt("Estimated reset: {time}", { time: resetTimestamp })}
              {cooldown.model ? ` · ${cooldown.model}` : ""}
            </p>
          ) : cooldown.model ? (
            <p className="text-xs">{cooldown.model}</p>
          ) : null}
          <details className="text-xs">
            <summary className="cursor-pointer select-none opacity-85 hover:opacity-100">
              <T>Details</T>
            </summary>
            <p className="mt-1 break-words font-mono text-2xs opacity-90">{cooldown.message}</p>
          </details>
        </div>
      </AlertDescription>
    </Alert>
  );
}

function OfficialQuotaBody({
  snapshot,
  manualCheckReason,
  fallbackInteractiveCommand,
  manualCheckAvailable,
  now,
}: {
  readonly snapshot: AntigravityOfficialQuotaSnapshot | null;
  readonly manualCheckReason: string | null;
  readonly fallbackInteractiveCommand: string | null;
  readonly manualCheckAvailable: boolean;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const color = barColor(ANTIGRAVITY_DRIVER);

  if (snapshot === null) {
    return (
      <div className="space-y-3 py-1 text-xs text-muted-foreground">
        {manualCheckAvailable ? (
          <p>
            <T>
              No official quota snapshot yet. Click "Check official quota" to invoke the official
              agy /usage CLI once.
            </T>
          </p>
        ) : (
          <>
            <p>
              {manualCheckReason ?? gt("Official CLI check is unavailable in this environment.")}
            </p>
            {fallbackInteractiveCommand ? (
              <CopyCommandSnippet command={fallbackInteractiveCommand} />
            ) : null}
          </>
        )}
      </div>
    );
  }

  if (snapshot.status === "ok") {
    return (
      <div className="space-y-3.5">
        {snapshot.description ? (
          <p className="text-xs text-muted-foreground">{snapshot.description}</p>
        ) : null}
        {snapshot.groups.length > 0 ? (
          <div className="space-y-3">
            {snapshot.groups.map((group) => (
              <div key={group.name} className="space-y-2">
                <div className="flex flex-wrap items-baseline justify-between gap-1">
                  <span className="text-xs font-medium text-foreground">{group.name}</span>
                  {group.description ? (
                    <span className="text-2xs text-muted-foreground">{group.description}</span>
                  ) : null}
                </div>
                <div className="space-y-2">
                  {group.buckets.map((bucket) => {
                    const remaining = Math.min(
                      100,
                      Math.max(0, Math.round(bucket.remainingPercent)),
                    );
                    const resetLabel = bucket.resetTime
                      ? formatUpcomingTimestamp(
                          bucket.resetTime,
                          timestampFormat,
                          now,
                          undefined,
                          m,
                        )
                      : null;
                    return (
                      <div
                        key={bucket.id}
                        className="space-y-1"
                        data-antigravity-bucket={bucket.id}
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="truncate text-muted-foreground">{bucket.name}</span>
                          <span className="shrink-0 font-medium text-foreground tabular-nums">
                            {gt("{remaining}% left", { remaining })}
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                          {remaining > 0 ? (
                            <div
                              className="h-full rounded-full"
                              style={{ width: `${remaining}%`, backgroundColor: color }}
                            />
                          ) : null}
                        </div>
                        {resetLabel ? (
                          <div className="flex items-center justify-end text-2xs text-muted-foreground tabular-nums">
                            {gt("Resets {time}", { time: resetLabel })}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ) : snapshot.rawOutput ? (
          <pre className="max-h-44 overflow-auto rounded-lg border bg-muted/40 p-2.5 font-mono text-2xs whitespace-pre-wrap text-foreground">
            {snapshot.rawOutput}
          </pre>
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>Official check succeeded, but no quota buckets were reported.</T>
          </p>
        )}
      </div>
    );
  }

  const commandToCopy = snapshot.interactiveCommand ?? fallbackInteractiveCommand;
  if (snapshot.status === "auth_required") {
    return (
      <div className="space-y-2.5 text-xs">
        <p className="text-muted-foreground">
          {gt("Sign in to the standalone agy CLI in your terminal first, then try again.")}
        </p>
        {commandToCopy ? <CopyCommandSnippet command={commandToCopy} /> : null}
      </div>
    );
  }

  return (
    <div className="space-y-2.5 text-xs">
      <p className="text-muted-foreground">
        {snapshot.errorMessage ?? gt("Could not check official Antigravity quota.")}
      </p>
      {commandToCopy ? <CopyCommandSnippet command={commandToCopy} /> : null}
      {snapshot.rawOutput ? (
        <details className="text-muted-foreground">
          <summary className="cursor-pointer select-none hover:text-foreground">
            <T>Show CLI output</T>
          </summary>
          <pre className="mt-1.5 max-h-36 overflow-auto rounded-lg border bg-muted/40 p-2 font-mono text-2xs whitespace-pre-wrap text-foreground">
            {snapshot.rawOutput}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

function LocalWindowTile({
  title,
  windowUsage,
  thresholdTokens,
  testId,
}: {
  readonly title: string;
  readonly windowUsage: AntigravityLocalWindowUsage;
  readonly thresholdTokens: number | null | undefined;
  readonly testId: string;
}) {
  const gt = useGT();
  const evaluation = evaluateLocalThreshold(windowUsage.totalTokens, thresholdTokens);
  const topModels = windowUsage.models.slice(0, 3);
  const barToneClass =
    evaluation.tone === "exceeded"
      ? "bg-destructive"
      : evaluation.tone === "warning"
        ? "bg-warning"
        : "bg-primary";

  return (
    <div
      data-testid={testId}
      data-threshold-tone={evaluation.tone}
      className={cn(
        "flex flex-col gap-2.5 rounded-lg border bg-background/60 p-3",
        evaluation.tone === "exceeded" && "border-destructive/40",
        evaluation.tone === "warning" && "border-warning/40",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{title}</span>
        {evaluation.tone === "exceeded" ? (
          <Badge variant="error" size="sm">
            <T>Threshold reached</T>
          </Badge>
        ) : evaluation.tone === "warning" ? (
          <Badge variant="warning" size="sm">
            <T>Near threshold</T>
          </Badge>
        ) : null}
      </div>

      <div className="space-y-0.5">
        <div className="text-xl font-semibold tracking-tight text-foreground tabular-nums">
          {formatTokens(windowUsage.totalTokens)}
        </div>
        <div className="text-2xs text-muted-foreground tabular-nums">
          {gt("{calls} calls · {sessions} sessions", {
            calls: formatCount(windowUsage.calls),
            sessions: formatCount(windowUsage.sessions),
          })}
        </div>
      </div>

      {evaluation.configured && evaluation.thresholdTokens !== null ? (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
            <span>
              {gt("{percent}% of {limit}", {
                percent: evaluation.displayPercent ?? 0,
                limit: formatTokens(evaluation.thresholdTokens),
              })}
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            {evaluation.fillPercent > 0 ? (
              <div
                className={cn("h-full rounded-full", barToneClass)}
                style={{ width: `${evaluation.fillPercent}%` }}
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {topModels.length > 0 ? (
        <div className="space-y-1 border-t border-border/60 pt-2">
          {topModels.map((entry) => (
            <div
              key={entry.model}
              className="flex items-center justify-between gap-2 text-2xs text-muted-foreground"
            >
              <span className="min-w-0 truncate">{entry.model}</span>
              <span className="shrink-0 tabular-nums text-foreground/85">
                {formatTokens(entry.totalTokens)}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="border-t border-border/60 pt-2 text-2xs text-muted-foreground">
          <T>No local calls in this window.</T>
        </p>
      )}
    </div>
  );
}

function ThresholdEditorPopover({
  rolling5hTokens,
  rolling7dTokens,
  canWriteSettings,
  isSaving,
  saveError,
  onSave,
}: {
  readonly rolling5hTokens: number | null | undefined;
  readonly rolling7dTokens: number | null | undefined;
  readonly canWriteSettings: boolean;
  readonly isSaving: boolean;
  readonly saveError: string | null;
  readonly onSave: (thresholds: {
    readonly rolling5hTokens: number | null;
    readonly rolling7dTokens: number | null;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [fiveHourDraft, setFiveHourDraft] = useState(() =>
    formatTokenThresholdInput(rolling5hTokens),
  );
  const [sevenDayDraft, setSevenDayDraft] = useState(() =>
    formatTokenThresholdInput(rolling7dTokens),
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setFiveHourDraft(formatTokenThresholdInput(rolling5hTokens));
      setSevenDayDraft(formatTokenThresholdInput(rolling7dTokens));
      setValidationError(null);
    }
    setOpen(nextOpen);
  };

  const handleSubmit = async () => {
    const parsed5h = parseTokenThresholdInput(fiveHourDraft);
    const parsed7d = parseTokenThresholdInput(sevenDayDraft);
    if (!parsed5h.ok || !parsed7d.ok) {
      setValidationError(
        gt("Enter a positive token amount like 10M, 50M, or leave blank to clear."),
      );
      return;
    }
    setValidationError(null);
    const ok = await onSave({
      rolling5hTokens: parsed5h.value,
      rolling7dTokens: parsed7d.value,
    });
    if (ok) {
      setOpen(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="ghost"
            type="button"
            disabled={!canWriteSettings}
            title={
              canWriteSettings
                ? gt("Configure local warning thresholds")
                : gt("Settings permission is required to edit thresholds")
            }
          />
        }
      >
        <SlidersHorizontalIcon className="size-3" aria-hidden />
        <span>
          <T>Set thresholds</T>
        </span>
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-80">
        <div className="space-y-3">
          <div className="space-y-1">
            <h4 className="text-xs font-medium text-foreground">
              <T>Local warning thresholds</T>
            </h4>
            <p className="text-2xs text-muted-foreground">
              <T>Personal reference limits for offline token estimates. Leave blank to disable.</T>
            </p>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="antigravity-threshold-5h"
              className="block text-xs text-muted-foreground"
            >
              <T>Past 5 hours</T>
            </label>
            <Input
              id="antigravity-threshold-5h"
              size="sm"
              font="mono"
              value={fiveHourDraft}
              onChange={(event) => setFiveHourDraft(event.target.value)}
              placeholder={gt("e.g. 10M")}
            />
            <div className="flex flex-wrap gap-1">
              {ANTIGRAVITY_THRESHOLD_PRESETS.map((preset) => (
                <Button
                  key={preset.label}
                  size="xs"
                  variant="outline"
                  type="button"
                  onClick={() => setFiveHourDraft(preset.label)}
                >
                  {preset.label}
                </Button>
              ))}
              <Button size="xs" variant="ghost" type="button" onClick={() => setFiveHourDraft("")}>
                <T>Clear</T>
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="antigravity-threshold-7d"
              className="block text-xs text-muted-foreground"
            >
              <T>Past 7 days</T>
            </label>
            <Input
              id="antigravity-threshold-7d"
              size="sm"
              font="mono"
              value={sevenDayDraft}
              onChange={(event) => setSevenDayDraft(event.target.value)}
              placeholder={gt("e.g. 50M")}
            />
            <div className="flex flex-wrap gap-1">
              {ANTIGRAVITY_THRESHOLD_PRESETS.map((preset) => (
                <Button
                  key={preset.label}
                  size="xs"
                  variant="outline"
                  type="button"
                  onClick={() => setSevenDayDraft(preset.label)}
                >
                  {preset.label}
                </Button>
              ))}
              <Button size="xs" variant="ghost" type="button" onClick={() => setSevenDayDraft("")}>
                <T>Clear</T>
              </Button>
            </div>
          </div>

          {validationError ? <p className="text-2xs text-destructive">{validationError}</p> : null}
          {saveError ? <p className="text-2xs text-destructive">{saveError}</p> : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button size="xs" variant="ghost" type="button" onClick={() => setOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              variant="default"
              type="button"
              disabled={isSaving}
              onClick={() => void handleSubmit()}
            >
              {isSaving ? gt("Saving…") : gt("Save thresholds")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function AntigravityUsageCard({
  environmentId,
  environmentLabel,
  instanceId = null,
  officialQuotaInstanceId,
  now,
  hideWhenEmpty = false,
  hasNativeOfficialLimits = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | undefined;
  readonly instanceId?: ProviderInstanceId | null | undefined;
  readonly officialQuotaInstanceId?: ProviderInstanceId | null | undefined;
  readonly now: number;
  readonly hideWhenEmpty?: boolean | undefined;
  readonly hasNativeOfficialLimits?: boolean | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const {
    status,
    isInitialLoading,
    readError,
    officialLoading,
    officialReadError,
    officialManualCheck,
    officialLastManualQuota,
    refreshOfficialStatus,
    canReadDiagnostics,
    canWriteSettings,
    isCheckingOfficial,
    checkError,
    runManualOfficialCheck,
    isSavingThresholds,
    thresholdSaveError,
    saveThresholds,
  } = useAntigravityUsageController({
    environmentId,
    instanceId,
    officialQuotaInstanceId,
    officialQuotaEnabled: !hasNativeOfficialLimits,
    enabled: true,
  });

  const liveNow = useAntigravityCooldownNow(status?.cooldown, now);
  if (hideWhenEmpty && !hasLocalAntigravityData(status, liveNow)) {
    return null;
  }
  const cooldownActive = isAntigravityCooldownActive(status?.cooldown, liveNow);
  const checkedAtLabel = officialLastManualQuota
    ? formatUpcomingTimestamp(
        officialLastManualQuota.checkedAt,
        timestampFormat,
        liveNow,
        undefined,
        m,
      )
    : null;
  const checkButtonDisabled =
    !canReadDiagnostics ||
    isCheckingOfficial ||
    officialLoading ||
    officialReadError !== null ||
    officialManualCheck === null ||
    !officialManualCheck.available;

  return (
    <section className="flex flex-col gap-3" data-testid="antigravity-usage-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
          <ProviderInstanceIcon
            driverKind={ANTIGRAVITY_DRIVER}
            displayName="Antigravity"
            indicatorBackground="var(--background)"
            className="size-5"
            iconClassName="size-4 text-foreground/80"
          />
          <span>Antigravity</span>
          {environmentLabel ? (
            <span className="text-xs font-normal text-muted-foreground">· {environmentLabel}</span>
          ) : null}
        </h2>
        {!hasNativeOfficialLimits ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="hidden text-2xs text-muted-foreground sm:inline">
              <T>Manual CLI check only · no background polling</T>
            </span>
            <Button
              size="xs"
              variant="outline"
              type="button"
              disabled={checkButtonDisabled}
              aria-busy={isCheckingOfficial}
              data-testid="antigravity-check-official-btn"
              title={
                !canReadDiagnostics
                  ? gt("Diagnostics permission is required to check official quota")
                  : officialReadError !== null
                    ? officialReadError
                    : officialManualCheck !== null && !officialManualCheck.available
                      ? (officialManualCheck.reason ?? gt("Official CLI check is unavailable"))
                      : gt("Run official agy /usage CLI once")
              }
              onClick={() => void runManualOfficialCheck()}
            >
              <RefreshIcon size="xs" refreshing={isCheckingOfficial} />
              <span>
                {isCheckingOfficial
                  ? gt("Checking…")
                  : officialLastManualQuota
                    ? gt("Refresh official quota")
                    : gt("Check official quota")}
              </span>
            </Button>
          </div>
        ) : null}
      </div>

      {!canReadDiagnostics ? (
        <div className="rounded-xl border p-4 text-xs text-muted-foreground">
          <T>Diagnostics read permission is required to view Antigravity usage and quota.</T>
        </div>
      ) : isInitialLoading && status === null ? (
        <div className={cn("grid grid-cols-1 gap-4", !hasNativeOfficialLimits && "lg:grid-cols-2")}>
          <Skeleton className="h-44" />
          {!hasNativeOfficialLimits ? <Skeleton className="h-44" /> : null}
        </div>
      ) : readError !== null && status === null ? (
        <div className="rounded-xl border p-4 text-xs text-muted-foreground">{readError}</div>
      ) : status !== null ? (
        <div className="space-y-4">
          {cooldownActive && status.cooldown ? (
            <CooldownBanner cooldown={status.cooldown} now={liveNow} />
          ) : null}

          <div
            className={cn("grid grid-cols-1 gap-4", !hasNativeOfficialLimits && "lg:grid-cols-2")}
          >
            {!hasNativeOfficialLimits ? (
              <div
                data-testid="antigravity-official-quota"
                className="flex flex-col gap-3 rounded-xl border bg-card/40 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldCheckIcon className="size-4 text-muted-foreground" aria-hidden />
                    <h3 className="text-xs font-medium text-foreground">
                      <T>Official quota</T>
                    </h3>
                    <Badge variant="outline" size="sm">
                      <T>Manual check</T>
                    </Badge>
                  </div>
                  {checkedAtLabel ? (
                    <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground tabular-nums">
                      <ClockIcon className="size-3" aria-hidden />
                      {gt("Checked {time}", { time: checkedAtLabel })}
                    </span>
                  ) : null}
                </div>

                {officialLoading && officialManualCheck === null ? (
                  <Skeleton className="h-24" data-testid="antigravity-official-loading" />
                ) : officialReadError !== null && officialManualCheck === null ? (
                  <div
                    data-testid="antigravity-official-error"
                    className="flex flex-col items-start gap-2.5 py-1 text-xs text-muted-foreground"
                  >
                    <p>{officialReadError}</p>
                    <Button
                      size="xs"
                      variant="outline"
                      type="button"
                      data-testid="antigravity-official-retry-btn"
                      onClick={refreshOfficialStatus}
                    >
                      <RefreshIcon size="xs" />
                      <span>
                        <T>Retry</T>
                      </span>
                    </Button>
                  </div>
                ) : (
                  <>
                    {checkError ? <p className="text-xs text-destructive">{checkError}</p> : null}

                    <OfficialQuotaBody
                      snapshot={officialLastManualQuota}
                      manualCheckReason={officialManualCheck?.reason ?? null}
                      fallbackInteractiveCommand={officialManualCheck?.interactiveCommand ?? null}
                      manualCheckAvailable={officialManualCheck?.available ?? false}
                      now={liveNow}
                    />
                  </>
                )}
              </div>
            ) : null}

            <div
              data-testid="antigravity-local-usage"
              className="flex flex-col gap-3 rounded-xl border bg-card/40 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-medium text-foreground">
                    <T>Local usage</T>
                  </h3>
                  <Badge variant="secondary" size="sm">
                    <T>Offline estimate</T>
                  </Badge>
                </div>
                <ThresholdEditorPopover
                  rolling5hTokens={status.thresholds.rolling5hTokens}
                  rolling7dTokens={status.thresholds.rolling7dTokens}
                  canWriteSettings={canWriteSettings}
                  isSaving={isSavingThresholds}
                  saveError={thresholdSaveError}
                  onSave={saveThresholds}
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <LocalWindowTile
                  title={gt("Past 5 hours")}
                  windowUsage={status.rolling5h}
                  thresholdTokens={status.thresholds.rolling5hTokens}
                  testId="antigravity-local-5h"
                />
                <LocalWindowTile
                  title={gt("Past 7 days")}
                  windowUsage={status.rolling7d}
                  thresholdTokens={status.thresholds.rolling7dTokens}
                  testId="antigravity-local-7d"
                />
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

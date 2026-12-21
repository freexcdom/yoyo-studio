import { useGT, useMessages } from "gt-react";
import { LayersIcon } from "lucide-react";

import { usePrimarySettings } from "~/hooks/useSettings";
import type { ModelQuotaBadge as ModelQuotaBadgeData, ModelQuotaTone } from "~/lib/modelQuotaBadge";
import { cn } from "~/lib/utils";
import { formatUpcomingTimestamp } from "~/timestampFormat";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const TONE_PILL_CLASSES: Readonly<Record<ModelQuotaTone, string>> = {
  healthy: "border-success/25 bg-success/10 text-success-foreground",
  warning: "border-warning/35 bg-warning/15 text-warning-foreground",
  critical: "border-destructive/35 bg-destructive/12 text-destructive-foreground",
  exhausted: "border-destructive/50 bg-destructive/20 text-destructive-foreground font-semibold",
};

const TONE_DOT_CLASSES: Readonly<Record<ModelQuotaTone, string>> = {
  healthy: "bg-success",
  warning: "bg-warning",
  critical: "bg-destructive",
  exhausted: "bg-destructive",
};

const TONE_BAR_CLASSES: Readonly<Record<ModelQuotaTone, string>> = {
  healthy: "bg-success",
  warning: "bg-warning",
  critical: "bg-destructive",
  exhausted: "bg-destructive",
};

function QuotaWindowsTooltipBody(props: {
  readonly badge: ModelQuotaBadgeData;
  readonly now?: number;
  readonly heading?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { badge, heading } = props;
  const parsedCheckedAt = Date.parse(badge.checkedAt);
  const now = props.now ?? (Number.isFinite(parsedCheckedAt) ? parsedCheckedAt : 0);

  return (
    <div className="flex min-w-44 max-w-60 flex-col gap-1.5 text-left" data-model-quota-tooltip>
      {heading ? (
        <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-1">
          <span className="truncate font-medium text-foreground">{heading}</span>
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {gt("{percent}% left", { percent: badge.remainingPercent })}
          </span>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-foreground">{gt("Remaining quota")}</span>
          {badge.isPooled ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
              <LayersIcon aria-hidden="true" className="size-3" />
              <span>
                {gt("{count, plural, one {{count} account} other {{count} accounts}}", {
                  count: badge.pooledAccountCount,
                })}
              </span>
            </span>
          ) : null}
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        {badge.windows.map((window) => {
          const resetMs = window.resetAt ? Date.parse(window.resetAt) : Number.NaN;
          const resetLabel =
            window.resetAt && Number.isFinite(resetMs) && resetMs > now
              ? gt("Resets {time}", {
                  time: formatUpcomingTimestamp(
                    window.resetAt,
                    timestampFormat,
                    now,
                    undefined,
                    messages,
                  ),
                })
              : null;
          return (
            <div key={window.id} className="flex flex-col gap-0.5" data-quota-window={window.id}>
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-muted-foreground">{window.label}</span>
                <span className="shrink-0 tabular-nums text-foreground">
                  {gt("{percent}% left", { percent: window.remainingPercent })}
                </span>
              </div>
              <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn("h-full rounded-full", TONE_BAR_CLASSES[window.tone])}
                  style={{ width: `${Math.max(0, Math.min(100, window.remainingPercent))}%` }}
                />
              </div>
              {resetLabel ? <span className="text-muted-foreground/80">{resetLabel}</span> : null}
            </div>
          );
        })}
      </div>

      {badge.isStale ? (
        <span className="text-muted-foreground/80">{gt("Quota snapshot may be stale")}</span>
      ) : null}
    </div>
  );
}

export function ModelQuotaPill(props: {
  readonly badge: ModelQuotaBadgeData;
  readonly now?: number;
}) {
  const gt = useGT();
  const { badge, now } = props;
  const label = gt("{percent}% remaining ({window})", {
    percent: badge.remainingPercent,
    window: badge.windowLabel,
  });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-model-quota-badge="true"
            data-quota-tone={badge.tone}
            data-quota-stale={badge.isStale ? "true" : undefined}
            aria-label={label}
            className={cn(
              "inline-flex h-4.5 shrink-0 items-center gap-1 rounded border px-1.25 text-xs tabular-nums leading-none",
              TONE_PILL_CLASSES[badge.tone],
              badge.isStale && "opacity-70",
            )}
          />
        }
      >
        <span
          aria-hidden="true"
          className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT_CLASSES[badge.tone])}
        />
        <span>{badge.remainingPercent}%</span>
        {badge.isPooled ? (
          <span className="text-muted-foreground">×{badge.pooledAccountCount}</span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="top" align="end">
        <QuotaWindowsTooltipBody badge={badge} {...(now !== undefined ? { now } : {})} />
      </TooltipPopup>
    </Tooltip>
  );
}

export function ModelPickerSidebarQuotaDot(props: { readonly badge: ModelQuotaBadgeData }) {
  return (
    <span
      aria-hidden="true"
      data-provider-quota-dot="true"
      data-quota-tone={props.badge.tone}
      className={cn(
        "pointer-events-none absolute top-1 right-1 z-40 size-2 rounded-full ring-1 ring-popover",
        TONE_DOT_CLASSES[props.badge.tone],
        props.badge.isStale && "opacity-65",
      )}
    />
  );
}

export function ModelPickerSidebarQuotaTooltip(props: {
  readonly providerLabel: string;
  readonly badge: ModelQuotaBadgeData;
  readonly now?: number;
}) {
  return (
    <QuotaWindowsTooltipBody
      badge={props.badge}
      {...(props.now !== undefined ? { now: props.now } : {})}
      heading={props.providerLabel}
    />
  );
}

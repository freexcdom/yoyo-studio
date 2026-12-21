import type { ReactNode } from "react";
import { useGT, useMessages } from "gt-react";
import { snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";

import { useNowMinute } from "../../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { InlineButton } from "../ui/button";

export function ThreadStatusLine(props: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly actionLabel: string;
  readonly actionDisabled?: boolean;
  readonly onAction: () => void;
  readonly timestamp?: string | null;
  readonly relativeStatus?: "snoozed" | "settled";
}) {
  const gt = useGT();
  const messages = useMessages();
  const minute = useNowMinute(Boolean(props.timestamp));
  const now = `${minute}:00.000Z`;
  const wake =
    props.relativeStatus === "snoozed" &&
    props.timestamp &&
    Date.parse(props.timestamp) > Date.parse(now)
      ? snoozeWakeLabel(props.timestamp, { now }, messages)
      : null;
  const label = wake
    ? gt("Snoozed, {remaining} left", { remaining: wake })
    : props.relativeStatus === "settled" && props.timestamp
      ? gt("Settled {time}", {
          time: formatRelativeTimeLabel(props.timestamp, undefined, messages),
        })
      : props.label;
  return (
    <div
      data-chat-thread-status-line="true"
      className="mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-1.5 px-1 pb-2 text-muted-foreground text-xs [&_svg]:size-3.5 [&_svg]:shrink-0"
    >
      {props.icon}
      <span className="min-w-0 truncate">{label}</span>
      <span aria-hidden="true">·</span>
      <InlineButton disabled={props.actionDisabled} onClick={props.onAction}>
        {props.actionLabel}
      </InlineButton>
    </div>
  );
}

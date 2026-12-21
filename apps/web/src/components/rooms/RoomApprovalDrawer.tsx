import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon, ExternalLinkIcon, ShieldAlertIcon, XIcon } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

import { ComposerPendingApprovalActions } from "~/components/chat/ComposerPendingApprovalActions";
import { Button } from "~/components/ui/button";
import { getClientSettings } from "~/hooks/useSettings";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import type { RoomMemberLiveInfo } from "~/state/rooms/types";
import { hasNotificationSound, playUiFeedbackSound } from "~/threadNotifications";
import type { ResolvedCharacterVisual } from "./characterIdentity";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";

const playApprovalClick = () =>
  void playUiFeedbackSound("click", () =>
    hasNotificationSound(getClientSettings().notificationMode),
  );

export interface RoomApprovalDrawerProps {
  readonly id: string;
  readonly member: RoomMemberLiveInfo;
  readonly isRoomLeader?: boolean | undefined;
  readonly memberVisual?: ResolvedCharacterVisual | undefined;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
  readonly onClose: () => void;
}

function RoomApprovalRequestBody({
  threadRef,
  approval,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly approval: ThreadPendingApproval;
}) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = approval.responseCapability === "live";

  const handleDecision = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => {
    if (!canRespond || !live || responding || answered) return;
    if (decision === "accept" || decision === "acceptForSession") playApprovalClick();
    setResponding(true);
    setError(null);
    const result = await respond({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, requestId, decision },
    });
    if (result._tag === "Success") {
      // Keep buttons locked until the projection removes this request so double-clicks cannot resubmit.
      setAnswered(true);
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error ? failure.message : gt("Failed to submit approval decision."),
      );
    }
    setResponding(false);
    return result;
  };

  return (
    <>
      <div className="max-h-12 space-y-1.5 overflow-y-auto sm:max-h-32 [@media(max-height:420px)]:max-h-8">
        <pre className="whitespace-pre-wrap break-words rounded-xl border border-border/70 bg-background/90 px-3 py-1.5 font-mono text-2xs text-foreground [@media(max-height:420px)]:py-1">
          {approval.detail || approval.requestKind}
        </pre>
        {approval.reason ? (
          <p className="text-2xs text-muted-foreground">{approval.reason}</p>
        ) : null}
        {!live ? (
          <p className="text-2xs text-warning">
            {gt("Provider process is gone. Interrupt or restart the thread to respond.")}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <ComposerPendingApprovalActions
          presentation="inline"
          requestId={approval.requestId}
          isResponding={responding || answered}
          canRespond={live}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={handleDecision}
        />
      </div>
      {error ? (
        <p role="alert" className="text-2xs text-destructive">
          {error}
        </p>
      ) : null}
    </>
  );
}

export const RoomApprovalDrawer = memo(function RoomApprovalDrawer({
  id,
  member,
  isRoomLeader,
  memberVisual,
  onOpenThread,
  onClose,
}: RoomApprovalDrawerProps) {
  const gt = useGT();
  const threadRef = member.member.ref;
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const approvals = pending?.approvals ?? [];
  const [selectedRequestId, setSelectedRequestId] = useState<RuntimeRequestId | null>(null);
  const panelRef = useRef<HTMLElement>(null);

  // Prefer the selected request, otherwise the first live request so a dead request never blocks live ones.
  const activeApproval =
    (selectedRequestId !== null
      ? approvals.find((entry) => entry.requestId === selectedRequestId)
      : undefined) ??
    approvals.find((entry) => entry.responseCapability === "live") ??
    approvals[0] ??
    null;
  const activeIndex = activeApproval
    ? approvals.findIndex((entry) => entry.requestId === activeApproval.requestId)
    : -1;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening the inline panel moves focus from its trigger to the request and reveals its actions
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    panel.focus({ preventScroll: true });
    panel.scrollIntoView({ block: "nearest" });
  }, []);

  const cycleNextApproval = () => {
    if (approvals.length <= 1 || activeIndex < 0) return;
    const next = approvals[(activeIndex + 1) % approvals.length];
    if (next) setSelectedRequestId(next.requestId);
  };

  return (
    <section
      ref={panelRef}
      id={id}
      aria-label={gt("Approval needed")}
      tabIndex={-1}
      className="shrink-0 border-b border-warning/25 bg-warning-surface/25 px-3 py-1.5 outline-none sm:px-4 sm:py-2 [@media(max-height:420px)]:py-1"
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          !(event.target instanceof Node) ||
          !event.currentTarget.contains(event.target)
        )
          return;
        event.preventDefault();
        onClose();
      }}
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-1.5 rounded-xl border border-warning/25 bg-warning-surface/40 p-2 sm:gap-2 sm:p-2.5 [@media(max-height:420px)]:gap-1 [@media(max-height:420px)]:p-1.5">
        <div className="flex flex-wrap items-center justify-between gap-1.5 sm:gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs sm:gap-2">
            <RoomPelicanAvatar
              memberKey={member.member.key}
              accent={memberVisual?.accent ?? member.member.accent}
              alias={member.member.alias}
              title={member.title}
              isRoomLeader={isRoomLeader}
              characterId={memberVisual?.characterId}
              mirrorX={memberVisual?.mirrorX}
              hueRotateDeg={memberVisual?.hueRotateDeg}
              customAvatarDataUrl={memberVisual?.customAvatarDataUrl}
              restingPose="approval"
              size="sm"
            />
            <ShieldAlertIcon className="size-4 shrink-0 text-warning" />
            <span className="min-w-0 truncate font-semibold text-foreground">
              @{member.member.alias}
            </span>
            <span className="text-muted-foreground">{gt("Approval needed")}</span>
            {approvals.length > 1 && activeIndex >= 0 ? (
              <button
                type="button"
                onClick={cycleNextApproval}
                className="inline-flex items-center gap-0.5 rounded-full border border-warning/35 bg-background/80 px-2 py-0.5 font-mono text-3xs text-foreground tabular-nums transition-colors hover:bg-background focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
              >
                <span>
                  {gt("{position} / {total}", {
                    position: activeIndex + 1,
                    total: approvals.length,
                  })}
                </span>
                <ChevronRightIcon className="size-3" />
              </button>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              size="xs"
              variant="ghost-muted"
              aria-label={gt("Open original thread")}
              onClick={() => onOpenThread(threadRef)}
            >
              <ExternalLinkIcon className="size-3" />
              <span className="hidden sm:inline">{gt("Open original thread")}</span>
            </Button>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              onClick={onClose}
              aria-label={gt("Close approval panel")}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        </div>

        {activeApproval ? (
          <RoomApprovalRequestBody
            key={activeApproval.requestId}
            threadRef={threadRef}
            approval={activeApproval}
          />
        ) : pending === undefined ? (
          <p className="text-2xs text-muted-foreground">{gt("Loading request…")}</p>
        ) : member.hasSubagentApproval ? (
          <p className="text-2xs text-muted-foreground">
            {gt(
              "A subagent of this member is waiting for approval. Open the original thread to review and respond.",
            )}
          </p>
        ) : (
          <p className="text-2xs text-muted-foreground">
            {gt("No pending approvals right now for this member.")}
          </p>
        )}
      </div>
    </section>
  );
});

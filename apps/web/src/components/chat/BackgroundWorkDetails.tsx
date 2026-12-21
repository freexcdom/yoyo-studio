import type {
  EnvironmentId,
  OrchestrationV2PendingBackgroundTask,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react";
import { useId, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useChildThreadInputs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { InlineButton } from "../ui/button";
import { AgentElapsed } from "./AgentElapsed";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";
import { ShellCommandBlock } from "./ShellCommandBlock";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { useThreadNowDisclosure } from "./ThreadNow";

interface BackgroundWorkProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly lineLabel: string | undefined;
}

function resolveBackgroundTask(
  task: OrchestrationV2PendingBackgroundTask,
  props: BackgroundWorkProps,
  streamsOutput: boolean,
) {
  const itemKey = task.nativeItemId ?? task.taskId;
  const item = props.turnItems.findLast((candidate) =>
    task.itemId === undefined
      ? candidate.id === itemKey ||
        candidate.nativeItemRef?.nativeId === itemKey ||
        (task.kind === "subagent" &&
          candidate.type === "subagent" &&
          candidate.subagentId === task.taskId)
      : candidate.id === task.itemId,
  );
  const command = task.command ?? (item?.type === "command_execution" ? item.input : undefined);
  const description = task.description?.trim();
  const agent = task.kind === "subagent" && item?.type === "subagent" ? item : undefined;
  const childThreadId =
    task.kind === "subagent" ? (task.childThreadId ?? agent?.childThreadId) : undefined;
  return {
    task,
    item,
    command,
    description: description && description !== command?.trim() ? description : undefined,
    childThreadId,
    threadId: task.sourceThreadId ?? item?.threadId ?? props.threadId,
    outputItemId:
      streamsOutput && item?.type === "command_execution" && item.status === "running"
        ? item.id
        : undefined,
  };
}

export function BackgroundWorkDetailsTrigger(props: BackgroundWorkProps) {
  const { open, setOpen, panelId } = useThreadNowDisclosure();
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const task = props.tasks.length === 1 ? props.tasks[0] : undefined;
  const only = task ? resolveBackgroundTask(task, props, streamsOutput) : null;
  const repeatsLine =
    !!only &&
    props.lineLabel !== undefined &&
    task?.kind !== "subagent" &&
    (!only.description || only.description === props.lineLabel) &&
    (!only.command || commandDisplayText(only.command) === props.lineLabel);
  const [outputSeenFor, setOutputSeenFor] = useState<TurnItemId | null>(null);
  // Probe a silent command only until it has printed enough to justify showing Details.
  const probedItemId =
    !open && repeatsLine && only.outputItemId !== outputSeenFor ? only.outputItemId : undefined;
  const probe = useEnvironmentQuery<CommandOutputView, unknown>(
    only && probedItemId
      ? orchestrationEnvironment.v2.commandOutput({
          environmentId: props.environmentId,
          input: { threadId: only.threadId, itemId: probedItemId },
        })
      : null,
  );
  if (probedItemId && probe.data?.output.text.length) setOutputSeenFor(probedItemId);

  return (
    <InlineButton
      aria-expanded={open}
      aria-controls={panelId}
      className={
        !open && repeatsLine && (!only.outputItemId || outputSeenFor !== only.outputItemId)
          ? "hidden in-data-text-cut-off:inline-flex"
          : undefined
      }
      onClick={() => setOpen(!open)}
    >
      {open ? <T>Hide</T> : <T>Details</T>}
    </InlineButton>
  );
}

function BackgroundWorkBranchRow({ last, children }: { last: boolean; children: ReactNode }) {
  return (
    <div className="relative ps-6">
      <span
        aria-hidden
        className="pointer-events-none absolute start-2.5 -top-px bottom-0 w-3 text-muted-foreground opacity-45"
      >
        {last ? null : <span className="absolute inset-y-0 start-0 w-px bg-current" />}
        <span className="absolute start-0 top-0 h-[calc(50%+1px)] w-full rounded-es-md border-s border-b border-current" />
      </span>
      {children}
    </div>
  );
}

type PanelProps = BackgroundWorkProps & { readonly onOpenThread: (threadId: ThreadId) => void };

function BackgroundWorkDetailsContent(props: PanelProps & { readonly panelId: string }) {
  const gt = useGT();
  const subagentsId = useId();
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const requests = useChildThreadInputs(scopeThreadRef(props.environmentId, props.threadId));
  const sections = props.tasks.map((task) => resolveBackgroundTask(task, props, streamsOutput));
  const agents = sections
    .filter(({ task }) => task.kind === "subagent")
    .map((row) => ({
      ...row,
      request: requests.find(
        (child) => child.environmentId === props.environmentId && child.id === row.childThreadId,
      ),
    }))
    .sort((left, right) => Number(!!right.request) - Number(!!left.request));
  const tasks = sections.filter(({ task }) => task.kind !== "subagent");

  return (
    <div
      id={props.panelId}
      role="region"
      aria-label={gt("Background work")}
      className="grid grid-rows-[1fr] opacity-100 transition-[grid-template-rows,opacity] duration-200 ease-out starting:grid-rows-[0fr] starting:opacity-0 motion-reduce:transition-none"
    >
      <div className="min-h-0 overflow-hidden">
        <div className="mb-1.5 max-h-96 overflow-y-auto pe-0.5">
          {agents.length > 0 ? (
            <section aria-labelledby={subagentsId}>
              <h3
                id={subagentsId}
                className={cn(
                  "ps-6 text-xs font-medium text-muted-foreground",
                  !tasks.length && "sr-only",
                )}
              >
                {gt("Subagents")}
              </h3>
              {agents.map(({ task, item, childThreadId, description, request }, index) => {
                const title = description ?? item?.title ?? gt("Subagent");
                const status = backgroundWorkHoldsCompletion([task])
                  ? gt("Waiting", { $context: "status of background work" })
                  : gt("Running", { $context: "status of background work" });
                return (
                  <BackgroundWorkBranchRow
                    key={task.taskId}
                    last={index === agents.length - 1 && !tasks.length}
                  >
                    {childThreadId ? (
                      <ThreadDetailsControl
                        part="backgroundAgent"
                        aria-label={request ? undefined : gt("Open subagent: {title}", { title })}
                        onClick={() => props.onOpenThread(childThreadId)}
                      >
                        <span className="truncate">{title}</span>
                        <span className="shrink-0">
                          {request ? (
                            request.hasPendingApprovals ? (
                              <T>Open approval</T>
                            ) : (
                              <T>Open question</T>
                            )
                          ) : (
                            status
                          )}
                        </span>
                      </ThreadDetailsControl>
                    ) : (
                      <div className="flex justify-between gap-2 px-1.5 py-0.5 text-xs text-muted-foreground">
                        <span className="truncate">{title}</span>
                        <span className="shrink-0">{status}</span>
                      </div>
                    )}
                  </BackgroundWorkBranchRow>
                );
              })}
            </section>
          ) : null}
          {tasks.length > 0 ? (
            <section
              aria-label={
                tasks.every(({ task }) => task.kind === "command") ? gt("Commands") : gt("Tasks")
              }
            >
              {tasks.map(({ task, item, command, description, outputItemId, threadId }, index) => {
                const title =
                  description ??
                  (command
                    ? gt("Command", { $context: "title of a background shell command" })
                    : task.kind === "monitor"
                      ? gt("monitor", { $context: "kind of background work" })
                      : gt("background task", { $context: "kind of background work" }));
                return (
                  <BackgroundWorkBranchRow key={task.taskId} last={index === tasks.length - 1}>
                    <div className="space-y-1 px-1.5 py-0.5 text-xs">
                      <div className="flex items-baseline gap-2 text-muted-foreground">
                        <h3 className="font-medium wrap-anywhere">{title}</h3>
                        <span className="shrink-0">
                          {(
                            item ? item.status === "waiting" : backgroundWorkHoldsCompletion([task])
                          )
                            ? gt("Waiting", { $context: "status of background work" })
                            : gt("Running", { $context: "status of background work" })}
                        </span>
                        {item?.startedAt ? (
                          <AgentElapsed
                            compact
                            agent={{
                              status: item.status,
                              startedAt: DateTime.formatIso(item.startedAt),
                              completedAt: null,
                            }}
                          />
                        ) : null}
                      </div>
                      {command || outputItemId ? (
                        <div className="rounded-md border border-border bg-muted/20 px-2 py-1 font-mono whitespace-pre-wrap wrap-anywhere">
                          {command ? <ShellCommandBlock command={command} /> : null}
                          {outputItemId ? (
                            <CommandOutputPanel
                              environmentId={props.environmentId}
                              threadId={threadId}
                              itemId={outputItemId}
                            />
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </BackgroundWorkBranchRow>
                );
              })}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function BackgroundWorkDetailsPanel(props: PanelProps) {
  const { open, panelId } = useThreadNowDisclosure();
  return open ? <BackgroundWorkDetailsContent {...props} panelId={panelId} /> : null;
}

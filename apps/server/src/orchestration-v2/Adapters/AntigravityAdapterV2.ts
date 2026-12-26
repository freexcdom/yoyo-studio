import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type AntigravityRateLimitCooldown,
  type OrchestrationV2ProviderCapabilities,
  type ProviderSetupError,
} from "@t3tools/contracts";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { pullRequestLinkingInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityAppendsSystemPrompt,
  antigravityPermissionDisposition,
  antigravityPermissionMode,
  antigravityRuntimeModeForSessionMode,
  antigravitySteersWithPrompt,
  applyAntigravityAcpModelSelection,
  buildAntigravityPrompt,
  waitForAntigravityProfileMcpServers,
  type AntigravityAcpRuntimeInput,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityPendingReply,
} from "../../provider/acp/AntigravityChildWork.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import {
  extractAntigravityRateLimitCooldown,
  watchAntigravityPromptOutcome,
} from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  antigravityApprovalOptions,
  antigravityToolOutlivesPrompt,
  antigravityCommandOutlivesPrompt,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  extractAntigravityUserInputQuestion,
  makeAntigravityReadRepair,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");

const AntigravityProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

/** Thread variables reach the driver here; `makeAntigravityAcpRuntime` never reads them. */
export type AntigravityAdapterV2RuntimeInput = Omit<
  AntigravityAcpRuntimeInput,
  "spawn" | "childProcessSpawner"
> & {
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly profileMcpLogFile?: string;
};

export interface AntigravityAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly environment?: NodeJS.ProcessEnv;
  readonly makeRuntime: (
    input: AntigravityAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly withProcess: AntigravityAuth["withProcess"];
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterV2Flavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  /** The agent's GEMINI_HOME. Its session logs show turns that ended on an upstream error. */
  readonly profileDirectory?: string;
  /** Optional poll/timeout override for profile MCP readiness checks (defaults to 250ms / 10s). */
  readonly profileMcpWait?: {
    readonly pollInterval?: Duration.Input;
    readonly timeout?: Duration.Input;
  };
  /** Passively notified when an Antigravity turn receives a 429 / quota-exhausted error. */
  readonly onUsageLimitObserved?: (cooldown: AntigravityRateLimitCooldown) => Effect.Effect<void>;
  /** Passively notified when an Antigravity turn finishes without a usage-limit failure. */
  readonly onTurnSucceeded?: () => Effect.Effect<void>;
}

function extractAcpErrorText(cause: unknown): string {
  if (typeof cause === "string") return cause;
  if (cause && typeof cause === "object") {
    const parts: string[] = [];
    if ("errorMessage" in cause && typeof cause.errorMessage === "string") {
      parts.push(cause.errorMessage);
    }
    if ("detail" in cause && typeof cause.detail === "string") {
      parts.push(cause.detail);
    }
    if ("message" in cause && typeof cause.message === "string") {
      parts.push(cause.message);
    }
    if (
      "data" in cause &&
      cause.data &&
      typeof cause.data === "object" &&
      "details" in cause.data &&
      typeof cause.data.details === "string"
    ) {
      parts.push(cause.data.details);
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return "";
}

/**
 * Native subagent tools report no child session ids, so children stay read-only.
 * Only permission prompts carry the launch; NativeChildWorkQuery matches their ids by this text.
 */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  const launches = antigravitySubagentLaunches(toolCall.data.rawInput);
  const launch = launches === undefined ? undefined : describeAntigravitySubagentLaunches(launches);
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      launch?.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    title: launch?.title ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    model: null,
    status,
    childSessionId: null,
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
  };
};

interface AntigravityFlavorServices {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
}

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterV2Options & AntigravityFlavorServices,
): AcpAdapterV2Flavor {
  const { profileDirectory } = options;
  let selectedModel: string | null = null;
  const antigravityClientFileRoots = (cwd: string | null) =>
    cwd === null ? [options.host.paths.attachmentsDir] : [cwd, options.host.paths.attachmentsDir];
  const makeRuntime = Effect.fn("AntigravityAdapterV2.makeRuntime")(
    function* (input: AcpAdapterV2RuntimeInput) {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const profileMcpLogFile =
        profileDirectory === undefined
          ? undefined
          : options.path.join(
              profileDirectory,
              "antigravity-acp",
              "log",
              `acp-server-t3-${yield* options.random.uuidV4()}.log`,
            );
      let profileMcpReady = false;
      let cancelGeneration = 0;
      const profileMcpWaitCancels = new Set<Deferred.Deferred<void>>();
      // FIFO dispatch gate: ensures concurrent prompts (e.g. initial prompt + early steer) share
      // a singleflight MCP check and dispatch to runtime.prompt strictly in submission order.
      // Released as soon as inner dispatched settles, so streaming turns never block later steers.
      const promptDispatchGate = yield* Semaphore.make(1);
      const cancelProfileMcpWaits = Effect.suspend(() => {
        cancelGeneration += 1;
        const waiters = [...profileMcpWaitCancels];
        profileMcpWaitCancels.clear();
        return Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), {
          discard: true,
        });
      });
      yield* Scope.addFinalizer(scope, cancelProfileMcpWaits);
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
          options.makeRuntime({
            ...input,
            ...(profileMcpLogFile === undefined ? {} : { profileMcpLogFile }),
            clientFileReads: true,
            sessionSystemPromptAppend: pullRequestLinkingInstructions(input.t3Subagent),
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      // Served reads are reported from the read handler, so they take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
      return {
        ...runtime,
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            handler(request, context).pipe(
              Effect.onExit((exit) => {
                const served = reads.attempted(request.path, Exit.isSuccess(exit));
                if (served === undefined || projectUpdate === undefined) return Effect.void;
                return updates
                  .withPermit(
                    projectUpdate({
                      sessionId: served.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: served.toolCallId,
                        status: "completed",
                      },
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        cancel: cancelProfileMcpWaits.pipe(Effect.andThen(runtime.cancel)),
        prompt: Effect.fn("AntigravityAdapterV2.prompt")(function* (
          payload: Parameters<typeof runtime.prompt>[0],
          promptOptions?: Parameters<typeof runtime.prompt>[1],
        ) {
          const generation = cancelGeneration;
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* restore(promptDispatchGate.take(1));
              let gateReleased = false;
              const releaseGateOnce = Effect.suspend(() => {
                if (gateReleased) return Effect.void;
                gateReleased = true;
                return promptDispatchGate.release(1);
              });
              let dispatchWatcher: Fiber.Fiber<void, never> | undefined;
              const innerDispatched = yield* Deferred.make<void>();
              const settleCancelled = () =>
                promptOptions?.dispatched === undefined
                  ? Effect.succeed({ stopReason: "cancelled" as const })
                  : Deferred.succeed(promptOptions.dispatched, undefined).pipe(
                      Effect.as({ stopReason: "cancelled" as const }),
                    );
              return yield* Effect.gen(function* () {
                const beforeDispatch = promptOptions?.beforeDispatch;
                if (cancelGeneration !== generation) {
                  return yield* settleCancelled();
                }
                if (
                  !profileMcpReady &&
                  profileDirectory !== undefined &&
                  profileMcpLogFile !== undefined
                ) {
                  const stopped = yield* Deferred.make<void>();
                  profileMcpWaitCancels.add(stopped);
                  const waitOutcome = yield* restore(
                    waitForAntigravityProfileMcpServers(
                      profileDirectory,
                      profileMcpLogFile,
                      options.profileMcpWait,
                    ).pipe(
                      Effect.provideService(FileSystem.FileSystem, options.fileSystem),
                      Effect.provideService(Path.Path, options.path),
                      Effect.raceFirst(
                        Deferred.await(stopped).pipe(Effect.as("cancelled" as const)),
                      ),
                    ),
                  ).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        profileMcpWaitCancels.delete(stopped);
                      }),
                    ),
                  );
                  if (waitOutcome === "ready") {
                    profileMcpReady = true;
                  }
                  if (waitOutcome === "cancelled" || cancelGeneration !== generation) {
                    return yield* settleCancelled();
                  }
                }
                if (cancelGeneration !== generation) {
                  return yield* settleCancelled();
                }
                reads.reset();
                dispatchWatcher = yield* Effect.interruptible(Deferred.await(innerDispatched)).pipe(
                  Effect.andThen(
                    Effect.uninterruptible(
                      Effect.gen(function* () {
                        if (promptOptions?.dispatched !== undefined) {
                          yield* Deferred.succeed(promptOptions.dispatched, undefined);
                        }
                        yield* releaseGateOnce;
                      }),
                    ),
                  ),
                  Effect.forkChild({ startImmediately: true }),
                );
                if (beforeDispatch !== undefined) {
                  const response = yield* restore(beforeDispatch);
                  if (cancelGeneration !== generation) {
                    return yield* settleCancelled();
                  }
                  if (response !== undefined) return response;
                }
                return yield* restore(
                  runtime.prompt(payload, { ...promptOptions, dispatched: innerDispatched }).pipe(
                    Effect.tapError((cause) => {
                      if (options.onUsageLimitObserved === undefined) return Effect.void;
                      const errorText = extractAcpErrorText(cause);
                      if (!errorText) return Effect.void;
                      return DateTime.now.pipe(
                        Effect.flatMap((now) => {
                          const cooldown = extractAntigravityRateLimitCooldown(errorText, now);
                          if (cooldown === undefined) return Effect.void;
                          return options.onUsageLimitObserved!({
                            observedAt: DateTime.formatIso(now),
                            resetAt: cooldown.resetAt,
                            code: cooldown.code,
                            message: cooldown.message,
                            model: selectedModel,
                            instanceId: options.instanceId,
                          });
                        }),
                      );
                    }),
                  ),
                );
              }).pipe(
                Effect.ensuring(
                  Effect.gen(function* () {
                    if (
                      promptOptions?.dispatched !== undefined &&
                      (yield* Deferred.isDone(innerDispatched))
                    ) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (dispatchWatcher !== undefined) {
                      yield* Fiber.interrupt(dispatchWatcher);
                    }
                    yield* releaseGateOnce;
                  }),
                ),
              );
            }),
          );
        }),
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) =>
            updates.withPermit(handler(reads.repair(notification))),
          );
        },
        start: () =>
          runtime
            .start()
            .pipe(
              Effect.tap(
                (started) => options.onSessionStarted?.(started, input.cwd) ?? Effect.void,
              ),
            ),
      } satisfies typeof runtime;
    },
    Effect.provideService(SecureRandom.SecureRandom, options.random),
    Effect.mapError((cause): EffectAcpErrors.AcpError =>
      cause._tag === "ProviderSetupError"
        ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
        : cause,
    ),
  );

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    capabilities: AntigravityProviderCapabilitiesV2,
    supportsNativeGoals: options.supportsNativeGoals ?? Effect.succeed(false),
    // Agents that advertise HTTP MCP skip the stdio bridge process; others keep stdio.
    mcpOverHttp: true,
    mcpToolExposure: "compact",
    sessionCarriesPullRequestLinking: antigravityAppendsSystemPrompt,
    makeRuntime,
    buildAttachmentPrompt: ({ text, attachments, resolveAttachmentPath, promptCapabilities }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        resolveAttachmentPath,
        promptCapabilities,
      }).pipe(
        Effect.map((blocks) => (text.trim() ? blocks.slice(1) : blocks)),
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),
    // Loading history replays tool calls; resume avoids replay.
    preferResumeSession: true,
    maxRuntimeAgeBeforeTurn: "50 minutes",
    emptyReplyFailure: makeProviderFailure({
      class: "provider_error",
      code: "ACP_EMPTY_REPLY",
      message:
        "Antigravity returned no reply after recovery. Check your Antigravity sign-in in Settings, then send your message again.",
      retryable: true,
    }),
    // agy auto-resumes interrupted sessions during startup before session/resume attaches T3 MCP;
    // cancelling before the restart continuation keeps MCP tools bound to the resumed turn.
    cancelResumedSessionBeforeRestartContinuation: true,
    subagentsIdleOnTurnCompletion: true,
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    toolOutlivesPrompt: antigravityToolOutlivesPrompt,
    // agy sometimes loses the terminal update or wake for a background command, which would
    // hold the turn in Working forever. 30 minutes still leaves long commands room.
    postSettleCommandHold: {
      timeout: "30 minutes",
      isCommand: antigravityCommandOutlivesPrompt,
    },
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // Recycle agy on explicit Stop so an off-by-one/wedged prompt cannot poison later turns.
    restartRuntimeAfterInterrupt: true,
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    steersWithPrompt: antigravitySteersWithPrompt,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    ...(options.onTurnSucceeded === undefined ? {} : { onTurnCompleted: options.onTurnSucceeded }),
    applyModelSelection: Effect.fn("AntigravityAdapterV2.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      const defaultModel = yield* options.defaultModel;
      const requestedModel =
        modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model;
      selectedModel = requestedModel ?? defaultModel ?? null;
      return yield* applyAntigravityAcpModelSelection({
        runtime,
        model: requestedModel,
        defaultModel,
        mapError: (cause) => cause,
      });
    }),
    sessionModeForPolicy: (policy) => antigravityPermissionMode(policy.runtimeMode),
    runtimeModeForSessionMode: antigravityRuntimeModeForSessionMode,
    clientFileSystem: {
      readTextFile: (request, cwd) =>
        readAntigravityClientTextFile({
          fileSystem: options.fileSystem,
          path: options.path,
          allowedRoots: antigravityClientFileRoots(cwd),
          request,
        }),
    },
    permissionDisposition: antigravityPermissionDisposition,
    approvalOptions: antigravityApprovalOptions,
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    requiresSignIn: isAntigravitySignInRequiredError,
    checksVersionAtHandshake: true,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "15 minutes",
    reportsPerTurnPromptUsage: true,
    geminiPromptUsage: true,
    ...(profileDirectory === undefined
      ? {}
      : {
          // Verify silent prompts shortly after usage_update closes a reply instead of waiting 15m.
          unsettledReplyVerifyGrace: "10 seconds",
          watchPromptOutcome: (sessionId: string) =>
            watchAntigravityPromptOutcome(profileDirectory, sessionId).pipe(
              Effect.map((check) => {
                const reportedUsageLimitKeys = new Set<string>();
                return (
                  result: Parameters<typeof check>[0],
                  checkOptions?: Parameters<typeof check>[1],
                ) =>
                  check(result, checkOptions).pipe(
                    Effect.tap((outcome: Effect.Success<ReturnType<typeof check>>) => {
                      if (typeof outcome === "object" && outcome.failure.class === "usage_limit") {
                        if (options.onUsageLimitObserved === undefined) return Effect.void;
                        const dedupeKey =
                          outcome.errorStepIndex !== undefined
                            ? `step:${outcome.errorStepIndex}`
                            : `refusal:${outcome.failure.code ?? ""}:${outcome.failure.resetAt ?? ""}:${outcome.failure.message}`;
                        if (reportedUsageLimitKeys.has(dedupeKey)) return Effect.void;
                        reportedUsageLimitKeys.add(dedupeKey);
                        return DateTime.now.pipe(
                          Effect.flatMap((now) =>
                            options.onUsageLimitObserved!({
                              observedAt: DateTime.formatIso(now),
                              resetAt: outcome.failure.resetAt ?? null,
                              code: outcome.failure.code ?? null,
                              message: outcome.failure.message,
                              model: selectedModel,
                              instanceId: options.instanceId,
                            }),
                          ),
                        );
                      }
                      return Effect.void;
                    }),
                  );
              }),
            ),
          subagentsOutlivingPrompt: ({ sessionId, nativeTaskIds }) =>
            readAntigravityChildrenAtWork({
              profileDirectory,
              rootSessionId: sessionId,
              toolCallIds: nativeTaskIds,
            }).pipe(Effect.orElseSucceed(() => undefined)),
          outlivingSubagentsAtWork: ({ sessionId }) =>
            readAntigravityChildrenAtWork({
              profileDirectory,
              rootSessionId: sessionId,
            }).pipe(Effect.orElseSucceed(() => undefined)),
          hasPendingReply: (sessionId: string) =>
            readAntigravityPendingReply({
              profileDirectory,
              sessionId,
            }).pipe(Effect.orElseSucceed(() => undefined)),
        }),
  };
}

export const makeAntigravityAdapterV2 = Effect.fn("makeAntigravityAdapterV2")(function* (
  options: AntigravityAdapterV2Options,
) {
  const services: AntigravityFlavorServices = {
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
  };
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});

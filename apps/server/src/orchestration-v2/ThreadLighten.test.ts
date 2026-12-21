// @effect-diagnostics nodeBuiltinImport:off - Windows creates directory junctions in isolation tests without symlink privilege.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  ContextTransferId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  PlanId,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as RoleProfileService from "../roles/RoleProfileService.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  activeContextItemCount,
  AUTO_LIGHTEN_HANDOFF_MAX_CHARS,
  buildAutoLightenHandoffSummary,
  buildAutoLightenPrompt,
  indexScheduledFreshMessageIds,
  evaluateThreadAutoLightenCandidate,
  makeAutoLightenCommandId,
  makeAutoLightenMessageId,
  parseAutoLightenTargetRunId,
  selectRecentHandoffRunIds,
  type ThreadLightenProjection,
} from "./ThreadLighten.ts";
import * as ThreadLightenService from "./ThreadLightenService.ts";

const NOW_MS = Date.parse("2026-12-14T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offsetMs = 0) => DateTime.makeUnsafe(NOW_MS + offsetMs);

const THREAD_ID = ThreadId.make("thread-long-1");
const PROJECT_ID = ProjectId.make("project-1");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const PROVIDER_THREAD_ID = ProviderThreadId.make("provider-thread-1");
const NODE_ID = NodeId.make("root-node-1");
const MODEL_SELECTION: ModelSelection = { instanceId: INSTANCE_ID, model: "gpt-6.2-sol" };

function makeRun(ordinal: number, overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  const id = overrides.id ?? RunId.make(`run-${ordinal}`);
  const userMessageId = overrides.userMessageId ?? MessageId.make(`msg-user-${ordinal}`);
  return {
    id,
    threadId: THREAD_ID,
    ordinal,
    providerInstanceId: INSTANCE_ID,
    modelSelection: MODEL_SELECTION,
    providerThreadId: PROVIDER_THREAD_ID,
    userMessageId,
    rootNodeId: NODE_ID,
    activeAttemptId: null,
    status: "completed",
    requestedAt: at(-MINUTE_MS),
    startedAt: at(-MINUTE_MS),
    completedAt: at(),
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function makeTurnItem(
  ordinal: number,
  runId: RunId | null,
  overrides: {
    readonly status?: OrchestrationV2TurnItem["status"];
    readonly messageId?: MessageId;
    readonly scheduledTaskId?: ScheduledTaskId;
  } = {},
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`item-${runId ?? "runless"}-${ordinal}`),
    threadId: THREAD_ID,
    runId,
    nodeId: NODE_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: overrides.status ?? "completed",
    title: null,
    startedAt: at(-MINUTE_MS),
    completedAt: at(),
    updatedAt: at(),
    createdBy: "user",
    creationSource: "web",
    type: "user_message",
    messageId: overrides.messageId ?? MessageId.make(`msg-${ordinal}`),
    inputIntent: "turn_start",
    text: `Message ${ordinal}`,
    attachments: [],
    ...(overrides.scheduledTaskId !== undefined
      ? { scheduledTaskId: overrides.scheduledTaskId }
      : {}),
  };
}

function makeMessage(
  index: number,
  runId: RunId | null,
  role: "user" | "assistant",
  text: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(`msg-${role}-${index}`),
    threadId: THREAD_ID,
    runId,
    nodeId: NODE_ID,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: "web",
    createdAt: at(-MINUTE_MS + index * 1000),
    updatedAt: at(-MINUTE_MS + index * 1000),
    ...overrides,
  };
}

function makeTurnItemsForRun(
  runId: RunId | null,
  count: number,
  startOrdinal = 1,
): OrchestrationV2TurnItem[] {
  const items: OrchestrationV2TurnItem[] = [];
  for (let i = 0; i < count; i += 1) {
    items.push(makeTurnItem(startOrdinal + i, runId));
  }
  return items;
}

function makeProjection(
  input: {
    readonly itemCount?: number;
    readonly runlessCount?: number;
    readonly worktreePath?: string | null;
    readonly branch?: string | null;
  } = {},
): { -readonly [K in keyof ThreadLightenProjection]: ThreadLightenProjection[K] } {
  const run1 = makeRun(1);
  const itemCount = input.itemCount ?? 3_000;
  const runlessCount = input.runlessCount ?? 0;
  const turnItems = [
    ...makeTurnItemsForRun(run1.id, itemCount, 1),
    ...makeTurnItemsForRun(null, runlessCount, itemCount + 1),
  ];

  return {
    thread: {
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Standing Engineering Thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: INSTANCE_ID,
      modelSelection: MODEL_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch:
        input.branch === undefined
          ? GitRefName.make("feat/group-chat")
          : input.branch
            ? GitRefName.make(input.branch)
            : null,
      worktreePath: input.worktreePath ?? null,
      activeProviderThreadId: PROVIDER_THREAD_ID,
      lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-10 * MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [run1],
    messages: [
      makeMessage(1, run1.id, "user", "Ship Wave 43B auto-lighten guard cleanly."),
      makeMessage(
        2,
        run1.id,
        "assistant",
        "Implemented ThreadLightenService with 60s idle settle window.",
      ),
    ],
    turnItems,
    providerThreads: [
      {
        id: PROVIDER_THREAD_ID,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: INSTANCE_ID,
        providerSessionId: null,
        appThreadId: THREAD_ID,
        ownerNodeId: NODE_ID,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-10 * MINUTE_MS),
        updatedAt: at(),
      },
    ],
    runtimeRequests: [],
    contextTransfers: [],
    subagents: [],
    plans: [],
    hasActionableProposedPlan: false,
    blockedOnThreadWait: false,
    hasUnsettledCheckpointCapture: false,
  };
}

function makeShell(
  projection: ThreadLightenProjection,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    providerInstanceId: projection.thread.providerInstanceId,
    modelSelection: projection.thread.modelSelection,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    lineage: projection.thread.lineage,
    forkedFrom: projection.thread.forkedFrom,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    latestRunId: projection.runs.at(-1)?.id ?? null,
    activeRunId: null,
    blockedOnThreadWait: projection.blockedOnThreadWait ?? false,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: at(),
    hasActionableProposedPlan: projection.hasActionableProposedPlan ?? false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [INSTANCE_ID],
    itemCount: projection.turnItems.length,
    visibleItemCount: projection.turnItems.length,
    createdAt: projection.thread.createdAt,
    updatedAt: projection.thread.updatedAt,
    archivedAt: projection.thread.archivedAt,
    settledOverride: projection.thread.settledOverride,
    settledAt: projection.thread.settledAt,
    deletedAt: projection.thread.deletedAt,
    ...(projection.thread.snoozedUntil !== undefined
      ? { snoozedUntil: projection.thread.snoozedUntil }
      : {}),
    ...overrides,
  };
}

function summarizeRunItemCounts(projection: Pick<ThreadLightenProjection, "turnItems">): {
  readonly runItemCounts: ReadonlyMap<RunId, number>;
  readonly runlessItemCount: number;
} {
  const runItemCounts = new Map<RunId, number>();
  let runlessItemCount = 0;
  for (const item of projection.turnItems) {
    if (item.runId === null) {
      runlessItemCount += 1;
    } else {
      runItemCounts.set(item.runId, (runItemCounts.get(item.runId) ?? 0) + 1);
    }
  }
  return { runItemCounts, runlessItemCount };
}

function makeMockProjectionStore(
  projection: ThreadLightenProjection,
  options?: {
    readonly shell?: OrchestrationV2ThreadShell;
    readonly onGetThreadRecords?: (
      fields: ReadonlyArray<ProjectionStore.ProjectionRecordField>,
      filter?: ProjectionStore.ProjectionRecordFilter,
    ) => void;
  },
) {
  const shell = options?.shell ?? makeShell(projection);
  const counts = summarizeRunItemCounts(projection);
  const messagesById = new Map(projection.messages.map((message) => [message.id, message]));

  return Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadShell: () => Effect.succeed(shell),
    getThreadRunItemCounts: () => Effect.succeed(counts),
    getScheduledFreshMessageIds: () => Effect.succeed(indexScheduledFreshMessageIds(projection)),
    getMessagesById: (_threadId, messageIds) =>
      Effect.sync(() => {
        const result = new Map<MessageId, OrchestrationV2ConversationMessage>();
        for (const id of messageIds) {
          const match = messagesById.get(id);
          if (match !== undefined) result.set(id, match);
        }
        return result;
      }),
    getThreadRecords: ((_threadId, fields, filter) => {
      options?.onGetThreadRecords?.(fields, filter);
      const turnItems =
        filter?.turnItemStatuses === undefined
          ? projection.turnItems
          : projection.turnItems.filter((item) => filter.turnItemStatuses!.includes(item.status));
      const messages = projection.messages.filter((message) => {
        if (filter?.messageRoles !== undefined && !filter.messageRoles.includes(message.role)) {
          return false;
        }
        if (
          filter?.messageRunIds !== undefined &&
          (message.runId === null || !filter.messageRunIds.includes(message.runId))
        ) {
          return false;
        }
        return true;
      });
      return Effect.succeed({
        ...projection,
        turnItems,
        messages,
      } as never);
    }) as ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"],
  });
}

function makeMockProjectStore(workspaceRoot?: string) {
  return Layer.mock(ProjectStore.ProjectStoreV2)({
    get: () =>
      Effect.succeed(
        workspaceRoot === undefined
          ? Option.none()
          : Option.some({
              projectId: PROJECT_ID,
              title: "Test Project",
              hasCustomTitle: false,
              workspaceRoot,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: IsoDateTime.make("2026-12-14T11:00:00.000Z"),
              updatedAt: IsoDateTime.make("2026-12-14T11:00:00.000Z"),
              deletedAt: null,
            }),
      ),
  });
}

function makeRealOrchestratorTestLayer(
  initialSettings?: Partial<ServerSettings>,
  options?: {
    readonly useFileBackedSettings?: boolean;
    readonly onAdapterCapabilities?: () => Effect.Effect<void>;
  },
) {
  const layerPlatformTest = Layer.merge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.die("unused title link"),
    }),
  );
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-orchestration-v2-thread-lighten-",
  });
  const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerServerConfig),
    Layer.provide(layerPlatformTest),
  );
  const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
    Layer.provide(layerVcsDriverRegistryTest),
  );
  const driver = ProviderDriverKind.make("codex");
  const orchestrationAdapter = {
    instanceId: INSTANCE_ID,
    driver,
    getCapabilities: () =>
      (options?.onAdapterCapabilities?.() ?? Effect.void).pipe(
        Effect.as(CodexProviderCapabilitiesV2),
      ),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("sessions are not used by thread-lighten orchestrator tests"),
  } as ProviderAdapter.ProviderAdapterV2["Service"];
  const providerInstance = {
    instanceId: INSTANCE_ID,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
    displayName: "Codex test",
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter,
    textGeneration: {} as ProviderInstance["textGeneration"],
  } satisfies ProviderInstance;
  const layerTestProviderInstanceRegistry = Layer.merge(
    ModelManifest.layerTest,
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  );
  const layerSqlite = Layer.fresh(SqlitePersistence.layerMemory);
  const layerSettings: Layer.Layer<ServerSettingsService.ServerSettingsService> =
    options?.useFileBackedSettings === true
      ? ServerSettingsService.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(layerSqlite),
          Layer.provide(layerServerConfig),
          Layer.provide(layerPlatformTest),
          Layer.orDie,
        )
      : ServerSettingsService.layerTest(initialSettings).pipe(Layer.orDie);

  return Layer.mergeAll(
    RuntimeLayer.layer,
    RuntimeLayer.layerEventSink,
    ThreadCommandExecutor.layer,
    EffectOutbox.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
  ).pipe(
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
        peek: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        request: () => Effect.void,
        readRepositoryIdentity: () => Effect.succeed(null),
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        invalidate: () => Effect.void,
        refreshRepositoryIdentity: () => Effect.void,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provideMerge(layerSettings),
    Layer.provide(layerSqlite),
    Layer.provide(layerCheckpointStoreTest),
    Layer.provideMerge(layerServerConfig),
    Layer.provide(layerTestProviderInstanceRegistry),
    Layer.provideMerge(layerPlatformTest),
  );
}

describe("ThreadLighten pure eligibility & summary", () => {
  it("parses auto-lighten target run IDs safely even when threadId and runId contain colons", () => {
    const colonThreadId = ThreadId.make("thread:workspace:42");
    const colonRunId = RunId.make("run:thread:workspace:42:ordinal:7");
    const msgId = makeAutoLightenMessageId(colonThreadId, colonRunId);
    expect(parseAutoLightenTargetRunId(colonThreadId, msgId)).toBe(colonRunId);
    expect(parseAutoLightenTargetRunId(ThreadId.make("other-thread"), msgId)).toBeNull();
    expect(
      parseAutoLightenTargetRunId(colonThreadId, MessageId.make(`auto-lighten:${colonThreadId}:`)),
    ).toBeNull();
  });

  it("enforces the exact threshold boundary (< threshold skips, >= threshold qualifies)", () => {
    const below = makeProjection({ itemCount: 2_999 });
    expect(evaluateThreadAutoLightenCandidate(below, DEFAULT_SERVER_SETTINGS, NOW_MS)).toBeNull();

    const exact = makeProjection({ itemCount: 3_000 });
    expect(evaluateThreadAutoLightenCandidate(exact, DEFAULT_SERVER_SETTINGS, NOW_MS)).toEqual({
      runId: RunId.make("run-1"),
      activeContextItemCount: 3_000,
      boundaryOrdinal: 0,
    });
  });

  it("recounts strictly from contextBoundaryOrdinal after freshContext to prevent infinite loops", () => {
    const run1 = makeRun(1);
    const lightenRun = makeRun(2, {
      userMessageId: makeAutoLightenMessageId(THREAD_ID, run1.id),
      freshContext: true,
    });
    const run3 = makeRun(3);
    const projection = makeProjection({ itemCount: 0 });
    projection.runs = [run1, lightenRun, run3];
    // 3,500 historical items before boundary + 200 runless items + 40 post-boundary items
    projection.turnItems = [
      ...makeTurnItemsForRun(run1.id, 3_500, 1),
      ...makeTurnItemsForRun(null, 200, 3_501),
      ...makeTurnItemsForRun(lightenRun.id, 2, 3_701),
      ...makeTurnItemsForRun(run3.id, 38, 3_703),
    ];

    expect(activeContextItemCount(projection)).toBe(40);
    expect(
      evaluateThreadAutoLightenCandidate(projection, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    // Once post-boundary runs accumulate to threshold again, the next cycle qualifies cleanly.
    const run4 = makeRun(4);
    projection.runs = [...projection.runs, run4];
    projection.turnItems = [...projection.turnItems, ...makeTurnItemsForRun(run4.id, 2_960, 4_000)];
    expect(activeContextItemCount(projection)).toBe(3_000);
    expect(evaluateThreadAutoLightenCandidate(projection, DEFAULT_SERVER_SETTINGS, NOW_MS)).toEqual(
      {
        runId: run4.id,
        activeContextItemCount: 3_000,
        boundaryOrdinal: 2,
      },
    );
  });

  it("excludes scheduled fresh_session side runs from active count, summary, and latestRun triggers", () => {
    const run1 = makeRun(1);
    const scheduledFresh = makeRun(2, {
      userMessageId: MessageId.make("scheduled-msg-2"),
      freshContext: true,
    });
    const projectionWhenScheduledLatest = makeProjection({ itemCount: 0 });
    projectionWhenScheduledLatest.runs = [run1, scheduledFresh];
    projectionWhenScheduledLatest.turnItems = [
      ...makeTurnItemsForRun(run1.id, 3_000, 1),
      makeTurnItem(3_001, scheduledFresh.id, {
        messageId: scheduledFresh.userMessageId,
        scheduledTaskId: ScheduledTaskId.make("sched-1"),
      }),
    ];
    // Scheduled fresh_session side run is excluded from main count and never triggers main reset.
    expect(activeContextItemCount(projectionWhenScheduledLatest)).toBe(3_000);
    expect(
      evaluateThreadAutoLightenCandidate(
        projectionWhenScheduledLatest,
        DEFAULT_SERVER_SETTINGS,
        NOW_MS,
      ),
    ).toBeNull();

    // Once a subsequent normal run completes, main boundary stays 0 and runless items are included.
    const run3 = makeRun(3);
    const projection = makeProjection({ itemCount: 0 });
    projection.runs = [run1, scheduledFresh, run3];
    projection.messages = [
      makeMessage(1, run1.id, "user", "Main conversation task"),
      makeMessage(2, scheduledFresh.id, "user", "Scheduled side task text"),
      makeMessage(3, run3.id, "assistant", "Main conversation completed"),
    ];
    projection.turnItems = [
      ...makeTurnItemsForRun(run1.id, 2_900, 1),
      makeTurnItem(2_901, scheduledFresh.id, {
        messageId: scheduledFresh.userMessageId,
        scheduledTaskId: ScheduledTaskId.make("sched-1"),
      }),
      ...makeTurnItemsForRun(run3.id, 50, 2_902),
      ...makeTurnItemsForRun(null, 50, 2_952),
    ];

    expect(activeContextItemCount(projection)).toBe(3_000);
    expect(evaluateThreadAutoLightenCandidate(projection, DEFAULT_SERVER_SETTINGS, NOW_MS)).toEqual(
      {
        runId: run3.id,
        activeContextItemCount: 3_000,
        boundaryOrdinal: 0,
      },
    );
    const summary = buildAutoLightenHandoffSummary(projection);
    expect(summary).toContain("Main conversation completed");
    expect(summary).not.toContain("Scheduled side task text");
  });

  it("evaluates 3,501 items with 500 scheduled fresh_session runs in O(R) without quadratic turnItem scans", () => {
    const run1 = makeRun(1);
    const scheduledRuns: OrchestrationV2Run[] = [];
    const scheduledMessages: OrchestrationV2ConversationMessage[] = [];
    const scheduledTurnItems: OrchestrationV2TurnItem[] = [];
    const runItemCounts = new Map<RunId, number>([[run1.id, 3_000]]);

    for (let index = 0; index < 500; index += 1) {
      const ordinal = index + 2;
      const userMessageId = MessageId.make(`sched-msg-${ordinal}`);
      const run = makeRun(ordinal, { userMessageId, freshContext: true });
      scheduledRuns.push(run);
      runItemCounts.set(run.id, 1);
      scheduledMessages.push(
        makeMessage(ordinal, run.id, "user", `Scheduled ping ${ordinal}`, {
          id: userMessageId,
          scheduledTaskId: ScheduledTaskId.make("sched-periodic"),
        }),
      );
      scheduledTurnItems.push(
        makeTurnItem(3_001 + index, run.id, {
          messageId: userMessageId,
          scheduledTaskId: ScheduledTaskId.make("sched-periodic"),
        }),
      );
    }

    const latestRun = makeRun(502);
    runItemCounts.set(latestRun.id, 1);
    const allRuns = [run1, ...scheduledRuns, latestRun];

    // Fast SQL-aggregated path: zero turnItems scanned, O(R) runItemCounts + narrow scheduled messages.
    const aggregatedProjection = makeProjection({ itemCount: 0 });
    aggregatedProjection.runs = allRuns;
    aggregatedProjection.turnItems = [];
    aggregatedProjection.runItemCounts = runItemCounts;
    aggregatedProjection.runlessItemCount = 0;
    aggregatedProjection.messages = [
      makeMessage(1, run1.id, "user", "Main history turn"),
      ...scheduledMessages,
      makeMessage(502, latestRun.id, "assistant", "Main latest completion"),
    ];
    expect(
      evaluateThreadAutoLightenCandidate(aggregatedProjection, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toEqual({
      runId: latestRun.id,
      activeContextItemCount: 3_001,
      boundaryOrdinal: 0,
    });
    const handoffRunIds = selectRecentHandoffRunIds(
      allRuns,
      0,
      new Set(scheduledMessages.map((m) => m.id)),
    );
    expect(handoffRunIds).toEqual([run1.id, latestRun.id]);
    const summary = buildAutoLightenHandoffSummary(aggregatedProjection);
    expect(summary).toContain("Main latest completion");
    expect(summary).not.toContain("Scheduled ping");

    // Even when pure callers pass all 3,501 in-memory turnItems without runItemCounts, visits stay linear (not ~8M).
    const rawTurnItems = [
      ...makeTurnItemsForRun(run1.id, 3_000, 1),
      ...scheduledTurnItems,
      makeTurnItem(3_501, latestRun.id),
    ];
    let elementReads = 0;
    const countedTurnItems = new Proxy(rawTurnItems, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          elementReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const inMemoryProjection = makeProjection({ itemCount: 0 });
    inMemoryProjection.runs = allRuns;
    inMemoryProjection.turnItems = countedTurnItems;
    inMemoryProjection.messages = [makeMessage(502, latestRun.id, "assistant", "Latest done")];

    expect(
      evaluateThreadAutoLightenCandidate(inMemoryProjection, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toEqual({
      runId: latestRun.id,
      activeContextItemCount: 3_001,
      boundaryOrdinal: 0,
    });
    expect(elementReads).toBeLessThan(20_000);
  });

  it("blocks when disabled, archived, deleted, settled, unlisted lineage, snoozed, actionable proposed plan, provider disabled, or latest run is auto-lighten", () => {
    const base = makeProjection({ itemCount: 3_000 });
    expect(
      evaluateThreadAutoLightenCandidate(
        base,
        {
          ...DEFAULT_SERVER_SETTINGS,
          autoLightenLongThreads: false,
        },
        NOW_MS,
      ),
    ).toBeNull();

    const archived = makeProjection({ itemCount: 3_000 });
    archived.thread = { ...archived.thread, archivedAt: at() };
    expect(
      evaluateThreadAutoLightenCandidate(archived, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    const deleted = makeProjection({ itemCount: 3_000 });
    deleted.thread = { ...deleted.thread, deletedAt: at() };
    expect(evaluateThreadAutoLightenCandidate(deleted, DEFAULT_SERVER_SETTINGS, NOW_MS)).toBeNull();

    // Manually or automatically settled threads must stay settled; normal idle threads stay eligible.
    const settledByTimestamp = makeProjection({ itemCount: 3_000 });
    settledByTimestamp.thread = { ...settledByTimestamp.thread, settledAt: at() };
    expect(
      evaluateThreadAutoLightenCandidate(settledByTimestamp, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    const settledByOverride = makeProjection({ itemCount: 3_000 });
    settledByOverride.thread = { ...settledByOverride.thread, settledOverride: "settled" };
    expect(
      evaluateThreadAutoLightenCandidate(settledByOverride, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    expect(
      evaluateThreadAutoLightenCandidate(base, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).not.toBeNull();

    const subagentChild = makeProjection({ itemCount: 3_000 });
    subagentChild.thread = {
      ...subagentChild.thread,
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("root"),
        relationshipToParent: "subagent",
      },
    };
    expect(
      evaluateThreadAutoLightenCandidate(subagentChild, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    const sideChat = makeProjection({ itemCount: 3_000 });
    sideChat.thread = {
      ...sideChat.thread,
      lineage: { ...sideChat.thread.lineage, sideChat: true },
    };
    expect(
      evaluateThreadAutoLightenCandidate(sideChat, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    const workflowStep = makeProjection({ itemCount: 3_000 });
    workflowStep.thread = {
      ...workflowStep.thread,
      lineage: { ...workflowStep.thread.lineage, workflowStep: true },
    };
    expect(
      evaluateThreadAutoLightenCandidate(workflowStep, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    // Active snooze blocks; expired snooze allows.
    const snoozed = makeProjection({ itemCount: 3_000 });
    snoozed.thread = { ...snoozed.thread, snoozedUntil: at(5 * MINUTE_MS) };
    expect(evaluateThreadAutoLightenCandidate(snoozed, DEFAULT_SERVER_SETTINGS, NOW_MS)).toBeNull();
    snoozed.thread = { ...snoozed.thread, snoozedUntil: at(-1_000) };
    expect(
      evaluateThreadAutoLightenCandidate(snoozed, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).not.toBeNull();

    // Active proposed plan in plan mode blocks; completed/todo plans do not block.
    const proposedPlan = makeProjection({ itemCount: 3_000 });
    proposedPlan.thread = { ...proposedPlan.thread, interactionMode: "plan" };
    proposedPlan.plans = [{ kind: "proposed_plan", status: "active" }];
    expect(
      evaluateThreadAutoLightenCandidate(proposedPlan, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();
    proposedPlan.plans = [
      { kind: "proposed_plan", status: "completed" },
      { kind: "todo_list", status: "active" },
    ];
    expect(
      evaluateThreadAutoLightenCandidate(proposedPlan, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).not.toBeNull();

    expect(
      evaluateThreadAutoLightenCandidate(
        base,
        {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: {
            [PROJECT_ID]: { providerInstances: { [INSTANCE_ID]: { enabled: false } } },
          },
        },
        NOW_MS,
      ),
    ).toBeNull();

    const autoLightenLatest = makeProjection({ itemCount: 3_000 });
    autoLightenLatest.runs = [
      makeRun(1, { userMessageId: makeAutoLightenMessageId(THREAD_ID, RunId.make("prev")) }),
    ];
    expect(
      evaluateThreadAutoLightenCandidate(autoLightenLatest, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();
  });

  it("blocks on every non-idle signal including undelivered delegated completions while allowing already-delivered cohorts", () => {
    for (const busyStatus of ["preparing", "starting", "running", "queued", "waiting"] as const) {
      const busy = makeProjection({ itemCount: 3_000 });
      busy.runs = [...busy.runs, makeRun(2, { status: busyStatus, completedAt: null })];
      expect(evaluateThreadAutoLightenCandidate(busy, DEFAULT_SERVER_SETTINGS, NOW_MS)).toBeNull();
    }

    // Undelivered open delegated completion blocks; once delivered into messages it does not block.
    const deliveryMsgId = MessageId.make("msg-delegated-delivery-1");
    const undeliveredDelegation = makeProjection({ itemCount: 3_000 });
    undeliveredDelegation.runs = [
      makeRun(1, {
        delegatedCompletion: {
          disposition: "open",
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: deliveryMsgId,
            taskIds: [NodeId.make("task-1")],
          },
        },
      }),
    ];
    expect(
      evaluateThreadAutoLightenCandidate(undeliveredDelegation, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();
    undeliveredDelegation.messages = [
      ...undeliveredDelegation.messages,
      makeMessage(99, undeliveredDelegation.runs[0]!.id, "user", "Delegated result delivered", {
        id: deliveryMsgId,
      }),
    ];
    expect(
      evaluateThreadAutoLightenCandidate(undeliveredDelegation, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).not.toBeNull();

    for (const activeItemStatus of ["pending", "running", "waiting"] as const) {
      const activeItem = makeProjection({ itemCount: 3_000 });
      activeItem.turnItems = [
        ...activeItem.turnItems,
        makeTurnItem(9_999, activeItem.runs[0]!.id, { status: activeItemStatus }),
      ];
      expect(
        evaluateThreadAutoLightenCandidate(activeItem, DEFAULT_SERVER_SETTINGS, NOW_MS),
      ).toBeNull();
    }

    const pendingRequest = makeProjection({ itemCount: 3_000 });
    pendingRequest.runtimeRequests = [
      {
        id: RuntimeRequestId.make("req-1"),
        nodeId: NODE_ID,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: at(),
        resolvedAt: null,
      },
    ];
    expect(
      evaluateThreadAutoLightenCandidate(pendingRequest, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    const pendingTransfer = makeProjection({ itemCount: 3_000 });
    pendingTransfer.contextTransfers = [
      {
        id: ContextTransferId.make("transfer-1"),
        type: "merge_back",
        sourceThreadId: ThreadId.make("source-1"),
        sourcePoint: { threadId: ThreadId.make("source-1") },
        basePoint: null,
        sourceProviderInstanceId: INSTANCE_ID,
        targetProviderInstanceId: INSTANCE_ID,
        targetThreadId: THREAD_ID,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "agent",
        error: null,
        createdAt: at(),
        updatedAt: at(),
        consumedAt: null,
      },
    ];
    expect(
      evaluateThreadAutoLightenCandidate(pendingTransfer, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    const blockedWait = makeProjection({ itemCount: 3_000 });
    blockedWait.blockedOnThreadWait = true;
    expect(
      evaluateThreadAutoLightenCandidate(blockedWait, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    const unsettledCheckpoint = makeProjection({ itemCount: 3_000 });
    unsettledCheckpoint.hasUnsettledCheckpointCapture = true;
    expect(
      evaluateThreadAutoLightenCandidate(unsettledCheckpoint, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    const activeSubagent = makeProjection({ itemCount: 3_000 });
    activeSubagent.subagents = [
      {
        id: NodeId.make("sub-1"),
        threadId: THREAD_ID,
        runId: activeSubagent.runs[0]!.id,
        parentNodeId: NODE_ID,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: INSTANCE_ID,
        providerThreadId: null,
        childThreadId: ThreadId.make("child-1"),
        nativeTaskRef: null,
        prompt: "Review diff",
        title: "Reviewer",
        model: "gpt-6.2-sol",
        status: "running",
        result: null,
        startedAt: at(),
        updatedAt: at(),
        completedAt: null,
      },
    ];
    expect(
      evaluateThreadAutoLightenCandidate(activeSubagent, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();

    const pendingBgTask = makeProjection({ itemCount: 3_000 });
    pendingBgTask.providerThreads = [
      {
        ...pendingBgTask.providerThreads[0]!,
        pendingBackgroundTasks: [
          { taskId: "bg-1", kind: "background_task", description: "Watching tests" },
        ],
      },
    ];
    expect(
      evaluateThreadAutoLightenCandidate(pendingBgTask, DEFAULT_SERVER_SETTINGS, NOW_MS),
    ).toBeNull();
  });

  it("builds a bounded deterministic 1-page handoff summary and standby prompt", () => {
    const projection = makeProjection({
      itemCount: 3_100,
      branch: "feat/group-chat",
      worktreePath: "/repo/worktree",
    });
    projection.messages = Array.from({ length: 14 }, (_, idx) =>
      makeMessage(
        idx + 1,
        projection.runs[0]!.id,
        idx % 2 === 0 ? "user" : "assistant",
        `Turn ${idx + 1}: ${"important decision context ".repeat(40)}`,
      ),
    );

    const summary = buildAutoLightenHandoffSummary(projection, {
      activeItemCount: 3_100,
      threshold: 3_000,
      generatedAtIso: "2026-12-14T12:00:00.000Z",
    });
    expect(summary.length).toBeLessThanOrEqual(AUTO_LIGHTEN_HANDOFF_MAX_CHARS);
    expect(summary).toContain("# Thread Auto-Lighten Handoff");
    expect(summary).toContain("Standing Engineering Thread");
    expect(summary).toContain("feat/group-chat");
    expect(summary).toContain("Turn 14:");

    const prompt = buildAutoLightenPrompt(summary);
    expect(prompt).toContain("[Auto-Lighten Context Reset]");
    expect(prompt).toContain("AGENTS.md");
    expect(prompt).toContain("Do not modify files");
    expect(prompt).toContain(summary);
  });
});

describe("ThreadLightenService", () => {
  it.effect(
    "waits 60s settle delay via TestClock, queries only filtered live records + bounded messages, writes handoff exclusively under stateDir/thread-handoffs, and dispatches idempotent freshContext",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lighten-test-" });
        const stateDir = pathService.join(rootDir, "state");
        const repoWorktreeDir = pathService.join(rootDir, "user-repo");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.makeDirectory(repoWorktreeDir, { recursive: true });

        const projection = makeProjection({
          itemCount: 3_000,
          worktreePath: repoWorktreeDir,
        });
        const recordCalls: Array<{
          readonly fields: ReadonlyArray<ProjectionStore.ProjectionRecordField>;
          readonly filter: ProjectionStore.ProjectionRecordFilter | undefined;
        }> = [];
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ThreadLightenService.lightenWhenSettled") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });

        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
            hasUnsettledCheckpointCapture: () => Effect.succeed(false),
          }),
          makeMockProjectionStore(projection, {
            onGetThreadRecords: (fields, filter) => {
              recordCalls.push({ fields, filter });
            },
          }),
          makeMockProjectStore(repoWorktreeDir),
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
          Layer.succeed(ServerConfig.ServerConfig, {
            stateDir,
          } as ServerConfig.ServerConfig["Service"]),
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadLightenService.make;
          yield* service.start();
          yield* Queue.offer(events, {
            id: EventId.make("evt-completed-1"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId: projection.runs[0]!.id,
            occurredAt: at(),
            payload: projection.runs[0]!,
          });
          yield* TestClock.adjust("59 seconds");
          expect(dispatched).toHaveLength(0);

          yield* TestClock.adjust("1 second");
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));

        // Verify narrow filtered reads — never an unfiltered turnItems or messages scan.
        const turnItemsReads = recordCalls.filter((call) => call.fields.includes("turnItems"));
        expect(turnItemsReads).toHaveLength(1);
        expect(turnItemsReads[0]!.filter?.turnItemStatuses).toEqual([
          "pending",
          "running",
          "waiting",
        ]);
        expect(turnItemsReads[0]!.filter?.runtimeRequestStatuses).toEqual(["pending"]);
        expect(turnItemsReads[0]!.filter?.contextTransferStatuses).toEqual(["pending"]);
        expect(turnItemsReads[0]!.filter?.omitSettledSubagents).toBe(true);

        const messageReads = recordCalls.filter((call) => call.fields.includes("messages"));
        expect(messageReads).toHaveLength(1);
        expect(messageReads[0]!.filter?.messageRunIds).toEqual([projection.runs[0]!.id]);
        expect(messageReads[0]!.filter?.messageRoles).toEqual(["user", "assistant"]);

        expect(dispatched).toHaveLength(1);
        const command = dispatched[0]!;
        expect(command.type).toBe("message.dispatch");
        if (command.type !== "message.dispatch") return;
        expect(command.commandId).toBe(`server:auto-lighten:${THREAD_ID}:run-1`);
        expect(command.messageId).toBe(`auto-lighten:${THREAD_ID}:run-1`);
        expect(command.freshContext).toBe(true);
        expect(command.createdBy).toBe("agent");
        expect(command.creationSource).toBe("server");
        expect(command.dispatchMode).toEqual({ type: "start_immediately" });
        expect(command.text).toContain("# Thread Auto-Lighten Handoff");

        const digestService = yield* Digest.Digest;
        const digestBytes = yield* digestService.digest(
          Digest.sha256,
          new TextEncoder().encode(THREAD_ID),
        );
        const digest = Array.from(digestBytes, (b) => b.toString(16).padStart(2, "0"))
          .join("")
          .slice(0, 16);
        const expectedFile = pathService.join(stateDir, "thread-handoffs", `${digest}.md`);
        const writtenContent = yield* fs.readFileString(expectedFile);
        expect(writtenContent).toContain("# Thread Auto-Lighten Handoff");
        expect(writtenContent).toContain("Standing Engineering Thread");
        expect(yield* fs.readDirectory(stateDir)).toEqual(["thread-handoffs"]);

        // User Git workspace MUST remain completely untouched.
        const repoEntries = yield* fs.readDirectory(repoWorktreeDir);
        expect(repoEntries).toEqual([]);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "exits immediately before the 60s sleep without loading turnItems or messages when a post-freshContext thread has only 1 active item",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lighten-post-reset-" });

        const run1 = makeRun(1);
        const resetRun = makeRun(2, {
          userMessageId: makeAutoLightenMessageId(THREAD_ID, run1.id),
          freshContext: true,
        });
        const run3 = makeRun(3);
        const projection = makeProjection({ itemCount: 0 });
        projection.runs = [run1, resetRun, run3];
        // 500 historical items before reset + 1 active item after reset => shell.itemCount = 501 >= 500, active = 1 < 500.
        projection.turnItems = [
          ...makeTurnItemsForRun(run1.id, 500, 1),
          makeTurnItem(501, run3.id),
        ];

        const recordCalls: Array<ReadonlyArray<ProjectionStore.ProjectionRecordField>> = [];
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ThreadLightenService.lightenWhenSettled") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });

        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
            hasUnsettledCheckpointCapture: () => Effect.succeed(false),
          }),
          makeMockProjectionStore(projection, {
            onGetThreadRecords: (fields) => {
              recordCalls.push(fields);
            },
          }),
          makeMockProjectStore(),
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              autoLightenItemThreshold: 500,
            }),
          }),
          Layer.succeed(ServerConfig.ServerConfig, {
            stateDir: rootDir,
          } as ServerConfig.ServerConfig["Service"]),
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadLightenService.make;
          yield* service.start();
          yield* Queue.offer(events, {
            id: EventId.make("evt-completed-post-reset"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId: run3.id,
            occurredAt: at(),
            payload: run3,
          });
          // Completes without advancing TestClock by 60s because pre-check exits before sleeping.
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));

        expect(dispatched).toHaveLength(0);
        expect(recordCalls.some((fields) => fields.includes("turnItems"))).toBe(false);
        expect(recordCalls.some((fields) => fields.includes("messages"))).toBe(false);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "cancels pending settle timer immediately when a new busy run or archive arrives within 60s",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lighten-cancel-" });
        const projection = makeProjection({ itemCount: 3_000 });
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
            hasUnsettledCheckpointCapture: () => Effect.succeed(false),
          }),
          makeMockProjectionStore(projection),
          makeMockProjectStore(),
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
          Layer.succeed(ServerConfig.ServerConfig, {
            stateDir: rootDir,
          } as ServerConfig.ServerConfig["Service"]),
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadLightenService.make;
          yield* service.start();
          yield* Queue.offer(events, {
            id: EventId.make("evt-completed-1"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId: projection.runs[0]!.id,
            occurredAt: at(),
            payload: projection.runs[0]!,
          });
          yield* TestClock.adjust("30 seconds");

          // A new message enters queued/running before the 60s settle window completes.
          const newRun = makeRun(2, { status: "running", completedAt: null });
          yield* Queue.offer(events, {
            id: EventId.make("evt-running-2"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId: newRun.id,
            occurredAt: at(30_000),
            payload: newRun,
          });
          yield* TestClock.adjust("120 seconds");
        }).pipe(Effect.provide(dependencies));

        expect(dispatched).toHaveLength(0);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each([
    { label: "autoLightenLongThreads is turned off during settle", mode: "disable" },
    { label: "autoLightenItemThreshold is raised above active count during settle", mode: "raise" },
    { label: "checkpoint capture is still unsettled after settle", mode: "checkpoint" },
  ] as const)("cancels dispatch on post-settle re-check when $label", ({ mode }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lighten-recheck-" });
      const projection = makeProjection({ itemCount: 3_000 });
      let currentSettings: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const dispatched: OrchestrationV2ServerCommand[] = [];
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "ThreadLightenService.lightenWhenSettled") {
              Deferred.doneUnsafe(done, Effect.void);
            }
          };
          return span;
        },
      });

      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromQueue(events),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] };
            }),
          hasUnsettledCheckpointCapture: () => Effect.succeed(mode === "checkpoint"),
        }),
        makeMockProjectionStore(projection),
        makeMockProjectStore(),
        Layer.mock(ServerSettingsService.ServerSettingsService)({
          getSettings: Effect.sync(() => currentSettings),
        }),
        Layer.succeed(ServerConfig.ServerConfig, {
          stateDir: rootDir,
        } as ServerConfig.ServerConfig["Service"]),
      );

      yield* Effect.gen(function* () {
        const service = yield* ThreadLightenService.make;
        yield* service.start();
        yield* Queue.offer(events, {
          id: EventId.make(`evt-completed-${mode}`),
          type: "run.updated",
          threadId: THREAD_ID,
          runId: projection.runs[0]!.id,
          occurredAt: at(),
          payload: projection.runs[0]!,
        });
        yield* TestClock.adjust("30 seconds");

        if (mode === "disable") {
          currentSettings = { ...DEFAULT_SERVER_SETTINGS, autoLightenLongThreads: false };
        } else if (mode === "raise") {
          currentSettings = { ...DEFAULT_SERVER_SETTINGS, autoLightenItemThreshold: 5_000 };
        }

        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(done);
      }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));

      expect(dispatched).toHaveLength(0);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "still dispatches inline handoff when writing handoff archive under stateDir fails",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lighten-write-fail-" });
        // Put a regular file where `thread-handoffs` directory must be so directory creation fails.
        const blockedPath = pathService.join(rootDir, "thread-handoffs");
        yield* fs.writeFileString(blockedPath, "not-a-directory");

        const projection = makeProjection({ itemCount: 3_000 });
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ThreadLightenService.lightenWhenSettled") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });

        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
            hasUnsettledCheckpointCapture: () => Effect.succeed(false),
          }),
          makeMockProjectionStore(projection),
          makeMockProjectStore(),
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
          Layer.succeed(ServerConfig.ServerConfig, {
            stateDir: rootDir,
          } as ServerConfig.ServerConfig["Service"]),
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadLightenService.make;
          yield* service.start();
          yield* Queue.offer(events, {
            id: EventId.make("evt-completed-write-fail"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId: projection.runs[0]!.id,
            occurredAt: at(),
            payload: projection.runs[0]!,
          });
          yield* TestClock.adjust("60 seconds");
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));

        expect(dispatched).toHaveLength(1);
        const command = dispatched[0]!;
        expect(command.type).toBe("message.dispatch");
        if (command.type === "message.dispatch") {
          expect(command.freshContext).toBe(true);
          expect(command.text).toContain("# Thread Auto-Lighten Handoff");
          expect(command.text).not.toContain("Saved handoff archive:");
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each([
    { label: "thread-handoffs is a directory junction/symlink into a Git repo", mode: "junction" },
    { label: "stateDir is placed inside a Git repo", mode: "state-in-git" },
    { label: "stateDir is placed inside thread.worktreePath", mode: "state-in-worktree" },
    { label: "stateDir is placed inside project.workspaceRoot", mode: "state-in-project" },
  ] as const)(
    "refuses to create directories or write handoffs when $label and cleanly degrades to inline handoff",
    ({ mode }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: `t3-lighten-iso-${mode}-` });
        const gitRepoDir = pathService.join(rootDir, "git-repo");
        const worktreeDir = pathService.join(rootDir, "worktree-plain");
        const projectDir = pathService.join(rootDir, "project-plain");
        const stateDir =
          mode === "state-in-git"
            ? pathService.join(gitRepoDir, "nested-state")
            : mode === "state-in-worktree"
              ? pathService.join(worktreeDir, "nested-state")
              : mode === "state-in-project"
                ? pathService.join(projectDir, "nested-state")
                : pathService.join(rootDir, "state");

        yield* fs.makeDirectory(pathService.join(gitRepoDir, ".git"), { recursive: true });
        yield* fs.makeDirectory(worktreeDir, { recursive: true });
        yield* fs.makeDirectory(projectDir, { recursive: true });
        yield* fs.makeDirectory(stateDir, { recursive: true });

        const junctionPath = pathService.join(stateDir, "thread-handoffs");
        if (mode === "junction") {
          yield* Effect.sync(() => NodeFS.symlinkSync(gitRepoDir, junctionPath, "junction"));
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              NodeFS.rmSync(junctionPath, { force: true });
            }),
          );
        }

        const projection = makeProjection({
          itemCount: 3_000,
          worktreePath: worktreeDir,
        });
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ThreadLightenService.lightenWhenSettled") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });

        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
            hasUnsettledCheckpointCapture: () => Effect.succeed(false),
          }),
          makeMockProjectionStore(projection),
          makeMockProjectStore(projectDir),
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
          Layer.succeed(ServerConfig.ServerConfig, {
            stateDir,
          } as ServerConfig.ServerConfig["Service"]),
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadLightenService.make;
          yield* service.start();
          yield* Queue.offer(events, {
            id: EventId.make(`evt-completed-iso-${mode}`),
            type: "run.updated",
            threadId: THREAD_ID,
            runId: projection.runs[0]!.id,
            occurredAt: at(),
            payload: projection.runs[0]!,
          });
          yield* TestClock.adjust("60 seconds");
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));

        // Dispatched cleanly with inline-only handoff (no archive path).
        expect(dispatched).toHaveLength(1);
        const command = dispatched[0]!;
        expect(command.type).toBe("message.dispatch");
        if (command.type === "message.dispatch") {
          expect(command.freshContext).toBe(true);
          expect(command.text).toContain("# Thread Auto-Lighten Handoff");
          expect(command.text).not.toContain("Saved handoff archive:");
        }

        // Zero untracked files or directories written into Git repo, worktree, or project root.
        expect(yield* fs.readDirectory(gitRepoDir)).toEqual(
          mode === "state-in-git" ? [".git", "nested-state"] : [".git"],
        );
        if (mode !== "junction") {
          expect(yield* fs.exists(pathService.join(stateDir, "thread-handoffs"))).toBe(false);
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "refuses to write into a Git worktree when thread-handoffs is swapped to a junction during async project lookup",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lighten-swap-toctou-" });
        const stateDir = pathService.join(rootDir, "state");
        const gitRepoDir = pathService.join(rootDir, "git-repo");
        const worktreeSubdir = pathService.join(gitRepoDir, "worktree-subdir");
        const handoffsDir = pathService.join(stateDir, "thread-handoffs");

        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.makeDirectory(pathService.join(gitRepoDir, ".git"), { recursive: true });
        yield* fs.makeDirectory(worktreeSubdir, { recursive: true });
        // Start with a legitimate empty thread-handoffs directory that gets swapped during async project lookup.
        yield* fs.makeDirectory(handoffsDir, { recursive: true });

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            NodeFS.rmSync(handoffsDir, { recursive: true, force: true });
          }),
        );

        const projection = makeProjection({
          itemCount: 3_000,
          worktreePath: gitRepoDir,
        });
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ThreadLightenService.lightenWhenSettled") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });

        let swappedDuringLookup = false;
        const swappingProjectStore = Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.gen(function* () {
              // Simulate the exact async TOCTOU window: swap thread-handoffs to a junction pointing
              // into a Git worktree subdirectory while projects.get(...) is suspended.
              yield* Effect.yieldNow;
              NodeFS.rmSync(handoffsDir, { recursive: true, force: true });
              NodeFS.symlinkSync(worktreeSubdir, handoffsDir, "junction");
              swappedDuringLookup = true;
              return Option.some({
                projectId: PROJECT_ID,
                title: "Swap TOCTOU Project",
                hasCustomTitle: false,
                workspaceRoot: gitRepoDir,
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                autoPull: false,
                faviconPath: null,
                projectIcon: null,
                scripts: [],
                trackedFolders: [],
                pinnedAt: null,
                archivedAt: null,
                createdAt: IsoDateTime.make("2026-12-14T11:00:00.000Z"),
                updatedAt: IsoDateTime.make("2026-12-14T11:00:00.000Z"),
                deletedAt: null,
              });
            }),
        });

        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
            hasUnsettledCheckpointCapture: () => Effect.succeed(false),
          }),
          makeMockProjectionStore(projection),
          swappingProjectStore,
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
          Layer.succeed(ServerConfig.ServerConfig, {
            stateDir,
          } as ServerConfig.ServerConfig["Service"]),
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadLightenService.make;
          yield* service.start();
          yield* Queue.offer(events, {
            id: EventId.make("evt-completed-swap-toctou"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId: projection.runs[0]!.id,
            occurredAt: at(),
            payload: projection.runs[0]!,
          });
          yield* TestClock.adjust("60 seconds");
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));

        expect(swappedDuringLookup).toBe(true);
        expect(yield* fs.readDirectory(worktreeSubdir)).toEqual([]);
        expect(yield* fs.readDirectory(gitRepoDir)).toEqual([".git", "worktree-subdir"]);
        expect(dispatched).toHaveLength(1);
        const command = dispatched[0]!;
        expect(command.type).toBe("message.dispatch");
        if (command.type === "message.dispatch") {
          expect(command.freshContext).toBe(true);
          expect(command.text).toContain("# Thread Auto-Lighten Handoff");
          expect(command.text).not.toContain("Saved handoff archive:");
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "preserves a pre-existing colliding temp file and prior archive on EEXIST and degrades to inline handoff",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const digestService = yield* Digest.Digest;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lighten-eexist-" });
        const stateDir = pathService.join(rootDir, "state");
        const handoffsDir = pathService.join(stateDir, "thread-handoffs");
        yield* fs.makeDirectory(handoffsDir, { recursive: true });

        const digestBytes = yield* digestService.digest(
          Digest.sha256,
          new TextEncoder().encode(THREAD_ID),
        );
        const digestHex = Array.from(digestBytes, (b) => b.toString(16).padStart(2, "0"))
          .join("")
          .slice(0, 16);
        const priorArchivePath = pathService.join(handoffsDir, `${digestHex}.md`);
        yield* fs.writeFileString(priorArchivePath, "# Prior Archive\nKeep intact.");

        let injectedForeignTempPath: string | undefined;
        let injectedOnce = false;
        const fsHooksLayer = Layer.succeed(ThreadLightenService.ThreadLightenFsHooksRef, {
          mkdtempSync: ((prefix: string) => {
            const dir = NodeFS.mkdtempSync(prefix);
            if (!injectedOnce) {
              injectedOnce = true;
              // Pre-populate handoff.tmp so O_CREAT|O_EXCL fails with EEXIST against a foreign file.
              injectedForeignTempPath = pathService.join(dir, "handoff.tmp");
              NodeFS.writeFileSync(injectedForeignTempPath, "foreign-owned-temp-content", "utf8");
            }
            return dir;
          }) as typeof NodeFS.mkdtempSync,
        });

        const projection = makeProjection({ itemCount: 3_000 });
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ThreadLightenService.lightenWhenSettled") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });

        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
            hasUnsettledCheckpointCapture: () => Effect.succeed(false),
          }),
          makeMockProjectionStore(projection),
          makeMockProjectStore(),
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
          Layer.succeed(ServerConfig.ServerConfig, {
            stateDir,
          } as ServerConfig.ServerConfig["Service"]),
          fsHooksLayer,
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadLightenService.make;
          yield* service.start();
          yield* Queue.offer(events, {
            id: EventId.make("evt-completed-eexist"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId: projection.runs[0]!.id,
            occurredAt: at(),
            payload: projection.runs[0]!,
          });
          yield* TestClock.adjust("60 seconds");
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));

        // Pre-existing colliding file and prior archive must both remain untouched.
        expect(injectedForeignTempPath).toBeDefined();
        expect(yield* fs.readFileString(injectedForeignTempPath!)).toBe(
          "foreign-owned-temp-content",
        );
        expect(yield* fs.readFileString(priorArchivePath)).toBe("# Prior Archive\nKeep intact.");

        expect(dispatched).toHaveLength(1);
        const command = dispatched[0]!;
        expect(command.type).toBe("message.dispatch");
        if (command.type === "message.dispatch") {
          expect(command.freshContext).toBe(true);
          expect(command.text).toContain("# Thread Auto-Lighten Handoff");
          expect(command.text).not.toContain("Saved handoff archive:");
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "leaves zero .tmp or staging directory leftovers when thread-handoffs is rotated after closeSync",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lighten-rotate-" });
        const stateDir = pathService.join(rootDir, "state");
        const handoffsDir = pathService.join(stateDir, "thread-handoffs");
        const rotatedOldDir = pathService.join(stateDir, "thread-handoffs-old");
        yield* fs.makeDirectory(handoffsDir, { recursive: true });

        let stageFd: number | undefined;
        let rotatedAfterClose = false;
        const rotateHooksLayer = Layer.succeed(ThreadLightenService.ThreadLightenFsHooksRef, {
          openSync: (target, flags, mode) => {
            const fd = NodeFS.openSync(target, flags, mode);
            if (String(target).endsWith("handoff.tmp")) {
              stageFd = fd;
            }
            return fd;
          },
          closeSync: (fd) => {
            NodeFS.closeSync(fd);
            if (!rotatedAfterClose && stageFd !== undefined && fd === stageFd) {
              rotatedAfterClose = true;
              // Rotate thread-handoffs to a brand-new directory between closeSync and renameSync.
              NodeFS.renameSync(handoffsDir, rotatedOldDir);
              NodeFS.mkdirSync(handoffsDir, { mode: 0o700 });
            }
          },
        });

        const projection = makeProjection({ itemCount: 3_000 });
        const dispatched: OrchestrationV2ServerCommand[] = [];
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ThreadLightenService.lightenWhenSettled") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });

        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
            hasUnsettledCheckpointCapture: () => Effect.succeed(false),
          }),
          makeMockProjectionStore(projection),
          makeMockProjectStore(),
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
          Layer.succeed(ServerConfig.ServerConfig, {
            stateDir,
          } as ServerConfig.ServerConfig["Service"]),
          rotateHooksLayer,
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadLightenService.make;
          yield* service.start();
          yield* Queue.offer(events, {
            id: EventId.make("evt-completed-rotate"),
            type: "run.updated",
            threadId: THREAD_ID,
            runId: projection.runs[0]!.id,
            occurredAt: at(),
            payload: projection.runs[0]!,
          });
          yield* TestClock.adjust("60 seconds");
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));

        expect(rotatedAfterClose).toBe(true);
        // Zero .tmp or staging dir leftovers in old dir, new dir, or stateDir.
        expect(yield* fs.readDirectory(rotatedOldDir)).toEqual([]);
        expect(yield* fs.readDirectory(handoffsDir)).toEqual([]);
        expect((yield* fs.readDirectory(stateDir)).toSorted()).toEqual([
          "thread-handoffs",
          "thread-handoffs-old",
        ]);

        expect(dispatched).toHaveLength(1);
        const command = dispatched[0]!;
        expect(command.type).toBe("message.dispatch");
        if (command.type === "message.dispatch") {
          expect(command.freshContext).toBe(true);
          expect(command.text).toContain("# Thread Auto-Lighten Handoff");
          expect(command.text).not.toContain("Saved handoff archive:");
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("OrchestratorV2 + ThreadLightenService real SQLite TOCTOU & settled protection", () => {
  const seedCompletedRunThread = (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly runId: RunId;
    readonly now: DateTime.Utc;
    readonly itemCount?: number;
    readonly extraEvents?: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const rootNodeId = NodeId.make(`root-node:${input.threadId}`);
      const providerThreadId = ProviderThreadId.make(`provider-thread:${input.threadId}`);
      const itemCount = input.itemCount ?? 500;
      const userMessageId = MessageId.make(`user-msg-1:${input.threadId}`);

      yield* projects.create({
        commandId: CommandId.make(`cmd:project:${input.threadId}`),
        projectId: input.projectId,
        title: "Auto-Lighten TOCTOU Test",
        workspaceRoot: `/workspace/${input.projectId}`,
      });

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`cmd:thread:${input.threadId}`),
        threadId: input.threadId,
        projectId: input.projectId,
        title: "TOCTOU Thread",
        modelSelection: MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const seededItems: OrchestrationV2DomainEvent[] = [];
      for (let ordinal = 1; ordinal <= itemCount; ordinal += 1) {
        seededItems.push({
          id: EventId.make(`evt:item:${input.threadId}:${ordinal}`),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: rootNodeId,
          providerInstanceId: INSTANCE_ID,
          occurredAt: input.now,
          payload: {
            id: TurnItemId.make(`item:${input.threadId}:${ordinal}`),
            threadId: input.threadId,
            runId: input.runId,
            nodeId: rootNodeId,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
            createdBy: "user",
            creationSource: "web",
            type: "user_message",
            messageId:
              ordinal === 1 ? userMessageId : MessageId.make(`msg:${input.threadId}:${ordinal}`),
            inputIntent: "turn_start",
            text: `Seeded turn item ${ordinal}`,
            attachments: [],
          },
        });
      }

      const run1Payload: OrchestrationV2Run = {
        id: input.runId,
        threadId: input.threadId,
        ordinal: 1,
        providerInstanceId: INSTANCE_ID,
        modelSelection: MODEL_SELECTION,
        providerThreadId,
        userMessageId,
        rootNodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: input.now,
        startedAt: input.now,
        completedAt: input.now,
        checkpointId: null,
        contextHandoffId: null,
      };

      yield* eventSink.write({
        commandId: CommandId.make(`cmd:seed:${input.threadId}`),
        events: [
          {
            id: EventId.make(`evt:pt:${input.threadId}`),
            type: "provider-thread.updated",
            threadId: input.threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: INSTANCE_ID,
            occurredAt: input.now,
            payload: {
              id: providerThreadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: INSTANCE_ID,
              providerSessionId: null,
              appThreadId: input.threadId,
              ownerNodeId: rootNodeId,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [],
              createdAt: input.now,
              updatedAt: input.now,
            },
          },
          {
            id: EventId.make(`evt:msg1:${input.threadId}`),
            type: "message.updated",
            threadId: input.threadId,
            runId: input.runId,
            nodeId: rootNodeId,
            occurredAt: input.now,
            payload: {
              id: userMessageId,
              threadId: input.threadId,
              runId: input.runId,
              nodeId: rootNodeId,
              role: "user",
              text: "Finish Wave 43B cleanly.",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: input.now,
              updatedAt: input.now,
            },
          },
          ...seededItems,
          {
            id: EventId.make(`evt:run1:${input.threadId}`),
            type: "run.updated",
            threadId: input.threadId,
            runId: input.runId,
            nodeId: rootNodeId,
            providerInstanceId: INSTANCE_ID,
            occurredAt: input.now,
            payload: run1Payload,
          },
          ...(input.extraEvents ?? []),
        ],
      });

      return { rootNodeId, providerThreadId, run1Payload };
    });

  it.effect(
    "atomically skips stale auto-lighten without queuing when a concurrent user message starts or completes a new run or active proposed plan appears",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const now = at();
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;

        // Case 1: Concurrent user message arrives (creating active run-2) before auto-lighten for run-1 enters lock.
        const activeRaceThreadId = ThreadId.make("thread:toctou:active");
        const run1Active = RunId.make("run:thread:toctou:active:ordinal:1");
        yield* seedCompletedRunThread({
          threadId: activeRaceThreadId,
          projectId: ProjectId.make("proj-toctou-active"),
          runId: run1Active,
          now,
        });

        const concurrentUserMsgId = MessageId.make("user-msg-concurrent-2");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:user-concurrent-2"),
          threadId: activeRaceThreadId,
          messageId: concurrentUserMsgId,
          text: "Do not wipe this brand-new user turn!",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });

        const staleLightenMsgId = makeAutoLightenMessageId(activeRaceThreadId, run1Active);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: makeAutoLightenCommandId(activeRaceThreadId, run1Active),
          threadId: activeRaceThreadId,
          messageId: staleLightenMsgId,
          text: "[Auto-Lighten Context Reset]",
          attachments: [],
          freshContext: true,
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "start_immediately" },
        });

        const activeProjection = yield* orchestrator.getThreadProjection(activeRaceThreadId);
        expect(activeProjection.messages.some((m) => m.id === concurrentUserMsgId)).toBe(true);
        expect(activeProjection.messages.some((m) => m.id === staleLightenMsgId)).toBe(false);
        expect(activeProjection.runs.some((r) => r.freshContext === true)).toBe(false);
        expect(activeProjection.runs.filter((r) => r.status === "queued")).toHaveLength(0);

        // Case 2: Concurrent run-2 already completed before stale auto-lighten for run-1 arrives.
        const completedRaceThreadId = ThreadId.make("thread:toctou:completed");
        const run1Completed = RunId.make("run:thread:toctou:completed:ordinal:1");
        const run2Completed = RunId.make("run:thread:toctou:completed:ordinal:2");
        yield* seedCompletedRunThread({
          threadId: completedRaceThreadId,
          projectId: ProjectId.make("proj-toctou-completed"),
          runId: run1Completed,
          now,
          extraEvents: [
            {
              id: EventId.make("evt:run2:completed"),
              type: "run.updated",
              threadId: completedRaceThreadId,
              runId: run2Completed,
              nodeId: NodeId.make(`root-node:${completedRaceThreadId}`),
              providerInstanceId: INSTANCE_ID,
              occurredAt: at(1_000),
              payload: {
                id: run2Completed,
                threadId: completedRaceThreadId,
                ordinal: 2,
                providerInstanceId: INSTANCE_ID,
                modelSelection: MODEL_SELECTION,
                providerThreadId: ProviderThreadId.make(`provider-thread:${completedRaceThreadId}`),
                userMessageId: MessageId.make("user-msg-newer-2"),
                rootNodeId: NodeId.make(`root-node:${completedRaceThreadId}`),
                activeAttemptId: null,
                status: "completed",
                requestedAt: at(500),
                startedAt: at(500),
                completedAt: at(1_000),
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });

        const staleForRun1MsgId = makeAutoLightenMessageId(completedRaceThreadId, run1Completed);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: makeAutoLightenCommandId(completedRaceThreadId, run1Completed),
          threadId: completedRaceThreadId,
          messageId: staleForRun1MsgId,
          text: "[Auto-Lighten Context Reset]",
          attachments: [],
          freshContext: true,
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "start_immediately" },
        });
        const completedProjection = yield* orchestrator.getThreadProjection(completedRaceThreadId);
        expect(completedProjection.messages.some((m) => m.id === staleForRun1MsgId)).toBe(false);
        expect(completedProjection.runs.some((r) => r.freshContext === true)).toBe(false);

        // Case 3: Active proposed plan blocks auto-lighten atomically inside the lock.
        const planThreadId = ThreadId.make("thread:toctou:plan");
        const planRunId = RunId.make("run:thread:toctou:plan:ordinal:1");
        yield* seedCompletedRunThread({
          threadId: planThreadId,
          projectId: ProjectId.make("proj-toctou-plan"),
          runId: planRunId,
          now,
        });
        yield* eventSink.write({
          commandId: CommandId.make("cmd:seed:plan"),
          events: [
            {
              id: EventId.make("evt:plan:active"),
              type: "plan.updated",
              threadId: planThreadId,
              runId: planRunId,
              occurredAt: now,
              payload: {
                id: PlanId.make("plan-1"),
                threadId: planThreadId,
                runId: planRunId,
                nodeId: NodeId.make(`root-node:${planThreadId}`),
                kind: "proposed_plan",
                status: "active",
                markdown: "# Plan awaiting owner approval",
              },
            },
          ],
        });

        const planLightenMsgId = makeAutoLightenMessageId(planThreadId, planRunId);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: makeAutoLightenCommandId(planThreadId, planRunId),
          threadId: planThreadId,
          messageId: planLightenMsgId,
          text: "[Auto-Lighten Context Reset]",
          attachments: [],
          freshContext: true,
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "start_immediately" },
        });
        const planProjection = yield* orchestrator.getThreadProjection(planThreadId);
        expect(planProjection.messages.some((m) => m.id === planLightenMsgId)).toBe(false);
        expect(planProjection.runs.some((r) => r.freshContext === true)).toBe(false);

        // Case 4: Clean idle run-1 meeting threshold (500 >= 500) IS accepted and starts freshContext=true.
        const cleanThreadId = ThreadId.make("thread:toctou:clean");
        const cleanRunId = RunId.make("run:thread:toctou:clean:ordinal:1");
        yield* seedCompletedRunThread({
          threadId: cleanThreadId,
          projectId: ProjectId.make("proj-toctou-clean"),
          runId: cleanRunId,
          now,
          itemCount: 500,
        });

        const cleanLightenMsgId = makeAutoLightenMessageId(cleanThreadId, cleanRunId);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: makeAutoLightenCommandId(cleanThreadId, cleanRunId),
          threadId: cleanThreadId,
          messageId: cleanLightenMsgId,
          text: "[Auto-Lighten Context Reset]",
          attachments: [],
          freshContext: true,
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "start_immediately" },
        });
        const cleanProjection = yield* orchestrator.getThreadProjection(cleanThreadId);
        expect(cleanProjection.messages.some((m) => m.id === cleanLightenMsgId)).toBe(true);
        expect(
          cleanProjection.runs.some(
            (r) => r.userMessageId === cleanLightenMsgId && r.freshContext === true,
          ),
        ).toBe(true);
      }).pipe(Effect.provide(makeRealOrchestratorTestLayer({ autoLightenItemThreshold: 500 }))),
  );

  it.effect.each([
    { label: "autoLightenLongThreads is turned off", race: "disable-setting" },
    { label: "autoLightenItemThreshold is raised to 3000", race: "raise-threshold" },
    { label: "project provider instance is disabled", race: "disable-provider" },
    { label: "PR watch is enabled on thread.pullRequests", race: "pr-watch" },
    { label: "active running command_execution turnItem is recorded", race: "active-command-item" },
    { label: "pending checkpoint.capture is enqueued in outbox", race: "pending-checkpoint" },
    { label: "thread.settle is executed before dispatch", race: "settled" },
  ] as const)(
    "atomically intercepts post-handoff-write race inside Orchestrator lock when $label",
    ({ race }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const now = at();
        const realOrchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
        const settingsService = yield* ServerSettingsService.ServerSettingsService;

        const threadId = ThreadId.make(`thread:race:${race}`);
        const projectId = ProjectId.make(`proj:race:${race}`);
        const runId = RunId.make(`run:race:${race}:1`);

        const { rootNodeId, providerThreadId, run1Payload } = yield* seedCompletedRunThread({
          threadId,
          projectId,
          runId,
          now,
          itemCount: 500,
        });

        let dispatchIntercepted = false;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ThreadLightenService.lightenWhenSettled") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });

        // Wrap orchestrator.dispatch so the mutation lands in the exact window after
        // persistHandoffSummary finishes and before the real Orchestrator serial lock runs.
        const interceptingOrchestrator: Orchestrator.OrchestratorV2["Service"] = {
          ...realOrchestrator,
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "message.dispatch" && command.threadId === threadId) {
                dispatchIntercepted = true;
                yield* Effect.gen(function* () {
                  switch (race) {
                    case "disable-setting":
                      yield* settingsService.updateSettings({ autoLightenLongThreads: false });
                      break;
                    case "raise-threshold":
                      yield* settingsService.updateSettings({ autoLightenItemThreshold: 3_000 });
                      break;
                    case "disable-provider":
                      yield* settingsService.updateSettings({
                        projectSettingsOverrides: {
                          [projectId]: {
                            providerInstances: { [INSTANCE_ID]: { enabled: false } },
                          },
                        },
                      });
                      break;
                    case "pr-watch": {
                      const current = yield* realOrchestrator.getThreadProjection(threadId);
                      yield* eventSink.write({
                        commandId: CommandId.make(`cmd:race:pr:${race}`),
                        events: [
                          {
                            id: EventId.make(`evt:race:pr:${race}`),
                            type: "thread.pull-request-synced",
                            threadId,
                            occurredAt: at(60_000),
                            payload: {
                              ...current.thread,
                              pullRequests: [
                                {
                                  host: TrimmedNonEmptyString.make("github.com"),
                                  repository: TrimmedNonEmptyString.make("t3tools/t3code"),
                                  number: PositiveInt.make(43),
                                  url: TrimmedNonEmptyString.make(
                                    "https://github.com/t3tools/t3code/pull/43",
                                  ),
                                  source: "manual",
                                  linkedAt: IsoDateTime.make("2026-12-14T12:01:00.000Z"),
                                  snapshot: null,
                                  stack: null,
                                  watch: {
                                    startedAt: IsoDateTime.make("2026-12-14T12:01:00.000Z"),
                                    headSha: null,
                                    failedChecks: [],
                                    passed: false,
                                    passedChecks: [],
                                    remarksThrough: IsoDateTime.make("2026-12-14T12:01:00.000Z"),
                                    remarkIds: [],
                                    conflicting: false,
                                    wakes: NonNegativeInt.make(0),
                                    checksPending: true,
                                  },
                                },
                              ],
                            },
                          },
                        ],
                      });
                      break;
                    }
                    case "active-command-item":
                      yield* eventSink.write({
                        commandId: CommandId.make(`cmd:race:cmditem:${race}`),
                        events: [
                          {
                            id: EventId.make(`evt:race:cmditem:${race}`),
                            type: "turn-item.updated",
                            threadId,
                            runId,
                            nodeId: rootNodeId,
                            providerInstanceId: INSTANCE_ID,
                            occurredAt: at(60_000),
                            payload: {
                              id: TurnItemId.make(`item:running-cmd:${race}`),
                              threadId,
                              runId,
                              nodeId: rootNodeId,
                              providerThreadId,
                              providerTurnId: null,
                              nativeItemRef: null,
                              parentItemId: null,
                              ordinal: 501,
                              status: "running",
                              title: "Running background command",
                              startedAt: at(60_000),
                              completedAt: null,
                              updatedAt: at(60_000),
                              type: "command_execution",
                              input: "vp test run",
                            },
                          },
                        ],
                      });
                      break;
                    case "pending-checkpoint":
                      yield* effectOutbox.enqueue([
                        {
                          id: `effect:checkpoint.capture:${runId}`,
                          commandId: CommandId.make(`cmd:race:ckpt:${race}`),
                          threadId,
                          request: {
                            type: "checkpoint.capture",
                            runId,
                            scopeId: CheckpointScopeId.make(`scope:${race}`),
                          },
                          availableAt: at(60_000),
                        },
                      ]);
                      break;
                    case "settled":
                      yield* realOrchestrator.dispatch({
                        type: "thread.settle",
                        commandId: CommandId.make(`cmd:race:settle:${race}`),
                        threadId,
                      });
                      break;
                  }
                }).pipe(Effect.orDie);
              }
              return yield* realOrchestrator.dispatch(command);
            }),
        };

        const service = yield* ThreadLightenService.make.pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, interceptingOrchestrator),
        );
        yield* service.start().pipe(Effect.withTracer(tracer));
        // Let the forked streamDomainEvents subscriber capture latestSequence before emitting.
        yield* TestClock.adjust(1);

        // Emit completed run event via real EventSink so ThreadLightenService starts its 60s timer.
        yield* eventSink.write({
          commandId: CommandId.make(`cmd:emit-complete:${race}`),
          events: [
            {
              id: EventId.make(`evt:emit-complete:${race}`),
              type: "run.updated",
              threadId,
              runId,
              nodeId: rootNodeId,
              providerInstanceId: INSTANCE_ID,
              occurredAt: now,
              payload: run1Payload,
            },
          ],
        });

        // Let lightenWhenSettled finish its pre-check and enter the 60s sleep before advancing.
        yield* TestClock.adjust(1);
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.await(done);

        expect(dispatchIntercepted).toBe(true);
        const after = yield* realOrchestrator.getThreadProjection(threadId);
        expect(after.runs).toHaveLength(1);
        expect(after.runs.some((run) => run.freshContext === true)).toBe(false);
        if (race === "settled") {
          expect(after.thread.settledOverride).toBe("settled");
          expect(after.thread.settledAt).not.toBeNull();
        }
      }).pipe(Effect.provide(makeRealOrchestratorTestLayer({ autoLightenItemThreshold: 500 }))),
  );

  it.effect(
    "cancels the 60s timer when thread.settle fires at 30s on the real event stream and preserves settledOverride while normal idle threads still lighten",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const now = at();
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;

        // 1. Thread settled at T=30s via real thread.settle command must stay settled with 0 second run.
        const settledThreadId = ThreadId.make("thread:stream:settled-30s");
        const settledRunId = RunId.make("run:stream:settled-30s:1");
        const settledSeed = yield* seedCompletedRunThread({
          threadId: settledThreadId,
          projectId: ProjectId.make("proj:stream:settled-30s"),
          runId: settledRunId,
          now,
          itemCount: 500,
        });

        // 2. Normal idle thread (settledAt: null, settledOverride: null) still lightens cleanly.
        const normalThreadId = ThreadId.make("thread:stream:normal-idle");
        const normalRunId = RunId.make("run:stream:normal-idle:1");
        const normalSeed = yield* seedCompletedRunThread({
          threadId: normalThreadId,
          projectId: ProjectId.make("proj:stream:normal-idle"),
          runId: normalRunId,
          now,
          itemCount: 500,
        });

        let awaitingNormalDone = false;
        const normalDone = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (awaitingNormalDone && span.name === "ThreadLightenService.lightenWhenSettled") {
                Deferred.doneUnsafe(normalDone, Effect.void);
              }
            };
            return span;
          },
        });

        const service = yield* ThreadLightenService.make;
        yield* service.start().pipe(Effect.withTracer(tracer));
        yield* TestClock.adjust(1);

        yield* eventSink.write({
          commandId: CommandId.make("cmd:stream:complete-settled"),
          events: [
            {
              id: EventId.make("evt:stream:complete-settled"),
              type: "run.updated",
              threadId: settledThreadId,
              runId: settledRunId,
              nodeId: settledSeed.rootNodeId,
              providerInstanceId: INSTANCE_ID,
              occurredAt: now,
              payload: settledSeed.run1Payload,
            },
          ],
        });

        yield* TestClock.adjust(1);
        yield* TestClock.adjust("30 seconds");

        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:stream:settle-30s"),
          threadId: settledThreadId,
        });

        // Advance well past 60s for the settled thread.
        yield* TestClock.adjust("90 seconds");

        const settledAfter = yield* orchestrator.getThreadProjection(settledThreadId);
        expect(settledAfter.thread.settledOverride).toBe("settled");
        expect(settledAfter.thread.settledAt).not.toBeNull();
        expect(settledAfter.runs).toHaveLength(1);
        expect(settledAfter.runs.some((run) => run.freshContext === true)).toBe(false);

        // Now complete the normal idle thread and confirm it still lightens cleanly after 60s.
        awaitingNormalDone = true;
        yield* eventSink.write({
          commandId: CommandId.make("cmd:stream:complete-normal"),
          events: [
            {
              id: EventId.make("evt:stream:complete-normal"),
              type: "run.updated",
              threadId: normalThreadId,
              runId: normalRunId,
              nodeId: normalSeed.rootNodeId,
              providerInstanceId: INSTANCE_ID,
              occurredAt: at(120_000),
              payload: normalSeed.run1Payload,
            },
          ],
        });

        yield* TestClock.adjust(1);
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.await(normalDone);

        const normalAfter = yield* orchestrator.getThreadProjection(normalThreadId);
        expect(normalAfter.runs).toHaveLength(2);
        expect(normalAfter.runs.some((run) => run.freshContext === true)).toBe(true);
      }).pipe(Effect.provide(makeRealOrchestratorTestLayer({ autoLightenItemThreshold: 500 }))),
  );

  it.effect.each([
    { label: "autoLightenLongThreads is disabled mid-lock", race: "disable-setting" },
    { label: "autoLightenItemThreshold is raised to 3000 mid-lock", race: "raise-threshold" },
    { label: "project provider instance is disabled mid-lock", race: "disable-provider" },
    { label: "settings remain unchanged (control)", race: "control" },
  ] as const)(
    "linearizes auto-lighten commit against real file-backed ServerSettingsService.updateSettings via withSettingsSnapshot when $label",
    ({ race }) =>
      Effect.gen(function* () {
        const enteredPreCommitPause = yield* Deferred.make<void>();
        const releasePreCommitPause = yield* Deferred.make<void>();
        let armed = false;

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const now = at();
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const settingsService = yield* ServerSettingsService.ServerSettingsService;

          // Configure the real file-backed settings.json to threshold=500 before starting the service.
          yield* settingsService.updateSettings({
            autoLightenLongThreads: true,
            autoLightenItemThreshold: 500,
          });
          const revisionBefore = yield* settingsService.settingsRevision!;

          const threadId = ThreadId.make(`thread:settings-lock:${race}`);
          const projectId = ProjectId.make(`proj:settings-lock:${race}`);
          const runId = RunId.make(`run:settings-lock:${race}:1`);
          const { rootNodeId, run1Payload } = yield* seedCompletedRunThread({
            threadId,
            projectId,
            runId,
            now,
            itemCount: 500,
          });

          const done = yield* Deferred.make<void>();
          const tracer = Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              const end = span.end.bind(span);
              span.end = (...args) => {
                end(...args);
                if (span.name === "ThreadLightenService.lightenWhenSettled") {
                  Deferred.doneUnsafe(done, Effect.void);
                }
              };
              return span;
            },
          });

          const service = yield* ThreadLightenService.make;
          yield* service.start().pipe(Effect.withTracer(tracer));
          yield* TestClock.adjust(1);

          // Arm the mid-lock pause after dispatchMessage evaluates candidate and before commitCommand.
          armed = true;
          yield* eventSink.write({
            commandId: CommandId.make(`cmd:settings-lock:complete:${race}`),
            events: [
              {
                id: EventId.make(`evt:settings-lock:complete:${race}`),
                type: "run.updated",
                threadId,
                runId,
                nodeId: rootNodeId,
                providerInstanceId: INSTANCE_ID,
                occurredAt: now,
                payload: run1Payload,
              },
            ],
          });

          yield* TestClock.adjust(1);
          const advanceFiber = yield* Effect.forkChild(TestClock.adjust("60 seconds"));

          // Wait until Orchestrator has already acquired the thread lock, passed dispatchMessage's
          // initial evaluateThreadAutoLightenCandidate, and paused right before withSettingsSnapshot.
          yield* Deferred.await(enteredPreCommitPause);

          // Run concurrent file-backed updateSettings in an independent fiber and wait for it to return.
          if (race !== "control") {
            const updateFiber = yield* Effect.forkChild(
              race === "disable-setting"
                ? settingsService.updateSettings({ autoLightenLongThreads: false })
                : race === "raise-threshold"
                  ? settingsService.updateSettings({ autoLightenItemThreshold: 3_000 })
                  : settingsService.updateSettings({
                      projectSettingsOverrides: {
                        [projectId]: {
                          providerInstances: { [INSTANCE_ID]: { enabled: false } },
                        },
                      },
                    }),
            );
            yield* Fiber.join(updateFiber);
            const revisionAfter = yield* settingsService.settingsRevision!;
            expect(revisionAfter).toBeGreaterThan(revisionBefore);
          }

          yield* Deferred.succeed(releasePreCommitPause, undefined);
          yield* Fiber.join(advanceFiber);
          yield* Deferred.await(done);

          const after = yield* orchestrator.getThreadProjection(threadId);
          if (race === "control") {
            expect(after.runs).toHaveLength(2);
            expect(after.runs.some((run) => run.freshContext === true)).toBe(true);
          } else {
            expect(after.runs).toHaveLength(1);
            expect(after.runs.some((run) => run.freshContext === true)).toBe(false);
          }
        }).pipe(
          Effect.provide(
            makeRealOrchestratorTestLayer(undefined, {
              useFileBackedSettings: true,
              onAdapterCapabilities: () =>
                armed
                  ? Effect.gen(function* () {
                      armed = false;
                      yield* Deferred.succeed(enteredPreCommitPause, undefined);
                      yield* Deferred.await(releasePreCommitPause);
                    })
                  : Effect.void,
            }),
          ),
        );
      }),
  );

  it.effect.each([
    {
      label: "PR watch is added during getThreadRunItemCounts pause",
      race: "run-counts-pr-watch",
      pauseAt: "run-counts",
      expectReset: false,
      expectDistillFlag: undefined,
    },
    {
      label: "running command_execution is added during getThreadRunItemCounts pause",
      race: "run-counts-running-command",
      pauseAt: "run-counts",
      expectReset: false,
      expectDistillFlag: undefined,
    },
    {
      label: "pending checkpoint.capture is enqueued during getThreadRunItemCounts pause",
      race: "run-counts-pending-checkpoint",
      pauseAt: "run-counts",
      expectReset: false,
      expectDistillFlag: undefined,
    },
    {
      label: "running command_execution is added during handoff getThreadRecords(messages) pause",
      race: "messages-running-command",
      pauseAt: "messages",
      expectReset: false,
      expectDistillFlag: undefined,
    },
    {
      label: "roleMemoryAutoDistill is disabled right before Orchestrator withSettingsSnapshot",
      race: "pre-commit-disable-auto-distill",
      pauseAt: "pre-commit",
      expectReset: true,
      expectDistillFlag: undefined,
    },
    {
      label: "autoLightenLongThreads is disabled right before Orchestrator withSettingsSnapshot",
      race: "pre-commit-disable-auto-lighten",
      pauseAt: "pre-commit",
      expectReset: false,
      expectDistillFlag: undefined,
    },
    {
      label:
        "autoLightenItemThreshold is raised to 3000 right before Orchestrator withSettingsSnapshot",
      race: "pre-commit-raise-threshold",
      pauseAt: "pre-commit",
      expectReset: false,
      expectDistillFlag: undefined,
    },
    {
      label: "project provider is disabled right before Orchestrator withSettingsSnapshot",
      race: "pre-commit-disable-provider",
      pauseAt: "pre-commit",
      expectReset: false,
      expectDistillFlag: undefined,
    },
    {
      label: "settings remain eligible with roleMemoryAutoDistill=true (control)",
      race: "control-enabled",
      pauseAt: "pre-commit",
      expectReset: true,
      expectDistillFlag: true,
    },
  ] as const)(
    "commits distillRoleMemory only on atomically committed provider-turn.start effects and leaves MEMORY.md untouched when $label",
    ({ race, pauseAt, expectReset, expectDistillFlag }) =>
      Effect.gen(function* () {
        const enteredPreCommitPause = yield* Deferred.make<void>();
        const releasePreCommitPause = yield* Deferred.make<void>();
        let preCommitArmed = false;

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const now = at();
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
          const realProjections = yield* ProjectionStore.ProjectionStoreV2;
          const settingsService = yield* ServerSettingsService.ServerSettingsService;

          const threadId = ThreadId.make(`thread:outbox-distill:${race}`);
          const projectId = ProjectId.make(`proj:outbox-distill:${race}`);
          const runId = RunId.make(`run:outbox-distill:${race}:1`);

          const { rootNodeId, providerThreadId, run1Payload } = yield* seedCompletedRunThread({
            threadId,
            projectId,
            runId,
            now,
            itemCount: 500,
          });

          const enteredReadPause = yield* Deferred.make<void>();
          const releaseReadPause = yield* Deferred.make<void>();
          const done = yield* Deferred.make<void>();
          let runCountsReadIndex = 0;
          let readPauseTriggered = false;

          const wrappedProjectionStore: ProjectionStore.ProjectionStoreV2["Service"] = {
            ...realProjections,
            getThreadRunItemCounts: (targetThreadId) =>
              Effect.gen(function* () {
                const counts = yield* realProjections.getThreadRunItemCounts(targetThreadId);
                if (pauseAt === "run-counts" && targetThreadId === threadId) {
                  runCountsReadIndex += 1;
                  // 1st call is pre-sleep check; 2nd call is post-60s settle evaluation.
                  if (runCountsReadIndex === 2 && !readPauseTriggered) {
                    readPauseTriggered = true;
                    yield* Deferred.succeed(enteredReadPause, undefined);
                    yield* Deferred.await(releaseReadPause);
                  }
                }
                return counts;
              }),
            getThreadRecords: ((targetThreadId, fields, filter) =>
              Effect.gen(function* () {
                if (
                  pauseAt === "messages" &&
                  !readPauseTriggered &&
                  targetThreadId === threadId &&
                  fields.some((field) => field === "messages")
                ) {
                  readPauseTriggered = true;
                  yield* Deferred.succeed(enteredReadPause, undefined);
                  yield* Deferred.await(releaseReadPause);
                }
                return yield* realProjections.getThreadRecords(targetThreadId, fields, filter);
              })) as ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"],
          };

          const tracer = Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              const end = span.end.bind(span);
              span.end = (...args) => {
                end(...args);
                if (span.name === "ThreadLightenService.lightenWhenSettled") {
                  Deferred.doneUnsafe(done, Effect.void);
                }
              };
              return span;
            },
          });

          yield* Effect.gen(function* () {
            const roleProfiles = yield* RoleProfileService.RoleProfileService;
            yield* roleProfiles.writeDocument({
              threadId,
              kind: "soul",
              content: "# Standing Architect\nNever mutate MEMORY.md before commit.\n",
              expectedHash: null,
            });
            expect((yield* roleProfiles.readProfile({ threadId })).memory.exists).toBe(false);

            const service = yield* ThreadLightenService.make;
            yield* service.start();
            yield* TestClock.adjust(1);

            if (pauseAt === "pre-commit") {
              preCommitArmed = true;
            }
            yield* eventSink.write({
              commandId: CommandId.make(`cmd:outbox-distill:complete:${race}`),
              events: [
                {
                  id: EventId.make(`evt:outbox-distill:complete:${race}`),
                  type: "run.updated",
                  threadId,
                  runId,
                  nodeId: rootNodeId,
                  providerInstanceId: INSTANCE_ID,
                  occurredAt: now,
                  payload: run1Payload,
                },
              ],
            });

            yield* TestClock.adjust(1);
            const advanceFiber = yield* Effect.forkChild(TestClock.adjust("60 seconds"));
            yield* Deferred.await(
              pauseAt === "pre-commit" ? enteredPreCommitPause : enteredReadPause,
            );

            switch (race) {
              case "run-counts-pr-watch": {
                const current = yield* orchestrator.getThreadProjection(threadId);
                yield* eventSink.write({
                  commandId: CommandId.make(`cmd:outbox-distill:pr:${race}`),
                  events: [
                    {
                      id: EventId.make(`evt:outbox-distill:pr:${race}`),
                      type: "thread.pull-request-synced",
                      threadId,
                      occurredAt: at(60_000),
                      payload: {
                        ...current.thread,
                        pullRequests: [
                          {
                            host: TrimmedNonEmptyString.make("github.com"),
                            repository: TrimmedNonEmptyString.make("t3tools/t3code"),
                            number: PositiveInt.make(45),
                            url: TrimmedNonEmptyString.make(
                              "https://github.com/t3tools/t3code/pull/45",
                            ),
                            source: "manual",
                            linkedAt: IsoDateTime.make("2026-12-14T12:01:00.000Z"),
                            snapshot: null,
                            stack: null,
                            watch: {
                              startedAt: IsoDateTime.make("2026-12-14T12:01:00.000Z"),
                              headSha: null,
                              failedChecks: [],
                              passed: false,
                              passedChecks: [],
                              remarksThrough: IsoDateTime.make("2026-12-14T12:01:00.000Z"),
                              remarkIds: [],
                              conflicting: false,
                              wakes: NonNegativeInt.make(0),
                              checksPending: true,
                            },
                          },
                        ],
                      },
                    },
                  ],
                });
                break;
              }
              case "run-counts-running-command":
              case "messages-running-command":
                yield* eventSink.write({
                  commandId: CommandId.make(`cmd:outbox-distill:cmd:${race}`),
                  events: [
                    {
                      id: EventId.make(`evt:outbox-distill:cmd:${race}`),
                      type: "turn-item.updated",
                      threadId,
                      runId,
                      nodeId: rootNodeId,
                      providerInstanceId: INSTANCE_ID,
                      occurredAt: at(60_000),
                      payload: {
                        id: TurnItemId.make(`item:outbox-distill-cmd:${race}`),
                        threadId,
                        runId,
                        nodeId: rootNodeId,
                        providerThreadId,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 501,
                        status: "running",
                        title: "Running background command",
                        startedAt: at(60_000),
                        completedAt: null,
                        updatedAt: at(60_000),
                        type: "command_execution",
                        input: "vp test run",
                      },
                    },
                  ],
                });
                break;
              case "run-counts-pending-checkpoint":
                yield* effectOutbox.enqueue([
                  {
                    id: `effect:checkpoint.capture:${runId}`,
                    commandId: CommandId.make(`cmd:outbox-distill:ckpt:${race}`),
                    threadId,
                    request: {
                      type: "checkpoint.capture",
                      runId,
                      scopeId: CheckpointScopeId.make(`scope:${race}`),
                    },
                    availableAt: at(60_000),
                  },
                ]);
                break;
              case "pre-commit-disable-auto-distill":
                yield* settingsService.updateSettings({ roleMemoryAutoDistill: false });
                break;
              case "pre-commit-disable-auto-lighten":
                yield* settingsService.updateSettings({ autoLightenLongThreads: false });
                break;
              case "pre-commit-raise-threshold":
                yield* settingsService.updateSettings({ autoLightenItemThreshold: 3_000 });
                break;
              case "pre-commit-disable-provider":
                yield* settingsService.updateSettings({
                  projectSettingsOverrides: {
                    [projectId]: {
                      providerInstances: { [INSTANCE_ID]: { enabled: false } },
                    },
                  },
                });
                break;
              case "control-enabled":
                break;
            }

            yield* Deferred.succeed(
              pauseAt === "pre-commit" ? releasePreCommitPause : releaseReadPause,
              undefined,
            );
            yield* Fiber.join(advanceFiber);
            yield* Deferred.await(done);

            // ThreadLightenService + Orchestrator commit NEVER write MEMORY.md directly.
            const afterProfile = yield* roleProfiles.readProfile({ threadId });
            expect(afterProfile.memory.exists).toBe(false);
            expect(afterProfile.memory.sizeBytes).toBe(0);

            const afterThread = yield* orchestrator.getThreadProjection(threadId);
            expect(afterThread.runs.some((run) => run.freshContext === true)).toBe(expectReset);

            const committedEffects = yield* effectOutbox.listByCommandId(
              makeAutoLightenCommandId(threadId, runId),
            );
            const startTurnEffects = committedEffects.filter(
              (effect) => effect.request.type === "provider-turn.start",
            );
            if (!expectReset) {
              expect(startTurnEffects).toHaveLength(0);
            } else {
              expect(startTurnEffects).toHaveLength(1);
              const request = startTurnEffects[0]!.request;
              expect(request.type).toBe("provider-turn.start");
              if (request.type === "provider-turn.start") {
                expect(request.distillRoleMemory).toBe(expectDistillFlag);
              }
            }
          }).pipe(
            Effect.provide(RoleProfileService.layer),
            Effect.provideService(ProjectionStore.ProjectionStoreV2, wrappedProjectionStore),
            Effect.withTracer(tracer),
          );
        }).pipe(
          Effect.provide(
            makeRealOrchestratorTestLayer(
              {
                autoLightenLongThreads: true,
                autoLightenItemThreshold: 500,
                roleMemoryAutoDistill: true,
              },
              {
                onAdapterCapabilities: () =>
                  preCommitArmed
                    ? Effect.gen(function* () {
                        preCommitArmed = false;
                        yield* Deferred.succeed(enteredPreCommitPause, undefined);
                        yield* Deferred.await(releasePreCommitPause);
                      })
                    : Effect.void,
              },
            ),
          ),
        );
      }),
  );

  it.effect(
    "lightenNow resets an idle completed thread immediately with commit-time distillRoleMemory and safely refuses busy or pending-approval threads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const now = at();
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
        const service = yield* ThreadLightenService.make;

        // 1. Idle completed thread succeeds even when autoLightenLongThreads is false.
        const idleThreadId = ThreadId.make("thread:manual-lighten:idle");
        const idleProjectId = ProjectId.make("proj:manual-lighten:idle");
        const idleRunId = RunId.make("run:manual-lighten:idle:1");
        yield* seedCompletedRunThread({
          threadId: idleThreadId,
          projectId: idleProjectId,
          runId: idleRunId,
          now,
          itemCount: 40,
        });

        const idleResult = yield* service.lightenNow({ threadId: idleThreadId });
        expect(idleResult.lightened).toBe(true);
        expect(idleResult.reason).toBeUndefined();
        expect(idleResult.activeContextItemCount).toBe(40);
        expect(idleResult.handoffFilePath).toBeTruthy();

        const afterIdle = yield* orchestrator.getThreadProjection(idleThreadId);
        const freshRun = afterIdle.runs.find((run) => run.freshContext === true);
        expect(freshRun).toBeDefined();
        const shell = yield* orchestrator.getThreadShell(idleThreadId);
        expect(shell?.activeContextItemCount).toBe(activeContextItemCount(afterIdle));
        expect(shell?.activeContextItemCount).toBeLessThan(40);
        expect(shell?.itemCount).toBeGreaterThanOrEqual(40);

        const effects = yield* effectOutbox.listByCommandId(
          CommandId.make(`server:${freshRun!.userMessageId}`),
        );
        const startTurn = effects.find((effect) => effect.request.type === "provider-turn.start");
        expect(startTurn).toBeDefined();
        if (startTurn && startTurn.request.type === "provider-turn.start") {
          expect(startTurn.request.distillRoleMemory).toBe(true);
        }

        // Calling lightenNow again on the already-lightened thread cleanly refuses.
        const alreadyResult = yield* service.lightenNow({ threadId: idleThreadId });
        expect(alreadyResult.lightened).toBe(false);
        expect(alreadyResult.reason).toBe("busy_run");

        // 2. Thread with an active running run is refused without interrupting it.
        const busyThreadId = ThreadId.make("thread:manual-lighten:busy");
        const busyProjectId = ProjectId.make("proj:manual-lighten:busy");
        const busyRunId = RunId.make("run:manual-lighten:busy:1");
        const { run1Payload } = yield* seedCompletedRunThread({
          threadId: busyThreadId,
          projectId: busyProjectId,
          runId: busyRunId,
          now,
          itemCount: 60,
        });
        yield* eventSink.write({
          commandId: CommandId.make("cmd:manual-lighten:busy-run"),
          events: [
            {
              id: EventId.make("evt:manual-lighten:busy-run"),
              type: "run.updated",
              threadId: busyThreadId,
              runId: busyRunId,
              providerInstanceId: INSTANCE_ID,
              occurredAt: at(1_000),
              payload: {
                ...run1Payload,
                status: "running",
                completedAt: null,
              },
            },
          ],
        });

        const busyResult = yield* service.lightenNow({ threadId: busyThreadId });
        expect(busyResult.lightened).toBe(false);
        expect(busyResult.reason).toBe("busy_run");
        const afterBusy = yield* orchestrator.getThreadProjection(busyThreadId);
        expect(afterBusy.runs.some((run) => run.freshContext === true)).toBe(false);

        // 3. Thread with a pending runtime approval request is safely refused.
        const approvalThreadId = ThreadId.make("thread:manual-lighten:approval");
        const approvalProjectId = ProjectId.make("proj:manual-lighten:approval");
        const approvalRunId = RunId.make("run:manual-lighten:approval:1");
        const { rootNodeId } = yield* seedCompletedRunThread({
          threadId: approvalThreadId,
          projectId: approvalProjectId,
          runId: approvalRunId,
          now,
          itemCount: 60,
        });
        yield* eventSink.write({
          commandId: CommandId.make("cmd:manual-lighten:pending-approval"),
          events: [
            {
              id: EventId.make("evt:manual-lighten:pending-approval"),
              type: "runtime-request.updated",
              threadId: approvalThreadId,
              runId: approvalRunId,
              nodeId: rootNodeId,
              providerInstanceId: INSTANCE_ID,
              occurredAt: at(2_000),
              payload: {
                id: RuntimeRequestId.make("req:manual-lighten:1"),
                nodeId: rootNodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: at(2_000),
                resolvedAt: null,
              },
            },
          ],
        });

        const approvalResult = yield* service.lightenNow({ threadId: approvalThreadId });
        expect(approvalResult.lightened).toBe(false);
        expect(approvalResult.reason).toBe("pending_request");
      }).pipe(
        Effect.provide(
          makeRealOrchestratorTestLayer({
            autoLightenLongThreads: false,
            autoLightenItemThreshold: 3_000,
            roleMemoryAutoDistill: true,
          }),
        ),
      ),
  );

  it.effect(
    "lightenNow retries cleanly on the same run after checkpoint capture settles and keeps concurrent double-clicks single-winner in real SQLite",
    () =>
      Effect.gen(function* () {
        const realOrchestrator = yield* Orchestrator.OrchestratorV2;
        const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
        const now = at(0);

        // 1. Mid-flight checkpoint capture injected right before commit refuses attempt 1 with 0 new runs,
        //    then once checkpoint settles, retrying on the SAME run succeeds with 1 fresh-context run.
        const ckptThreadId = ThreadId.make("thread:manual-lighten:ckpt-retry");
        const ckptProjectId = ProjectId.make("proj:manual-lighten:ckpt-retry");
        const ckptRunId = RunId.make("run:manual-lighten:ckpt-retry:1");
        yield* seedCompletedRunThread({
          threadId: ckptThreadId,
          projectId: ckptProjectId,
          runId: ckptRunId,
          now,
          itemCount: 80,
        });

        let injectCheckpointOnce = true;
        const wrappedOrchestrator: Orchestrator.OrchestratorV2["Service"] = {
          ...realOrchestrator,
          dispatch: (command) =>
            Effect.gen(function* () {
              if (
                injectCheckpointOnce &&
                command.type === "message.dispatch" &&
                command.threadId === ckptThreadId
              ) {
                injectCheckpointOnce = false;
                yield* effectOutbox
                  .enqueue([
                    {
                      id: `effect:checkpoint.capture:${ckptRunId}`,
                      commandId: CommandId.make("cmd:manual-lighten:ckpt"),
                      threadId: ckptThreadId,
                      request: {
                        type: "checkpoint.capture",
                        runId: ckptRunId,
                        scopeId: CheckpointScopeId.make("scope:manual-lighten-ckpt"),
                      },
                      availableAt: at(0),
                    },
                  ])
                  .pipe(Effect.orDie);
              }
              return yield* realOrchestrator.dispatch(command);
            }),
        };

        const service = yield* ThreadLightenService.make.pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, wrappedOrchestrator),
        );

        const firstAttempt = yield* service.lightenNow({ threadId: ckptThreadId });
        expect(firstAttempt.lightened).toBe(false);
        expect(firstAttempt.reason).toBe("unsettled_checkpoint");
        const afterRefusal = yield* realOrchestrator.getThreadProjection(ckptThreadId);
        expect(afterRefusal.runs.filter((run) => run.freshContext === true)).toHaveLength(0);

        // Settle the pending checkpoint capture and retry lightenNow on the SAME latestRunId.
        yield* effectOutbox.cancelUnsettled({
          threadId: ckptThreadId,
          effectTypes: ["checkpoint.capture"],
          reason: "checkpoint_settled_for_retry_test",
        });

        const retryAttempt = yield* service.lightenNow({ threadId: ckptThreadId });
        expect(retryAttempt.lightened).toBe(true);
        const afterRetry = yield* realOrchestrator.getThreadProjection(ckptThreadId);
        const freshRunsAfterRetry = afterRetry.runs.filter((run) => run.freshContext === true);
        expect(freshRunsAfterRetry).toHaveLength(1);

        // 2. Concurrent double-clicks on an idle thread serialize under the per-thread lock and
        //    strictly produce 1 winner + 1 new run.
        const dblThreadId = ThreadId.make("thread:manual-lighten:double-click");
        const dblProjectId = ProjectId.make("proj:manual-lighten:double-click");
        const dblRunId = RunId.make("run:manual-lighten:double-click:1");
        yield* seedCompletedRunThread({
          threadId: dblThreadId,
          projectId: dblProjectId,
          runId: dblRunId,
          now,
          itemCount: 80,
        });

        const [clickA, clickB] = yield* Effect.all(
          [
            service.lightenNow({ threadId: dblThreadId }),
            service.lightenNow({ threadId: dblThreadId }),
          ],
          { concurrency: "unbounded" },
        );
        const winners = [clickA, clickB].filter((res) => res.lightened);
        const losers = [clickA, clickB].filter((res) => !res.lightened);
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);

        const afterDoubleClick = yield* realOrchestrator.getThreadProjection(dblThreadId);
        expect(afterDoubleClick.runs.filter((run) => run.freshContext === true)).toHaveLength(1);
      }).pipe(
        Effect.provide(
          makeRealOrchestratorTestLayer({
            autoLightenLongThreads: false,
            autoLightenItemThreshold: 3_000,
            roleMemoryAutoDistill: true,
          }),
        ),
      ),
  );
});

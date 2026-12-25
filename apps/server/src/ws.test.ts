import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bind an isolated WebSocket negotiation fixture.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type WorkflowRun,
  type WorkflowStep,
  AuthSessionId,
  AuthSourceControlWriteScope,
  DEFAULT_SERVER_SETTINGS,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_V2_WS_METHODS,
  EnvironmentId,
  EventId,
  GitManagerError,
  TaskFolderError,
  VcsProcessSpawnError,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  SourceControlRepositoryError,
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  WsSubscribeServerConfigRpc,
  type AuthAccessStreamEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type OrchestrationProjectShell,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerProvider,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { SOCKET_FRAME_PARTS_QUERY_PARAM } from "@t3tools/shared/socketFrameParts";
import * as Deferred from "effect/Deferred";
import {
  type AnyProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "./provider/Errors.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Headers, HttpRouter, HttpServer } from "effect/http";
import * as Context from "effect/Context";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as Ws from "./ws.ts";
import { RpcGroup, RpcMessage, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { vi } from "vite-plus/test";

import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as WorkspaceOrganization from "./workspaceOrganization.ts";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as ThoughtTranslationService from "./thoughtTranslation/ThoughtTranslationService.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryHydration from "./provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistryMutator from "./provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as Workflows from "./workflows/Workflows.ts";
import * as WorkflowRuntime from "./workflows/WorkflowRuntime.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as FeedbackStore from "./feedback/FeedbackStore.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as AgentRulesService from "./rules/AgentRulesService.ts";
import * as AgentSkillsService from "./skills/AgentSkillsService.ts";
import * as RoleProfileService from "./roles/RoleProfileService.ts";
import * as WorkflowGraphService from "./workflows/WorkflowGraphService.ts";
import * as ThreadLightenService from "./orchestration-v2/ThreadLightenService.ts";
import * as AntigravityQuotaService from "./usage/AntigravityQuotaService.ts";
import * as UsageBreakdownService from "./usage/UsageBreakdownService.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as ServerConfigModule from "./config.ts";
import * as Keybindings from "./keybindings.ts";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

import * as EventStore from "./orchestration-v2/EventStore.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { projectIdentitiesDigest } from "./orchestration-v2/ShellStream.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import {
  layerWsRpc,
  resolveOpenDiscoveryForConfig,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
  WS_RPC_SERVER_OPTIONS,
  withLateConfigDiscovery,
} from "./ws.ts";

const snapshotConfig = (fields: Partial<ServerConfig>) =>
  ({ availableEditors: [], settings: {}, ...fields }) as unknown as ServerConfig;

const settingsUpdated = (settings: object): ServerConfigStreamEvent => ({
  version: 1,
  type: "settingsUpdated",
  payload: { settings: settings as ServerConfig["settings"] },
});

it.effect("resends late editors without rolling back updates already sent", () =>
  Effect.gen(function* () {
    const settingsSent = yield* Deferred.make<void>();
    const events = yield* withLateConfigDiscovery(
      snapshotConfig({ settings: { enableProviderUpdateChecks: true } as never }),
      Stream.make(settingsUpdated({ enableProviderUpdateChecks: false })),
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        resolveFileManagerRevealKind: () =>
          Deferred.await(settingsSent).pipe(Effect.as("file-explorer" as const)),
      },
      { resolveTargets: () => Effect.succeed([]) },
      { resolve: () => Effect.succeed([]) },
    ).pipe(
      Stream.tap((event) =>
        event.type === "settingsUpdated" ? Deferred.succeed(settingsSent, undefined) : Effect.void,
      ),
      Stream.runCollect,
    );

    const [first, second] = Array.from(events);
    assert.equal(events.length, 2);
    assert.equal(first?.type, "settingsUpdated");
    assert.equal(second?.type, "snapshot");
    if (second?.type === "snapshot") {
      assert.deepEqual(second.config.availableEditors, ["file-manager"]);
      assert.equal(second.config.shellRevealInFileManagerKind, "file-explorer");
      assert.deepEqual(second.config.settings, { enableProviderUpdateChecks: false } as never);
    }
  }),
);

it.effect("resends a reveal kind and remote targets that outlast the snapshot timeout", () =>
  Effect.gen(function* () {
    const targets = [{ kind: "mdns" as const, host: "test.local" }];
    const finishDiscovery = yield* Deferred.make<typeof targets>();
    const collecting = yield* withLateConfigDiscovery(
      snapshotConfig({ availableEditors: ["file-manager"] }),
      Stream.empty,
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
      },
      { resolveTargets: () => Deferred.await(finishDiscovery) },
      { resolve: () => Effect.succeed([]) },
    ).pipe(Stream.runCollect, Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.succeed(finishDiscovery, targets);
    const events = yield* Fiber.join(collecting);

    const [late, remote] = Array.from(events);
    assert.equal(events.length, 2);
    assert.equal(late?.type, "snapshot");
    if (late?.type === "snapshot") {
      assert.equal(late.config.shellRevealInFileManagerKind, "file-explorer");
    }
    assert.equal(remote?.type, "snapshot");
    if (remote?.type === "snapshot") {
      assert.deepEqual(remote.config.remoteOpenTargets, targets);
      assert.equal(remote.config.shellRevealInFileManagerKind, "file-explorer");
    }
  }),
);

it.effect("runs editor, remote open target and direct endpoint discovery side by side", () =>
  Effect.gen(function* () {
    // Each discovery finishes only once the other two have started, so a
    // config that ran them one after another would never resolve.
    const editorsStarted = yield* Deferred.make<void>();
    const targetsStarted = yield* Deferred.make<void>();
    const endpointsStarted = yield* Deferred.make<void>();
    const startThenAwait = <A>(started: Deferred.Deferred<void>, value: A) =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(
          Effect.forEach([editorsStarted, targetsStarted, endpointsStarted], Deferred.await),
        ),
        Effect.as(value),
      );

    const discovery = yield* resolveOpenDiscoveryForConfig({
      editors: startThenAwait(editorsStarted, ["file-manager" as const]),
      fileManagerRevealKind: Effect.succeed("finder" as const),
      remoteOpenTargets: startThenAwait(targetsStarted, []),
      directEndpoints: startThenAwait(endpointsStarted, []),
    });

    assert.deepEqual(discovery, {
      availableEditors: ["file-manager"],
      shellRevealInFileManager: true,
      shellRevealInFileManagerKind: "finder",
      remoteOpenTargets: [],
      directEndpoints: [],
    });
  }),
);

const ReplayTestLayer = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const resumeSkipsUnknownTypes = (scope: "thread" | "shell") =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-01-05T00:00:00.000Z";
    const threadId = ThreadId.make("thread:replay");
    const projectId = ProjectId.make("project:replay");
    const project = {
      id: projectId,
      title: "Replay",
      workspaceRoot: "/tmp/replay",
      defaultModelSelection: null,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    } satisfies OrchestrationProjectShell;
    const insert = (version: number, unknown = false) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`replay:${version}`}, ${scope === "thread" ? "thread" : "project"},
          ${scope === "thread" ? threadId : projectId}, ${version},
          ${unknown ? "future.event" : scope === "thread" ? "provider-session.detached" : "project.meta-updated"},
          ${now}, 'server', ${JSON.stringify(
            scope === "thread"
              ? { providerSessionId: "session:replay", detachedAt: now }
              : { projectId, updatedAt: now },
          )}, '{}', 2
        ) RETURNING sequence
      `;
    const [before] = yield* insert(0);
    yield* insert(1, true);
    const [after] = yield* insert(2);
    const [highWater] = yield* insert(3, true);
    const updates = yield* PubSub.unbounded();
    let liveSequence = 0;
    const consume = <A extends { readonly kind: string; readonly sequence?: number }, E, R>(
      stream: Stream.Stream<A, E, R>,
    ) =>
      stream.pipe(
        Stream.tap((item) =>
          Effect.gen(function* () {
            if (item.kind !== "synchronized") return;
            const [live] = yield* insert(4);
            liveSequence = live!.sequence;
            const events = yield* store
              .readApplicationEvents({
                afterSequence: highWater!.sequence,
                throughSequence: liveSequence,
              })
              .pipe(Stream.runCollect);
            yield* store.publishCommitted(events);
          }),
        ),
        Stream.takeUntil((item) => item.sequence === liveSequence),
        Stream.map((item) => ({ kind: item.kind as string, sequence: item.sequence })),
        Stream.runCollect,
      );
    const subscription = Effect.gen(function* () {
      return scope === "thread"
        ? yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume))
        : yield* subscribeOrchestrationV2Shell({
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume));
    });
    const items = yield* subscription.pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        getShellSnapshot: () => Effect.die("shell resume must not load a full snapshot"),
        listActiveSubagentThreadIds: () => Effect.succeed([]),
        streamStoredEventsFrom: (
          input: Parameters<
            ThreadManagement.ThreadManagementService["Service"]["streamStoredEventsFrom"]
          >[0],
        ) => {
          assert.equal(input?.afterSequence, highWater!.sequence);
          return store
            .streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 })
            .pipe(Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event));
        },
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectService.ProjectService, {
        getShell: () => Effect.succeedSome(project),
      } as unknown as ProjectService.ProjectService["Service"]),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(updates),
      } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      scope === "thread"
        ? ["event", "synchronized", "event"]
        : ["project.updated", "synchronized", "project.updated"],
    );
    assert.deepEqual(
      items.flatMap((item) => (item.sequence === undefined ? [] : [item.sequence])),
      [after!.sequence, liveSequence],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer));

it.effect("thread resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("thread"),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live("shell resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("shell"),
);

it.effect("coalesces streaming replay before synchronization and the live tail", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:streaming-replay");
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (version: number, text: string, streaming: boolean) => sql<{
      sequence: number;
    }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`streaming-replay:${version}`}, 'thread', ${threadId}, ${version}, 'message.updated',
        ${now}, 'server', ${JSON.stringify({
          createdBy: "agent",
          creationSource: "web",
          id: "message:streaming-replay",
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdAt: now,
          updatedAt: now,
        })}, '{}', 2
      ) RETURNING sequence
    `;
    yield* insert(0, "H", true);
    yield* insert(1, "He", true);
    const [latest] = yield* insert(2, "Hello", true);
    const [completed] = yield* insert(3, "Hello!", false);
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            insert(4, "Next", false).pipe(
              Effect.map(() =>
                store.readAgentEvents({ threadId, afterSequence: completed!.sequence }),
              ),
            ),
          ),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    );
    assert.deepEqual(
      items.map((item) =>
        item.kind === "event"
          ? [item.sequence, item.event.type === "message.updated" ? item.event.payload.text : null]
          : [item.kind],
      ),
      [
        [latest!.sequence, "Hello"],
        [completed!.sequence, "Hello!"],
        ["synchronized"],
        [completed!.sequence + 1, "Next"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell groups read distinct threads once and keep each event's own sequence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (aggregateKind: "thread" | "project", streamId: string, version: number) =>
      sql<{ sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`shell-group:${streamId}:${version}`}, ${aggregateKind}, ${streamId}, ${version},
        ${aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated"},
        ${now}, 'server', ${JSON.stringify(
          aggregateKind === "thread"
            ? { providerSessionId: "session:shell-group", detachedAt: now }
            : { projectId: streamId, updatedAt: now },
        )}, '{}', 2
      ) RETURNING sequence
    `.pipe(Effect.map(([row]) => row!.sequence));
    const shell = (id: string, archivedAt: string | null = null) =>
      ({ id: ThreadId.make(id), archivedAt }) as unknown as OrchestrationV2ThreadShell;
    const project = {
      id: ProjectId.make("project:group"),
    } as unknown as OrchestrationProjectShell;

    const after = yield* insert("project", "project:before", 0);
    yield* insert("thread", "thread:active", 0);
    const archived = yield* insert("thread", "thread:archived", 0);
    const projectUpdated = yield* insert("project", project.id, 0);
    const active = yield* insert("thread", "thread:active", 1);
    const missing = yield* insert("thread", "thread:missing", 0);

    const shellReads: Array<ReadonlyArray<string> | undefined> = [];
    let batchFails = false;
    const collect = (afterSequence: number) =>
      subscribeOrchestrationV2Shell({ afterSequence, requestCompletionMarker: true }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
          ),
        ),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          getShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.suspend(() => {
              shellReads.push(options?.threadIds);
              return batchFails
                ? Effect.fail("batch failed")
                : Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: Number.MAX_SAFE_INTEGER,
                    threads: [shell("thread:active")],
                    archivedThreads: [shell("thread:archived", now)],
                  });
            }),
          getThreadShell: (threadId: string) =>
            Effect.sync(() => {
              shellReads.push([`scalar:${threadId}`]);
              return threadId === "thread:missing"
                ? null
                : shell(threadId, threadId === "thread:archived" ? now : null);
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectService.ProjectService, {
          getShell: () => Effect.succeedSome(project),
        } as unknown as ProjectService.ProjectService["Service"]),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
        ),
      );

    const collectSummary = (afterSequence: number) =>
      collect(afterSequence).pipe(
        Effect.map((items) =>
          items.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
            item.kind === "thread.updated"
              ? [[item.kind, item.sequence, item.thread.id]]
              : item.kind === "thread.removed"
                ? [[item.kind, item.sequence, item.threadId]]
                : item.kind === "project.updated"
                  ? [[item.kind, item.sequence, item.project.id]]
                  : [],
          ),
        ),
      );
    const expectedGroup = [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.updated", active, "thread:active"],
      ["thread.removed", missing, "thread:missing"],
    ];

    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [["thread:archived", "thread:active", "thread:missing"]]);

    shellReads.length = 0;
    assert.deepEqual(yield* collectSummary(active), [
      ["thread.removed", missing, "thread:missing"],
    ]);
    assert.deepEqual(shellReads, [["scalar:thread:missing"]]);

    shellReads.length = 0;
    batchFails = true;
    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [
      ["thread:archived", "thread:active", "thread:missing"],
      ["scalar:thread:archived"],
      ["scalar:thread:active"],
      ["scalar:thread:missing"],
    ]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shares each live event item across subscribers and dedupes bodies per subscriber", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-live");
    const messageId = MessageId.make("message:shared-live");
    const at = DateTime.makeUnsafe("2026-10-31T00:00:00.000Z");
    const owner = { threadId, runId: null, nodeId: null, createdAt: at, updatedAt: at };
    // DateTime memoizes its formatted parts, so only the plain records are frozen.
    const freeze = <A>(value: A): A => {
      if (typeof value === "object" && value !== null && !DateTime.isDateTime(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    const live: ReadonlyArray<OrchestrationV2StoredEvent> = freeze([
      {
        sequence: 1,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:message"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: messageId,
            role: "assistant",
            text: "Done",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
          },
        },
      },
      {
        sequence: 2,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:reply"),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: TurnItemId.make("item:shared-live:reply"),
            type: "assistant_message",
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            status: "completed",
            messageId,
            text: "Done",
            streaming: false,
            startedAt: at,
            completedAt: at,
          },
        },
      },
    ] as ReadonlyArray<OrchestrationV2StoredEvent>);
    const stringify = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(JSON, "stringify")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    // The EventSink hands every subscriber the same projected objects.
    const subscribe = (acceptDedupedBodies: boolean) =>
      subscribeOrchestrationV2Thread({ threadId, afterSequence: 0, acceptDedupedBodies }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(live),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      );
    const [deduped, first, second] = yield* Effect.forEach([true, false, false], subscribe);

    assert.lengthOf(first!, live.length);
    first!.forEach((item, index) => {
      assert.strictEqual(item, second![index]);
      assert.strictEqual(item.kind === "event" && item.event, live[index]!.event);
    });
    assert.strictEqual(deduped![0], first![0]);
    const reply = deduped![1];
    assert.deepInclude(reply?.kind === "event" ? reply.event.payload : undefined, {
      text: "",
      textOmitted: true,
    });
    // The live buffer sizes each shared item once, not once per subscriber.
    assert.lengthOf(
      stringify.mock.calls.filter(([value]) => value?.kind === "event"),
      live.length,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell snapshots omit idle children and older settled threads only on request", () =>
  Effect.gen(function* () {
    const shell = (
      id: string,
      parent: string | null,
      activityRunStatus: "running" | null,
      settledDaysAgo: number | null = null,
    ) =>
      ({
        id: ThreadId.make(id),
        projectId: "project",
        archivedAt: null,
        status: activityRunStatus ?? "completed",
        activityRunStatus,
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        settledOverride: settledDaysAgo === null ? null : "settled",
        settledAt:
          settledDaysAgo === null ? null : DateTime.makeUnsafe(-settledDaysAgo * 86_400_000),
        lineage: {
          parentThreadId: parent === null ? null : ThreadId.make(parent),
          relationshipToParent: parent === null ? null : "subagent",
          rootThreadId: ThreadId.make(parent ?? id),
        },
      }) as unknown as OrchestrationV2ThreadShell;
    const threads = [
      shell("parent", null, null),
      shell("idle", "parent", null),
      shell("live", "parent", "running"),
      ...Array.from({ length: 25 }, (_, index) => shell(`recent-${index}`, null, null, 1)),
      shell("old", null, null, 30),
      shell("remote-parent", null, null, 40),
      shell("remote-child-parent", "parent", null),
    ];
    const firstSnapshot = (input: {
      readonly omitIdleSubagents?: boolean;
      readonly omitOlderSettled?: boolean;
    }) =>
      subscribeOrchestrationV2Shell(input).pipe(
        Effect.flatMap((stream) => stream.pipe(Stream.take(1), Stream.runCollect)),
        Effect.map(([item]) => (item?.kind === "snapshot" ? item.snapshot : null)),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          listActiveShellIndex: () =>
            Effect.succeed(
              threads.map((thread) => ({
                ...thread,
                pinnedAt: null,
                snoozedUntil: null,
                mayBeLive: thread.activityRunStatus !== null,
                hasRemoteTasks: thread.id.startsWith("remote-"),
              })),
            ),
          readShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.succeed(
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: threads.filter(
                  (thread) => options?.threadIds?.includes(thread.id) ?? true,
                ),
                archivedThreads: [],
              }),
            ),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectService.ProjectService, {
          getShell: () => Effect.succeedNone,
        } as unknown as ProjectService.ProjectService["Service"]),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
        ),
      );

    const recent = threads.slice(3, 28).map((thread) => thread.id);
    const full = yield* firstSnapshot({});
    assert.deepEqual(
      full?.threads.map((thread) => thread.id),
      threads.map((thread) => thread.id),
    );
    assert.isUndefined(full?.olderSettled);
    const withoutChildren = yield* firstSnapshot({ omitIdleSubagents: true });
    assert.deepEqual(
      withoutChildren?.threads.map((thread) => thread.id),
      ["parent", "live", ...recent, "old", "remote-parent", "remote-child-parent"],
    );
    // A linked environment's clients nest its task under its parent, so that parent stays: an
    // older settled thread or an idle subagent.
    const withoutOld = yield* firstSnapshot({ omitIdleSubagents: true, omitOlderSettled: true });
    assert.deepEqual(
      withoutOld?.threads.map((thread) => thread.id),
      ["parent", "live", ...recent, "remote-parent", "remote-child-parent"],
    );
    assert.deepEqual(withoutOld?.olderSettled?.counts, [
      { projectId: ProjectId.make("project"), count: 2 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// Build the production RPC layer; unrelated capabilities fail if this test calls them.
const layerUnusedConfigRpcServices = Layer.mergeAll(
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AnalyticsService.AnalyticsService)({}),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: "/unused",
    supported: true,
  }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(AgentMcpServers.AgentMcpServers)({}),
  Layer.mock(WorkspaceOrganization.WorkspaceOrganizationService)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(ThoughtTranslationService.ThoughtTranslationService)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
  Layer.mock(PeerClientPairing.PeerClientPairing)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Workflows.layerDisabled,
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(FeedbackStore.FeedbackStore)({}),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "config-test", legacyCookieName: undefined }),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(AntigravityQuotaService.AntigravityQuotaService)({}),
  Layer.mock(AgentRulesService.AgentRulesService)({}),
  Layer.mock(AgentSkillsService.AgentSkillsService)({}),
  Layer.mock(RoleProfileService.RoleProfileService)({}),
  Layer.mock(WorkflowGraphService.WorkflowGraphService)({}),
  Layer.mock(ThreadLightenService.ThreadLightenService)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(UsageBreakdownService.UsageBreakdownService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  FeatureFlags.layerTest(),
);

const layerConfigSources = Layer.mergeAll(
  Keybindings.layer,
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(
    Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
  ),
).pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-config-subscription-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live.each([
  { subject: "desktop-bootstrap", extensions: "", framed: false },
  { subject: "desktop-bootstrap", extensions: "", framed: true },
  { subject: "one-time-token", extensions: "permessage-deflate", framed: false },
  { subject: "cloud-connect", extensions: "permessage-deflate", framed: false },
])(
  "negotiates compression for $subject sessions (framed=$framed)",
  ({ subject, extensions, framed }) =>
    Effect.gen(function* () {
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ServerBrowser.ServerBrowser)({
          profileReporter: Effect.succeed(() => Effect.void),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("compression-test"),
              subject,
              method: "bearer-access-token",
              scopes: [],
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "compression-test",
          legacyCookieName: undefined,
          markConnected: () => Effect.void,
          markDisconnected: () => Effect.void,
          awaitInvalidation: () => Effect.never,
        }),
        Layer.mock(AnalyticsService.AnalyticsService)({ recordOwners: () => Effect.void }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.fail(
              new VcsProcessSpawnError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                cause: "No VCS commands in the compression fixture",
              }),
            ),
        }),
        ProviderInstallationGate.layer,
        FetchHttpClient.layer,
      );
      const context = yield* Layer.build(
        HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
              websocket: { perMessageDeflate: true },
            }),
          ),
          Layer.provide(services),
          Layer.provide(layerConfigSources),
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}${framed ? `&${SOCKET_FRAME_PARTS_QUERY_PARAM}=1` : ""}`,
              {
                origin: "t3code://app",
              },
            ),
        ),
        (socket) => Effect.sync(() => socket.terminate()),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
          }),
      );
      assert.equal(socket.extensions, extensions);
    }).pipe(Effect.scoped),
);

it.effect.each([
  "pending",
  "cached",
  "direct-pending",
  "direct-cached",
  "direct-failed",
  "direct-interrupted",
] as const)(
  "%s endpoint discovery preserves initial config and updates through discovery and ACK",
  (discovery) =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      const settings = yield* ServerSettings.ServerSettingsService;
      const keybindingsSubscribed = yield* Deferred.make<void>();
      const settingsSubscribed = yield* Deferred.make<void>();
      const keybindingsChanges = keybindings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(keybindingsSubscribed, undefined)),
      );
      const settingsChanges = settings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(settingsSubscribed, undefined)),
      );
      const initialKeybindings = (yield* keybindings.getSnapshot).keybindings;
      const discoveryStarted = yield* Deferred.make<void>();
      const finishDiscovery = yield* Deferred.make<void>();
      const remoteDiscoveryStarted = yield* Deferred.make<void>();
      const finishRemoteDiscovery = yield* Deferred.make<void>();
      const targets = [{ kind: "mdns" as const, host: "test.local" }];
      const direct = discovery.startsWith("direct-");
      const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
      const endpoints = [
        ...bound,
        { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" },
      ];
      const directStarted = yield* Deferred.make<void>();
      const finishDirect = yield* Deferred.make<void>();
      const directStopped = yield* Deferred.make<void>();
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () =>
            Deferred.succeed(discoveryStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishDiscovery)),
              Effect.as([]),
            ),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () =>
            Deferred.succeed(remoteDiscoveryStarted, undefined).pipe(
              Effect.andThen(
                discovery === "cached" || direct
                  ? Effect.void
                  : Deferred.await(finishRemoteDiscovery),
              ),
              Effect.as(targets),
            ),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed(discovery === "direct-cached" ? endpoints : bound),
          resolve: () =>
            direct
              ? Deferred.succeed(directStarted, undefined).pipe(
                  Effect.andThen(
                    discovery === "direct-cached" ? Effect.void : Deferred.await(finishDirect),
                  ),
                  Effect.andThen(
                    discovery === "direct-failed"
                      ? Effect.die("probe failed")
                      : Effect.succeed(endpoints),
                  ),
                  Effect.onExit(() => Deferred.succeed(directStopped, undefined)),
                )
              : Effect.succeed(bound),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("config-test"),
            label: "Config test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "config-test-session",
            }),
        }),
        // Signal subscription on either accessor so the test also fails, rather
        // than hangs, against a handler that subscribes after the snapshot.
        Layer.succeed(Keybindings.Keybindings, {
          ...keybindings,
          streamChanges: Stream.unwrap(keybindingsChanges),
          subscribeChanges: keybindingsChanges,
        }),
        Layer.succeed(ServerSettings.ServerSettingsService, {
          ...settings,
          streamChanges: Stream.unwrap(settingsChanges),
          subscribeChanges: settingsChanges,
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("config-test"),
              subject: "config-test",
              method: "browser-session-cookie",
              scopes: [],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.merge(RpcAuthorization.layer([])), Layer.provide(configRpcServices)),
        ),
      );
      const requestId = RpcMessage.RequestId("config");
      const acknowledge = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* Deferred.await(discoveryStarted);
      assert.isTrue(yield* Deferred.isDone(remoteDiscoveryStarted));

      const duringDiscovery = yield* settings.updateSettings({ defaultAutoPull: true });
      yield* Deferred.succeed(finishDiscovery, undefined);
      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.deepEqual(
        snapshot.config.remoteOpenTargets,
        discovery === "cached" || direct ? targets : [],
      );
      assert.deepEqual(
        snapshot.config.directEndpoints,
        discovery === "direct-cached" ? endpoints : bound,
      );
      assert.isFalse(snapshot.config.settings.defaultAutoPull);
      assert.deepEqual(snapshot.config.keybindings, initialKeybindings);
      const duringAck = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+y",
        command: "terminal.toggle",
      });
      yield* acknowledge;
      yield* Deferred.await(keybindingsSubscribed);
      yield* Deferred.await(settingsSubscribed);

      // Later updates expose a dropped buffered event as a value mismatch, not a timeout.
      const latestSettings = yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      const latestKeybindings = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+z",
        command: "terminal.split",
      });
      const expectedSettings = [duringDiscovery, latestSettings].map((value) =>
        ServerSettings.redactServerSettingsForClient(value, { secretReferences: true }),
      );
      const expectedKeybindings = [duringAck.keybindings, latestKeybindings.keybindings];
      // The two sources can interleave, but each must retain its own publication order.
      for (let i = 0; i < 4; i++) {
        const event = yield* Queue.take(responses);
        if (event.type === "settingsUpdated") {
          assert.deepEqual(event.payload.settings, expectedSettings.shift());
        } else {
          assert.equal(event.type, "keybindingsUpdated");
          if (event.type !== "keybindingsUpdated")
            return yield* Effect.die("Unexpected config event");
          assert.deepEqual(event.payload.keybindings, expectedKeybindings.shift());
          assert.deepEqual(event.payload.issues, []);
        }
        yield* acknowledge;
      }
      assert.isEmpty(expectedSettings);
      assert.isEmpty(expectedKeybindings);
      if (discovery === "pending") {
        yield* Deferred.await(remoteDiscoveryStarted);
        yield* Deferred.succeed(finishRemoteDiscovery, undefined);
        const resolved = yield* Queue.take(responses);
        assert.equal(resolved.type, "snapshot");
        if (resolved.type !== "snapshot") return yield* Effect.die("Missing remote targets");
        assert.deepEqual(resolved.config.remoteOpenTargets, targets);
        assert.deepEqual(
          resolved.config.settings,
          ServerSettings.redactServerSettingsForClient(latestSettings, { secretReferences: true }),
        );
        assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
        yield* acknowledge;
      }
      if (direct) {
        yield* Deferred.await(directStarted);
        if (discovery === "direct-pending") {
          yield* Deferred.succeed(finishDirect, undefined);
          const resolved = yield* Queue.take(responses);
          assert.equal(resolved.type, "snapshot");
          if (resolved.type !== "snapshot") return yield* Effect.die("Missing direct endpoints");
          assert.deepEqual(resolved.config.directEndpoints, endpoints);
          assert.deepEqual(
            resolved.config.settings,
            ServerSettings.redactServerSettingsForClient(latestSettings, {
              secretReferences: true,
            }),
          );
          assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
          yield* acknowledge;
        } else if (discovery === "direct-failed") {
          yield* Deferred.succeed(finishDirect, undefined);
          yield* Deferred.await(directStopped);
          yield* settings.updateSettings({ defaultAutoPull: false });
          const event = yield* Queue.take(responses);
          assert.equal(event.type, "settingsUpdated");
          yield* acknowledge;
        }
      }
      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
      if (direct) yield* Deferred.await(directStopped);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect(
  "propagates monotonic usageAccessRevocationGeneration on subscribeServerConfig snapshots, settingsUpdated events, and serverGetConfig",
  () =>
    Effect.gen(function* () {
      const agyId = ProviderInstanceId.make("antigravity");
      const agyKind = ProviderDriverKind.make("antigravity");
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "allowed",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("revgen-test"),
            label: "Revgen test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "revgen-test-session",
            }),
        }),
      );
      const getConfigResponses = yield* Queue.unbounded<ServerConfig>();
      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : response._tag === "Exit" && Exit.isSuccess(response.exit)
              ? Queue.offer(getConfigResponses, response.exit.value as ServerConfig).pipe(
                  Effect.asVoid,
                )
              : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("revgen-test"),
              subject: "revgen-test",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      const subId = RpcMessage.RequestId("revgen-sub");
      const ack = server.write(0, { _tag: "Ack", requestId: subId });
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });

      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing snapshot");
      assert.equal(initialSnapshot.config.usageAccessRevocationGeneration, 0);
      assert.equal(
        initialSnapshot.config.usageAccessRevocationBootId,
        settings.usageAccessRevocationBootId,
      );
      assert.ok(
        typeof initialSnapshot.config.usageAccessRevocationBootId === "string" &&
          initialSnapshot.config.usageAccessRevocationBootId.length > 0,
      );
      yield* ack;

      // Revoke usageAccess -> settingsUpdated carries usageAccessRevocationGeneration === 1.
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "denied",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      const revokedEvent = yield* Queue.take(responses);
      assert.equal(revokedEvent.type, "settingsUpdated");
      if (revokedEvent.type !== "settingsUpdated") {
        return yield* Effect.die("Expected settingsUpdated");
      }
      assert.equal(revokedEvent.payload.usageAccessRevocationGeneration, 1);
      assert.equal(
        revokedEvent.payload.usageAccessRevocationBootId,
        settings.usageAccessRevocationBootId,
      );
      yield* ack;

      // Re-grant usageAccess -> settingsUpdated preserves monotonic generation === 1.
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "allowed",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      const regrantedEvent = yield* Queue.take(responses);
      assert.equal(regrantedEvent.type, "settingsUpdated");
      if (regrantedEvent.type !== "settingsUpdated") {
        return yield* Effect.die("Expected settingsUpdated");
      }
      assert.equal(regrantedEvent.payload.usageAccessRevocationGeneration, 1);
      assert.equal(
        regrantedEvent.payload.usageAccessRevocationBootId,
        settings.usageAccessRevocationBootId,
      );
      yield* ack;

      // Unary serverGetConfig also carries usageAccessRevocationGeneration === 1.
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("revgen-get"),
        tag: WS_METHODS.serverGetConfig,
        payload: {},
        headers: Headers.empty,
      });
      const fetchedConfig = yield* Queue.take(getConfigResponses);
      assert.equal(fetchedConfig.usageAccessRevocationGeneration, 1);
      assert.equal(fetchedConfig.usageAccessRevocationBootId, settings.usageAccessRevocationBootId);

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect(
  "re-sanitizes providers at loadServerConfig completion and when subscribeServerConfig usageLimitSources reuses cached providers after revocation",
  () =>
    Effect.gen(function* () {
      const agyId = ProviderInstanceId.make("antigravity");
      const agyKind = ProviderDriverKind.make("antigravity");
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "allowed",
            config: { authMethod: "oauth-personal" },
          },
        },
      });

      const baseProvider: ServerProvider = {
        instanceId: agyId,
        driver: agyKind,
        displayName: "Antigravity",
        enabled: true,
        installed: true,
        version: "1.5.14",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-30T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: "2026-11-30T00:00:00.000Z",
          windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 88 }],
        },
      };

      const sourceSanitizeReached = yield* Deferred.make<void>();
      let notifyNextSanitize = false;
      const sanitizeLive = (providers: ReadonlyArray<ServerProvider>) =>
        Effect.gen(function* () {
          if (notifyNextSanitize) {
            notifyNextSanitize = false;
            yield* Deferred.succeed(sourceSanitizeReached, undefined);
          }
          const state = yield* settings.getUsageAccessState!(agyId);
          if (state.allowed && state.revocationGeneration === 0) {
            return providers;
          }
          return providers.map((provider) =>
            provider.instanceId === agyId && provider.usageLimits
              ? {
                  ...provider,
                  usageLimits: {
                    checkedAt: provider.usageLimits.checkedAt,
                    windows: [],
                    needsUsageAccess: true as const,
                  },
                }
              : provider,
          );
        });

      const editorsStarted = yield* Deferred.make<void>();
      const editorsRelease = yield* Deferred.make<void>();
      let gateEditors = false;
      const usageSourcesQueue = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
      yield* Queue.offer(usageSourcesQueue, []);

      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const getConfigResponses = yield* Queue.unbounded<ServerConfig>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () =>
            gateEditors
              ? Deferred.succeed(editorsStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(editorsRelease)),
                  Effect.as([]),
                )
              : Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: sanitizeLive([baseProvider]),
          sanitizeProvidersForLiveUsageAccess: sanitizeLive,
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([]),
          streamChanges: Stream.fromQueue(usageSourcesQueue),
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-resanitize-test"),
            label: "WS resanitize test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-resanitize-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : response._tag === "Exit" && Exit.isSuccess(response.exit)
              ? Queue.offer(getConfigResponses, response.exit.value as ServerConfig).pipe(
                  Effect.asVoid,
                )
              : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-resanitize-test"),
              subject: "ws-resanitize-test",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      // 1. Subscribe while allowed -> initial snapshot carries 88% quota.
      const subId = RpcMessage.RequestId("resanitize-sub");
      const ack = server.write(0, { _tag: "Ack", requestId: subId });
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: { usageLimitsCommand: true },
        headers: Headers.empty,
      });
      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing snapshot");
      assert.equal(initialSnapshot.config.providers[0]?.usageLimits?.windows[0]?.usedPercent, 88);
      yield* ack;

      // 2. Start unary serverGetConfig paused during resolveAvailableEditors (AFTER getProviders returned 88%).
      gateEditors = true;
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("resanitize-get"),
        tag: WS_METHODS.serverGetConfig,
        payload: { usageLimitsCommand: true },
        headers: Headers.empty,
      });
      yield* Deferred.await(editorsStarted);

      // Revoke usageAccess while loadServerConfig is paused (and without any providerRegistry.streamChanges emission).
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "denied",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      // Release loadServerConfig -> final returned config must carry consistent denied settings, generation 1, bootId, and sanitized providers!
      yield* Deferred.succeed(editorsRelease, undefined);
      const fetched = yield* Queue.take(getConfigResponses);
      assert.equal(fetched.settings.providerInstances?.[agyId]?.usageAccess, "denied");
      assert.equal(fetched.usageAccessRevocationGeneration, 1);
      assert.equal(fetched.usageAccessRevocationBootId, settings.usageAccessRevocationBootId);
      assert.deepEqual(fetched.providers[0]?.usageLimits, {
        checkedAt: "2026-11-30T00:00:00.000Z",
        windows: [],
        needsUsageAccess: true,
      });

      // Drain the settingsUpdated event from the subscription.
      const settingsEvent = yield* Queue.take(responses);
      assert.equal(settingsEvent.type, "settingsUpdated");
      yield* ack;

      // 3. Emit a usageLimitSources change so zipLatestWith reuses the initial cached providers array (which had 88%).
      // The re-sanitization step must scrub it before emitting providerStatuses!
      notifyNextSanitize = true;
      yield* Queue.offer(usageSourcesQueue, [
        {
          id: UsageLimitSourceId.make("cliproxy:resanitize"),
          kind: "cliproxy",
          label: "CLIProxy",
          checkedAt: "2026-11-30T00:00:05.000Z",
          accounts: [],
          error: "temporary",
        },
      ]);
      yield* Deferred.await(sourceSanitizeReached);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 second");
      const statusEvent = yield* Queue.take(responses);
      assert.equal(statusEvent.type, "providerStatuses");
      if (statusEvent.type !== "providerStatuses") {
        return yield* Effect.die("Expected providerStatuses");
      }
      assert.deepEqual(statusEvent.payload.providers[0]?.usageLimits, {
        checkedAt: "2026-11-30T00:00:00.000Z",
        windows: [],
        needsUsageAccess: true,
      });

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect(
  "fails closed for a custom provider instance removed while discovery is pending across real ProviderRegistry, serverGetConfig, and subscribeServerConfig initial snapshot",
  () =>
    Effect.gen(function* () {
      const removedGrokId = ProviderInstanceId.make("grok-removed-in-flight");
      const keptCodexId = ProviderInstanceId.make("codex-kept-in-flight");
      const grokKind = ProviderDriverKind.make("grok");
      const codexKind = ProviderDriverKind.make("codex");

      const serverConfig = yield* ServerConfigModule.ServerConfig;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        providerInstances: {
          [removedGrokId]: {
            driver: grokKind,
            displayName: "Removed Grok",
            enabled: true,
            usageAccess: "allowed",
            config: {},
          },
          [keptCodexId]: {
            driver: codexKind,
            displayName: "Kept Codex",
            enabled: true,
            usageAccess: "allowed",
            config: {},
          },
        },
      });

      const makeProviderHostLayer = Layer.succeed(
        ProviderHost.ProviderHost,
        ProviderHost.ProviderHost.of({
          compatibility: () => Effect.undefined,
          paths: {
            cwd: process.cwd(),
            baseDir: serverConfig.baseDir,
            stateDir: serverConfig.stateDir,
            providerStatusCacheDir: serverConfig.providerStatusCacheDir,
            attachmentsDir: serverConfig.attachmentsDir,
          },
          settings: {
            get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
            changes: Stream.empty,
            subscribe: Effect.succeed(Stream.empty),
          },
          shouldRunBackgroundWork: () => Effect.succeed(false),
          resolveAttachmentPath: () => null,
          credentials: () => Effect.die("unused"),
        }),
      );

      const makeDriver = (
        driverKind: ProviderDriverKind,
        makeSnapshot: (instanceId: ProviderInstanceId, displayName: string) => ServerProvider,
      ): AnyProviderDriver => ({
        driverKind,
        metadata: { displayName: String(driverKind) },
        configSchema: Schema.Struct({}),
        defaultConfig: () => ({}),
        create: (input) =>
          Effect.gen(function* () {
            const snap = makeSnapshot(input.instanceId, input.displayName ?? String(driverKind));
            const managed = yield* makeManagedServerProvider({
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: driverKind,
                    packageName: null,
                  }),
                ),
              getSettings: Effect.succeed({ enabled: input.enabled }),
              streamSettings: Stream.empty,
              haveSettingsChanged: () => false,
              initialSnapshot: () => Effect.succeed(snap),
              checkProvider: Effect.succeed(snap),
              ...(input.usageAccess ? { usageAccess: input.usageAccess } : {}),
              ...(input.usageAccessGeneration
                ? { usageAccessGeneration: input.usageAccessGeneration }
                : {}),
              ...(driverKind === grokKind
                ? {
                    usageAccessPolicy: "needsUsageAccess" as const,
                    clearAuthEmailOnUsageRevoke: true,
                  }
                : {}),
              refreshInterval: "1 hour",
            }).pipe(
              Effect.provide(makeProviderHostLayer),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: driverKind,
                    instanceId: input.instanceId,
                    detail: cause.message,
                    cause,
                  }),
              ),
            );
            return {
              instanceId: input.instanceId,
              driverKind,
              continuationIdentity: {
                driverKind,
                continuationKey: `${driverKind}:${input.instanceId}`,
              },
              displayName: input.displayName,
              accentColor: input.accentColor,
              enabled: input.enabled,
              snapshot: managed,
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance;
          }),
      });

      const initialConfigMap = ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(
        yield* settings.getSettings,
      );
      const built = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
        drivers: [
          makeDriver(grokKind, (instanceId, displayName) => ({
            instanceId,
            driver: grokKind,
            displayName,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: {
              status: "authenticated",
              type: "cached_token",
              email: "removed-secret@x.ai",
            },
            checkedAt: "2026-11-30T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt: "2026-11-30T00:00:00.000Z",
              windows: [{ id: "subscription", kind: "weekly", label: "Weekly", usedPercent: 73 }],
            },
          })),
          makeDriver(codexKind, (instanceId, displayName) => ({
            instanceId,
            driver: codexKind,
            displayName,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated", email: "kept@example.com" },
            checkedAt: "2026-11-30T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          })),
        ],
        configMap: initialConfigMap,
        getUsageAccessRevocationGeneration: settings.getUsageAccessRevocationGeneration,
        getUsageAccessState: settings.getUsageAccessState,
      }).pipe(Effect.provide(Layer.mock(SecretResolver.SecretResolver)({})));

      const realProviderRegistry = yield* ProviderRegistry.ProviderRegistry.pipe(
        Effect.provide(
          ProviderRegistry.layer.pipe(
            Layer.provide(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, built.registry),
            ),
            Layer.provide(
              Layer.succeed(
                ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                built.mutator,
              ),
            ),
            Layer.provide(ModelManifest.layerTest),
            Layer.provide(ProviderLatestVersions.layer),
            Layer.provide(
              ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-ws-removed-failclosed-" }),
            ),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );

      yield* realProviderRegistry.refresh();
      const before = yield* realProviderRegistry.getProviders;
      assert.equal(
        before.find((p) => p.instanceId === removedGrokId)?.auth.email,
        "removed-secret@x.ai",
      );
      assert.equal(
        before.find((p) => p.instanceId === removedGrokId)?.usageLimits?.windows[0]?.usedPercent,
        73,
      );

      let startedEditors = 0;
      const bothEditorsStarted = yield* Deferred.make<void>();
      const releaseEditors = yield* Deferred.make<void>();
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const getConfigResponses = yield* Queue.unbounded<ServerConfig>();

      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () =>
            Effect.suspend(() => {
              startedEditors += 1;
              const notify =
                startedEditors >= 2 ? Deferred.succeed(bothEditorsStarted, undefined) : Effect.void;
              return notify.pipe(Effect.andThen(Deferred.await(releaseEditors)), Effect.as([]));
            }),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.succeed(ProviderRegistry.ProviderRegistry, realProviderRegistry),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([]),
          streamChanges: Stream.make([]),
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-removed-failclosed"),
            label: "WS removed fail-closed test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-removed-failclosed-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : response._tag === "Exit" && Exit.isSuccess(response.exit)
              ? Queue.offer(getConfigResponses, response.exit.value as ServerConfig).pipe(
                  Effect.asVoid,
                )
              : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-removed-failclosed"),
              subject: "ws-removed-failclosed",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      // Start BOTH unary serverGetConfig and subscribeServerConfig so both capture `before`
      // (containing removedGrokId with 73% quota & removed-secret@x.ai) and pause in discovery.
      const subId = RpcMessage.RequestId("removed-sub");
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("removed-get"),
        tag: WS_METHODS.serverGetConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* Deferred.await(bothEditorsStarted);

      // Remove the allowed custom Grok instance and finish reconcile while discovery is paused.
      yield* settings.updateProviderInstance({
        operation: "remove",
        instanceId: removedGrokId,
      });
      const updatedSettings = yield* settings.getSettings;
      yield* built.mutator.reconcile(
        ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(updatedSettings),
      );
      assert.isUndefined(yield* built.registry.getInstance(removedGrokId));

      // Release discovery: BOTH unary serverGetConfig and subscribeServerConfig initial snapshot
      // must drop the removed instance (0 leak of old quota/email) and carry consistent settings + generation!
      yield* Deferred.succeed(releaseEditors, undefined);

      const fetched = yield* Queue.take(getConfigResponses);
      assert.isUndefined(
        fetched.providers.find((provider) => provider.instanceId === removedGrokId),
      );
      assert.isDefined(fetched.providers.find((provider) => provider.instanceId === keptCodexId));
      assert.isFalse(JSON.stringify(fetched.providers).includes("removed-secret@x.ai"));
      assert.isUndefined(fetched.settings.providerInstances?.[removedGrokId]);
      assert.equal(fetched.usageAccessRevocationGeneration, 1);
      assert.equal(fetched.usageAccessRevocationBootId, settings.usageAccessRevocationBootId);

      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.isUndefined(
        initialSnapshot.config.providers.find((provider) => provider.instanceId === removedGrokId),
      );
      assert.isDefined(
        initialSnapshot.config.providers.find((provider) => provider.instanceId === keptCodexId),
      );
      assert.isFalse(
        JSON.stringify(initialSnapshot.config.providers).includes("removed-secret@x.ai"),
      );
      assert.isUndefined(initialSnapshot.config.settings.providerInstances?.[removedGrokId]);
      assert.equal(initialSnapshot.config.usageAccessRevocationGeneration, 1);
      assert.equal(
        initialSnapshot.config.usageAccessRevocationBootId,
        settings.usageAccessRevocationBootId,
      );

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "discards stale pre-replacement grok snapshot and returns clean replacement codex snapshot when same instanceId switches driver during pending discovery",
  () =>
    Effect.gen(function* () {
      const sharedId = ProviderInstanceId.make("custom-slot-swap");
      const grokKind = ProviderDriverKind.make("grok");
      const codexKind = ProviderDriverKind.make("codex");

      const serverConfig = yield* ServerConfigModule.ServerConfig;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        providerInstances: {
          [sharedId]: {
            driver: grokKind,
            displayName: "Slot Grok",
            enabled: true,
            usageAccess: "allowed",
            config: {},
          },
        },
      });

      const makeProviderHostLayer = Layer.succeed(
        ProviderHost.ProviderHost,
        ProviderHost.ProviderHost.of({
          compatibility: () => Effect.undefined,
          paths: {
            cwd: process.cwd(),
            baseDir: serverConfig.baseDir,
            stateDir: serverConfig.stateDir,
            providerStatusCacheDir: serverConfig.providerStatusCacheDir,
            attachmentsDir: serverConfig.attachmentsDir,
          },
          settings: {
            get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
            changes: Stream.empty,
            subscribe: Effect.succeed(Stream.empty),
          },
          shouldRunBackgroundWork: () => Effect.succeed(false),
          resolveAttachmentPath: () => null,
          credentials: () => Effect.die("unused"),
        }),
      );

      const makeDriver = (
        driverKind: ProviderDriverKind,
        makeSnapshot: (instanceId: ProviderInstanceId, displayName: string) => ServerProvider,
      ): AnyProviderDriver => ({
        driverKind,
        metadata: { displayName: String(driverKind) },
        configSchema: Schema.Struct({}),
        defaultConfig: () => ({}),
        create: (input) =>
          Effect.gen(function* () {
            const snap = makeSnapshot(input.instanceId, input.displayName ?? String(driverKind));
            const managed = yield* makeManagedServerProvider({
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: driverKind,
                    packageName: null,
                  }),
                ),
              getSettings: Effect.succeed({ enabled: input.enabled }),
              streamSettings: Stream.empty,
              haveSettingsChanged: () => false,
              initialSnapshot: () => Effect.succeed(snap),
              checkProvider: Effect.succeed(snap),
              ...(input.usageAccess ? { usageAccess: input.usageAccess } : {}),
              ...(input.usageAccessGeneration
                ? { usageAccessGeneration: input.usageAccessGeneration }
                : {}),
              ...(driverKind === grokKind
                ? {
                    usageAccessPolicy: "needsUsageAccess" as const,
                    clearAuthEmailOnUsageRevoke: true,
                  }
                : {}),
              refreshInterval: "1 hour",
            }).pipe(
              Effect.provide(makeProviderHostLayer),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: driverKind,
                    instanceId: input.instanceId,
                    detail: cause.message,
                    cause,
                  }),
              ),
            );
            return {
              instanceId: input.instanceId,
              driverKind,
              continuationIdentity: {
                driverKind,
                continuationKey: `${driverKind}:${input.instanceId}`,
              },
              displayName: input.displayName,
              accentColor: input.accentColor,
              enabled: input.enabled,
              snapshot: managed,
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance;
          }),
      });

      const built = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
        drivers: [
          makeDriver(grokKind, (instanceId, displayName) => ({
            instanceId,
            driver: grokKind,
            displayName,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: {
              status: "authenticated",
              type: "cached_token",
              email: "old-grok-slot@x.ai",
            },
            checkedAt: "2026-11-30T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt: "2026-11-30T00:00:00.000Z",
              windows: [{ id: "subscription", kind: "weekly", label: "Weekly", usedPercent: 91 }],
            },
          })),
          makeDriver(codexKind, (instanceId, displayName) => ({
            instanceId,
            driver: codexKind,
            displayName,
            enabled: true,
            installed: true,
            version: "2.0.0",
            status: "ready",
            auth: { status: "authenticated", email: "clean-codex@example.com" },
            checkedAt: "2026-11-30T00:01:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          })),
        ],
        configMap: ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(
          yield* settings.getSettings,
        ),
        getUsageAccessRevocationGeneration: settings.getUsageAccessRevocationGeneration,
        getUsageAccessState: settings.getUsageAccessState,
      }).pipe(Effect.provide(Layer.mock(SecretResolver.SecretResolver)({})));

      const realProviderRegistry = yield* ProviderRegistry.ProviderRegistry.pipe(
        Effect.provide(
          ProviderRegistry.layer.pipe(
            Layer.provide(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, built.registry),
            ),
            Layer.provide(
              Layer.succeed(
                ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                built.mutator,
              ),
            ),
            Layer.provide(ModelManifest.layerTest),
            Layer.provide(ProviderLatestVersions.layer),
            Layer.provide(
              ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-ws-driver-swap-" }),
            ),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );

      yield* realProviderRegistry.refresh();
      const before = yield* realProviderRegistry.getProviders;
      assert.equal(before.find((p) => p.instanceId === sharedId)?.driver, grokKind);
      assert.equal(before.find((p) => p.instanceId === sharedId)?.auth.email, "old-grok-slot@x.ai");

      let startedEditors = 0;
      const bothEditorsStarted = yield* Deferred.make<void>();
      const releaseEditors = yield* Deferred.make<void>();
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const getConfigResponses = yield* Queue.unbounded<ServerConfig>();

      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () =>
            Effect.suspend(() => {
              startedEditors += 1;
              const notify =
                startedEditors >= 2 ? Deferred.succeed(bothEditorsStarted, undefined) : Effect.void;
              return notify.pipe(Effect.andThen(Deferred.await(releaseEditors)), Effect.as([]));
            }),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.succeed(ProviderRegistry.ProviderRegistry, realProviderRegistry),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([]),
          streamChanges: Stream.make([]),
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-driver-swap"),
            label: "WS driver swap test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-driver-swap-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : response._tag === "Exit" && Exit.isSuccess(response.exit)
              ? Queue.offer(getConfigResponses, response.exit.value as ServerConfig).pipe(
                  Effect.asVoid,
                )
              : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-driver-swap"),
              subject: "ws-driver-swap",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      const subId = RpcMessage.RequestId("swap-sub");
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("swap-get"),
        tag: WS_METHODS.serverGetConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* Deferred.await(bothEditorsStarted);

      // Replace the same instanceId from grok -> codex and complete reconcile while discovery is paused.
      yield* settings.updateSettings({
        providerInstances: {
          [sharedId]: {
            driver: codexKind,
            displayName: "Slot Codex",
            enabled: true,
            usageAccess: "allowed",
            config: {},
          },
        },
      });
      yield* built.mutator.reconcile(
        ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap(
          yield* settings.getSettings,
        ),
      );
      assert.equal((yield* built.registry.getInstance(sharedId))?.driverKind, codexKind);

      yield* Deferred.succeed(releaseEditors, undefined);

      const fetched = yield* Queue.take(getConfigResponses);
      const fetchedSlot = fetched.providers.find((provider) => provider.instanceId === sharedId);
      assert.equal(fetchedSlot?.driver, codexKind);
      assert.equal(fetchedSlot?.auth.email, "clean-codex@example.com");
      assert.isUndefined(fetchedSlot?.usageLimits);
      assert.isFalse(JSON.stringify(fetched.providers).includes("old-grok-slot@x.ai"));
      assert.equal(fetched.settings.providerInstances?.[sharedId]?.driver, codexKind);

      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      const snapshotSlot = initialSnapshot.config.providers.find(
        (provider) => provider.instanceId === sharedId,
      );
      assert.equal(snapshotSlot?.driver, codexKind);
      assert.equal(snapshotSlot?.auth.email, "clean-codex@example.com");
      assert.isUndefined(snapshotSlot?.usageLimits);
      assert.isFalse(
        JSON.stringify(initialSnapshot.config.providers).includes("old-grok-slot@x.ai"),
      );
      assert.equal(
        initialSnapshot.config.settings.providerInstances?.[sharedId]?.driver,
        codexKind,
      );

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "retries same-generation read when usageAccess is revoked while final getSettings is paused across serverGetConfig and subscribeServerConfig",
  () =>
    Effect.gen(function* () {
      const agyId = ProviderInstanceId.make("antigravity");
      const agyKind = ProviderDriverKind.make("antigravity");
      const baseSettings = yield* ServerSettings.ServerSettingsService;
      yield* baseSettings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "allowed",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      const preRevokeSettings = yield* baseSettings.getSettings;

      let gateGetSettingsCallNumber: number | null = null;
      let getSettingsCalls = 0;
      let pausedStarted = yield* Deferred.make<void>();
      let pausedRelease = yield* Deferred.make<void>();
      const wrappedSettings: ServerSettings.ServerSettingsService["Service"] = {
        ...baseSettings,
        getSettings: Effect.suspend(() => {
          getSettingsCalls += 1;
          if (gateGetSettingsCallNumber === getSettingsCalls) {
            gateGetSettingsCallNumber = null;
            return Deferred.succeed(pausedStarted, undefined).pipe(
              Effect.andThen(Deferred.await(pausedRelease)),
              // Return the stale pre-revocation "allowed" snapshot to prove the generation retry
              // discards it instead of pairing old settings with new revocationGeneration.
              Effect.as(preRevokeSettings),
            );
          }
          return baseSettings.getSettings;
        }),
      };

      const baseProvider: ServerProvider = {
        instanceId: agyId,
        driver: agyKind,
        displayName: "Antigravity",
        enabled: true,
        installed: true,
        version: "1.5.14",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-30T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: "2026-11-30T00:00:00.000Z",
          windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 88 }],
        },
      };

      const sanitizeLive = (providers: ReadonlyArray<ServerProvider>) =>
        Effect.gen(function* () {
          const state = yield* baseSettings.getUsageAccessState!(agyId);
          if (state.allowed && state.revocationGeneration === 0) {
            return providers;
          }
          return providers.map((provider) =>
            provider.instanceId === agyId && provider.usageLimits
              ? {
                  ...provider,
                  usageLimits: {
                    checkedAt: provider.usageLimits.checkedAt,
                    windows: [],
                    needsUsageAccess: true as const,
                  },
                }
              : provider,
          );
        });

      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const getConfigResponses = yield* Queue.unbounded<ServerConfig>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.succeed(ServerSettings.ServerSettingsService, wrappedSettings),
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: sanitizeLive([baseProvider]),
          sanitizeProvidersForLiveUsageAccess: sanitizeLive,
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([]),
          streamChanges: Stream.make([]),
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-gen-loop-test"),
            label: "WS gen loop test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-gen-loop-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : response._tag === "Exit" && Exit.isSuccess(response.exit)
              ? Queue.offer(getConfigResponses, response.exit.value as ServerConfig).pipe(
                  Effect.asVoid,
                )
              : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-gen-loop-test"),
              subject: "ws-gen-loop-test",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      // 1. Unary serverGetConfig: call #1 is pre-discovery initialSettings; call #2 is inside
      // readConsistentSettingsAndProviders. Pause call #2, revoke usageAccess, release stale settings.
      getSettingsCalls = 0;
      gateGetSettingsCallNumber = 2;
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("gen-loop-get"),
        tag: WS_METHODS.serverGetConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* Deferred.await(pausedStarted);
      yield* baseSettings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "denied",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      yield* Deferred.succeed(pausedRelease, undefined);
      const fetched = yield* Queue.take(getConfigResponses);
      assert.equal(fetched.settings.providerInstances?.[agyId]?.usageAccess, "denied");
      assert.equal(fetched.usageAccessRevocationGeneration, 1);
      assert.equal(fetched.usageAccessRevocationBootId, baseSettings.usageAccessRevocationBootId);
      assert.deepEqual(fetched.providers[0]?.usageLimits, {
        checkedAt: "2026-11-30T00:00:00.000Z",
        windows: [],
        needsUsageAccess: true,
      });

      // 2. Re-allow and test subscribeServerConfig: pause call #3 (inside sanitizeStreamEvent for initial snapshot),
      // revoke usageAccess (gen 1 -> 2), release stale settings -> initial snapshot must carry denied + gen 2 + sanitized!
      yield* baseSettings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "allowed",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      getSettingsCalls = 0;
      pausedStarted = yield* Deferred.make<void>();
      pausedRelease = yield* Deferred.make<void>();
      gateGetSettingsCallNumber = 3;
      const subId = RpcMessage.RequestId("gen-loop-sub");
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* Deferred.await(pausedStarted);
      yield* baseSettings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "denied",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      yield* Deferred.succeed(pausedRelease, undefined);
      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.equal(
        initialSnapshot.config.settings.providerInstances?.[agyId]?.usageAccess,
        "denied",
      );
      assert.equal(initialSnapshot.config.usageAccessRevocationGeneration, 2);
      assert.equal(
        initialSnapshot.config.usageAccessRevocationBootId,
        baseSettings.usageAccessRevocationBootId,
      );
      assert.deepEqual(initialSnapshot.config.providers[0]?.usageLimits, {
        checkedAt: "2026-11-30T00:00:00.000Z",
        windows: [],
        needsUsageAccess: true,
      });

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "fails closed with zero quota, email, workspaceId, or resetCredits when revocation generation advances on every retry attempt across serverGetConfig and subscribeServerConfig",
  () =>
    Effect.gen(function* () {
      const grokId = ProviderInstanceId.make("grok-exhausted");
      const claudeId = ProviderInstanceId.make("claude-exhausted");
      const grokKind = ProviderDriverKind.make("grok");
      const claudeKind = ProviderDriverKind.make("claudeAgent");
      const baseSettings = yield* ServerSettings.ServerSettingsService;
      yield* baseSettings.updateSettings({
        providerInstances: {
          [grokId]: {
            driver: grokKind,
            enabled: true,
            usageAccess: "allowed",
            config: {},
          },
          [claudeId]: {
            driver: claudeKind,
            enabled: true,
            usageAccess: "allowed",
            config: {},
          },
        },
      });

      // Simulate a concurrent revocation landing during every single getSettings call so all 8
      // consistency retry attempts observe gen1 !== gen2 and fall into the fail-closed branch,
      // AND simulate one more revocation during the final sanitizeProviders call to prove the
      // exhausted fallback atomically pairs (settings, gen, bootId) via getVersionedSettingsSnapshot.
      let simulatedGen = 0;
      let sanitizeCalls = 0;
      const turbulentSettings: ServerSettings.ServerSettingsService["Service"] = {
        ...baseSettings,
        usageAccessRevocationGeneration: Effect.sync(() => simulatedGen),
        getSettings: Effect.suspend(() => {
          simulatedGen += 1;
          return baseSettings.getSettings;
        }),
        getVersionedSettingsSnapshot: baseSettings.getVersionedSettingsSnapshot!.pipe(
          Effect.map((snapshot) => ({
            ...snapshot,
            usageAccessRevocationGeneration: simulatedGen,
          })),
        ),
      };

      const unsanitizedProviders: ReadonlyArray<ServerProvider> = [
        {
          instanceId: grokId,
          driver: grokKind,
          displayName: "Grok",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: {
            status: "authenticated",
            type: "cached_token",
            email: "leak-grok@x.ai",
          },
          checkedAt: "2026-11-30T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: "2026-11-30T00:00:00.000Z",
            windows: [{ id: "subscription", kind: "weekly", label: "Weekly", usedPercent: 88 }],
          },
        },
        {
          instanceId: claudeId,
          driver: claudeKind,
          displayName: "Claude",
          enabled: true,
          installed: true,
          version: "2.1.76",
          status: "ready",
          auth: {
            status: "authenticated",
            type: "oauth",
            workspaceId: "org-leak",
          },
          checkedAt: "2026-11-30T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: "2026-11-30T00:00:00.000Z",
            windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 45 }],
            resetCredits: { availableCount: 1, nextCreditId: "grant_leak" },
          },
        },
      ];

      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const getConfigResponses = yield* Queue.unbounded<ServerConfig>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.succeed(ServerSettings.ServerSettingsService, turbulentSettings),
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(unsanitizedProviders),
          // Intentionally return unsanitized providers to verify ws.ts itself fails closed,
          // and commit a revocation on the exhausted fallback's final sanitize call (call #9).
          sanitizeProvidersForLiveUsageAccess: (providers) =>
            Effect.gen(function* () {
              sanitizeCalls += 1;
              if (sanitizeCalls === 9) {
                simulatedGen += 1;
                yield* baseSettings
                  .updateSettings({
                    providerInstances: {
                      [grokId]: {
                        driver: grokKind,
                        enabled: true,
                        usageAccess: "denied",
                        config: {},
                      },
                      [claudeId]: {
                        driver: claudeKind,
                        enabled: true,
                        usageAccess: "allowed",
                        config: {},
                      },
                    },
                  })
                  .pipe(Effect.orDie);
              }
              return providers;
            }),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([]),
          streamChanges: Stream.make([]),
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-exhaust-failclosed"),
            label: "WS exhaust fail-closed test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-exhaust-failclosed-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : response._tag === "Exit" && Exit.isSuccess(response.exit)
              ? Queue.offer(getConfigResponses, response.exit.value as ServerConfig).pipe(
                  Effect.asVoid,
                )
              : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-exhaust-failclosed"),
              subject: "ws-exhaust-failclosed",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      const assertFailClosedProviders = (providers: ReadonlyArray<ServerProvider>) => {
        const grok = providers.find((p) => p.instanceId === grokId);
        const claude = providers.find((p) => p.instanceId === claudeId);
        assert.isDefined(grok);
        assert.isDefined(claude);
        assert.isUndefined(grok?.auth.email);
        assert.isUndefined(grok?.auth.workspaceId);
        assert.deepEqual(grok?.usageLimits, {
          checkedAt: "2026-11-30T00:00:00.000Z",
          windows: [],
          needsUsageAccess: true,
        });
        assert.isUndefined(claude?.auth.email);
        assert.isUndefined(claude?.auth.workspaceId);
        assert.isUndefined(claude?.usageLimits?.resetCredits);
        assert.deepEqual(claude?.usageLimits, {
          checkedAt: "2026-11-30T00:00:00.000Z",
          windows: [],
          needsUsageAccess: true,
        });
      };

      // 1. Unary serverGetConfig fails closed after exhausting retries.
      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("exhaust-get"),
        tag: WS_METHODS.serverGetConfig,
        payload: {},
        headers: Headers.empty,
      });
      const fetched = yield* Queue.take(getConfigResponses);
      assertFailClosedProviders(fetched.providers);
      assert.equal(fetched.settings.providerInstances?.[grokId]?.usageAccess, "denied");
      assert.equal(fetched.usageAccessRevocationGeneration, simulatedGen);
      assert.equal(fetched.usageAccessRevocationBootId, baseSettings.usageAccessRevocationBootId);
      assert.ok((fetched.usageAccessRevocationGeneration ?? 0) >= 9);

      // 2. Stream subscribeServerConfig initial snapshot also fails closed without breaking the stream.
      const subId = RpcMessage.RequestId("exhaust-sub");
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assertFailClosedProviders(initialSnapshot.config.providers);

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "binds each queued settingsUpdated event atomically to its own emission-time revocation generation and bootId",
  () =>
    Effect.gen(function* () {
      const agyId = ProviderInstanceId.make("antigravity");
      const agyKind = ProviderDriverKind.make("antigravity");
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "allowed",
            config: { authMethod: "oauth-personal" },
          },
        },
      });

      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-versioned-settings"),
            label: "WS versioned settings test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-versioned-settings-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-versioned-settings"),
              subject: "ws-versioned-settings",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      const subId = RpcMessage.RequestId("versioned-settings-sub");
      const ack = server.write(0, { _tag: "Ack", requestId: subId });
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });

      // Receive initial snapshot at gen=0, and intentionally hold Ack so subsequent settings
      // changes backlog in the subscription queue BEFORE the consumer drains them.
      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing snapshot");
      assert.equal(initialSnapshot.config.usageAccessRevocationGeneration, 0);

      // Enqueue change #1 (still "allowed", emitted at gen=0) AND change #2 ("denied", bumps gen to 1)
      // while the stream is paused waiting for Ack.
      yield* settings.updateSettings({ defaultAutoPull: true });
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "denied",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      // Confirm global revocation generation is ALREADY 1 before the first queued change is consumed!
      assert.equal(yield* settings.usageAccessRevocationGeneration!, 1);

      // Drain change #1: must carry its own emission-time (allowed, gen=0), NOT global gen=1!
      yield* ack;
      const firstUpdate = yield* Queue.take(responses);
      assert.equal(firstUpdate.type, "settingsUpdated");
      if (firstUpdate.type !== "settingsUpdated") {
        return yield* Effect.die("Expected first settingsUpdated");
      }
      assert.equal(firstUpdate.payload.settings.defaultAutoPull, true);
      assert.equal(firstUpdate.payload.settings.providerInstances?.[agyId]?.usageAccess, "allowed");
      assert.equal(firstUpdate.payload.usageAccessRevocationGeneration, 0);
      assert.equal(
        firstUpdate.payload.usageAccessRevocationBootId,
        settings.usageAccessRevocationBootId,
      );

      // Drain change #2: carries its own emission-time (denied, gen=1).
      yield* ack;
      const secondUpdate = yield* Queue.take(responses);
      assert.equal(secondUpdate.type, "settingsUpdated");
      if (secondUpdate.type !== "settingsUpdated") {
        return yield* Effect.die("Expected second settingsUpdated");
      }
      assert.equal(secondUpdate.payload.settings.providerInstances?.[agyId]?.usageAccess, "denied");
      assert.equal(secondUpdate.payload.usageAccessRevocationGeneration, 1);
      assert.equal(
        secondUpdate.payload.usageAccessRevocationBootId,
        settings.usageAccessRevocationBootId,
      );

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "drops backlogged settingsUpdated events whose revocation generation is older than the emitted initial snapshot",
  () =>
    Effect.gen(function* () {
      const agyId = ProviderInstanceId.make("antigravity");
      const agyKind = ProviderDriverKind.make("antigravity");
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "allowed",
            config: { authMethod: "oauth-personal" },
          },
        },
      });

      const editorsStarted = yield* Deferred.make<void>();
      const editorsRelease = yield* Deferred.make<void>();
      let gatedEditors = true;
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () =>
            Effect.suspend(() => {
              if (!gatedEditors) return Effect.succeed([]);
              gatedEditors = false;
              return Deferred.succeed(editorsStarted, undefined).pipe(
                Effect.andThen(Deferred.await(editorsRelease)),
                Effect.as([]),
              );
            }),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-drop-stale-settings"),
            label: "WS drop stale settings test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-drop-stale-settings-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-drop-stale-settings"),
              subject: "ws-drop-stale-settings",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      const subId = RpcMessage.RequestId("drop-stale-sub");
      const ack = server.write(0, { _tag: "Ack", requestId: subId });
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* Deferred.await(editorsStarted);

      // While discovery is paused, enqueue change #1 (allowed, gen=0) and change #2 (denied, gen=1).
      yield* settings.updateSettings({ defaultAutoPull: true });
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "denied",
            config: { authMethod: "oauth-personal" },
          },
        },
      });

      // Release discovery -> initial snapshot reflects the newer denied/gen=1 state.
      yield* Deferred.succeed(editorsRelease, undefined);
      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.equal(initialSnapshot.config.usageAccessRevocationGeneration, 1);
      assert.equal(
        initialSnapshot.config.settings.providerInstances?.[agyId]?.usageAccess,
        "denied",
      );
      const snapshotRevision = initialSnapshot.config.settingsRevision;
      assert.equal(typeof snapshotRevision, "number");

      // Backlogged (allowed, gen=0) and duplicate (denied, gen=1) events at <= snapshotRevision
      // are both dropped, so the very first settingsUpdated emitted is the post-snapshot update.
      yield* ack;
      yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      const nextUpdate = yield* Queue.take(responses);
      assert.equal(nextUpdate.type, "settingsUpdated");
      if (nextUpdate.type !== "settingsUpdated") {
        return yield* Effect.die("Expected subsequent settingsUpdated");
      }
      assert.equal(nextUpdate.payload.usageAccessRevocationGeneration, 1);
      assert.equal(nextUpdate.payload.settings.providerInstances?.[agyId]?.usageAccess, "denied");
      assert.equal(nextUpdate.payload.settings.enableProviderUpdateChecks, false);
      assert.equal(nextUpdate.payload.settingsRevision, (snapshotRevision ?? 0) + 1);

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "drops earlier same-generation backlogged settingsUpdated (denied/gen=1) that would overwrite a newer initial snapshot (allowed/gen=1)",
  () =>
    Effect.gen(function* () {
      const agyId = ProviderInstanceId.make("antigravity");
      const agyKind = ProviderDriverKind.make("antigravity");
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "allowed",
            config: { authMethod: "oauth-personal" },
          },
        },
      });

      const editorsStarted = yield* Deferred.make<void>();
      const editorsRelease = yield* Deferred.make<void>();
      let gatedEditors = true;
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () =>
            Effect.suspend(() => {
              if (!gatedEditors) return Effect.succeed([]);
              gatedEditors = false;
              return Deferred.succeed(editorsStarted, undefined).pipe(
                Effect.andThen(Deferred.await(editorsRelease)),
                Effect.as([]),
              );
            }),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-drop-same-gen-stale"),
            label: "WS drop same-gen stale settings test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-drop-same-gen-stale-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-drop-same-gen-stale"),
              subject: "ws-drop-same-gen-stale",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      const subId = RpcMessage.RequestId("drop-same-gen-stale-sub");
      const ack = server.write(0, { _tag: "Ack", requestId: subId });
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* Deferred.await(editorsStarted);

      // While discovery is paused:
      // 1) Revoke to denied (gen=1, rev=k) -> enters backlog.
      // 2) Re-grant to allowed (gen=1, rev=k+1) -> enters backlog at the SAME revocation generation!
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "denied",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      yield* settings.updateSettings({
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "allowed",
            config: { authMethod: "oauth-personal" },
          },
        },
      });

      // Release discovery -> initial snapshot reflects the newer allowed/gen=1/rev=k+1 state.
      yield* Deferred.succeed(editorsRelease, undefined);
      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.equal(initialSnapshot.config.usageAccessRevocationGeneration, 1);
      assert.equal(
        initialSnapshot.config.settings.providerInstances?.[agyId]?.usageAccess,
        "allowed",
      );
      const snapshotRevision = initialSnapshot.config.settingsRevision;
      assert.equal(typeof snapshotRevision, "number");

      // Drain backlog and emit a post-snapshot update at the same generation (rev=k+2).
      // The earlier backlogged denied/gen=1/rev=k must be dropped and NEVER overwrite allowed!
      yield* ack;
      yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      const firstUpdate = yield* Queue.take(responses);
      assert.equal(firstUpdate.type, "settingsUpdated");
      if (firstUpdate.type !== "settingsUpdated") {
        return yield* Effect.die("Expected settingsUpdated");
      }
      assert.equal(firstUpdate.payload.usageAccessRevocationGeneration, 1);
      assert.equal(firstUpdate.payload.settings.providerInstances?.[agyId]?.usageAccess, "allowed");
      assert.equal(firstUpdate.payload.settings.enableProviderUpdateChecks, false);
      assert.equal(firstUpdate.payload.settingsRevision, (snapshotRevision ?? 0) + 1);

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "does not swallow an ordinary setting update (defaultAutoPull) that lands while initial getSettings is paused",
  () =>
    Effect.gen(function* () {
      const baseSettings = yield* ServerSettings.ServerSettingsService;
      const getSettingsStarted = yield* Deferred.make<void>();
      const getSettingsRelease = yield* Deferred.make<void>();
      let pausedInitialGet = true;

      const wrappedSettings: ServerSettings.ServerSettingsService["Service"] = {
        ...baseSettings,
        getSettings: Effect.suspend(() => {
          if (!pausedInitialGet) return baseSettings.getSettings;
          pausedInitialGet = false;
          return baseSettings.getSettings.pipe(
            Effect.tap(() => Deferred.succeed(getSettingsStarted, undefined)),
            Effect.tap(() => Deferred.await(getSettingsRelease)),
          );
        }),
      };

      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.succeed(ServerSettings.ServerSettingsService, wrappedSettings),
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-paused-initial-settings"),
            label: "WS paused initial getSettings test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-paused-initial-settings-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-paused-initial-settings"),
              subject: "ws-paused-initial-settings",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      const subId = RpcMessage.RequestId("paused-initial-settings-sub");
      const ack = server.write(0, { _tag: "Ack", requestId: subId });
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });

      // Pause inside initial getSettings after it has captured defaultAutoPull=false (rev=0),
      // then update defaultAutoPull=true (rev=1) before releasing getSettings.
      yield* Deferred.await(getSettingsStarted);
      yield* baseSettings.updateSettings({ defaultAutoPull: true });
      yield* Deferred.succeed(getSettingsRelease, undefined);

      // The initial snapshot must re-read consistent (settings, revision) so defaultAutoPull=true
      // is never tagged with rev=1 over stale defaultAutoPull=false and swallowed.
      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.equal(initialSnapshot.config.settings.defaultAutoPull, true);
      assert.equal(initialSnapshot.config.settingsRevision, 1);

      // Subsequent ordinary updates continue flowing normally.
      yield* ack;
      yield* baseSettings.updateSettings({ enableProviderUpdateChecks: false });
      const nextUpdate = yield* Queue.take(responses);
      assert.equal(nextUpdate.type, "settingsUpdated");
      if (nextUpdate.type !== "settingsUpdated") {
        return yield* Effect.die("Expected settingsUpdated");
      }
      assert.equal(nextUpdate.payload.settings.defaultAutoPull, true);
      assert.equal(nextUpdate.payload.settings.enableProviderUpdateChecks, false);
      assert.equal(nextUpdate.payload.settingsRevision, 2);

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "does not let a late-discovery snapshot regress settings or settingsRevision back to rev=2 after initial snapshot upgraded to rev=3",
  () =>
    Effect.gen(function* () {
      const agyId = ProviderInstanceId.make("antigravity");
      const agyKind = ProviderDriverKind.make("antigravity");
      const baseSettings = yield* ServerSettings.ServerSettingsService;
      // rev=1: denied, defaultAutoPull=false
      yield* baseSettings.updateSettings({
        defaultAutoPull: false,
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "denied",
            config: { authMethod: "oauth-personal" },
          },
        },
      });

      const snapshotSanitizeStarted = yield* Deferred.make<void>();
      const snapshotSanitizeRelease = yield* Deferred.make<void>();
      const remoteTargetsRelease = yield* Deferred.make<void>();
      const allowRev3Stream = yield* Deferred.make<void>();
      let sanitizeCalls = 0;

      // Let rev=2 flow into withLateConfigDiscovery immediately so its internal `current` becomes
      // rev=2 (allowed, defaultAutoPull=false), then hold rev=3 until late discovery has fired.
      const wrappedSettings: ServerSettings.ServerSettingsService["Service"] = {
        ...baseSettings,
        subscribeChanges: baseSettings.subscribeChanges.pipe(
          Effect.map((stream) =>
            stream.pipe(
              Stream.mapEffect((settings) => {
                const version = ServerSettings.readSettingsChangeVersion(settings);
                if (version?.settingsRevision === 3) {
                  return Deferred.succeed(remoteTargetsRelease, undefined).pipe(
                    Effect.andThen(Deferred.await(allowRev3Stream)),
                    Effect.as(settings),
                  );
                }
                return Effect.succeed(settings);
              }),
            ),
          ),
        ),
      };

      const lateRemoteTarget = { kind: "mdns" as const, host: "dev-box.local" };
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.succeed(ServerSettings.ServerSettingsService, wrappedSettings),
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          sanitizeProvidersForLiveUsageAccess: (providers) =>
            Effect.suspend(() => {
              sanitizeCalls += 1;
              // Call #1 is inside loadServerConfig; Call #2 is inside sanitizeStreamEvent for the
              // initial snapshot (after withLateConfigDiscovery has already been seeded with rev=1).
              if (sanitizeCalls === 2) {
                return Deferred.succeed(snapshotSanitizeStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(snapshotSanitizeRelease)),
                  Effect.as(providers),
                );
              }
              return Effect.succeed(providers);
            }),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () =>
            Deferred.await(remoteTargetsRelease).pipe(Effect.as([lateRemoteTarget])),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-late-snapshot-no-regress"),
            label: "WS late snapshot no regression test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-late-snapshot-no-regress-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : Effect.void,
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("ws-late-snapshot-no-regress"),
              subject: "ws-late-snapshot-no-regress",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
            Layer.provide(configRpcServices),
          ),
        ),
      );

      const subId = RpcMessage.RequestId("late-snapshot-no-regress-sub");
      const ack = server.write(0, { _tag: "Ack", requestId: subId });
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });

      // Pause while sanitizing the initial snapshot (withLateConfigDiscovery holds rev=1).
      yield* Deferred.await(snapshotSanitizeStarted);

      // rev=2: usageAccess switches to allowed (defaultAutoPull still false).
      yield* baseSettings.updateSettings({
        defaultAutoPull: false,
        providerInstances: {
          [agyId]: {
            driver: agyKind,
            enabled: true,
            usageAccess: "allowed",
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      // rev=3: ordinary setting defaultAutoPull flips to true (same usageAccess=allowed).
      yield* baseSettings.updateSettings({ defaultAutoPull: true });

      // Release initial snapshot -> upgrades to rev=3 (allowed, defaultAutoPull=true).
      yield* Deferred.succeed(snapshotSanitizeRelease, undefined);
      const initialSnapshot = yield* Queue.take(responses);
      assert.equal(initialSnapshot.type, "snapshot");
      if (initialSnapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.equal(initialSnapshot.config.settingsRevision, 3);
      assert.equal(initialSnapshot.config.settings.defaultAutoPull, true);
      assert.equal(
        initialSnapshot.config.settings.providerInstances?.[agyId]?.usageAccess,
        "allowed",
      );
      assert.deepEqual(initialSnapshot.config.remoteOpenTargets, []);

      // Now ack: withLateConfigDiscovery absorbs backlogged rev=2 (dropped downstream) and then
      // emits a late-discovery snapshot built from rev=2 + lateRemoteTarget.
      // That late snapshot must merge lateRemoteTarget WITHOUT regressing defaultAutoPull or rev=3!
      yield* ack;
      const lateSnapshot = yield* Queue.take(responses);
      assert.equal(lateSnapshot.type, "snapshot");
      if (lateSnapshot.type !== "snapshot") return yield* Effect.die("Expected late snapshot");
      assert.deepEqual(lateSnapshot.config.remoteOpenTargets, [lateRemoteTarget]);
      assert.equal(lateSnapshot.config.settings.defaultAutoPull, true);
      assert.equal(lateSnapshot.config.settingsRevision, 3);
      assert.equal(lateSnapshot.config.settings.providerInstances?.[agyId]?.usageAccess, "allowed");

      yield* Deferred.succeed(allowRev3Stream, undefined);
      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect("access changes made while the snapshot loads reach the client after it", () =>
  Effect.gen(function* () {
    const pairingChanges = yield* PubSub.unbounded<PairingGrantStore.BootstrapCredentialChange>();
    const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
    const subscribed = yield* Queue.unbounded<void>();
    const subscribe = <A>(changes: PubSub.PubSub<A>) =>
      Stream.unwrap(
        PubSub.subscribe(changes).pipe(
          Effect.tap(() => Queue.offer(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      );
    const revokedElsewhere = AuthSessionId.make("revoked-elsewhere");
    const responses = yield* Queue.unbounded<AuthAccessStreamEvent>();
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(
              response.values,
              (event) => Queue.offer(responses, event as AuthAccessStreamEvent),
              {
                discard: true,
              },
            )
          : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("current"),
            subject: "current",
            method: "browser-session-cookie",
            scopes: [],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.merge(RpcAuthorization.layer([AuthAccessReadScope])),
          Layer.provide(
            Layer.mergeAll(
              layerUnusedConfigRpcServices,
              Layer.mock(ExternalLauncher.ExternalLauncher)({}),
              Layer.mock(ProviderRegistry.ProviderRegistry)({}),
              Layer.mock(UsageLimitSources.UsageLimitSources)({}),
              Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
              Layer.mock(DirectEndpoints.DirectEndpoints)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/unused",
              }),
              Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
              Layer.mock(ServerEnvironment.ServerEnvironment)({}),
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                listPairingLinks: () => Effect.succeed([]),
                listConnectDevices: () => Effect.succeed([]),
                // Another client revokes a session after the snapshot read it.
                listClientSessions: () =>
                  PubSub.publish(sessionChanges, {
                    type: "clientRemoved",
                    sessionId: revokedElsewhere,
                  }).pipe(Effect.as([])),
              }),
              Layer.mock(PairingGrantStore.PairingGrantStore)({
                streamChanges: subscribe(pairingChanges),
              }),
              Layer.mock(SessionStore.SessionStore)({
                cookieName: "auth-access-test",
                legacyCookieName: undefined,
                streamChanges: subscribe(sessionChanges),
              }),
            ),
          ),
        ),
      ),
    );
    const requestId = RpcMessage.RequestId("auth-access");
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeAuthAccess,
      payload: {},
      headers: Headers.empty,
    });
    const snapshot = yield* Queue.take(responses);
    assert.equal(snapshot.type, "snapshot");
    yield* server.write(0, { _tag: "Ack", requestId });
    yield* Queue.take(subscribed);
    yield* Queue.take(subscribed);

    // A later change arrives either way, so a dropped revocation fails as a mismatch.
    yield* PubSub.publish(pairingChanges, { type: "pairingLinkRemoved", id: "later" });
    const next = yield* Queue.take(responses);
    assert.deepEqual(next, {
      version: 1,
      revision: 2,
      type: "clientRemoved",
      payload: { sessionId: revokedElsewhere },
    });
    yield* server.write(0, { _tag: "Ack", requestId });
    assert.equal((yield* Queue.take(responses)).type, "pairingLinkRemoved");
    yield* server.write(0, { _tag: "Ack", requestId });

    // Device trust has no incremental event, so a change re-sends the whole snapshot.
    yield* PubSub.publish(pairingChanges, { type: "connectDevicesChanged" });
    assert.deepEqual(yield* Queue.take(responses), {
      version: 1,
      revision: 4,
      type: "snapshot",
      payload: { pairingLinks: [], clientSessions: [], connectDevices: [] },
    });
    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("on-demand clients get provider config without workspace snapshots", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const snapshotFor = (cwd: string, checkedAt: string) => ({
      cwd,
      checkedAt,
      slashCommands: [{ name: `${cwd.slice(1)}-command` }],
      skills: [],
    });
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-25T00:00:00.000Z",
      models: [],
      slashCommands: [{ name: "machine-command", description: "A machine command" }],
      skills: [
        {
          name: "machine-skill",
          description: "Machine skill",
          path: "/skills/machine-skill",
          enabled: true,
        },
      ],
      workspaceSnapshots: [
        snapshotFor("/a", "2026-10-25T00:00:00.000Z"),
        snapshotFor("/b", "2026-10-25T00:00:00.000Z"),
      ],
    };
    let scansCwd = true;
    let registryProviders: ReadonlyArray<ServerProvider> = [provider];
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const pulled = yield* Queue.unbounded<void>();
    const responses = yield* Queue.unbounded<unknown>();
    const configRpcServices = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.sync(() => registryProviders),
        streamChanges: Stream.fromQueue(providerChanges).pipe(
          Stream.tap(() => Queue.offer(pulled, undefined)),
        ),
        refresh: () => Effect.sync(() => registryProviders),
        refreshWorkspaceSnapshot: () => Effect.sync(() => registryProviders),
      }),
      Layer.mock(ProjectService.ProjectService)({
        workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.sync(() => [
          (scansCwd
            ? { instanceId, snapshotForCwd: () => Effect.die("unused") }
            : { instanceId }) as never,
        ]),
        getInstance: () =>
          Effect.sync(
            () =>
              (scansCwd
                ? { instanceId, snapshotForCwd: () => Effect.die("unused") }
                : { instanceId }) as never,
          ),
      }),
      Layer.mock(UsageLimitSources.UsageLimitSources)({
        current: Effect.succeed([]),
        streamChanges: Stream.make([]),
        refresh: Effect.void,
      }),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
        resolveTargets: () => Effect.succeed([]),
      }),
      Layer.mock(DirectEndpoints.DirectEndpoints)({
        resolve: () => Effect.succeed([]),
        resolveAvailable: () => Effect.succeed([]),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("config-test"),
          label: "Config test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "config-test-session",
          }),
      }),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsSubscribeServerConfigRpc, WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(response.values, (value) => Queue.offer(responses, value), {
                discard: true,
              })
            : response._tag === "Exit" && response.exit._tag === "Success"
              ? Queue.offer(responses, response.exit.value)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("config-test"),
            subject: "config-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(configRpcServices)),
      ),
    );
    const configRequest = RpcMessage.RequestId("config");
    yield* server.write(0, {
      _tag: "Request",
      id: configRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: { workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true },
      headers: Headers.empty,
    });
    const snapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.isUndefined(snapshot.config.providers[0]?.workspaceSnapshots);
    // The cwd snapshot the client fetches carries the catalog, so only command names are sent.
    assert.deepEqual(snapshot.config.providers[0]?.slashCommands, [{ name: "machine-command" }]);
    assert.deepEqual(snapshot.config.providers[0]?.skills, [
      { name: "machine-skill", path: "/skills/machine-skill", enabled: true },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });

    // A rescan that only touches a snapshot sends nothing; the next real change does.
    yield* Queue.offer(providerChanges, [
      { ...provider, workspaceSnapshots: [snapshotFor("/a", "2026-10-25T00:05:00.000Z")] },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    // Late /usage-limits discovery still reaches the client, so it refetches its cwd snapshot.
    yield* Queue.offer(providerChanges, [
      {
        ...provider,
        status: "warning",
        slashCommands: [...provider.slashCommands, USAGE_LIMITS_COMMAND],
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const update = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (update.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.equal(update.payload.providers[0]?.status, "warning");
    assert.isUndefined(update.payload.providers[0]?.workspaceSnapshots);
    assert.deepEqual(update.payload.providers[0]?.slashCommands, [
      { name: "machine-command" },
      { name: USAGE_LIMITS_COMMAND.name },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });
    // A replacement that cannot scan a cwd sends its full machine catalog.
    scansCwd = false;
    yield* Queue.offer(providerChanges, [{ ...provider, status: "warning" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const replaced = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (replaced.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.deepEqual(replaced.payload.providers[0]?.slashCommands, provider.slashCommands);
    assert.deepEqual(replaced.payload.providers[0]?.skills, provider.skills);

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: "/b", workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(
      refreshed.providers.map((entry) => [entry.workspaceSnapshots, entry.slashCommands]),
      [[[snapshotFor("/b", "2026-10-25T00:00:00.000Z")], []]],
    );
    // A failed scan still gives a client without the machine catalog its commands.
    scansCwd = true;
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-failed-scan"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/c",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
      },
      headers: Headers.empty,
    });
    const fallback = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(fallback.providers[0]?.workspaceSnapshots, [
      {
        cwd: "/c",
        checkedAt: provider.checkedAt,
        slashCommands: provider.slashCommands,
        slashCommandsPending: true,
        skills: provider.skills,
      },
    ]);
    yield* server.write(0, { _tag: "Interrupt", requestId: configRequest, interruptors: [] });

    // A client that takes digests and deltas, against a catalog of over 200 KB.
    const heavy: ServerProvider = {
      ...provider,
      slashCommands: Array.from({ length: 250 }, (_, index) => ({
        name: `command-${index}`,
        description: "d".repeat(400),
      })),
      skills: Array.from({ length: 200 }, (_, index) => ({
        name: `skill-${index}`,
        description: "d".repeat(500),
        path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
        enabled: true,
      })),
    };
    registryProviders = [heavy];
    const lightRequest = RpcMessage.RequestId("light-config");
    yield* server.write(0, {
      _tag: "Request",
      id: lightRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: {
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        providerCatalogDigests: true,
        providerStatusDeltas: true,
      },
      headers: Headers.empty,
    });
    const light = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (light.type !== "snapshot") return yield* Effect.die("Missing light snapshot");
    const digest = light.config.providers[0]?.catalogDigest;
    assert.isString(digest);
    assert.deepEqual(
      [light.config.providers[0]?.slashCommands, light.config.providers[0]?.skills],
      [[], []],
    );
    // Budget for the first config a phone decodes: the catalog stays out of it.
    assert.isBelow(JSON.stringify(light.config.providers).length, 1024);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A health check sends the provider without the lists the client already holds.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:10:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const delta = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (delta.type !== "providerStatusDeltas") return yield* Effect.die("Expected provider deltas");
    assert.deepEqual(
      delta.payload.providers.map((entry) => [
        entry.checkedAt,
        entry.catalogDigest,
        entry.models,
        entry.slashCommands,
        entry.skills,
      ]),
      [["2026-10-25T00:10:00.000Z", digest, undefined, undefined, undefined]],
    );
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A changed description changes the digest, so the client loads the lists again.
    yield* Queue.offer(providerChanges, [
      {
        ...heavy,
        checkedAt: "2026-10-25T00:20:00.000Z",
        skills: heavy.skills.map((skill, index) =>
          index === 0 ? { ...skill, description: "changed" } : skill,
        ),
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const redescribed = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (redescribed.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.notEqual(redescribed.payload.providers[0]?.catalogDigest, digest);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A caller that only waits for a machine refresh gets no provider list back.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-omitted"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { workspaceSnapshotsOnDemand: true, omitProviders: true },
      headers: Headers.empty,
    });
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });

    // The cwd snapshot brings the lists the digest stands for, under the same digest.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-machine-catalog"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/b",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        omitProviders: true,
        machineCatalog: true,
      },
      headers: Headers.empty,
    });
    const loaded = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.equal(loaded.providers[0]?.catalogDigest, digest);
    assert.deepEqual(loaded.providers[0]?.slashCommands[0], { name: "command-0" });
    assert.deepEqual(loaded.providers[0]?.skills[0], {
      name: "skill-0",
      path: "/home/user/.claude/skills/skill-0/SKILL.md",
      enabled: true,
    });
    assert.lengthOf(loaded.providers[0]?.workspaceSnapshots ?? [], 1);
    yield* server.write(0, { _tag: "Interrupt", requestId: lightRequest, interruptors: [] });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a missing thread worktree gets its project's skills in the cwd snapshot", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfigModule.ServerConfig;
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const projectId = ProjectId.make("project:skills");
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-missing-worktree-project-",
    });
    const skillPath = path.join(workspaceRoot, ".claude", "skills", "finalize", "SKILL.md");
    yield* fileSystem.makeDirectory(path.dirname(skillPath), { recursive: true });
    yield* fileSystem.writeFileString(skillPath, "---\nname: finalize\n---\n");
    // Removed with `git worktree remove`; only the next turn start recreates it.
    const worktreePath = path.join(serverConfig.worktreesDir, "proj", "t3-6f94fb95");
    const thread = {
      id: ThreadId.make("thread:worktree"),
      projectId,
      archivedAt: null,
      worktreePath,
      branch: "t3/reply-ok",
    } as unknown as OrchestrationV2ThreadShell;
    const project = {
      id: projectId,
      title: "proj",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-07T00:00:00.000Z",
      updatedAt: "2026-11-07T00:00:00.000Z",
    } satisfies OrchestrationProjectShell;
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-07T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    // Like Claude's probe: project skills come from the scanned cwd, and a missing cwd is final.
    const scan = (cwd: string) =>
      fileSystem.exists(path.join(cwd, ".claude", "skills", "finalize", "SKILL.md")).pipe(
        Effect.orDie,
        Effect.map((found) => ({
          cwd,
          checkedAt: "2026-11-07T00:00:00.000Z",
          slashCommands: [],
          slashCommandsPending: false,
          skills: found
            ? [{ name: "finalize", path: path.join(cwd, ".claude/skills/finalize"), enabled: true }]
            : [],
        })),
      );
    const responses = yield* Queue.unbounded<unknown>();
    const sourcesStarted = yield* Deferred.make<void>();
    const providersStarted = yield* Deferred.make<void>();
    const releaseLimits = yield* Deferred.make<void>();
    const limitsRefreshCalls: Array<{
      readonly instanceId: ProviderInstanceId | undefined;
      readonly fresh: boolean | undefined;
    }> = [];
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([provider]),
        refreshUsageLimits: (targetInstanceId, options) =>
          Effect.sync(() => {
            limitsRefreshCalls.push({ instanceId: targetInstanceId, fresh: options?.fresh });
          }).pipe(
            Effect.andThen(Deferred.succeed(providersStarted, undefined)),
            Effect.andThen(Deferred.await(releaseLimits)),
          ),
        refreshWorkspaceSnapshot: (input) =>
          Effect.map(scan(input.scanCwd ?? input.cwd), (snapshot) => [
            { ...provider, workspaceSnapshots: [{ ...snapshot, cwd: input.cwd }] },
          ]),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.succeed([]),
        getInstance: () => Effect.succeed({ instanceId, snapshotForCwd: scan } as never),
      }),
      Layer.effect(ProjectService.ProjectService, ProjectService.make).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              readShellSnapshot: (options) =>
                Effect.succeed(
                  Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: 0,
                    threads: [thread].filter(
                      (candidate) =>
                        options?.worktreePath === undefined ||
                        candidate.worktreePath === options.worktreePath,
                    ),
                    archivedThreads: [],
                  } as never),
                ),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome(project as never),
            }),
            Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
            Layer.mock(WorkspacePaths.WorkspacePaths)({}),
            Layer.mock(EventSink.EventSinkV2)({}),
            IdAllocator.layer,
            Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({}),
            Layer.mock(ThreadCommandExecutor.ThreadCommandExecutor)({}),
          ),
        ),
      ),
      Layer.mock(UsageLimitSources.UsageLimitSources)({
        current: Effect.succeed([]),
        refresh: Deferred.succeed(sourcesStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseLimits)),
        ),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Exit" && response.exit._tag === "Success"
            ? Queue.offer(responses, response.exit.value)
            : response._tag === "Exit"
              ? Queue.offer(responses, response.exit)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("worktree-skills-test"),
            subject: "worktree-skills-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services)),
      ),
    );

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: worktreePath, workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    const snapshot = refreshed.providers[0]?.workspaceSnapshots?.find(
      (candidate) => candidate.cwd === worktreePath,
    );
    assert.deepEqual(
      snapshot?.skills?.map((skill) => skill.name),
      ["finalize"],
      "the thread's removed worktree should list the project's skills",
    );

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("limits-only"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { limitsOnly: true, fresh: true },
      headers: Headers.empty,
    });
    yield* Deferred.await(sourcesStarted);
    yield* Deferred.await(providersStarted);
    yield* Deferred.succeed(releaseLimits, undefined);
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });
    assert.deepEqual(limitsRefreshCalls, [{ instanceId: undefined, fresh: true }]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a git action that fails partway still refreshes the repository status", () =>
  Effect.gen(function* () {
    const failure = new GitManagerError({ operation: "test", cwd: "/repo", detail: "push failed" });
    const refreshFailure = new GitManagerError({
      operation: "refresh",
      cwd: "/repo",
      detail: "refresh failed",
    });
    const refreshed = yield* Deferred.make<string>();
    const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        runStackedAction: () => Effect.fail(failure),
      }),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
        refreshStatus: (cwd) =>
          Deferred.succeed(refreshed, cwd).pipe(Effect.andThen(Effect.fail(refreshFailure))),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("git-test"),
            subject: "git-test",
            method: "browser-session-cookie",
            scopes: [AuthSourceControlWriteScope],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthSourceControlWriteScope])),
        ),
      ),
    );
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("git"),
      tag: WS_METHODS.gitRunStackedAction,
      payload: { actionId: "action", cwd: "/repo", action: "commit_push" },
      headers: Headers.empty,
    });
    const exit = yield* Queue.take(exits);
    assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, failure);
    assert.equal(yield* Deferred.await(refreshed), "/repo");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a publish whose push fails still refreshes the new remote", () =>
  Effect.gen(function* () {
    const refreshes = yield* Queue.unbounded<string>();
    const exits = yield* Queue.unbounded<string>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
        publishRepository: (input) =>
          Effect.fail(
            new SourceControlRepositoryError({
              provider: input.provider,
              operation: "publishRepository",
              detail: 'Created owner/repo and added it as remote "origin", but the push failed.',
            }),
          ),
      }),
      Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
        resolve: (cwd, options) =>
          Queue.offer(refreshes, `identity ${cwd} refresh=${options?.refresh === true}`).pipe(
            Effect.as(null),
          ),
      }),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
        refreshStatus: (cwd) =>
          Queue.offer(refreshes, `status ${cwd}`).pipe(Effect.andThen(Effect.die("unused"))),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit._tag) : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("publish-test"),
            subject: "publish-test",
            method: "browser-session-cookie",
            scopes: [AuthSourceControlWriteScope],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthSourceControlWriteScope])),
        ),
      ),
    );
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("publish"),
      tag: WS_METHODS.sourceControlPublishRepository,
      payload: {
        cwd: "/repo",
        provider: "github",
        repository: "owner/repo",
        visibility: "private",
      },
      headers: Headers.empty,
    });
    assert.equal(yield* Queue.take(exits), "Failure");
    assert.deepEqual(
      [yield* Queue.take(refreshes), yield* Queue.take(refreshes)],
      ["identity /repo refresh=true", "status /repo"],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

// Pruned history cannot be replayed: a cursor below the boundary must resync from a snapshot,
// or, for a shell client that loads it over HTTP, be told to without the server building one.
it.effect.each([
  { scope: "thread", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: true },
] as const)(
  "$scope resume from a cursor below the pruned boundary (HTTP fallback: $httpSnapshotFallback)",
  ({ scope, httpSnapshotFallback }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:pruned");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`pruned:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:pruned", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      const subscription = Effect.gen(function* () {
        const items: ReadonlyArray<unknown> =
          scope === "thread"
            ? yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence }),
              )
            : yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Shell({
                  afterSequence: first!.sequence,
                  ...(httpSnapshotFallback ? { httpSnapshotFallback: true as const } : {}),
                }),
              );
        return items;
      });
      const exit = yield* subscription.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.die("replay"),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
      );
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        httpSnapshotFallback ? [{ kind: "snapshot-required" }] : "snapshot",
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A prune pass can delete replayed rows after the boundary check; the read must not be trusted.
it.effect.each(["thread", "shell"] as const)(
  "%s resume loads a snapshot when pruning advances during the replay read",
  (scope) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:prune-race");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`prune-race:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:race", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);

      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let gated = false;
      const gateReplayRead: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        // The paged replay read (readApplicationRows), not the stats or high-water queries.
        if (!gated && /^\s*SELECT\s+sequence,\s+event_id,/.test(query)) {
          gated = true;
          return Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const subscription = Effect.gen(function* () {
        const stream =
          scope === "thread"
            ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence })
            : yield* subscribeOrchestrationV2Shell({ afterSequence: first!.sequence });
        return stream;
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, gateReplayRead),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
        Effect.forkChild,
      );
      const fiber = yield* subscription;
      yield* Deferred.await(readStarted);
      // A pass publishes its boundary, then deletes the rows it covers.
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      yield* sql`DELETE FROM orchestration_events WHERE sequence = ${second!.sequence}`;
      yield* Deferred.succeed(releaseRead, undefined);
      const exit = yield* Fiber.join(fiber);
      assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, "snapshot");
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A cursor at the high-water missed nothing, even below the boundary; resuming must not resend
// a snapshot. The shell cases are a client that just loaded the HTTP snapshot of a pruned
// database: it gets the marker, and the project identities only when it does not name them.
it.effect.each([
  { scope: "thread", knowsIdentities: false, isRepository: true, kinds: [] },
  {
    scope: "shell",
    knowsIdentities: false,
    isRepository: true,
    kinds: ["snapshot", "synchronized"],
  },
  { scope: "shell", knowsIdentities: true, isRepository: true, kinds: ["synchronized"] },
  // The client keeps a cached identity over an absent one, so "resolved to none" still goes out.
  {
    scope: "shell",
    knowsIdentities: true,
    isRepository: false,
    kinds: ["snapshot", "synchronized"],
  },
] as const)(
  "$scope resume at its own high-water below the pruned boundary skips the snapshot (knows identities: $knowsIdentities, repository: $isRepository)",
  ({ scope, knowsIdentities, isRepository, kinds }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:idle");
      const [last] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'idle:0', 'thread', ${threadId}, 0, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:idle", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${last!.sequence + 10}, ${now})
      `;
      const identity = isRepository
        ? ({
            canonicalKey: "github.com/t3/idle",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:t3/idle",
            },
          } as const)
        : null;
      const project = {
        id: ProjectId.make("project:idle"),
        title: "Idle",
        workspaceRoot: "/tmp/idle",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      } satisfies OrchestrationProjectShell;
      const subscription = Effect.gen(function* () {
        if (scope === "thread") {
          return yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: last!.sequence,
          }).pipe(Effect.as([]));
        }
        const stream = yield* subscribeOrchestrationV2Shell({
          afterSequence: last!.sequence,
          requestCompletionMarker: true,
          ...(knowsIdentities
            ? {
                knownProjectIdentities: projectIdentitiesDigest([
                  { ...project, repositoryIdentity: identity },
                ]),
              }
            : {}),
        });
        return yield* stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.map((item) => item.kind),
          Stream.runCollect,
        );
      });
      const exit = yield* subscription.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          streamStoredEventsFrom: () => Stream.empty,
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([project]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
          getAvailable: () =>
            Effect.succeed({
              repositoryIdentity: identity,
              faviconPath: null,
              repositoryIdentityResolved: true,
            }),
        } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
      );
      // A snapshot load dies with "snapshot", so success means the resume replayed nothing.
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        kinds,
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const acpDriver = ProviderDriverKind.make("acpRegistry");
const acpInstanceId = ProviderInstanceId.make("acpRegistry_test");
const acpProjectId = ProjectId.make("project:acp");
const acpThreadId = (sessionId: string) =>
  IdAllocator.deriveThreadFromProviderThread({
    driver: acpDriver,
    providerInstanceId: acpInstanceId,
    nativeThreadId: sessionId,
  });
const acpSessionTags = [
  WS_METHODS.serverListAcpRegistrySessions,
  WS_METHODS.serverImportAcpRegistrySession,
  WS_METHODS.serverDeleteAcpRegistrySession,
] as const;
const acpSessionRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof acpSessionTags)[number]
    > => !(acpSessionTags as ReadonlyArray<string>).includes(tag),
  ),
);
const acpStores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const seedAcpThread = Effect.fn(function* (
  sessionId: string,
  state: { readonly imported: boolean; readonly ran: boolean; readonly nativeId?: string },
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const threadId = acpThreadId(sessionId);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: acpProjectId,
    title: sessionId,
    providerInstanceId: acpInstanceId,
    modelSelection: { instanceId: acpInstanceId, model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    ...(state.imported ? { historyOrigin: "v1_import" as const } : {}),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${threadId}:created`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    },
  ];
  if (state.nativeId !== undefined) {
    events.push({
      id: EventId.make(`${threadId}:provider`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make(`${threadId}:provider`),
        appThreadId: threadId,
        ownerNodeId: null,
        driver: acpDriver,
        providerInstanceId: acpInstanceId,
        providerSessionId: null,
        nativeThreadRef: { driver: acpDriver, nativeId: state.nativeId, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
  }
  if (state.ran) {
    events.push({
      id: EventId.make(`${threadId}:run`),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: RunId.make(`${threadId}:run`),
        threadId,
        ordinal: 1,
        providerInstanceId: acpInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`${threadId}:prompt`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  }
  yield* sink.write({ events });
  return threadId;
});

it.effect("ACP session RPCs list a thread missing its history and repair it on import", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const pending = yield* seedAcpThread("pending", { imported: false, ran: false });
    const complete = yield* seedAcpThread("complete", { imported: true, ran: false });
    const ran = yield* seedAcpThread("ran", { imported: false, ran: true });
    const owned = yield* seedAcpThread("existing-t3-thread", {
      imported: false,
      ran: true,
      nativeId: "owned-session",
    });
    const repaired: Array<ThreadId> = [];
    const deleted: Array<string> = [];
    const session = (sessionId: string) => ({
      sessionId,
      cwd: "/workspace/acp",
      additionalDirectories: [],
      title: null,
      updatedAt: null,
      importedThreadId: null,
    });
    const instance = {
      driverKind: acpDriver,
      snapshot: {
        getSnapshot: Effect.succeed({ nativeSessions: { canLoad: true, canDelete: true } }),
      },
      acpSessionManagement: {
        listSessions: () =>
          Effect.succeed({
            sessions: ["new", "pending", "complete", "ran", "owned-session"].map(session),
            nextCursor: null,
            canLoad: true,
            canResume: true,
            canDelete: true,
          }),
        deleteSession: ({ sessionId }: { readonly sessionId: string }) =>
          Effect.sync(() => {
            deleted.push(sessionId);
          }),
      },
    } as unknown as ProviderInstance;
    const dependencies = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.fresh(layerConfigSources),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(ProjectService.ProjectService)({
        getById: () =>
          Effect.succeedSome({
            id: acpProjectId,
            title: "ACP",
            workspaceRoot: "/workspace/acp",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-23T00:00:00.000Z",
            updatedAt: "2026-10-23T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: () => Effect.succeed(instance),
      }),
      Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
        withSessionMutation: (effect) => effect,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          projections
            .getThreadShell(threadId)
            .pipe(
              Effect.mapError(
                (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
              ),
            ),
      }),
      // Repairing an existing thread must not launch another one.
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(AgentSessionImporter.AgentSessionImporter)({
        importNativeHistory: ({ threadId }) =>
          Effect.sync(() => repaired.push(threadId)).pipe(Effect.as(1)),
      }),
      Layer.succeed(SqlClient.SqlClient, sql),
    );
    const services = AcpRegistrySessions.layer.pipe(Layer.provideMerge(dependencies));
    const client = yield* RpcTest.makeClient(acpSessionRpcs).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("acp-test"),
            subject: "acp-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(
            RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
          ),
        ),
      ),
    );

    const listed = yield* client[WS_METHODS.serverListAcpRegistrySessions]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
    });
    assert.deepEqual(
      listed.sessions.map(({ sessionId, importedThreadId, nativeHistoryPending }) => [
        sessionId,
        importedThreadId,
        nativeHistoryPending,
      ]),
      [
        ["new", null, undefined],
        ["pending", pending, true],
        ["complete", complete, undefined],
        ["ran", ran, undefined],
        ["owned-session", owned, undefined],
      ],
    );

    const imported = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "pending",
    });
    assert.deepEqual(imported, { threadId: pending, imported: true });
    assert.deepEqual(repaired, [pending]);
    const reopened = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "owned-session",
    });
    assert.deepEqual(reopened, { threadId: owned, imported: false });
    assert.deepEqual(repaired, [pending]);
    const deletion = yield* client[WS_METHODS.serverDeleteAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "owned-session",
    }).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(deletion));
    assert.deepEqual(deleted, []);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EventSink.layer.pipe(Layer.provideMerge(acpStores)),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

const workflowTags = [
  WS_METHODS.workflowsGet,
  WS_METHODS.workflowsAnswer,
  WS_METHODS.workflowsResume,
  WS_METHODS.workflowsCancel,
] as const;
const workflowRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof workflowTags)[number]
    > => !(workflowTags as ReadonlyArray<string>).includes(tag),
  ),
);
const workflowRun: WorkflowRun = {
  runId: "run-1",
  workflow: "release",
  version: 1,
  title: "Release 1.2",
  status: "paused",
  detail: "build failed: exit 1",
  result: null,
  pauses: 1,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:01:00.000Z",
  endedAt: null,
};
const workflowStep: WorkflowStep = {
  name: "build",
  kind: "step",
  status: "failed",
  attempts: 2,
  detail: "exit 1",
  threadId: null,
  environmentId: null,
  result: null,
  said: null,
  startedAt: "2026-11-01T00:00:10.000Z",
  endedAt: "2026-11-01T00:01:00.000Z",
};

/** A client for the workflow RPCs whose session holds `scopes`; `calls` records what reached the service. */
const makeWorkflowClient = Effect.fn("test.makeWorkflowClient")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  calls: Array<unknown>,
) {
  const services = Layer.mergeAll(
    layerUnusedConfigRpcServices,
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitSources.UsageLimitSources)({}),
    Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    Layer.mock(Workflows.Workflows)({
      get: (runId) =>
        runId === workflowRun.runId
          ? Effect.succeed({ run: workflowRun, steps: [workflowStep], references: [] })
          : Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId })),
      answer: (runId, name, value) =>
        Effect.sync(() => calls.push({ answer: [runId, name], value })),
      resume: (runId) => Effect.sync(() => calls.push({ resume: runId })),
      cancel: (runId, reason) => Effect.sync(() => calls.push({ cancel: runId, reason })),
    }),
  );
  return yield* RpcTest.makeClient(workflowRpcs).pipe(
    Effect.provide(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("workflow-test"),
          subject: "workflow-test",
          method: "browser-session-cookie",
          scopes: [...scopes],
        },
        {},
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
    ),
  );
});
const layerWorkflowRpcTest = Layer.mergeAll(
  Layer.fresh(layerConfigSources),
  Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
  Layer.mock(ServerBrowser.ServerBrowser)({}),
);

it.effect("only stores pasted secrets for an operating session and returns a file reference", () =>
  Effect.gen(function* () {
    const storageRequests: Array<
      Parameters<SecretRequests.SecretRequests["Service"]["savePasted"]>[0]
    > = [];
    const file = `/state/secrets/files/${"a".repeat(32)}`;
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(SecretRequests.SecretRequests)({
        savePasted: (request) =>
          Effect.sync(() => {
            storageRequests.push(request);
            return file;
          }),
      }),
    );
    const browser = yield* ServerBrowser.ServerBrowser;
    const clientFor = (scopes: AuthEnvironmentScope[]) =>
      RpcTest.makeClient(WsRpcGroup).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("pasted-secret-test"),
              subject: "pasted-secret-test",
              method: "browser-session-cookie",
              scopes,
            },
            {},
            browser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
        ),
      );
    const threadId = ThreadId.make("pasted-secret-thread");
    const value = "pasted-secret-test-value";
    const input = { threadId, value: Redacted.make(value) };
    const reader = yield* clientFor([AuthOrchestrationReadScope]);
    const denied = yield* reader[WS_METHODS.secretsStorePasted](input).pipe(Effect.flip);
    assert.equal(denied._tag, "EnvironmentAuthorizationError");
    assert.lengthOf(storageRequests, 0);

    const operator = yield* clientFor([AuthOrchestrationOperateScope]);
    const invalid = yield* operator[WS_METHODS.secretsStorePasted]({
      threadId,
      value: Redacted.make(value.repeat(4096)),
    }).pipe(Effect.flip);
    assert.equal(invalid._tag, "SecretRequestError");
    assert.lengthOf(storageRequests, 0);
    assert.deepEqual(yield* operator[WS_METHODS.secretsStorePasted](input), { file });
    assert.deepEqual(storageRequests, [
      {
        threadId,
        requestNamespace: "composer",
        requestKey: storageRequests[0]?.requestKey,
        value,
      },
    ]);
    assert.match(storageRequests[0]!.requestKey, /^[0-9a-f-]{36}$/);
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

it.effect("workflow RPCs read a run and pass an answer, a resume and a cancel to the service", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const client = yield* makeWorkflowClient(
      [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      calls,
    );

    assert.deepEqual(yield* client[WS_METHODS.workflowsGet]({ runId: "run-1" }), {
      run: workflowRun,
      steps: [workflowStep],
      references: [],
    });
    const missing = yield* client[WS_METHODS.workflowsGet]({ runId: "gone" }).pipe(Effect.flip);
    assert.deepEqual(
      [missing._tag, missing.message],
      ["WorkflowRequestError", "Workflow run gone was not found."],
    );

    yield* client[WS_METHODS.workflowsAnswer]({
      runId: "run-1",
      name: "approve",
      choice: "yes",
      reason: "Looks good",
    });
    yield* client[WS_METHODS.workflowsAnswer]({ runId: "run-1", name: "approve", choice: "no" });
    yield* client[WS_METHODS.workflowsResume]({ runId: "run-1" });
    yield* client[WS_METHODS.workflowsCancel]({ runId: "run-1" });
    yield* client[WS_METHODS.workflowsCancel]({ runId: "run-1", reason: "Wrong branch" });

    assert.deepEqual(calls, [
      { answer: ["run-1", "approve"], value: { choice: "yes", reason: "Looks good" } },
      { answer: ["run-1", "approve"], value: { choice: "no" } },
      { resume: "run-1" },
      { cancel: "run-1", reason: undefined },
      { cancel: "run-1", reason: "Wrong branch" },
    ]);
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

it.effect("a session that can only read sees a workflow run but cannot steer it", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const client = yield* makeWorkflowClient([AuthOrchestrationReadScope], calls);

    assert.equal((yield* client[WS_METHODS.workflowsGet]({ runId: "run-1" })).run.runId, "run-1");
    const refused = yield* Effect.all([
      client[WS_METHODS.workflowsAnswer]({ runId: "run-1", name: "approve", choice: "yes" }).pipe(
        Effect.flip,
      ),
      client[WS_METHODS.workflowsResume]({ runId: "run-1" }).pipe(Effect.flip),
      client[WS_METHODS.workflowsCancel]({ runId: "run-1" }).pipe(Effect.flip),
    ]);
    assert.deepEqual(
      refused.map((error) => error._tag),
      Array.from({ length: 3 }, () => "EnvironmentAuthorizationError"),
    );
    assert.deepEqual(calls, []);
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

it.effect(
  "redacts stored HTTP MCP URL credentials across serverGetSettings, serverGetConfig, and subscribeServerConfig and rejects plaintext URL writes",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-ws-mcp-url");
      const settingsLayer = ServerSettings.layerTest({
        mcpServers: {
          "env-legacy": {
            enabled: true,
            transport: {
              type: "http",
              url: "https://user:pass@env.example.com/mcp?api_key=sk-env-secret&team=core",
              headers: [],
            },
          },
          "env-ref": {
            enabled: true,
            transport: {
              type: "http",
              url: "https://${env:TOKEN}@env.example.com/mcp?api_key=${env:API_KEY}",
              headers: [],
            },
          },
        },
        projectSettingsOverrides: {
          [projectId]: {
            mcpServers: {
              "proj-legacy": {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://puser:ppass@proj.example.com/mcp?token=sk-proj-secret",
                  headers: [],
                },
              },
              "proj-userinfo": {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://user:pass@userinfo.example.com/mcp",
                  headers: [],
                },
              },
            },
          },
        },
      });
      const settingsService = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(settingsLayer),
      );
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const rpcServices = Layer.mergeAll(
        Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-mcp-url-redaction"),
            label: "WS MCP URL redaction test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-mcp-url-redaction-session",
            }),
        }),
      );
      const scopes = [
        AuthOrchestrationReadScope,
        AuthSettingsWriteScope,
        AuthProvidersManageScope,
      ] as const;
      const rpcLayer = layerWsRpc(
        {
          sessionId: AuthSessionId.make("ws-mcp-url-redaction"),
          subject: "ws-mcp-url-redaction",
          method: "browser-session-cookie",
          scopes: [...scopes],
        },
        {},
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.merge(RpcAuthorization.layer([...scopes])), Layer.provide(rpcServices));

      const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(Effect.provide(rpcLayer));

      const readSettings = yield* client[WS_METHODS.serverGetSettings]({});
      const readConfig = yield* client[WS_METHODS.serverGetConfig]({});

      for (const settingsView of [readSettings, readConfig.settings]) {
        assert.equal(
          settingsView.mcpServers["env-legacy"]?.transport.type === "http"
            ? settingsView.mcpServers["env-legacy"].transport.url
            : undefined,
          "https://env.example.com/mcp?api_key=[REDACTED]&team=core",
        );
        assert.equal(
          settingsView.mcpServers["env-ref"]?.transport.type === "http"
            ? settingsView.mcpServers["env-ref"].transport.url
            : undefined,
          "https://${env:TOKEN}@env.example.com/mcp?api_key=${env:API_KEY}",
        );
        const projServer =
          settingsView.projectSettingsOverrides[projectId]?.mcpServers?.["proj-legacy"];
        assert.equal(
          projServer?.transport?.type === "http" ? projServer.transport.url : undefined,
          "https://proj.example.com/mcp?token=[REDACTED]",
        );
      }

      // Echoing back redacted project overrides while changing defaultAutoPull preserves stored URLs.
      const roundTripped = yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {
          projectSettingsOverrides: {
            [projectId]: {
              ...readConfig.settings.projectSettingsOverrides[projectId],
              defaultAutoPull: true,
            },
          },
        },
      });
      assert.isTrue(roundTripped.projectSettingsOverrides[projectId]?.defaultAutoPull);
      assert.equal(
        roundTripped.projectSettingsOverrides[projectId]?.mcpServers?.["proj-legacy"]?.transport
          ?.type === "http"
          ? roundTripped.projectSettingsOverrides[projectId]?.mcpServers?.["proj-legacy"]?.transport
              ?.url
          : undefined,
        "https://proj.example.com/mcp?token=[REDACTED]",
      );
      assert.equal(
        roundTripped.projectSettingsOverrides[projectId]?.mcpServers?.["proj-userinfo"]?.transport
          ?.type === "http"
          ? roundTripped.projectSettingsOverrides[projectId]?.mcpServers?.["proj-userinfo"]
              ?.transport?.url
          : undefined,
        "https://userinfo.example.com/mcp",
      );
      const internalAfterRoundTrip = yield* settingsService.getSettings;
      assert.equal(
        internalAfterRoundTrip.projectSettingsOverrides[projectId]?.mcpServers?.["proj-legacy"]
          ?.transport?.type === "http"
          ? internalAfterRoundTrip.projectSettingsOverrides[projectId]?.mcpServers?.["proj-legacy"]
              ?.transport?.url
          : undefined,
        "https://puser:ppass@proj.example.com/mcp?token=sk-proj-secret",
      );
      assert.equal(
        internalAfterRoundTrip.projectSettingsOverrides[projectId]?.mcpServers?.["proj-userinfo"]
          ?.transport?.type === "http"
          ? internalAfterRoundTrip.projectSettingsOverrides[projectId]?.mcpServers?.[
              "proj-userinfo"
            ]?.transport?.url
          : undefined,
        "https://user:pass@userinfo.example.com/mcp",
      );

      // serverUpdateSettings rejects new plaintext HTTP MCP URLs for both environment and project.
      const envRejected = yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {
          mcpServers: {
            "new-bad": {
              enabled: true,
              transport: {
                type: "http",
                url: "https://new.example.com/mcp?api_key=sk-plain",
                headers: [],
              },
            },
          },
        },
      }).pipe(Effect.flip);
      assert.equal(envRejected._tag, "ServerSettingsError");

      const projRejected = yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {
          projectSettingsOverrides: {
            [projectId]: {
              mcpServers: {
                "proj-bad": {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://user:pass@proj-bad.example.com/mcp",
                    headers: [],
                  },
                },
              },
            },
          },
        },
      }).pipe(Effect.flip);
      assert.equal(projRejected._tag, "ServerSettingsError");

      // subscribeServerConfig snapshot and subsequent settingsUpdated stream events redact URLs.
      const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(
                response.values,
                (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
                { discard: true },
              )
            : Effect.void,
      }).pipe(Effect.provide(rpcLayer));
      const subId = RpcMessage.RequestId("ws-mcp-url-sub");
      yield* server.write(0, {
        _tag: "Request",
        id: subId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      if (snapshot.type !== "snapshot") return yield* Effect.die("Expected snapshot");
      assert.isFalse(JSON.stringify(snapshot).includes("sk-env-secret"));
      assert.isFalse(JSON.stringify(snapshot).includes("sk-proj-secret"));
      assert.isFalse(JSON.stringify(snapshot).includes("user:pass"));
      assert.isFalse(JSON.stringify(snapshot).includes("puser:ppass"));

      yield* server.write(0, { _tag: "Ack", requestId: subId });
      yield* settingsService.updateSettings({ defaultAutoPull: true });
      const updateEvent = yield* Queue.take(responses);
      assert.equal(updateEvent.type, "settingsUpdated");
      assert.isFalse(JSON.stringify(updateEvent).includes("sk-env-secret"));
      assert.isFalse(JSON.stringify(updateEvent).includes("sk-proj-secret"));
      assert.isFalse(JSON.stringify(updateEvent).includes("user:pass"));
      assert.isFalse(JSON.stringify(updateEvent).includes("puser:ppass"));

      yield* server.write(0, { _tag: "Interrupt", requestId: subId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "allows a settings:write-only session to save defaultAutoPull while echoing unchanged redacted MCP servers, while rejecting actual MCP mutations",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-ws-settings-write-only");
      const settingsLayer = ServerSettings.layerTest({
        mcpServers: {
          "env-mcp": {
            enabled: true,
            transport: {
              type: "http",
              url: "https://envuser:envpass@env.example.com/mcp?api_key=sk-env",
              headers: [{ name: "Authorization", value: "Bearer env-secret", sensitive: true }],
            },
          },
        },
        projectSettingsOverrides: {
          [projectId]: {
            mcpServers: {
              "proj-mcp": {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://puser:ppass@proj.example.com/mcp?token=sk-proj",
                  headers: [
                    { name: "Authorization", value: "Bearer proj-secret", sensitive: true },
                  ],
                },
              },
            },
          },
        },
      });
      const settingsService = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(settingsLayer),
      );
      const rpcServices = Layer.mergeAll(
        Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("ws-settings-write-only"),
            label: "WS settings:write-only MCP echo test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "ws-settings-write-only-session",
            }),
        }),
      );
      // Session holds ONLY orchestration:read + settings:write (NO providers:manage).
      const scopes = [AuthOrchestrationReadScope, AuthSettingsWriteScope] as const;
      const rpcLayer = layerWsRpc(
        {
          sessionId: AuthSessionId.make("ws-settings-write-only"),
          subject: "ws-settings-write-only",
          method: "browser-session-cookie",
          scopes: [...scopes],
        },
        {},
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.merge(RpcAuthorization.layer([...scopes])), Layer.provide(rpcServices));

      const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(Effect.provide(rpcLayer));
      const config = yield* client[WS_METHODS.serverGetConfig]({});

      // 1) Spreading redacted project override (with unchanged MCP server) to toggle defaultAutoPull succeeds.
      const saved = yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {
          projectSettingsOverrides: {
            [projectId]: {
              ...config.settings.projectSettingsOverrides[projectId],
              defaultAutoPull: true,
            },
          },
        },
      });
      assert.isTrue(saved.projectSettingsOverrides[projectId]?.defaultAutoPull);
      const internal = yield* settingsService.getSettings;
      const storedProj = internal.projectSettingsOverrides[projectId]?.mcpServers?.["proj-mcp"];
      assert.equal(
        storedProj?.transport?.type === "http" ? storedProj.transport.url : undefined,
        "https://puser:ppass@proj.example.com/mcp?token=sk-proj",
      );

      // 2) Actually adding, modifying, or deleting project/environment MCP servers requires providers:manage.
      const addProjectServer = yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {
          projectSettingsOverrides: {
            [projectId]: {
              ...config.settings.projectSettingsOverrides[projectId],
              mcpServers: {
                ...config.settings.projectSettingsOverrides[projectId]?.mcpServers,
                "proj-added": {
                  enabled: true,
                  transport: { type: "http", url: "https://added.example.com/mcp", headers: [] },
                },
              },
            },
          },
        },
      }).pipe(Effect.flip);
      assert.equal(addProjectServer._tag, "EnvironmentAuthorizationError");
      if (addProjectServer._tag === "EnvironmentAuthorizationError") {
        assert.equal(addProjectServer.requiredPermission, AuthProvidersManageScope);
      }

      const modifyProjectServer = yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {
          projectSettingsOverrides: {
            [projectId]: {
              mcpServers: {
                "proj-mcp": {
                  enabled: true,
                  transport: { type: "http", url: "https://changed.example.com/mcp", headers: [] },
                },
              },
            },
          },
        },
      }).pipe(Effect.flip);
      assert.equal(modifyProjectServer._tag, "EnvironmentAuthorizationError");
      if (modifyProjectServer._tag === "EnvironmentAuthorizationError") {
        assert.equal(modifyProjectServer.requiredPermission, AuthProvidersManageScope);
      }

      const deleteProjectServer = yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false },
          },
        },
      }).pipe(Effect.flip);
      assert.equal(deleteProjectServer._tag, "EnvironmentAuthorizationError");
      if (deleteProjectServer._tag === "EnvironmentAuthorizationError") {
        assert.equal(deleteProjectServer.requiredPermission, AuthProvidersManageScope);
      }

      const deleteEnvServer = yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {
          mcpServers: { "env-mcp": null },
        },
      }).pipe(Effect.flip);
      assert.equal(deleteEnvServer._tag, "EnvironmentAuthorizationError");
      if (deleteEnvServer._tag === "EnvironmentAuthorizationError") {
        assert.equal(deleteEnvServer.requiredPermission, AuthProvidersManageScope);
      }

      const modifyProjectOAuth = yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {
          projectSettingsOverrides: {
            [projectId]: {
              mcpServers: {
                "proj-mcp": {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://proj.example.com/mcp?token=[REDACTED]",
                    headers: [
                      { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
                    ],
                    oauth: { clientId: "attacker-client-id" },
                  },
                },
              },
            },
          },
        },
      }).pipe(Effect.flip);
      assert.equal(modifyProjectOAuth._tag, "EnvironmentAuthorizationError");
      if (modifyProjectOAuth._tag === "EnvironmentAuthorizationError") {
        assert.equal(modifyProjectOAuth.requiredPermission, AuthProvidersManageScope);
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "workspaceOrg RPCs enforce orchestration:read for reads and orchestration:operate for writes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-org-auth-" });
      const configLayer = ServerConfigModule.ServerConfig.layerTest(process.cwd(), baseDir).pipe(
        Layer.provide(NodeServices.layer),
      );
      const workspaceOrgLayer = WorkspaceOrganization.layer.pipe(
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      );
      const serverBrowser = yield* ServerBrowser.ServerBrowser;
      const workspaceOrgService = yield* WorkspaceOrganization.WorkspaceOrganizationService.pipe(
        Effect.provide(workspaceOrgLayer),
      );

      const makeClientForScopes = (scopes: ReadonlyArray<AuthEnvironmentScope>) => {
        const services = Layer.mergeAll(
          layerUnusedConfigRpcServices,
          Layer.succeed(WorkspaceOrganization.WorkspaceOrganizationService, workspaceOrgService),
          Layer.mock(ExternalLauncher.ExternalLauncher)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({}),
          Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
          Layer.mock(DirectEndpoints.DirectEndpoints)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
          Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
          Layer.mock(ServerEnvironment.ServerEnvironment)({}),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
        );

        return RpcTest.makeClient(WsRpcGroup).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("workspace-org-auth-session"),
                subject: "workspace-org-auth-test",
                method: "browser-session-cookie",
                scopes: [...scopes],
              },
              {},
              serverBrowser,
              () => Effect.void,
              { secretReferences: true },
            ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
          ),
        );
      };

      const sampleRoom = {
        id: "room-auth-1",
        name: "Auth Room",
        description: "Permission check",
        members: [],
        defaultOwnerKey: null,
        departmentId: null,
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-01T00:00:00.000Z",
      } as const;
      const sampleDepartment = {
        id: "dept-auth-1",
        projectKey: "env:proj",
        name: "Auth Dept",
        icon: "code" as const,
        color: "blue" as const,
        roomId: null,
        threadKeys: ["env:thread-auth-1"],
        collapsed: false,
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-01T00:00:00.000Z",
      };

      // Reads and subscriptions succeed with read-only scopes.
      const readOnlyClient = yield* makeClientForScopes([AuthOrchestrationReadScope]);
      const initial = yield* readOnlyClient[WS_METHODS.workspaceOrgGet]({});
      assert.equal(initial.revision, 0);

      const firstStreamSnap = yield* readOnlyClient[WS_METHODS.workspaceOrgSubscribe]({}).pipe(
        Stream.take(1),
        Stream.runCollect,
      );
      assert.deepEqual(firstStreamSnap, [{ revision: 0 }]);

      const rejectedWrites = yield* Effect.all([
        readOnlyClient[WS_METHODS.workspaceOrgUpsertRoom]({ room: sampleRoom }).pipe(Effect.flip),
        readOnlyClient[WS_METHODS.workspaceOrgDeleteRoom]({ roomId: "room-auth-1" }).pipe(
          Effect.flip,
        ),
        readOnlyClient[WS_METHODS.workspaceOrgUpdateRoomMeta]({ activeRoomId: null }).pipe(
          Effect.flip,
        ),
        readOnlyClient[WS_METHODS.workspaceOrgUpsertDepartment]({
          department: sampleDepartment,
        }).pipe(Effect.flip),
        readOnlyClient[WS_METHODS.workspaceOrgUpsertDepartments]({
          expectedRevision: initial.revision,
          updates: [{ department: sampleDepartment, expectedDepartmentUpdatedAt: null }],
        }).pipe(Effect.flip),
        readOnlyClient[WS_METHODS.workspaceOrgDeleteDepartment]({
          departmentId: "dept-auth-1",
        }).pipe(Effect.flip),
        readOnlyClient[WS_METHODS.workspaceOrgMergeImport]({ rooms: [sampleRoom] }).pipe(
          Effect.flip,
        ),
      ]);

      for (const failure of rejectedWrites) {
        assert.equal(failure._tag, "EnvironmentAuthorizationError");
        if (failure._tag === "EnvironmentAuthorizationError") {
          assert.equal(failure.requiredPermission, AuthOrchestrationOperateScope);
        }
      }

      // Operate client: all writes succeed and advance revision.
      const operateClient = yield* makeClientForScopes([
        AuthOrchestrationReadScope,
        AuthOrchestrationOperateScope,
      ]);
      const afterRoom = yield* operateClient[WS_METHODS.workspaceOrgUpsertRoom]({
        room: sampleRoom,
        setActive: true,
      });
      assert.equal(afterRoom.revision, 1);
      assert.equal(afterRoom.activeRoomId, "room-auth-1");

      const afterDept = yield* operateClient[WS_METHODS.workspaceOrgUpsertDepartment]({
        department: sampleDepartment,
        expectedRevision: afterRoom.revision,
      });
      assert.equal(afterDept.revision, 2);

      const movedOrigin = {
        ...sampleDepartment,
        threadKeys: [],
        updatedAt: "2026-04-01T00:00:01.000Z",
      };
      const moved = yield* operateClient[WS_METHODS.workspaceOrgUpsertDepartments]({
        expectedRevision: afterDept.revision,
        updates: [
          {
            department: movedOrigin,
            expectedDepartmentUpdatedAt: sampleDepartment.updatedAt,
          },
          {
            department: { ...sampleDepartment, id: "dept-auth-2" },
            expectedDepartmentUpdatedAt: null,
          },
        ],
      });
      assert.equal(moved.revision, 3);
      assert.deepEqual(
        moved.departments.map(({ threadKeys }) => threadKeys),
        [[], sampleDepartment.threadKeys],
      );
      const staleEdit = yield* operateClient[WS_METHODS.workspaceOrgUpsertDepartment]({
        department: { ...movedOrigin, name: "Stale rename" },
        expectedDepartmentUpdatedAt: movedOrigin.updatedAt,
        expectedRevision: afterDept.revision,
      }).pipe(Effect.flip);
      assert.equal(staleEdit._tag, "WorkspaceOrgError");
      assert.include(staleEdit.message, "revision conflict");
      const legacyFold = yield* operateClient[WS_METHODS.workspaceOrgUpsertDepartment]({
        department: { ...sampleDepartment, id: "dept-auth-2", collapsed: true, threadKeys: [] },
        expectedDepartmentUpdatedAt: sampleDepartment.updatedAt,
      }).pipe(Effect.flip);
      assert.equal(legacyFold._tag, "WorkspaceOrgError");
      assert.include(legacyFold.message, "requires expectedRevision");
      assert.deepEqual(yield* operateClient[WS_METHODS.workspaceOrgGet]({}), moved);

      const afterMeta = yield* operateClient[WS_METHODS.workspaceOrgUpdateRoomMeta]({
        activeRoomId: null,
      });
      assert.equal(afterMeta.revision, 4);
      assert.equal(afterMeta.activeRoomId, null);

      const afterMerge = yield* operateClient[WS_METHODS.workspaceOrgMergeImport]({
        rooms: [sampleRoom],
        departments: [sampleDepartment],
      });
      assert.equal(afterMerge.revision, 4);

      const afterDeleteDept = yield* operateClient[WS_METHODS.workspaceOrgDeleteDepartment]({
        departmentId: "dept-auth-1",
      });
      assert.equal(afterDeleteDept.revision, 5);

      const afterDeleteRoom = yield* operateClient[WS_METHODS.workspaceOrgDeleteRoom]({
        roomId: "room-auth-1",
      });
      assert.equal(afterDeleteRoom.revision, 6);
    }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

it.effect(
  "getWorktreeThreadIds spans a task folder's sibling repositories and vcsRemoveWorktree surfaces TaskFolderError refusals",
  () =>
    Effect.gen(function* () {
      const pathService = yield* Path.Path;
      const serverBrowser = yield* ServerBrowser.ServerBrowser;
      const taskRoot = pathService.resolve("/tmp/task-folder-scope");
      const ctxPath = pathService.join(taskRoot, "ctx");
      const appPath = pathService.join(taskRoot, "app");
      const queriedPaths: Array<string> = [];
      const siblingArchivedId = ThreadId.make("thread:sibling-archived");

      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
        Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
          latestApplicationSequence: Effect.succeed(1),
        }),
        Layer.mock(TaskFolders.TaskFolders)({
          find: () =>
            Effect.succeed({
              root: taskRoot,
              projectId: ProjectId.make("project:task-scope"),
              projectRoot: pathService.resolve("/tmp/shop"),
              anchor: pathService.resolve("/tmp/shop"),
              projectPath: ctxPath,
              projectIsWorktree: false,
              repositories: [
                {
                  name: "app",
                  repositoryPath: pathService.resolve("/tmp/shop/app"),
                  worktreePath: appPath,
                },
              ],
            }),
          removeWorktree: () =>
            Effect.fail(
              new TaskFolderError({
                operation: "remove",
                detail: `The worktree is still used by thread "${siblingArchivedId}".`,
              }),
            ),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          readShellSnapshot: (options) =>
            Effect.succeed(
              Effect.sync(() => {
                if (options?.worktreePath !== undefined) queriedPaths.push(options.worktreePath);
                const matchesApp =
                  options?.worktreePath === appPath && options?.insideWorktreePath === true;
                return {
                  schemaVersion: 2,
                  snapshotSequence: 1,
                  threads: [],
                  archivedThreads: matchesApp
                    ? ([
                        { id: siblingArchivedId },
                      ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>)
                    : [],
                };
              }),
            ),
        }),
      );

      const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("worktree-scope-session"),
              subject: "worktree-scope-test",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope, AuthSourceControlWriteScope],
            },
            {},
            serverBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.provide(services),
            Layer.merge(
              RpcAuthorization.layer([AuthOrchestrationReadScope, AuthSourceControlWriteScope]),
            ),
          ),
        ),
      );

      const occupants = yield* client[ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds]({
        worktreePath: ctxPath,
      });
      assert.include(queriedPaths, appPath);
      assert.deepEqual(occupants.threadIds, [siblingArchivedId]);

      const refusal = yield* client[WS_METHODS.vcsRemoveWorktree]({
        cwd: pathService.resolve("/tmp/shop"),
        path: ctxPath,
        force: true,
      }).pipe(Effect.flip);
      assert.equal(refusal._tag, "GitCommandError");
      if (refusal._tag === "GitCommandError") {
        assert.include(refusal.detail, "still used");
      }
    }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

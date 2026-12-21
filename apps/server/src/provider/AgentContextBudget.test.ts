import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  IssueTrackerKind,
  IssueUnavailableError,
  type IssueListInput,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadIssueLink,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { makeAcpMcpOverAcpBridge } from "@t3tools/provider-acp/server/mcpOverAcpBridge";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { McpServer } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { McpSignIn } from "../mcpApps/McpSignIn.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { mcpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import type { McpCapability, McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { McpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { WorkflowGraphService } from "../workflows/WorkflowGraphService.ts";
import { RoleProfileService } from "../roles/RoleProfileService.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { IssueService } from "../issue/IssueService.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import { DocumentText } from "./DocumentText.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import budget from "./agentContextBudget.json" with { type: "json" };

const associationTarget = ThreadId.make("thread-with-cached-associations");
const linkedAt = "2026-12-01T00:00:00.000Z";
const associatedPr = {
  host: "github.com",
  repository: "acme/example",
  number: 42,
  url: "https://github.com/acme/example/pull/42",
  source: "manual",
  linkedAt,
  snapshot: null,
  stack: null,
} satisfies ThreadPullRequestLink;
const catalogThreadShell = (id: ThreadId) => {
  const shell = liveThreadShell(id);
  if (id !== associationTarget && id !== "thread-codex-linked") return shell;
  const issue = {
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "acme/example",
    key: "7",
    projectId: shell.projectId,
    url: "https://github.com/acme/example/issues/7",
    source: "manual",
    linkedAt,
    displayKey: "#7",
    title: "Cached issue",
  } satisfies ThreadIssueLink;
  return { ...shell, issues: [issue], pullRequests: [associatedPr] };
};

const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AnalyticsService)({}),
  Layer.mock(AssetSigner)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(McpSignIn)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
  Layer.mock(OrchestratorV2)({ getThreadShell: (id) => Effect.succeed(catalogThreadShell(id)) }),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(Workflows)({}),
  Layer.mock(WorkflowGraphService)({}),
  Layer.mock(RoleProfileService)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  Layer.mock(FeedbackStore)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  ServerSettings.layerTest(),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const claudeSystemAppend = () => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = () =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      { browser: true, device: true },
    ),
  )
    .map((entry) => entry.value)
    .join("");

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
  Layer.provide(Layer.mock(IssueService)({})),
);

const fixtureScope = (
  name: string,
  options: {
    forge: boolean;
    device?: boolean;
    preview?: boolean;
    subagent?: boolean;
  },
): McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("test-env"),
  thread: {
    threadId: ThreadId.make(`thread-${name}`),
    providerInstanceId: ProviderInstanceId.make(name),
    providerSessionId: name,
    subagent: options.subagent ?? false,
  },
  client: undefined,
  issuedAt: 0,
  requestNamespace: name,
  capabilities: new Set<McpCapability>([
    "orchestration",
    "pull-requests",
    "issues",
    "background-wait",
    ...(options.preview ? (["preview"] as const) : []),
    ...(options.device ? (["device"] as const) : []),
  ]),
  forge: options.forge,
});

const catalogFixtures = new Map([
  ["antigravity", fixtureScope("antigravity", { forge: true, device: true, preview: true })],
  ["antigravity-no-forge", fixtureScope("antigravity", { forge: false })],
  ["codex", fixtureScope("codex", { forge: true, device: true, preview: true })],
  ["claude", fixtureScope("claudeAgent", { forge: true, preview: true })],
  ["copilot", fixtureScope("copilot", { forge: false })],
  ["subagent", fixtureScope("copilot", { forge: true, preview: true, subagent: true })],
  ["linked-pr", fixtureScope("codex-linked", { forge: false })],
]);

const serveCatalogueWith = (issues: Layer.Layer<IssueService>) =>
  HttpRouter.serve(
    McpHttpServer.layerMcpTransport(
      Layer.mergeAll(McpHttpServer.layerTools, McpHttpServer.layerToolSearch),
    ).pipe(
      Layer.provide(toolHandlerServices),
      Layer.provide(issues),
      Layer.provide(
        Layer.mock(McpSessionRegistry)({
          resolve: (token) => Effect.succeed(catalogFixtures.get(token)),
        }),
      ),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);

const serveCatalog = serveCatalogueWith(
  Layer.mock(IssueService)({ hasProjectWithTracker: Effect.succeed(false) }),
);

const catalogEndpoint = Effect.gen(function* () {
  const { address } = yield* HttpServer.HttpServer;
  if (!NetAddress.isInetAddress(address)) return yield* Effect.die("Expected a test TCP server");
  return `http://127.0.0.1:${address.port}/mcp`;
});

const listCatalogue = Effect.fn("test.listCatalogue")(function* (
  token: string,
  exposure?: "compact",
) {
  const client = yield* HttpClient.HttpClient;
  const headers = {
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
  };
  const init = yield* client.post("/mcp", {
    headers,
    body: HttpBody.text(
      `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"${token}","version":"1"}}}`,
      "application/json",
    ),
  });
  expect(init.status, token).toBe(200);
  const listed = yield* client.post("/mcp", {
    headers: {
      ...headers,
      "mcp-session-id": init.headers["mcp-session-id"]!,
      "mcp-protocol-version": "2025-06-18",
    },
    body: HttpBody.text(
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}',
      "application/json",
    ),
  });
  const text = yield* listed.text;
  expect(listed.status, token).toBe(200);
  const { result } = JSON.parse(text) as {
    result: { tools: Array<{ name: string; description?: string; inputSchema: unknown }> };
  };
  return {
    names: result.tools.map(({ name }) => name),
    wireBytes: utf8Bytes(text),
    largestTools: result.tools.map((tool) => [tool.name, utf8Bytes(JSON.stringify(tool))]),
    modelBytes: utf8Bytes(
      JSON.stringify(
        result.tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      ),
    ),
  };
});

it.effect("bounds actual MCP tool catalogues and applies thread capabilities", () =>
  Effect.gen(function* () {
    yield* serveCatalog;
    const before = yield* listCatalogue("antigravity");
    const agy = yield* listCatalogue("antigravity", "compact");
    const agyNoForge = yield* listCatalogue("antigravity-no-forge", "compact");
    const codex = yield* listCatalogue("codex");
    const claude = yield* listCatalogue("claude");
    const copilot = yield* listCatalogue("copilot");
    const child = yield* listCatalogue("subagent");
    const linked = yield* listCatalogue("linked-pr");
    const required = [
      "delegate_task",
      "t3_thread_launch",
      "schedule_task",
      "t3_thread_send",
      "t3_thread_read",
      "t3_thread_list",
      "task_status",
      "task_cancel",
      "orchestrator_capabilities",
      "request_secret",
      "send_to_user",
      "tool_search",
    ];
    for (const catalog of [agy, agyNoForge]) {
      expect(catalog.wireBytes, JSON.stringify(catalog.largestTools)).toBeLessThanOrEqual(42_000);
      expect(catalog.names).toEqual(expect.arrayContaining(required));
      expect(catalog.names).not.toContain("t3_project_list");
    }
    expect(agy.names).toEqual(
      expect.arrayContaining(["preview_open", "device_list", "t3_preview_list"]),
    );
    expect(agyNoForge.names).not.toContain("preview_open");
    expect(agyNoForge.names).not.toContain("device_list");
    const client = yield* HttpClient.HttpClient;
    const stateless = yield* client.post("/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        authorization: "Bearer antigravity",
        "mcp-method": "tools/list",
        "mcp-protocol-version": "2026-07-28",
        "t3-tool-exposure": "compact",
      },
      body: HttpBody.text(
        '{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"antigravity","version":"1"}}}}',
        "application/json",
      ),
    });
    expect(stateless.status).toBe(200);
    const statelessText = yield* stateless.text;
    expect(utf8Bytes(statelessText)).toBeLessThanOrEqual(42_000);
    const statelessTools = (
      JSON.parse(statelessText) as {
        result: { tools: Array<{ name: string; outputSchema?: unknown }> };
      }
    ).result.tools;
    expect(statelessTools.map(({ name }) => name)).toEqual(agy.names);
    expect(statelessTools.every((tool) => tool.outputSchema === undefined)).toBe(true);
    expect(codex.names).toEqual(
      expect.arrayContaining(["device_list", "list_issues", "pull_request_read"]),
    );
    expect(claude.names).toContain("preview_open");
    expect(claude.names).not.toContain("device_list");
    expect(copilot.names).toContain("link_pull_request");
    expect(copilot.names).toContain("list_thread_pull_requests");
    expect(copilot.names).not.toContain("list_issues");
    expect(copilot.names).not.toContain("pull_request_read");
    expect(child.names).toContain("preview_open");
    expect(child.names).not.toContain("watch_pull_request");
    expect(linked.names).toContain("list_thread_pull_requests");
    expect(linked.names).not.toContain("pull_request_read");
    expect({
      full: [before.names.length, before.wireBytes, before.modelBytes],
      antigravity: [agy.names.length, agy.wireBytes, agy.modelBytes],
      antigravityNoForge: [agyNoForge.names.length, agyNoForge.wireBytes, agyNoForge.modelBytes],
      codex: [codex.names.length, codex.wireBytes, codex.modelBytes],
      claude: [claude.names.length, claude.wireBytes, claude.modelBytes],
      copilot: [copilot.names.length, copilot.wireBytes, copilot.modelBytes],
    }).toMatchInlineSnapshot(`
      {
        "antigravity": [
          37,
          36255,
          30235,
        ],
        "antigravityNoForge": [
          19,
          22577,
          19433,
        ],
        "claude": [
          92,
          210958,
          62093,
        ],
        "codex": [
          96,
          219149,
          63517,
        ],
        "copilot": [
          64,
          147552,
          46111,
        ],
        "full": [
          96,
          219149,
          63517,
        ],
      }
    `);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("returns the same compact catalogue over MCP-over-ACP as native HTTP", () =>
  Effect.gen(function* () {
    yield* serveCatalog;
    const direct = yield* listCatalogue("antigravity", "compact");
    const options = {
      endpoint: yield* catalogEndpoint,
      authorization: "Bearer antigravity",
      toolExposure: "compact" as const,
      allocateConnectionId: Effect.succeed("antigravity-mcp-connection"),
    };
    const bridge = yield* makeAcpMcpOverAcpBridge(options);
    yield* Effect.addFinalizer(() => bridge.dispose);
    const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
    yield* bridge.message({
      connectionId,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "agy", version: "1" },
      },
    });
    yield* bridge.notification({ connectionId, method: "notifications/initialized" });
    const result = (yield* bridge.message({ connectionId, method: "tools/list", params: {} })) as {
      tools: ReadonlyArray<{ name: string; outputSchema?: unknown }>;
    };
    expect(result.tools.map(({ name }) => name)).toEqual(direct.names);
    expect(result.tools).toHaveLength(37);
    expect(result.tools.every(({ outputSchema }) => outputSchema === undefined)).toBe(true);
    expect(utf8Bytes(JSON.stringify({ jsonrpc: "2.0", id: 2, result }))).toBe(direct.wireBytes);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refreshes a deferred MCP-over-ACP catalogue when tool search emits a notice", () =>
  Effect.gen(function* () {
    yield* serveCatalog;
    const bridge = yield* makeAcpMcpOverAcpBridge({
      endpoint: yield* catalogEndpoint,
      authorization: "Bearer copilot",
      toolExposure: "deferred",
      allocateConnectionId: Effect.succeed("copilot-mcp-connection"),
    });
    yield* Effect.addFinalizer(() => bridge.dispose);
    const { connectionId } = yield* bridge.connect({ serverId: "t3-code" });
    yield* bridge.message({
      connectionId,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "copilot", version: "1" },
      },
    });
    yield* bridge.notification({ connectionId, method: "notifications/initialized" });
    const list = () => bridge.message({ connectionId, method: "tools/list", params: {} });
    const name = "list_thread_pull_requests";
    expect(yield* list()).not.toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ name })]),
    });
    const notifications: Array<{ connectionId: string; method: string }> = [];
    const found = yield* bridge.message(
      {
        connectionId,
        method: "tools/call",
        params: { name: "tool_search", arguments: { query: name } },
      },
      (notification: { connectionId: string; method: string }) =>
        Effect.sync(() => {
          notifications.push(notification);
        }),
    );
    expect(found).toMatchObject({
      structuredContent: { tools: expect.arrayContaining([expect.objectContaining({ name })]) },
    });
    expect(notifications).toEqual([{ connectionId, method: "notifications/tools/list_changed" }]);
    expect(yield* list()).toMatchObject({
      tools: expect.arrayContaining([
        expect.objectContaining({ name, inputSchema: expect.any(Object) }),
      ]),
    });
    expect(
      yield* bridge.message({
        connectionId,
        method: "tools/call",
        params: { name, arguments: { threadId: associationTarget } },
      }),
    ).toMatchObject({
      structuredContent: { pullRequests: [expect.objectContaining({ url: associatedPr.url })] },
    });
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("discovers issue tools for another project with a tracker", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-with-tracker");
    const availabilityReads = yield* Ref.make(0);
    const tracked = {
      projectId,
      host: "github.com",
      scope: "acme/tracked",
      tracker: IssueTrackerKind.make("github"),
    };
    const unsupported = new IssueUnavailableError({ reason: "tracker-unsupported" });
    const issues = {
      hasProjectWithTracker: Ref.update(availabilityReads, (reads) => reads + 1).pipe(
        Effect.as(true),
      ),
      projectScope: (id: ProjectId) =>
        id === projectId ? Effect.succeed(tracked) : Effect.fail(unsupported),
      list: (input: IssueListInput) =>
        input.projectId !== projectId
          ? Effect.fail(unsupported)
          : Effect.succeed({
              viewers: {},
              trackers: [],
              nextCursors: {},
              errors: [],
              entries: [
                {
                  ...tracked,
                  key: "17",
                  displayKey: "#17",
                  title: "Issue in another project",
                  url: "https://github.com/acme/tracked/issues/17",
                  projectTitle: "Tracked project",
                  author: null,
                  state: { category: "open" as const, name: "open" },
                  createdAt: linkedAt,
                  updatedAt: linkedAt,
                  closedAt: null,
                  assignees: [],
                  labels: [],
                  commentCount: 0,
                },
              ],
            }),
    };
    yield* serveCatalogueWith(Layer.mock(IssueService)(issues));
    const session = yield* mcpToolSession({
      endpoint: yield* catalogEndpoint,
      authorization: "Bearer copilot",
      clientName: "catalogue-regression",
      toolExposure: "compact",
    });
    expect(yield* session.call("list_issues", { projectId })).toMatchObject({
      structuredContent: { issues: [expect.objectContaining({ projectId, key: "17" })] },
    });
    const compact = yield* listCatalogue("copilot", "compact");
    expect(compact.names).toHaveLength(19);
    expect(compact.wireBytes).toBe(22_577);
    expect(yield* Ref.get(availabilityReads)).toBe(0);
    expect((yield* listCatalogue("copilot")).names).toContain("list_issues");
    expect(yield* session.call("tool_search", { query: "list_issues" })).toMatchObject({
      structuredContent: {
        tools: expect.arrayContaining([
          expect.objectContaining({ name: "list_issues", inputSchema: expect.any(Object) }),
        ]),
      },
    });
    expect(yield* Ref.get(availabilityReads)).toBe(1);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    token: "linked-pr",
    name: "list_thread_issues",
    args: {},
    expected: { issues: [expect.objectContaining({ key: "7", title: "Cached issue" })] },
  },
  {
    token: "copilot",
    name: "list_thread_pull_requests",
    args: { threadId: associationTarget },
    expected: { pullRequests: [expect.objectContaining({ url: associatedPr.url })] },
  },
])(
  "keeps $name discoverable when the caller can read cached links",
  ({ token, name, args, expected }) =>
    Effect.gen(function* () {
      yield* serveCatalog;
      const options = {
        endpoint: yield* catalogEndpoint,
        authorization: `Bearer ${token}`,
        clientName: "catalogue-regression",
        toolExposure: "compact" as const,
      };
      const session = yield* mcpToolSession(options);
      expect(yield* session.call(name, args)).toMatchObject({ structuredContent: expected });
      expect((yield* listCatalogue(token)).names).toContain(name);
      expect(yield* session.call("tool_search", { query: name })).toMatchObject({
        structuredContent: {
          tools: expect.arrayContaining([
            expect.objectContaining({ name, inputSchema: expect.any(Object) }),
          ]),
        },
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a manually linked PR does not advertise repository operations without a forge", () =>
  Effect.gen(function* () {
    yield* serveCatalog;
    const linked = yield* listCatalogue("linked-pr");
    expect(linked.names).toEqual(
      expect.arrayContaining([
        "link_pull_request",
        "link_pull_requests",
        "unlink_pull_request",
        "unlink_pull_requests",
        "list_thread_pull_requests",
      ]),
    );
    const session = yield* mcpToolSession({
      endpoint: yield* catalogEndpoint,
      authorization: "Bearer linked-pr",
      clientName: "catalogue-regression",
      toolExposure: "compact",
    });
    for (const name of ["pull_request_list", "pull_request_create"]) {
      expect(linked.names).not.toContain(name);
      expect(yield* session.call("tool_search", { query: name })).toMatchObject({
        structuredContent: {
          tools: expect.not.arrayContaining([expect.objectContaining({ name })]),
        },
      });
    }
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
it.effect("only request_secret and send_to_user ask Claude Code to load them up front", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const alwaysLoad = mcp.tools
      .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
      .map(({ tool }) => [tool.name, tool._meta]);
    expect(alwaysLoad).toEqual([
      ["request_secret", { "anthropic/alwaysLoad": true }],
      ["send_to_user", { "anthropic/alwaysLoad": true }],
    ]);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

// CI rejects a PR that raises any value above main's agentContextBudget.json, so growth
// needs the agent-context-increase label. Lower the values when the text shrinks.
it.effect("agent context matches the committed budget", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const measured = {
      claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
      codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
      // The model sees these fields. outputSchema and annotations are protocol metadata.
      mcpToolListJsonBytes: utf8Bytes(
        JSON.stringify(
          mcp.tools.map(({ tool }) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        ),
      ),
    };

    expect(
      measured,
      "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
    ).toEqual(budget);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

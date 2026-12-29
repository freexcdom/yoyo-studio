// @effect-diagnostics nodeBuiltinImport:off -- node:child_process, node:fs/promises, node:http, and node:sqlite build native Antigravity test fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ChatFileAttachment,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import * as AntigravityCooldown from "../../provider/AntigravityCooldown.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../../provider/antigravityAuthSupport.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  buildComputeModeInstructions,
  buildRuntimeInstructions,
  computeModeOriginToken,
  stripComputeModeInstructions,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  type AntigravityAdapterV2Options,
  type AntigravityAdapterV2RuntimeInput,
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapterV2,
} from "./AntigravityAdapterV2.ts";

const flavor = makeAntigravityAcpAdapterFlavor({
  instanceId: ProviderInstanceId.make("antigravity-test"),
  random: undefined as never,
  fileSystem: undefined as never,
  path: undefined as never,
  host: undefined as never,
  selfInvocation: undefined as never,
  makeRuntime: () => Effect.die("not spawned in this test"),
  withProcess: (_stop, task) => task,
  defaultModel: Effect.undefined,
});

function permissionRequest(
  toolCallId: string,
  options: ReadonlyArray<EffectAcpSchema.PermissionOption>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "session-1",
    options,
    toolCall: { toolCallId, title: "Which branch?" },
  };
}

describe("AntigravityAdapterV2 flavor", () => {
  it("requests a static catalog for a client that does not refresh on list changes", () => {
    assert.equal(flavor.mcpToolExposure, "compact");
    assert.isTrue(flavor.mcpOverHttp);
  });

  it("keeps a successful subagent launch running until the parent turn becomes idle", () => {
    const batch = flavor.extractSubagentUpdate?.({
      toolCallId: "trajectory:4",
      title: "Running start_subagent",
      kind: "other",
      status: "completed",
      data: { rawOutput: "Started two agents." },
    });
    assert.equal(batch?.status, "running");
    assert.equal(batch?.prompt, "Started two agents.");
    assert.isNull(batch?.result);
    assert.isTrue(flavor.subagentsIdleOnTurnCompletion);

    // Permission prompts carry the launch; later updates for the same call do not.
    const launch = flavor.extractSubagentUpdate?.({
      toolCallId: "35bea692fa95447fbdae6333fec5515f",
      title: "Run invoke_subagent?",
      kind: "other",
      status: "pending",
      data: {
        rawInput: {
          Subagents: [{ TypeName: "research", Role: "Readme Reader", Prompt: "Read README.md" }],
        },
      },
    });
    assert.equal(launch?.title, "Readme Reader");
    assert.equal(launch?.prompt, "Read README.md");

    // agy 1.5.x auto-approves one subagent per call with a flat input.
    const single = flavor.extractSubagentUpdate?.({
      toolCallId: "call_16976942396429577770",
      title: "Run invoke_subagent",
      kind: "other",
      status: "completed",
      data: {
        rawInput: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Read README.md" },
      },
    });
    assert.equal(single?.status, "running");
    assert.equal(single?.title, "Codebase Researcher");
    assert.equal(single?.prompt, "Read README.md");
  });

  it("routes interaction_* permission requests to the question card", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_1", [
        { optionId: "main", name: "main", kind: "allow_once" },
        { optionId: "dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.isDefined(question);
    assert.deepEqual(
      question?.question.options.map((option) => option.label),
      ["main", "dev"],
    );
    assert.deepEqual(question?.respond({ interaction_1: "dev" }), {
      outcome: { outcome: "selected", optionId: "dev" },
    });
    assert.isUndefined(question?.respond({ interaction_1: "nope" }));
    assert.isUndefined(
      flavor.extractPermissionQuestion?.(
        permissionRequest("tool_1", [{ optionId: "allow", name: "Allow", kind: "allow_once" }]),
      ),
    );
  });

  it("keeps the question card to the agent's own options so a typed answer cannot be sent", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_2", [
        { optionId: "opt-main", name: "main", kind: "allow_once" },
        { optionId: "opt-dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.strictEqual(question?.question.allowCustomAnswer, false);
    assert.deepEqual(
      question?.question.options.map((option) => option.value),
      ["opt-main", "opt-dev"],
    );
    assert.deepEqual(question?.respond({ interaction_2: "opt-dev" }), {
      outcome: { outcome: "selected", optionId: "opt-dev" },
    });
  });
});

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

describe("AntigravityAdapterV2 compaction", () => {
  it.live.each([
    { nativeGoals: false, compact: false },
    { nativeGoals: true, compact: false },
    { nativeGoals: false, compact: true },
  ])(
    "negotiates native goals ($nativeGoals) and advertised compaction ($compact)",
    ({ nativeGoals, compact }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-compact-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const instanceId = ProviderInstanceId.make("antigravity-compaction-test");
        const goalSupport = yield* Ref.make(false);
        const startupMilestone = yield* Deferred.make<void>();
        const consumeStartupCommands = yield* Deferred.make<void>();
        const workspaceCommands = yield* Ref.make<{
          readonly names: ReadonlyArray<string>;
          readonly cwd: string;
        } | null>(null);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AVAILABLE_COMMANDS: compact ? "compact" : "",
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime) => ({
                ...runtime,
                drainEvents: Deferred.succeed(startupMilestone, undefined).pipe(
                  Effect.andThen(runtime.drainEvents),
                ),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          supportsNativeGoals: Ref.get(goalSupport).pipe(
            Effect.tap(() => Deferred.succeed(startupMilestone, undefined)),
          ),
          onSessionEvent: (event, cwd) =>
            event._tag === "AvailableCommandsUpdated"
              ? Deferred.await(consumeStartupCommands).pipe(
                  Effect.andThen(Ref.set(goalSupport, nativeGoals)),
                  Effect.andThen(
                    Ref.set(workspaceCommands, {
                      names: event.availableCommands.map((command) => command.name),
                      cwd,
                    }),
                  ),
                )
              : Effect.void,
        });
        const threadId = ThreadId.make("thread-antigravity-compaction");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const opening = yield* adapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-antigravity-compaction"),
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(startupMilestone);
        yield* Deferred.succeed(consumeStartupCommands, undefined);
        const session = yield* Fiber.join(opening);
        assert.deepEqual(yield* Ref.get(workspaceCommands), {
          names: compact ? ["compact"] : ["plan", "logout"],
          cwd: process.cwd(),
        });
        const compactThread = session.compactThread;
        assert.isDefined(compactThread);
        assert.equal(session.providerSession.capabilities.turns.supportsNativeGoals, nativeGoals);
        assert.equal((yield* adapter.getCapabilities()).turns.supportsNativeGoals, nativeGoals);
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          now: yield* DateTime.now,
          messageText: "Compact the conversation.",
        });
        if (compact) {
          yield* compactThread!(turnInput);
          const events = yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "compaction" &&
                event.turnItem.status === "completed",
            ),
          );
        } else {
          const error = yield* compactThread!(turnInput).pipe(Effect.flip);
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(error.cause, ProviderAdapter.ProviderCompactionUnsupportedError);
        }
        const prompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: unknown } })
          .filter((request) => request.method === "session/prompt")
          .map((request) => request.params?.prompt);
        assert.deepEqual(prompts, compact ? [[{ type: "text", text: "/compact" }]] : []);
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 session open", () => {
  it.effect.each([
    {
      name: "browser sign-in",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
        cause: undefined,
      }),
      requiresSignIn: true,
    },
    {
      name: "ACP authentication required",
      cause: EffectAcpErrors.AcpRequestError.authRequired(),
      requiresSignIn: true,
    },
    {
      name: "transport failure",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: "Connection closed",
        cause: undefined,
      }),
      requiresSignIn: undefined,
    },
  ] as const)("classifies $name during session open", ({ cause, requiresSignIn }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-sign-in-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: () => Effect.fail(cause),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-sign-in");
      const error = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-sign-in"),
          modelSelection: { instanceId, model: "gemini-test-low" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.flip);

      assert.equal(error._tag, "ProviderAdapterOpenSessionError");
      assert.equal(
        error._tag === "ProviderAdapterOpenSessionError" && error.requiresSignIn,
        requiresSignIn,
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 client file system", () => {
  it.effect("serves confined reads and leaves edits to the agent's diff tools", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      // effect-acp keeps the last handler registered per method; so does this.
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      let writeTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
      const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-log-" });
      const requestLog = path.join(logs, "requests.ndjson");
      const crypto = yield* SecureRandom.SecureRandom;
      const instanceId = ProviderInstanceId.make("antigravity-containment-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_REQUEST_LOG_PATH: requestLog },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              handleWriteTextFile: (handler) =>
                Effect.sync(() => {
                  writeTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleWriteTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-outside-",
      });
      const outsideFile = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideFile, "secret");
      const attachment = path.join(host.paths.attachmentsDir, "pasted.txt");
      yield* fileSystem.writeFileString(attachment, "pasted");

      const threadId = ThreadId.make("thread-antigravity-containment");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-containment"),
        modelSelection,
        runtimePolicy,
      });
      yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
      const requests = (yield* fileSystem.readFileString(requestLog))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              method?: string;
              params?: {
                clientCapabilities?: { fs?: unknown };
                clientInfo?: { name?: string };
                additionalDirectories?: unknown;
              };
            },
        );
      const initialize = requests.find((request) => request.method === "initialize");
      // agy runs shell commands from its lexicographically first root, so attachments
      // must reach it through client reads, never as an extra workspace root.
      assert.isUndefined(
        requests.find((request) => request.method === "session/new")?.params?.additionalDirectories,
      );
      assert.deepEqual(initialize?.params?.clientCapabilities?.fs, {
        readTextFile: true,
        writeTextFile: false,
      });
      assert.equal(initialize?.params?.clientInfo?.name, "t3-code");
      assert.isUndefined(writeTextFile);
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file reads");
      }
      const context = (method: string) => ({ requestId: `test-${method}`, method });

      const insidePath = path.join(workspace, "src", "inside.ts");
      yield* fileSystem.makeDirectory(path.dirname(insidePath), { recursive: true });
      yield* fileSystem.writeFileString(insidePath, "inside");
      const pasted = yield* readTextFile(
        { sessionId: "mock-session-1", path: attachment },
        context("fs/read_text_file"),
      );
      assert.equal(pasted.content, "pasted");
      yield* fileSystem.writeFileString(insidePath, "\uFEFFfirst\né中🙂\nlast");
      const sliced = yield* readTextFile(
        { sessionId: "mock-session-1", path: insidePath, line: 2, limit: 1 },
        context("fs/read_text_file"),
      );
      assert.equal(sliced.content, "é中🙂");
      yield* fileSystem.writeFileString(insidePath, "inside");
      for (const [name, bytes] of [
        ["image.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
        ["data.bin", new Uint8Array([0x61, 0, 0x62])],
      ] as const) {
        const binaryPath = path.join(workspace, name);
        yield* fileSystem.writeFile(binaryPath, bytes);
        const binaryRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: binaryPath },
          context("fs/read_text_file"),
        ).pipe(Effect.flip);
        assert.propertyVal(binaryRead, "code", -32602, `${name} is refused as binary`);
      }

      const outsideRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: outsideFile },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(outsideRead));
      if (symlinksSupported) {
        const linkPath = path.join(workspace, "linked-secret.txt");
        yield* fileSystem.symlink(outsideFile, linkPath);
        const linkedRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: linkPath },
          context("fs/read_text_file"),
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(linkedRead), "a read through an escaping symlink is denied");
        const insideLink = path.join(workspace, "inside-link.ts");
        yield* fileSystem.symlink(insidePath, insideLink);
        const viaInsideLink = yield* readTextFile(
          { sessionId: "mock-session-1", path: insideLink },
          context("fs/read_text_file"),
        );
        assert.equal(viaInsideLink.content, "inside");
      }
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 workspace changes", () => {
  it.effect("confines file requests to the workspace of the turn in progress", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
      const host = yield* ProviderHost.ProviderHost;
      const document = ChatFileAttachment.make({
        type: "file",
        id: "native-pdf",
        name: "diagram.pdf",
        mimeType: "application/pdf",
        sizeBytes: 9,
      });
      const documentPath = host.resolveAttachmentPath(document)!;
      yield* fileSystem.writeFileString(documentPath, "%PDF-1.7");
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-workspace-change-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_HANG_PROMPT_FOREVER: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              prompt: (request) =>
                Deferred.succeed(promptReceived, request).pipe(
                  Effect.andThen(runtime.prompt(request)),
                ),
              start: () =>
                runtime.start().pipe(
                  Effect.map((started) => ({
                    ...started,
                    initializeResult: {
                      ...started.initializeResult,
                      agentCapabilities: {
                        ...started.initializeResult.agentCapabilities,
                        promptCapabilities: { image: true, audio: true, embeddedContext: true },
                      },
                    },
                  })),
                ),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-a-" });
      const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-b-" });
      yield* fileSystem.writeFileString(path.join(workspaceA, "a.txt"), "from a");
      yield* fileSystem.writeFileString(path.join(workspaceB, "b.txt"), "from b");
      const policyFor = (cwd: string) =>
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
      const threadId = ThreadId.make("thread-antigravity-workspace-change");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-workspace-change"),
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const now = yield* DateTime.now;
      yield* session
        .startTurn({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project-antigravity-workspace-change"),
            title: "Antigravity workspace change",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: workspaceB,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make("run-antigravity-workspace-change"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-antigravity-workspace-change"),
          rootNodeId: NodeId.make("node-antigravity-workspace-change"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-antigravity-workspace-change"),
            text: "read b.txt",
            attachments: [document],
          },
          modelSelection,
          runtimePolicy: policyFor(workspaceB),
        })
        .pipe(Effect.forkScoped);
      yield* session.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
      );
      const sent = yield* Deferred.await(promptReceived);
      assert.deepEqual(
        sent.prompt.filter((block) => block.type === "resource_link"),
        [
          {
            type: "resource_link",
            uri: (yield* path.toFileUrl(documentPath)).href,
            name: "diagram.pdf",
            mimeType: "application/pdf",
            size: 8,
          },
        ],
      );
      assert.include(JSON.stringify(sent.prompt), JSON.stringify(documentPath).slice(1, -1));
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file requests");
      }
      const context = { requestId: "test-read", method: "fs/read_text_file" };
      const fromB = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceB, "b.txt") },
        context,
      );
      assert.equal(fromB.content, "from b");
      const fromA = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceA, "a.txt") },
        context,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(fromA), "the previous workspace is no longer readable");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 html_render pages", () => {
  it.effect("shows the page html_render published when the agent reports only a summary", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-html-render-test");
      const threadId = ThreadId.make("thread-antigravity-html-render");
      const page = (name: string) => ({
        attachmentId: `${threadId}-${name}-html`,
        title: "Revenue",
        height: 240,
      });
      // Long enough that Antigravity bounds the html the adapter sees.
      const rows = Array.from({ length: 500 }, (_, row) => `<tr><td>Row ${row}</td></tr>`);
      const report = { html: `<table>${rows.join("")}</table>`, title: "Revenue", height: 240 };
      const failed = { ...report, html: "<p>Revenue</p>" };
      const errored = { ...report, html: "<p>Revenue error</p>" };
      const telemetry = {
        html: `<ul>${rows.join("").replaceAll("tr", "li")}</ul>`,
        title: "Telemetry",
        height: 411,
      };
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // agy_acp_server 1.3/1.4 without a permission prompt: the call is
              // titled "Running <tool>" and completes with the step's summary
              // in place of the MCP result.
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  const calls = [
                    ["published", report],
                    ["unpublished", { ...report, html: "<p>Costs</p>" }],
                    ["failed", failed],
                    ["error", errored],
                  ] as const;
                  for (const [toolCallId, rawInput] of calls) {
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("report"));
                  yield* mcpSessions.recordHtmlRender(threadId, failed, page("failed"));
                  yield* mcpSessions.recordHtmlRender(threadId, errored, page("error"));
                  for (const [toolCallId, status] of [
                    ["unpublished", "completed"],
                    ["failed", "failed"],
                    ["published", "completed"],
                    ["published", "completed"],
                  ] as const) {
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status,
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "error",
                    status: "completed",
                    rawOutput: { result: { isError: true, content: [] } },
                  });
                  for (const [name, rawInput] of [
                    ["failed", failed],
                    ["error", errored],
                  ] as const) {
                    const toolCallId = `${name}-retry`;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                    yield* mcpSessions.recordHtmlRender(threadId, rawInput, page(toolCallId));
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: name,
                      status: name === "failed" ? "failed" : "completed",
                      rawOutput:
                        name === "failed"
                          ? "Summary of failed"
                          : { result: { isError: true, content: [] } },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "completed",
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("replacement"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: { htmlRender: page("replacement") },
                  });
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: "Summary of published",
                  });
                  // agy 1.5.8 titles the call with its MCP name and completes without any output.
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "agy-1.5.8",
                    title: "Run mcp_t3-code_html_render",
                    kind: "other",
                    status: "in_progress",
                    rawInput: { ...telemetry, toolSummary: "Render telemetry" },
                  });
                  yield* mcpSessions.recordHtmlRender(threadId, telemetry, page("agy-1.5.8"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "agy-1.5.8",
                    status: "completed",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-html-render"),
          title: "Antigravity html_render",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-html-render"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-html-render"),
        rootNodeId: NodeId.make("node-antigravity-html-render"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-html-render"),
          text: "chart the revenue",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const tool = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        if (event?.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool") {
          return undefined;
        }
        const item = event.turnItem;
        return {
          status: item.status,
          toolName: item.toolName,
          page: htmlRenderFromToolItem(item),
          output: item.output,
        };
      };

      assert.deepEqual(tool("published"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: page("replacement"),
        output: { htmlRender: page("replacement") },
      });
      assert.deepEqual(tool("unpublished"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: "Summary of unpublished",
      });
      assert.deepEqual(tool("failed"), {
        status: "failed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: "Summary of failed",
      });
      assert.deepEqual(tool("error"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: [],
      });
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "published" &&
          event.turnItem.status === "completed"
            ? [htmlRenderFromToolItem(event.turnItem)]
            : [],
        ),
        [page("report"), page("report"), page("replacement"), page("replacement")],
      );
      for (const name of ["failed-retry", "error-retry", "agy-1.5.8"]) {
        assert.deepEqual(tool(name), {
          status: "completed",
          toolName: "t3-code.html_render",
          page: page(name),
          output: { htmlRender: page(name) },
        });
      }
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, report), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, failed), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, errored), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, telemetry), undefined);
    }).pipe(Effect.provide(layerSession)),
  );
});

/**
 * A session whose prompt reports one running command and returns end_turn, as agy 1.5.11 does
 * for `run_command` once `WaitMsBeforeAsync` passes. The test sends every later frame.
 */
const openSessionWithRunningCommand = Effect.fn("openSessionWithRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  /** The prompt launches one agy 1.5 subagent instead; its records live below this profile. */
  detachedChildProfile?: string,
  /** agy 1.5.11 answers a steered prompt once the next one arrives, which runs to `releaseSteer`. */
  steering?: { readonly agentVersion: string; readonly holdsFirstPrompt: boolean },
  options?: {
    readonly profileDirectory?: string;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly beforeFirstPromptEnds?: Effect.Effect<void>;
  },
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
  let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
  const send = (update: EffectAcpSchema.SessionUpdate) =>
    sessionUpdate === undefined
      ? Effect.die("the adapter must handle session updates")
      : sessionUpdate(normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }));
  const command = {
    toolCallId: "call_fetch",
    kind: "execute",
    title: "node fetch_throughput.mjs",
    rawInput: { CommandLine: "node fetch_throughput.mjs", ...commandInput },
  } as const;
  let cancels = 0;
  let runtimeCount = 0;
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
  }> = [];
  const steered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  let terminate: AntigravityAdapterV2RuntimeInput["onTermination"];
  const usage = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const instanceId = ProviderInstanceId.make("antigravity-wake-test");
  const threadId = ThreadId.make("thread-antigravity-wake");
  const selfInvocation = yield* resolveSelfInvocation();
  const profileDirectory = options?.profileDirectory ?? detachedChildProfile;
  const adapterOptions: AntigravityAdapterV2Options = {
    instanceId,
    selfInvocation,
    continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
    makeRuntime: (input) => {
      runtimeCount += 1;
      terminate = input.onTermination;
      return makeAntigravityAcpRuntime({
        ...input,
        childProcessSpawner,
        spawn: {
          command: process.execPath,
          args: [mockAgentPath],
          cwd: input.cwd,
          env: {
            T3_ACP_ANTIGRAVITY: "1",
            ...(steering === undefined ? {} : { T3_ACP_AGENT_VERSION: steering.agentVersion }),
          },
        },
      }).pipe(
        Effect.provideService(SecureRandom.SecureRandom, crypto),
        Effect.map((runtime): RuntimeService => ({
          ...runtime,
          cancel: Effect.sync(() => {
            cancels += 1;
          }),
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdate = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          prompt: (payload, promptOptions) =>
            Effect.gen(function* () {
              prompts.push({ prompt: payload.prompt, released: promptOptions?.released });
              if (promptOptions?.dispatched !== undefined) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              if (prompts.length > 1) {
                yield* Deferred.succeed(steered, undefined);
                yield* Deferred.await(releaseSteer);
                return { stopReason: "end_turn" as const };
              }
              if (options?.initialToolCalls !== undefined) {
                for (const toolUpdate of options.initialToolCalls) {
                  yield* send(toolUpdate);
                }
              } else {
                yield* send(
                  detachedChildProfile === undefined
                    ? { sessionUpdate: "tool_call", ...command, status: "in_progress" }
                    : {
                        sessionUpdate: "tool_call",
                        toolCallId: "call_research",
                        kind: "other",
                        title: "Run invoke_subagent",
                        status: "completed",
                        rawInput: { TypeName: "research", Role: "Researcher", Prompt: "Read it" },
                      },
                );
              }
              yield* send({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "I'll render once the fetch finishes." },
              });
              yield* send(usage);
              if (steering?.holdsFirstPrompt === true) yield* Deferred.await(steered);
              if (options?.beforeFirstPromptEnds !== undefined) {
                yield* options.beforeFirstPromptEnds;
              }
              return { stopReason: "end_turn" as const };
            }),
        })),
      );
    },
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    ...(profileDirectory === undefined ? {} : { profileDirectory }),
  };
  const adapter =
    options === undefined
      ? yield* makeAntigravityAdapterV2(adapterOptions)
      : yield* makeAcpAdapterV2({
          instanceId,
          flavor: makeAntigravityAcpAdapterFlavor({
            ...adapterOptions,
            random: crypto,
            fileSystem: yield* FileSystem.FileSystem,
            path,
            host: yield* ProviderHost.ProviderHost,
          }),
          selfInvocation,
          ...(adapterOptions.continuationRequests === undefined
            ? {}
            : { continuationRequests: adapterOptions.continuationRequests }),
          testHooks: {
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
          },
        });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "gemini-test-low" } as const;
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-wake"),
    modelSelection,
    runtimePolicy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const until = (done: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (done(event)) return seen;
      }
    });
  const providerThread = yield* session.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  const now = yield* DateTime.now;
  const startTurn = (ordinal: number, continuation: boolean) =>
    session.startTurn({
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project-antigravity-wake"),
        title: "Antigravity wake",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-antigravity-wake-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt-antigravity-wake-${ordinal}`),
      rootNodeId: NodeId.make(`node-antigravity-wake-${ordinal}`),
      providerThread,
      message: {
        ...(continuation
          ? { createdBy: "agent" as const, creationSource: "provider" as const }
          : { createdBy: "user" as const, creationSource: "web" as const }),
        messageId: MessageId.make(`message-antigravity-wake-${ordinal}`),
        text: "chart the throughput",
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });

  return {
    session,
    providerThread,
    command,
    usage,
    offers,
    scheduledFinalizes,
    send,
    startTurn,
    until,
    throughTerminal: until((event) => event.type === "turn.terminal"),
    // The reply before end_turn closes when the prompt settles, held open or not.
    throughPromptSettled: until(
      (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.status === "completed",
    ),
    requestPermission: (...args: Parameters<NonNullable<typeof requestPermission>>) =>
      requestPermission === undefined
        ? Effect.die("the adapter must handle permission requests")
        : requestPermission(...args),
    cancels: () => cancels,
    runtimeCount: () => runtimeCount,
    prompts,
    steered,
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
    runtimeDies: Effect.suspend(
      () =>
        terminate?.(
          new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
        ) ?? Effect.die("the adapter must watch its runtime"),
    ),
  };
});

describe("AntigravityAdapterV2 work after the prompt ends", () => {
  // agy sets `IsDaemon` on a command it does not wait for. When it exits, the agent replies
  // with no prompt open.
  it.effect("continues in one run when a finished daemon wakes the agent", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, throughTerminal, requestPermission } =
        yield* openSessionWithRunningCommand({ IsDaemon: true, WaitMsBeforeAsync: 500 });
      yield* startTurn(1, false);
      const promptTerminal = (yield* throughTerminal).at(-1);
      assert.equal(promptTerminal?.type === "turn.terminal" && promptTerminal.status, "completed");

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(offers, 1, "the finished daemon must wake the thread");
      // The agent can ask before the app has started the continuation run.
      const followUp = { toolCallId: "call_analyze", kind: "execute", title: "node analyze.mjs" };
      const permission = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { ...followUp, status: "pending" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
        { requestId: "permission-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      assert.deepEqual(yield* Fiber.join(permission), {
        outcome: { outcome: "selected", optionId: "allow" },
      });

      // The model took 6.7 s to answer the finished command; the run must outlast that silence.
      yield* TestClock.adjust("10 seconds");
      yield* send({ sessionUpdate: "tool_call", ...followUp, status: "completed" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const continued = yield* throughTerminal;
      const continuedTerminal = continued.at(-1);
      assert.equal(
        continuedTerminal?.type === "turn.terminal" && continuedTerminal.status,
        "completed",
      );
      assert.isTrue(
        continued.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2"),
        ),
        "the reply belongs to the continuation run",
      );
      const finished = continued.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(finished?.type === "turn_item.updated" && finished.turnItem.status, "completed");
      assert.lengthOf(offers, 1, "one wake is one run");
    }).pipe(Effect.provide(layerSession)),
  );

  // Frames as agy 1.5.11 sent them for `run_command` with `WaitMsBeforeAsync`: the prompt returns
  // end_turn while the command runs, and the agent replies when the command finishes.
  it.effect("keeps the run open while a command the agent waits for still runs", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      // Progress keeps a command past the post-settle hold bound, which counts silence only.
      for (const minute of [10, 20, 30]) {
        yield* TestClock.adjust("10 minutes");
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "in_progress",
          rawOutput: { output: `fetched ${minute} pages` },
        });
      }
      yield* TestClock.adjust("10 minutes");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "Here is the chart.", "the reply is part of the run");
      assert.lengthOf(offers, 0, "the open run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  // A command whose terminal update never arrives would hold the run in Working forever with
  // an empty pending list and a finished reply above Stop.
  it.effect("settles a silent background command after the post-settle hold timeout", () =>
    Effect.gen(function* () {
      const { command, offers, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;

      // A running tool keeps the inactivity watchdog re-armed, so 20 silent minutes do not
      // settle this run on their own.
      yield* TestClock.adjust("20 minutes");
      yield* TestClock.adjust("11 minutes");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "completed",
        "the bounded hold finalizes the turn instead of leaving it running forever",
      );
      assert.equal(terminal?.type === "turn.terminal" && terminal.failure, null);
      assert.lengthOf(offers, 0, "a silent command produces no wake on its own");
      const commandItem = [...prompt, ...run].findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.isTrue(
        commandItem?.type === "turn_item.updated" && commandItem.turnItem.status === "completed",
        "the silent command is no longer left as live activity on a settled run",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps a silent scheduled wake in its run past the command hold bound", () =>
    Effect.gen(function* () {
      const { usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_schedule",
              kind: "other",
              title: "Run schedule",
              status: "in_progress",
              rawInput: { DurationSeconds: 3600, Prompt: "Continue the task" },
            },
          ],
        });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      yield* TestClock.adjust("61 minutes");
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_schedule",
        status: "completed",
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Picked the task back up." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      assert.include(
        JSON.stringify(run),
        "Picked the task back up.",
        "the wake reply stays in the run",
      );
      assert.lengthOf(offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps an unanswered question open past the command hold bound", () =>
    Effect.gen(function* () {
      const { command, usage, send, startTurn, until, throughPromptSettled, requestPermission } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      const question = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { toolCallId: "interaction_1", kind: "other", title: "Which port?" },
          options: [
            { optionId: "3000", name: "3000", kind: "allow_once" },
            { optionId: "8080", name: "8080", kind: "allow_once" },
          ],
        },
        { requestId: "question-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("31 minutes");
      yield* Fiber.interrupt(question);
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      assert.include(JSON.stringify(run), "Here is the chart.", "the question kept the run open");
    }).pipe(Effect.provide(layerSession)),
  );

  // Command 2 finishes during reply 1; agy dequeues command 2 after reply 1's usage_update and
  // needs >3 s before streaming reply 2. Wait for reply 2 (bounded by the 2-minute quiet limit),
  // but still finalize at 3 s when both commands were batched into reply 1.
  it.effect.each([
    { case: "separate second wake", batched: false, stalls: false },
    { case: "batched into one wake reply", batched: true, stalls: false },
    { case: "stalled second wake hits quiet limit", batched: false, stalls: true },
  ])(
    "handles two parallel background commands finishing 500 ms apart ($case)",
    ({ batched, stalls }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-race-" });
        const generated = (kind: string) =>
          path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            kind,
          );
        const writeFile = (directory: string, name: string, body: string) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), body)));
        const cmd1 = {
          toolCallId: "call_gates",
          kind: "execute",
          title: "bin/gates back",
          rawInput: { CommandLine: "bin/gates back", WaitMsBeforeAsync: 10000 },
        } as const;
        const cmd2 = {
          toolCallId: "call_tests",
          kind: "execute",
          title: "bin/session test",
          rawInput: { CommandLine: "bin/session test", WaitMsBeforeAsync: 10000 },
        } as const;
        const { usage, offers, scheduledFinalizes, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...cmd1, status: "in_progress" },
              { sessionUpdate: "tool_call", ...cmd2, status: "in_progress" },
            ],
          });
        yield* startTurn(1, false);
        yield* throughPromptSettled;

        // Command 1 finishes and wakes the model.
        yield* writeFile(
          generated("messages"),
          "msg-1.json",
          JSON.stringify({
            id: "msg-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-1",
          }),
        );
        yield* writeFile(generated("messages"), "read.json", JSON.stringify({ "msg-1": true }));
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          `${JSON.stringify({ step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", content: "priority=MESSAGE_PRIORITY_HIGH task-1" })}\n`,
        );
        yield* send({
          sessionUpdate: "tool_call_update",
          ...cmd1,
          status: "completed",
          rawOutput: { output: "ok larastan", exit_code: 0 },
        });

        // 500 ms later, command 2 also finishes while reply 1 is still in flight.
        yield* TestClock.adjust("500 millis");
        yield* writeFile(
          generated("messages"),
          "msg-2.json",
          JSON.stringify({
            id: "msg-2",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-2",
          }),
        );
        yield* send({
          sessionUpdate: "tool_call_update",
          ...cmd2,
          status: "completed",
          rawOutput: { output: "34 passed", exit_code: 0 },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");

        // Reply 1 streams and ends with usage_update #1.
        yield* TestClock.adjust("8 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: batched ? "gates and tests both passed." : "gates passed; waiting for tests.",
          },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");
        yield* writeFile(
          generated("messages"),
          "read.json",
          JSON.stringify({ "msg-1": true, "msg-2": true }),
        );
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          (batched
            ? [
                JSON.stringify({
                  step_index: 1,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-1 + task-2",
                }),
                JSON.stringify({
                  step_index: 2,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "gates and tests both passed.",
                }),
              ]
            : [
                JSON.stringify({
                  step_index: 1,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-1",
                }),
                JSON.stringify({
                  step_index: 2,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "gates passed; waiting for tests.",
                }),
                JSON.stringify({
                  step_index: 3,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-2",
                }),
              ]
          ).join("\n") + "\n",
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");

        // Advance past the 3-second debounce.
        yield* TestClock.adjust("3 seconds");
        if (batched) {
          const run = yield* until((event) => event.type === "turn.terminal");
          const terminal = run.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.include(JSON.stringify(run), "gates and tests both passed.");
          assert.lengthOf(offers, 0);
          return;
        }

        // Pending wake for command 2 must extend into the 2-minute quiet window before finalizing.
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");
        if (stalls) {
          yield* TestClock.adjust("2 minutes");
          const run = yield* until((event) => event.type === "turn.terminal");
          const terminal = run.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.lengthOf(offers, 0);
          return;
        }

        // Reply 2 arrives 6 seconds later (9 seconds after usage_update #1).
        yield* TestClock.adjust("6 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All 34 tests passed." },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          [
            JSON.stringify({
              step_index: 1,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH task-1",
            }),
            JSON.stringify({
              step_index: 2,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "gates passed; waiting for tests.",
            }),
            JSON.stringify({
              step_index: 3,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH task-2",
            }),
            JSON.stringify({
              step_index: 4,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "All 34 tests passed.",
            }),
          ].join("\n") + "\n",
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");

        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(
          JSON.stringify(run),
          "All 34 tests passed.",
          "reply 2 must stay in the same run",
        );
        assert.lengthOf(offers, 0, "the open run needs no continuation");
      }).pipe(Effect.provide(layerSession)),
  );

  // A background command can finish while the initial prompt's final reply is still in flight,
  // so the tool is already `completed` when session/prompt returns end_turn while its wake sits
  // unread in the inbox.
  it.effect(
    "keeps the run open when a background command finishes before end_turn with an unread wake",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-pre-settle-" });
        const generated = (kind: string) =>
          path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            kind,
          );
        const writeFile = (directory: string, name: string, body: string) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), body)));
        const cmd = {
          toolCallId: "call_mix",
          kind: "execute",
          title: "python3 voice.py mix",
          rawInput: { CommandLine: "python3 voice.py mix", WaitMsBeforeAsync: 10000 },
        } as const;
        yield* writeFile(
          generated("messages"),
          "msg-1.json",
          JSON.stringify({
            id: "msg-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-1",
          }),
        );
        const { usage, offers, scheduledFinalizes, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...cmd, status: "in_progress" },
              {
                sessionUpdate: "tool_call_update",
                ...cmd,
                status: "completed",
                rawOutput: { output: "mixed.mp4", exit_code: 0 },
              },
            ],
          });
        yield* startTurn(1, false);
        yield* throughPromptSettled;
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");

        yield* TestClock.adjust("9 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Mix finished." },
        });
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");
        yield* writeFile(generated("messages"), "read.json", JSON.stringify({ "msg-1": true }));
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          `${JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Mix finished." })}\n`,
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");

        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(JSON.stringify(run), "Mix finished.");
        assert.lengthOf(offers, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  // agy names its background commands `<session>/task-<n>`; the agent passes that to
  // t3_background_wait, which must not fail since the adapter already holds the run open.
  it.effect("accepts t3_background_wait for a command it already tracks", () =>
    Effect.gen(function* () {
      const { session, providerThread, startTurn, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      const taskIds = ["mock-session-1/task-2"];
      assert.isDefined(session.awaitBackgroundTasks, "t3_background_wait must not be unsupported");
      const result = yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds,
        awaited: true,
      });
      assert.deepEqual(result.matched, taskIds);
    }).pipe(Effect.provide(layerSession)),
  );

  // agy 1.5.11 reads a prompt sent mid-turn as a steer: it answers the running prompt end_turn
  // and goes on under the new one. session/cancel would end its running commands and subagents.
  it.effect("steers a running prompt with the next one and leaves its work running", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: true,
      });
      const { session, providerThread, command, usage, send, startTurn, until } = opened;
      assert.isTrue(session.providerSession.capabilities.turns.supportsActiveSteering);
      yield* startTurn(1, false);
      const started = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      const providerTurnId = started.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_artist",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { Role: "Artist", Prompt: "Paint the scooter" },
      });

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Use opus subagents from now on",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's work");
      assert.lengthOf(opened.prompts, 2);
      assert.deepEqual(opened.prompts[1]!.prompt, [
        { type: "text", text: "Use opus subagents from now on" },
      ]);
      assert.isTrue(
        yield* Deferred.isDone(opened.prompts[0]!.released!),
        "the steered prompt frees the runtime for the steer",
      );
      // The steered prompt has answered end_turn; the turn must outlast the finalize debounce.
      yield* TestClock.adjust("10 seconds");

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Switching to opus subagents." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...started, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "Switching to opus subagents.");
      const finished = run.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(finished?.type === "turn_item.updated" && finished.turnItem.status, "completed");
      const subagentStatuses = run.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  // A wake run has no prompt of its own, yet agy can keep working in it for minutes.
  it.effect("steers a continuation run that keeps working after its wake", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        { IsDaemon: true, WaitMsBeforeAsync: 500 },
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
      );
      const { session, providerThread, command, offers, send, startTurn, until, throughTerminal } =
        opened;
      yield* startTurn(1, false);
      yield* throughTerminal;
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(offers, 1, "the finished daemon must wake the thread");
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      const followUp = { toolCallId: "call_build", kind: "execute", title: "vp run build" };
      yield* send({ sessionUpdate: "tool_call", ...followUp, status: "in_progress" });
      const continued = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === followUp.toolCallId,
      );
      const providerTurnId = continued.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;

      const steer = yield* session
        .steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-steer"),
            text: "Skip the build",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.exit);
      assert.isTrue(
        Exit.isSuccess(steer),
        `a working wake run must accept a steer: ${String(Exit.isFailure(steer) && steer.cause)}`,
      );
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's work");
      assert.lengthOf(opened.prompts, 2);
      assert.deepEqual(opened.prompts[1]!.prompt, [{ type: "text", text: "Skip the build" }]);

      yield* send({ sessionUpdate: "tool_call_update", ...followUp, status: "completed" });
      yield* TestClock.adjust("16 minutes");
      const silent = yield* until((event) => event.type === "turn.terminal");
      const terminal = silent.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "failed",
        "a silent steer prompt must still hit the inactivity timeout",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("steers a run held open by a detached subagent without stopping it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const opened = yield* openSessionWithRunningCommand({}, profile, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: false,
      });
      const { session, providerThread, usage, send, startTurn, until, throughPromptSettled } =
        opened;
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;
      const providerTurnId = prompt.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* TestClock.adjust("10 minutes");

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Also check the footnotes",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's subagents");
      assert.lengthOf(opened.prompts, 2);
      yield* write(records("mock-session-1", "messages"), "report.json", { sender: "child-1" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I'll have the footnotes checked too." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...prompt, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "I'll have the footnotes checked too.");
      const subagentStatuses = run.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  // Files as agy 1.5.12 wrote them: the launch sits in the child's inbox, and the child's report
  // lands in the parent's inbox with no session update. Only the agent's own reply follows.
  it.effect.each([
    { reports: "after the prompt ends", duringPrompt: false },
    { reports: "while the prompt runs", duringPrompt: true },
  ])("keeps a detached subagent running until it reports $reports", ({ duringPrompt }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const report = write(records("mock-session-1", "messages"), "report.json", {
        sender: "child-1",
      });
      if (duringPrompt) yield* report;

      const { usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      const statuses = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
        events.flatMap((event) =>
          event.type === "subagent.updated" ? [event.subagent.status] : [],
        );
      const prompt = yield* throughPromptSettled;
      assert.equal(statuses(prompt).at(-1), duringPrompt ? "idle" : "running");
      if (!duringPrompt) {
        yield* TestClock.adjust("10 minutes");
        yield* report;
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The researcher found it." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
      }
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.equal(statuses([...prompt, ...run]).at(-1), "idle");
      assert.equal(
        JSON.stringify(run).includes("The researcher found it."),
        !duringPrompt,
        "the reply about the report is part of the run",
      );
      assert.lengthOf(offers, 0, "the open run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("ends a continuation run whose replayed reply launched a subagent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // No records: nothing proves a child is at work, so none may hold a run open.
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const { usage, offers, send, startTurn, throughTerminal } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      yield* throughTerminal;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_follow_up",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { TypeName: "research", Role: "Checker", Prompt: "Check it" },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Started a checker." },
      });
      yield* send(usage);
      assert.lengthOf(offers, 1, "the agent's own reply must wake the thread");
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      yield* TestClock.adjust("3 seconds");
      const terminal = (yield* throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    // session/cancel ends the agent's commands, so only Stop may send it.
    { ending: "Stop", cancels: 1, status: "interrupted" },
    { ending: "a new message", cancels: 0, status: "interrupted" },
    { ending: "the agent exiting", cancels: 0, status: "failed" },
  ] as const)(
    "ends a run held open by a running command on $ending",
    ({ ending, cancels, status }) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* opened.startTurn(1, false);
        const started = yield* opened.throughPromptSettled;
        const turn = started.find((event) => event.type === "provider_turn.updated");
        if (turn?.type !== "provider_turn.updated") return assert.fail("the turn must start");
        if (ending === "the agent exiting") {
          yield* opened.runtimeDies;
        } else {
          yield* opened.session.interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn.providerTurn.id,
            ...(ending === "Stop" ? { requestRuntimeRestart: true } : {}),
          });
        }
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, status);
        assert.equal(opened.cancels(), cancels);
        if (ending === "a new message") {
          yield* TestClock.adjust("50 minutes");
          yield* opened.startTurn(2, false);
          assert.equal(opened.runtimeCount(), 1, "recycling would stop the still-running command");
          yield* opened.releaseSteer;
          const next = (yield* opened.throughTerminal).at(-1);
          assert.equal(next?.type === "turn.terminal" && next.status, "completed");
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "keeps a running command alive across a reusable model error without restarting the runtime",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-error-command-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Events = yield* opened.throughTerminal;
        const terminal = turn1Events.at(-1);
        assert.equal(terminal?.type, "turn.terminal");
        if (terminal?.type === "turn.terminal") {
          assert.equal(terminal.status, "failed");
          assert.equal(terminal.failure?.code, "INVALID_ARGUMENT");
        }
        const commandStatuses = turn1Events
          .filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
          )
          .map((event) => (event.type === "turn_item.updated" ? event.turnItem.status : undefined));
        assert.equal(commandStatuses.at(-1), "running");
        const threadSnapshots = turn1Events.filter(
          (event) => event.type === "provider_thread.updated",
        );
        assert.isTrue(
          threadSnapshots.at(-1)?.type === "provider_thread.updated" &&
            threadSnapshots.at(-1)?.pendingBackgroundWork === true,
          "the failed run must keep reading while its command runs",
        );

        // A follow-up turn reuses the live runtime instead of restarting and killing the command.
        yield* opened.startTurn(2, false);
        assert.equal(opened.runtimeCount(), 1, "a restart would end the running command");
        yield* opened.releaseSteer;
        const turn2Events = yield* opened.throughTerminal;
        const turn2Terminal = turn2Events.at(-1);
        assert.equal(turn2Terminal?.type === "turn.terminal" && turn2Terminal.status, "completed");

        // Once the command completes, its row updates cleanly and clears pendingBackgroundWork.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        const completionEvents = yield* opened.until(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.pendingBackgroundWork !== true &&
            event.providerThread.status === "idle",
        );
        const completedRowIndex = completionEvents.findLastIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId &&
            event.turnItem.status === "completed",
        );
        assert.isAtLeast(completedRowIndex, 0);
        assert.isBelow(completedRowIndex, completionEvents.length - 1);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #65747 silent 10s verification and 15m inactivity watchdog must keep the runtime
  // alive while a prior failed turn's detached command is still running, then retire once it ends.
  it.effect(
    "holds silent 10s and 15m retirement on a follow-up turn while a prior failed turn's kept command runs",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-silent-kept-cmd-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");
        assert.equal(opened.runtimeCount(), 1);

        // Turn 2 runs on the same runtime, emits a complete reply + usage_update, then goes silent.
        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        assert.equal(opened.runtimeCount(), 1);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply while Turn 1 command is still running." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Advance past both 10s silent reply verification and 15m inactivity watchdog.
        yield* TestClock.adjust("10 seconds");
        yield* TestClock.adjust("900 seconds");
        assert.equal(
          opened.runtimeCount(),
          1,
          "silent retirement must not kill the runtime while a prior turn's command still runs",
        );
        const blockedTurn3 = yield* opened.startTurn(3, false).pipe(Effect.exit);
        assert.isTrue(
          Exit.isFailure(blockedTurn3),
          "Turn 2 must stay active while Turn 1's kept command is still running",
        );

        // Once Turn 1's kept command finishes, Turn 2 schedules silent verification and retires.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const completedCommand = turn2Events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId &&
            event.turnItem.status === "completed",
        );
        assert.isDefined(completedCommand);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        // After retirement, Turn 3 starts on a fresh runtime with no leftover detached state.
        yield* opened.startTurn(3, false);
        assert.equal(opened.runtimeCount(), 2);
        yield* opened.until(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 3 reply on fresh runtime." },
        });
        yield* opened.releaseSteer;
        const turn3Events = yield* opened.throughTerminal;
        const turn3Terminal = turn3Events.at(-1);
        assert.deepEqual(
          turn3Terminal?.type === "turn.terminal"
            ? { status: turn3Terminal.status, failure: turn3Terminal.failure?.message }
            : turn3Terminal?.type,
          { status: "completed", failure: undefined },
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #65747 a detached outliving command whose terminal event is lost must not pin
  // follow-up turns past the 30-minute hold bound.
  it.effect(
    "expires a silent detached outliving command after 30 minutes so a follow-up turn does not wedge forever",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-lost-kept-cmd-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply before Turn 1 command disappears." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Still protected at 10s and 15m (below the 30m detached command hold bound).
        yield* TestClock.adjust("10 seconds");
        yield* TestClock.adjust("890 seconds");
        assert.equal(opened.runtimeCount(), 1);
        assert.isTrue(Exit.isFailure(yield* opened.startTurn(3, false).pipe(Effect.exit)));

        // Once 30m of silence pass with no terminal event, the 15m watchdog retires Turn 2 and
        // marks the abandoned kept command failed instead of wedging forever.
        yield* TestClock.adjust("900 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const failedCommand = turn2Events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId &&
            event.turnItem.status === "failed",
        );
        assert.isDefined(failedCommand);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 3 P1-1 repeated identical in_progress heartbeats for a prior turn's detached
  // command must not refresh the current turn's inactivity timer or wedge follow-up turns past 30m.
  it.effect(
    "does not let repeated no-op in_progress heartbeats on a detached command wedge follow-up turns past 30 minutes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-heartbeat-kept-cmd-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply while Turn 1 command sends heartbeats." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Emit identical no-op in_progress heartbeats at 10m and 20m; neither may refresh Turn 2.
        yield* TestClock.adjust("10 seconds");
        yield* TestClock.adjust("590 seconds"); // t = 10m
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "in_progress",
        });
        yield* TestClock.adjust("300 seconds"); // t = 15m (protected below 30m)
        assert.equal(opened.runtimeCount(), 1);
        assert.isTrue(Exit.isFailure(yield* opened.startTurn(3, false).pipe(Effect.exit)));

        yield* TestClock.adjust("300 seconds"); // t = 20m
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "in_progress",
        });

        // At t = 30m, Turn 2 retires cleanly despite the 10m/20m no-op heartbeats.
        yield* TestClock.adjust("600 seconds"); // t = 30m
        const turn2Events = yield* opened.throughTerminal;
        const failedCommand = turn2Events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId &&
            event.turnItem.status === "failed",
        );
        assert.isDefined(failedCommand);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        // Turn 3 can start cleanly on a fresh runtime immediately afterward.
        yield* opened.startTurn(3, false);
        assert.equal(opened.runtimeCount(), 2);
        yield* opened.until(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 3 reply after heartbeat expiry." },
        });
        yield* opened.releaseSteer;
        const turn3Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 3 P1-2 tool_call_content_chunk for a prior turn's detached command must
  // route to the original turn instead of creating a duplicate running tool on the active turn.
  it.effect(
    "routes tool_call_content_chunk and completion for a detached command to its original turn",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-chunk-kept-cmd-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply while Turn 1 command streams chunks." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Stream a content chunk for Turn 1's detached command, then complete it.
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: opened.command.toolCallId,
          content: {
            type: "content",
            content: { type: "text", text: "detached chunk output\n" },
          },
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* TestClock.adjust("10 seconds");

        const turn2Events = yield* opened.throughTerminal;
        const keptCommandEvents = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
        );
        assert.isAbove(keptCommandEvents.length, 0);
        // Every chunk and completion event for Turn 1's command must stay on run 1, never run 2.
        for (const event of keptCommandEvents) {
          if (event.type === "turn_item.updated") {
            assert.equal(event.turnItem.runId, RunId.make("run-antigravity-wake-1"));
          }
        }
        const finalCommandEvent = keptCommandEvents.at(-1);
        assert.isTrue(
          finalCommandEvent?.type === "turn_item.updated" &&
            finalCommandEvent.turnItem.status === "completed",
        );
        assert.include(JSON.stringify(finalCommandEvent), "detached chunk output");
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 4 P1-1 terminal linked via tool_call_content_chunk (type: "terminal")
  // must route subsequent terminal_output_chunk / terminal_update to Turn 1, never Turn 2.
  it.effect(
    "links terminal updates arriving after a tool_call_content_chunk terminal reference to the original turn",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-term-chunk-link-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply while Turn 1 links a terminal." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: opened.command.toolCallId,
          content: { type: "terminal", terminalId: "term-chunk-1" },
        });
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-chunk-1",
          data: Buffer.from("terminal chunk output\n").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* TestClock.adjust("10 seconds");

        const turn2Events = yield* opened.throughTerminal;
        const syntheticTerminalLeak = turn2Events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-chunk-1",
        );
        assert.isUndefined(
          syntheticTerminalLeak,
          "terminal linked by tool_call_content_chunk must not spawn a synthetic Turn 2 tool",
        );
        const keptCommandEvents = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
        );
        assert.isAbove(keptCommandEvents.length, 0);
        for (const event of keptCommandEvents) {
          if (event.type === "turn_item.updated") {
            assert.equal(event.turnItem.runId, RunId.make("run-antigravity-wake-1"));
          }
        }
        assert.include(JSON.stringify(keptCommandEvents), "terminal chunk output");
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 4 P1-2 repeated completed updates or empty chunks after a detached command
  // has already ended must not repeatedly reset Turn 2's 10s verification timer.
  it.effect(
    "does not let repeated completed updates or empty chunks after detached command exit stall Turn 2",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-dup-completed-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // First completion arms Turn 2's 10s verification.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        // Spam duplicate completed + empty chunk updates at 5s and 9s; Turn 2 still finishes at 10s.
        yield* TestClock.adjust("5 seconds");
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: opened.command.toolCallId,
          content: { type: "content", content: { type: "text", text: "" } },
        });
        yield* TestClock.adjust("4 seconds");
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* TestClock.adjust("1 second");

        const turn2Events = yield* opened.throughTerminal;
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 4 P2-3 standalone synthetic agent terminal exiting must re-arm Turn 2's
  // 10s silent verification (or clear idle pendingBackgroundWork) immediately.
  it.effect.each(["active_turn_2", "idle"] as const)(
    "completes cleanup when a detached standalone synthetic terminal exits (%s)",
    (mode) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-synth-term-${mode}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            initialToolCalls: [
              {
                sessionUpdate: "terminal_update",
                terminalId: "term-standalone",
                command: "node worker.mjs",
              },
            ],
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        if (mode === "active_turn_2") {
          yield* opened.startTurn(2, false);
          yield* Deferred.await(opened.steered);
          yield* opened.send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Turn 2 waiting on synthetic terminal." },
          });
          writePlannerStep(databasePath, 2, { status: 3 });
          yield* opened.send(opened.usage);
          yield* TestClock.adjust("10 seconds");
          assert.equal(opened.runtimeCount(), 1);
          assert.isTrue(Exit.isFailure(yield* opened.startTurn(3, false).pipe(Effect.exit)));

          yield* opened.send({
            sessionUpdate: "terminal_update",
            terminalId: "term-standalone",
            exitStatus: { exitCode: 0 },
          });
          yield* TestClock.adjust("10 seconds");
          const turn2Events = yield* opened.throughTerminal;
          const turn2Terminal = turn2Events.at(-1);
          assert.isTrue(
            turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
          );
        } else {
          yield* opened.send({
            sessionUpdate: "terminal_update",
            terminalId: "term-standalone",
            exitStatus: { exitCode: 0 },
          });
          const idleEvents = yield* opened.until(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.pendingBackgroundWork !== true &&
              event.providerThread.status === "idle",
          );
          const completedRow = idleEvents.find(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-standalone" &&
              event.turnItem.status === "completed",
          );
          assert.isDefined(completedRow);
        }
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 4 P2-4 an idle failed turn with a kept command whose terminal event is lost
  // must emit the command failed row and clear pendingBackgroundWork once 30 minutes elapse.
  it.effect(
    "emits failed command cleanup and clears pendingBackgroundWork after 30 minutes while idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-idle-30m-expire-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        // Stay idle for 30 minutes with no follow-up turn.
        yield* TestClock.adjust("30 minutes");
        const cleanupEvents = yield* opened.until(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.pendingBackgroundWork !== true &&
            event.providerThread.status === "idle",
        );
        const failedRow = cleanupEvents.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId &&
            event.turnItem.status === "failed",
        );
        assert.isDefined(failedRow);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 5 P1-1 terminal output arriving BEFORE tool_call_content_chunk links the
  // terminal to Turn 1's detached command must settle the orphaned Turn 2 synthetic terminal tool.
  it.effect(
    "reconciles a pre-existing Turn 2 synthetic terminal when linked later via tool_call_content_chunk",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-late-term-link-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply before reverse-ordered terminal link." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Reverse order: terminal_update + terminal_output_chunk arrive BEFORE the link chunk.
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-late-link",
          command: "node fetch_throughput.mjs",
        });
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-late-link",
          data: Buffer.from("early terminal bytes\n").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: opened.command.toolCallId,
          content: { type: "terminal", terminalId: "term-late-link" },
        });
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-late-link",
          exitStatus: { exitCode: 0 },
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* TestClock.adjust("10 seconds");

        const turn2Events = yield* opened.throughTerminal;
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        // Turn 3 must start cleanly on a fresh runtime (Turn 2 was not blocked by synthetic tool).
        yield* opened.startTurn(3, false);
        assert.equal(opened.runtimeCount(), 2);
        yield* opened.until(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 3 succeeded." },
        });
        yield* opened.releaseSteer;
        const turn3Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 5 P1-2 after a detached command expires at 30 minutes, a late non-empty
  // chunk for that command must still route to Turn 1 (staying failed) and never pollute Turn 2.
  it.effect(
    "retains expired detached command ownership so a late chunk after 30 minutes cannot pollute Turn 2",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-expired-late-chunk-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        // Start Turn 2 at t=25m on the same runtime while Turn 1's command is still kept.
        yield* TestClock.adjust("25 minutes");
        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        assert.equal(opened.runtimeCount(), 1);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // At t=30m, Turn 1's silent command expires (marked failed) and arms Turn 2's 10s check.
        yield* TestClock.adjust("5 minutes");
        yield* TestClock.adjust("2 seconds");
        // A late non-empty chunk arrives after expiry; tombstone keeps it on Turn 1 as failed.
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: opened.command.toolCallId,
          content: {
            type: "content",
            content: { type: "text", text: "late output after 30m expiry\n" },
          },
        });
        yield* TestClock.adjust("8 seconds");

        const turn2Events = yield* opened.throughTerminal;
        const pollutedTurn2Tool = turn2Events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2"),
        );
        assert.isUndefined(
          pollutedTurn2Tool,
          "late chunk for an expired Turn 1 command must never create a Turn 2 tool",
        );
        const turn1LateUpdate = turn2Events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
        );
        assert.isTrue(
          turn1LateUpdate?.type === "turn_item.updated" &&
            turn1LateUpdate.turnItem.runId === RunId.make("run-antigravity-wake-1") &&
            turn1LateUpdate.turnItem.status === "failed",
        );
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        // Turn 3 starts cleanly on a fresh runtime immediately after Turn 2 settles.
        yield* opened.startTurn(3, false);
        assert.equal(opened.runtimeCount(), 2);
        yield* opened.until(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 3 succeeded after late expired chunk." },
        });
        yield* opened.releaseSteer;
        const turn3Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 5 P2-1 a late out-of-order in_progress update after a detached command
  // already completed must not resurrect it back to running or delay Turn 2's 10s verification.
  it.effect("ignores a late in_progress update after a detached command already completed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-agy-late-inprogress-",
      });
      const conversations = path.join(profile, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const databasePath = path.join(conversations, "mock-session-1.db");
      const writeInvalidArgumentError = Effect.sync(() => {
        const payload = Buffer.concat([
          Buffer.from([0x0a, 0x24]),
          Buffer.from(
            "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
          ),
        ]);
        const db = new NodeSqlite.DatabaseSync(databasePath);
        try {
          db.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
            1,
            17,
            3,
            1,
            payload,
          );
        } finally {
          db.close();
        }
      });
      const opened = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 500 },
        undefined,
        undefined,
        {
          profileDirectory: profile,
          beforeFirstPromptEnds: writeInvalidArgumentError,
        },
      );
      yield* opened.startTurn(1, false);
      const turn1Terminal = (yield* opened.throughTerminal).at(-1);
      assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

      yield* opened.startTurn(2, false);
      yield* Deferred.await(opened.steered);
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Turn 2 reply." },
      });
      writePlannerStep(databasePath, 2, { status: 3 });
      yield* opened.send(opened.usage);

      yield* opened.send({
        sessionUpdate: "tool_call_update",
        toolCallId: opened.command.toolCallId,
        status: "completed",
      });
      yield* TestClock.adjust("5 seconds");
      // Late out-of-order in_progress must not resurrect the completed command.
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        toolCallId: opened.command.toolCallId,
        status: "in_progress",
      });
      yield* TestClock.adjust("5 seconds");

      const turn2Events = yield* opened.throughTerminal;
      const keptCommandStatuses = turn2Events
        .filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
        )
        .map((event) => (event.type === "turn_item.updated" ? event.turnItem.status : undefined));
      assert.deepEqual(keptCommandStatuses, ["completed", "completed"]);
      const turn2Terminal = turn2Events.at(-1);
      assert.isTrue(
        turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 6 P1 a late out-of-order pending update on a running detached command must
  // not downgrade it from running to pending and allow 10s or 15m retirement to kill the runtime.
  it.effect.each(["before_usage", "after_usage"] as const)(
    "ignores a late pending update on a running detached command (%s)",
    (timing) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-late-pending-${timing}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });

        if (timing === "before_usage") {
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: opened.command.toolCallId,
            status: "pending",
          });
          yield* opened.send(opened.usage);
        } else {
          yield* opened.send(opened.usage);
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: opened.command.toolCallId,
            status: "pending",
          });
        }

        // Neither 10s silent probe nor 15m watchdog may retire Turn 2 or kill the live command.
        yield* TestClock.adjust("10 seconds");
        yield* TestClock.adjust("890 seconds");
        assert.equal(opened.runtimeCount(), 1);
        assert.isTrue(Exit.isFailure(yield* opened.startTurn(3, false).pipe(Effect.exit)));

        // Completing the real command now finishes Turn 2 cleanly on the same runtime.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const commandItems = turn2Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId
            ? [event.turnItem]
            : [],
        );
        const commandStatuses = commandItems.map((item) => item.status);
        assert.notInclude(commandStatuses, "pending");
        assert.equal(commandStatuses.at(-1), "completed");
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 6 P2-1 when a synthetic Turn 2 terminal exits AFTER command completion
  // and BEFORE linking (via chunk or tool_call_update), Turn 2 must still finish at 10s, not 15m.
  it.effect.each(["chunk_link", "update_link"] as const)(
    "arms 10s silent verification when a synthetic terminal exits after command completion (%s)",
    (linkKind) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-exit-then-link-${linkKind}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Sequence: terminal_update -> output -> command completed -> terminal exit -> link.
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-exit-first",
          command: "node fetch_throughput.mjs",
        });
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-exit-first",
          data: Buffer.from("output before exit\n").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-exit-first",
          exitStatus: { exitCode: 0 },
        });
        if (linkKind === "chunk_link") {
          yield* opened.send({
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: opened.command.toolCallId,
            content: { type: "terminal", terminalId: "term-exit-first" },
          });
        } else {
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: opened.command.toolCallId,
            content: [{ type: "terminal", terminalId: "term-exit-first" }],
          });
        }

        // Must retire in 10 seconds, NOT wait 900 seconds for the 15m watchdog.
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 6 P2-2 once a detached command expires at 30 minutes and is marked failed,
  // a late completed update must preserve its failed status instead of overwriting failed -> completed.
  it.effect(
    "preserves failed status on an expired detached command when a late completed update arrives",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-expired-late-completed-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* TestClock.adjust("25 minutes");
        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Expire Turn 1's command at 30 minutes (marked failed), then send a late completed update.
        yield* TestClock.adjust("5 minutes");
        yield* TestClock.adjust("2 seconds");
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* TestClock.adjust("8 seconds");

        const turn2Events = yield* opened.throughTerminal;
        const turn1CommandStatuses = turn2Events
          .filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
          )
          .map((event) =>
            event.type === "turn_item.updated"
              ? { runId: event.turnItem.runId, status: event.turnItem.status }
              : undefined,
          );
        assert.isAbove(turn1CommandStatuses.length, 0);
        for (const entry of turn1CommandStatuses) {
          assert.deepEqual(entry, {
            runId: RunId.make("run-antigravity-wake-1"),
            status: "failed",
          });
        }
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 7 P1-1 a status: null update on a running detached command must not clear
  // its status or let a subsequent pending update bypass 10s/15m runtime protection.
  it.effect.each(["before_usage", "after_usage"] as const)(
    "preserves running protection across status null then pending on a detached command (%s)",
    (timing) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-null-pending-${timing}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });

        const sendNullThenPending = Effect.gen(function* () {
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: opened.command.toolCallId,
            status: null,
          });
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: opened.command.toolCallId,
            status: "pending",
          });
        });

        if (timing === "before_usage") {
          yield* sendNullThenPending;
          yield* opened.send(opened.usage);
        } else {
          yield* opened.send(opened.usage);
          yield* sendNullThenPending;
        }

        // Neither 10s silent probe nor 15m watchdog may retire Turn 2 or kill the live command.
        yield* TestClock.adjust("10 seconds");
        yield* TestClock.adjust("890 seconds");
        assert.equal(opened.runtimeCount(), 1);
        assert.isTrue(Exit.isFailure(yield* opened.startTurn(3, false).pipe(Effect.exit)));

        // Completing the real command now finishes Turn 2 cleanly; a late status: null also cannot clear completed.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: null,
        });
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const commandItems = turn2Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId
            ? [event.turnItem]
            : [],
        );
        const commandStatuses = commandItems.map((item) => item.status);
        assert.notInclude(commandStatuses, "pending");
        assert.equal(commandStatuses.at(-1), "completed");
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 7 P1-2 a late metadata update changing kind to "other" on an already
  // detached running command must not drop its outliving protection.
  it.effect.each(["before_usage", "after_usage"] as const)(
    "keeps detached command protection when a late update changes kind to other (%s)",
    (timing) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-kind-other-${timing}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });

        const sendKindOther = opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          kind: "other",
        });

        if (timing === "before_usage") {
          yield* sendKindOther;
          yield* opened.send(opened.usage);
        } else {
          yield* opened.send(opened.usage);
          yield* sendKindOther;
        }

        // Neither 10s silent probe nor 15m watchdog may retire Turn 2 or kill the live command.
        yield* TestClock.adjust("10 seconds");
        yield* TestClock.adjust("890 seconds");
        assert.equal(opened.runtimeCount(), 1);
        assert.isTrue(Exit.isFailure(yield* opened.startTurn(3, false).pipe(Effect.exit)));

        // Completing the real command now finishes Turn 2 cleanly on the same runtime.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const commandStatuses = turn2Events
          .filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
          )
          .map((event) => (event.type === "turn_item.updated" ? event.turnItem.status : undefined));
        assert.equal(commandStatuses.at(-1), "completed");
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 7 P2-1 when an extra terminal frame (duplicate exit or trailing output)
  // lands between terminal exit and link, stale verification activitySeq must not stall Turn 2 to 15m.
  it.effect.each([
    { linkKind: "chunk_link", extraFrame: "duplicate_exit" },
    { linkKind: "chunk_link", extraFrame: "trailing_output" },
    { linkKind: "update_link", extraFrame: "duplicate_exit" },
    { linkKind: "update_link", extraFrame: "trailing_output" },
  ] as const)(
    "re-arms 10s verification when extra terminal frames arrive between exit and link ($linkKind, $extraFrame)",
    ({ linkKind, extraFrame }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-extra-frame-${linkKind}-${extraFrame}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Sequence: terminal_update -> command completed -> terminal exit -> extra frame -> link.
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-extra-frame",
          command: "node fetch_throughput.mjs",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-extra-frame",
          exitStatus: { exitCode: 0 },
        });
        yield* TestClock.adjust("1 second");
        if (extraFrame === "duplicate_exit") {
          yield* opened.send({
            sessionUpdate: "terminal_update",
            terminalId: "term-extra-frame",
            exitStatus: { exitCode: 0 },
          });
        } else {
          yield* opened.send({
            sessionUpdate: "terminal_output_chunk",
            terminalId: "term-extra-frame",
            data: Buffer.from("trailing line after exit\n").toString("base64"),
          });
        }
        yield* TestClock.adjust("1 second");
        if (linkKind === "chunk_link") {
          yield* opened.send({
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: opened.command.toolCallId,
            content: { type: "terminal", terminalId: "term-extra-frame" },
          });
        } else {
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: opened.command.toolCallId,
            content: [{ type: "terminal", terminalId: "term-extra-frame" }],
          });
        }

        // Must retire 10 seconds after the extra frame (9s remaining), NOT wait 900 seconds.
        yield* TestClock.adjust("9 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 8 P1-1 when buffered terminal output arrives at minute 29 and is linked to
  // a running detached command afterward, backfilling that output must refresh lastActivityAt
  // without letting duplicate links extend expiry further.
  it.effect.each(["chunk_link", "update_link"] as const)(
    "refreshes detached command activity when a late link backfills buffered terminal output (%s)",
    (linkKind) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-late-link-activity-${linkKind}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Output arrives at minute 29 before the terminal is linked to the detached command.
        yield* TestClock.adjust("29 minutes");
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-late-activity",
          command: "node fetch_throughput.mjs",
        });
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-late-activity",
          data: Buffer.from("minute 29 progress\n").toString("base64"),
        });

        const sendLink =
          linkKind === "chunk_link"
            ? opened.send({
                sessionUpdate: "tool_call_content_chunk",
                toolCallId: opened.command.toolCallId,
                content: { type: "terminal", terminalId: "term-late-activity" },
              })
            : opened.send({
                sessionUpdate: "tool_call_update",
                toolCallId: opened.command.toolCallId,
                content: [{ type: "terminal", terminalId: "term-late-activity" }],
              });
        yield* sendLink;

        // Past original 30m (1800s and 1810s), the command must stay alive because of minute-29 output.
        yield* TestClock.adjust("1 minute");
        yield* TestClock.adjust("10 seconds");
        assert.equal(opened.runtimeCount(), 1);
        assert.isTrue(Exit.isFailure(yield* opened.startTurn(3, false).pipe(Effect.exit)));

        // Re-sending the same link with no new output must NOT push expiry past minute 59.
        yield* TestClock.adjust("15 minutes");
        yield* sendLink;
        yield* TestClock.adjust("830 seconds");
        yield* TestClock.adjust("10 seconds");

        const turn2Events = yield* opened.throughTerminal;
        const turn1CommandStatuses = turn2Events
          .filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === opened.command.toolCallId,
          )
          .map((event) => (event.type === "turn_item.updated" ? event.turnItem.status : undefined));
        assert.equal(turn1CommandStatuses.at(-1), "failed");
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 8 P1-2 a completed Turn 1 tool that shared a terminal with a detached
  // running command must never be resurrected as a running tool on Turn 2.
  it.effect.each(["output_before_exit", "exit_before_output"] as const)(
    "does not resurrect a historical completed Turn 1 tool sharing a terminal into Turn 2 (%s)",
    (order) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-shared-term-history-${order}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        let sendNotification:
          | ((update: EffectAcpSchema.SessionUpdate) => Effect.Effect<void>)
          | undefined;
        let commandToolCallId = "";
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: Effect.gen(function* () {
              yield* writeInvalidArgumentError;
              if (sendNotification !== undefined) {
                // Historical completed tool and live command share the same terminal in Turn 1.
                yield* sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "old_done",
                  title: "Previous check",
                  kind: "execute",
                  status: "completed",
                  content: [{ type: "terminal", terminalId: "term-shared-history" }],
                });
                yield* sendNotification({
                  sessionUpdate: "tool_call_content_chunk",
                  toolCallId: commandToolCallId,
                  content: { type: "terminal", terminalId: "term-shared-history" },
                });
              }
            }),
          },
        );
        sendNotification = (update) => opened.send(update).pipe(Effect.orDie);
        commandToolCallId = opened.command.toolCallId;

        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        const sendOutput = opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-shared-history",
          data: Buffer.from("shared terminal output\n").toString("base64"),
        });
        const sendExit = opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-shared-history",
          exitStatus: { exitCode: 0 },
        });
        if (order === "output_before_exit") {
          yield* sendOutput;
          yield* sendExit;
        } else {
          yield* sendExit;
          yield* sendOutput;
        }
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        // Turn 2 must complete in 10 seconds with no resurrected old_done row on run 2.
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const resurrectedOldDone = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "old_done",
        );
        assert.deepEqual(resurrectedOldDone, []);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        // Turn 3 must now be accepted cleanly.
        assert.isTrue(Exit.isSuccess(yield* opened.startTurn(3, false).pipe(Effect.exit)));
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 8 P1-2 multi-tool shared terminal across turns routes to Turn 1 detached
  // and Turn 2 active tools while skipping a historical completed Turn 1 tool.
  it.effect(
    "keeps Turn 2 tool live on a shared terminal without resurrecting a historical Turn 1 tool",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-shared-term-multi-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        let sendNotification:
          | ((update: EffectAcpSchema.SessionUpdate) => Effect.Effect<void>)
          | undefined;
        let commandToolCallId = "";
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: Effect.gen(function* () {
              yield* writeInvalidArgumentError;
              if (sendNotification !== undefined) {
                yield* sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "old_done_multi",
                  title: "Previous check",
                  kind: "execute",
                  status: "completed",
                  content: [{ type: "terminal", terminalId: "term-shared-multi" }],
                });
                yield* sendNotification({
                  sessionUpdate: "tool_call_content_chunk",
                  toolCallId: commandToolCallId,
                  content: { type: "terminal", terminalId: "term-shared-multi" },
                });
              }
            }),
          },
        );
        sendNotification = (update) => opened.send(update).pipe(Effect.orDie);
        commandToolCallId = opened.command.toolCallId;

        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "turn2_shared_tool",
          title: "Turn 2 tail",
          kind: "execute",
          status: "in_progress",
          content: [{ type: "terminal", terminalId: "term-shared-multi" }],
        });
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-shared-multi",
          data: Buffer.from("multi-tool output\n").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "turn2_shared_tool",
          status: "completed",
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-shared-multi",
          exitStatus: { exitCode: 0 },
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const resurrectedOldDone = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "old_done_multi",
        );
        assert.deepEqual(resurrectedOldDone, []);
        const turn2ToolUpdated = turn2Events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "turn2_shared_tool" &&
            event.turnItem.status === "completed",
        );
        assert.isTrue(turn2ToolUpdated);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 9 P1-1 a late tool_call_content_chunk or tool_call_update re-linking a
  // historical completed Turn 1 tool must be dropped instead of resurrecting it as running on Turn 2.
  it.effect.each(["chunk_link", "update_link"] as const)(
    "drops late terminal link replays for a historical completed Turn 1 tool (%s)",
    (replayKind) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-historical-replay-${replayKind}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        let sendNotification:
          | ((update: EffectAcpSchema.SessionUpdate) => Effect.Effect<void>)
          | undefined;
        let commandToolCallId = "";
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: Effect.gen(function* () {
              yield* writeInvalidArgumentError;
              if (sendNotification !== undefined) {
                yield* sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "old_done_replay",
                  title: "Previous check",
                  kind: "execute",
                  status: "completed",
                  content: [{ type: "terminal", terminalId: "term-historical-replay" }],
                });
                yield* sendNotification({
                  sessionUpdate: "tool_call_content_chunk",
                  toolCallId: commandToolCallId,
                  content: { type: "terminal", terminalId: "term-historical-replay" },
                });
              }
            }),
          },
        );
        sendNotification = (update) => opened.send(update).pipe(Effect.orDie);
        commandToolCallId = opened.command.toolCallId;

        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-historical-replay",
          data: Buffer.from("output from shared terminal\n").toString("base64"),
        });
        if (replayKind === "chunk_link") {
          yield* opened.send({
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: "old_done_replay",
            content: { type: "terminal", terminalId: "term-historical-replay" },
          });
        } else {
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "old_done_replay",
            content: [{ type: "terminal", terminalId: "term-historical-replay" }],
          });
        }
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const resurrected = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "old_done_replay",
        );
        assert.deepEqual(resurrected, []);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
        assert.isTrue(Exit.isSuccess(yield* opened.startTurn(3, false).pipe(Effect.exit)));
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 9 P2-1 metadata-only terminal_update on one terminal of a multi-terminal
  // detached command must not extend its 30m silence expiry when neither terminal emitted output.
  it.effect(
    "does not let metadata-only updates on a multi-terminal detached command extend its expiry",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-multi-term-metadata-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: opened.command.toolCallId,
          content: { type: "terminal", terminalId: "term-multi-a" },
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: opened.command.toolCallId,
          content: { type: "terminal", terminalId: "term-multi-b" },
        });

        // Minute 29: real output arrives on both terminals, setting lastActivityAt = 29m.
        yield* TestClock.adjust("29 minutes");
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-multi-a",
          data: Buffer.from("output from A\n").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-multi-b",
          data: Buffer.from("output from B\n").toString("base64"),
        });

        // Minute 45:10: metadata-only terminal_update, duplicate link chunk on A, and full
        // multi-terminal list re-report on tool_call_update (no new output).
        yield* TestClock.adjust("970 seconds");
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-multi-a",
          command: "node fetch_throughput.mjs",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: opened.command.toolCallId,
          content: { type: "terminal", terminalId: "term-multi-a" },
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          content: [
            { type: "terminal", terminalId: "term-multi-a" },
            { type: "terminal", terminalId: "term-multi-b" },
          ],
        });

        // Minute 59:00 (30m after minute-29 output): detached command expires, Turn 2 finishes at 59:10.
        yield* TestClock.adjust("830 seconds");
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
        assert.isTrue(Exit.isSuccess(yield* opened.startTurn(3, false).pipe(Effect.exit)));
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 9 P2-2 embedded terminal cache eviction (>256 completed tools) must never
  // evict an active detached outliving command's terminal mapping.
  it.effect(
    "protects an active detached command's terminal link from 256-entry cache eviction",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-cache-eviction-detached-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        let sendNotification:
          | ((update: EffectAcpSchema.SessionUpdate) => Effect.Effect<void>)
          | undefined;
        let commandToolCallId = "";
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: Effect.gen(function* () {
              yield* writeInvalidArgumentError;
              if (sendNotification !== undefined) {
                yield* sendNotification({
                  sessionUpdate: "tool_call_content_chunk",
                  toolCallId: commandToolCallId,
                  content: { type: "terminal", terminalId: "term-eviction-protected" },
                });
              }
            }),
          },
        );
        sendNotification = (update) => opened.send(update).pipe(Effect.orDie);
        commandToolCallId = opened.command.toolCallId;

        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);

        // Emit 260 completed terminal-linked tools in Turn 2 to exceed the 256-entry cache cap.
        for (let index = 0; index < 260; index += 1) {
          yield* opened.send({
            sessionUpdate: "tool_call",
            toolCallId: `turn2-completed-${index}`,
            title: `Check ${index}`,
            kind: "execute",
            status: "completed",
            content: [{ type: "terminal", terminalId: `term-turn2-${index}` }],
          });
        }

        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Detached command's terminal mapping must survive eviction and NOT create a Turn 2 orphan.
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-eviction-protected",
          data: Buffer.from("still owned by turn 1\n").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const syntheticOrphan = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-eviction-protected",
        );
        assert.deepEqual(syntheticOrphan, []);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
        assert.isTrue(Exit.isSuccess(yield* opened.startTurn(3, false).pipe(Effect.exit)));
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 10 P1-1 when Turn 2 completes >256 terminal tools, a historical Turn 1 tool
  // sharing a terminal with a live detached command must keep its ownership so late replays drop.
  it.effect(
    "preserves historical shared-terminal ownership across 256-entry eviction so replays drop",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-eviction-historical-replay-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        let sendNotification:
          | ((update: EffectAcpSchema.SessionUpdate) => Effect.Effect<void>)
          | undefined;
        let commandToolCallId = "";
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: Effect.gen(function* () {
              yield* writeInvalidArgumentError;
              if (sendNotification !== undefined) {
                yield* sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "old_eviction_shared",
                  title: "Previous check",
                  kind: "execute",
                  status: "completed",
                  content: [{ type: "terminal", terminalId: "term-eviction-shared" }],
                });
                yield* sendNotification({
                  sessionUpdate: "tool_call_content_chunk",
                  toolCallId: commandToolCallId,
                  content: { type: "terminal", terminalId: "term-eviction-shared" },
                });
              }
            }),
          },
        );
        sendNotification = (update) => opened.send(update).pipe(Effect.orDie);
        commandToolCallId = opened.command.toolCallId;

        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);

        for (let index = 0; index < 260; index += 1) {
          yield* opened.send({
            sessionUpdate: "tool_call",
            toolCallId: `turn2-evict-${index}`,
            title: `Check ${index}`,
            kind: "execute",
            status: "completed",
            content: [{ type: "terminal", terminalId: `term-turn2-evict-${index}` }],
          });
        }

        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-eviction-shared",
          data: Buffer.from("shared output after eviction\n").toString("base64"),
        });
        // Replaying old_eviction_shared via chunk, update, or exact tool_call must all drop cleanly.
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "old_eviction_shared",
          content: { type: "terminal", terminalId: "term-eviction-shared" },
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "old_eviction_shared",
          kind: "execute",
          status: "in_progress",
          content: [{ type: "terminal", terminalId: "term-eviction-shared" }],
        });
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "old_eviction_shared",
          title: "Previous check",
          kind: "execute",
          status: "in_progress",
          content: [{ type: "terminal", terminalId: "term-eviction-shared" }],
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const resurrected = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "old_eviction_shared",
        );
        assert.deepEqual(resurrected, []);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
        assert.isTrue(Exit.isSuccess(yield* opened.startTurn(3, false).pipe(Effect.exit)));
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 10 P1-2 dropped historical updates must never mutate terminal reverse
  // mappings or prematurely settle an unrelated live Turn 2 synthetic terminal.
  it.effect(
    "drops historical terminal updates before mutating mappings or settling live Turn 2 terminals",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-historical-no-side-effects-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        let sendNotification:
          | ((update: EffectAcpSchema.SessionUpdate) => Effect.Effect<void>)
          | undefined;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: Effect.gen(function* () {
              yield* writeInvalidArgumentError;
              if (sendNotification !== undefined) {
                yield* sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "old_two_terms",
                  title: "Historical dual terminal",
                  kind: "execute",
                  status: "completed",
                  content: [
                    { type: "terminal", terminalId: "term-hist-a" },
                    { type: "terminal", terminalId: "term-hist-b" },
                  ],
                });
              }
            }),
          },
        );
        sendNotification = (update) => opened.send(update).pipe(Effect.orDie);

        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Case A: late update for old_two_terms listing only term-hist-a must NOT drop term-hist-b's
        // reverse mapping and cause subsequent term-hist-b output to spawn a Turn 2 orphan.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "old_two_terms",
          content: [{ type: "terminal", terminalId: "term-hist-a" }],
        });
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-hist-b",
          data: Buffer.from("late historical b output\n").toString("base64"),
        });

        // Case B: live Turn 2 synthetic terminal term-live-t2 must NOT be prematurely completed when
        // a dropped historical update tries to link term-live-t2 to old_two_terms.
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-live-t2",
          command: "node live_turn2.mjs",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "old_two_terms",
          content: [{ type: "terminal", terminalId: "term-live-t2" }],
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        // term-live-t2 is still running, so Turn 2 must NOT finish at 10s yet!
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* opened.startTurn(3, false).pipe(Effect.exit)));

        // Subsequent output and real exit on term-live-t2 must still land on Turn 2 and finish in 10s.
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-live-t2",
          data: Buffer.from("still receiving live output\n").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-live-t2",
          exitStatus: { exitCode: 0 },
        });
        yield* TestClock.adjust("10 seconds");

        const turn2Events = yield* opened.throughTerminal;
        const orphanHistB = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-hist-b",
        );
        assert.deepEqual(orphanHistB, []);
        const liveT2Statuses = turn2Events
          .filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
              event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-live-t2",
          )
          .map((event) => (event.type === "turn_item.updated" ? event.turnItem.status : undefined));
        // Must stay running across the dropped historical link and only become completed at real exit.
        assert.deepEqual(liveT2Statuses, ["running", "running", "completed"]);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 11 P1-1 when 260 completed terminal tools arrive in Turn 1 BEFORE Turn 1
  // fails, a completed Turn 1 tool sharing a terminal with Turn 1's still-running command must
  // keep its ownership so Turn 2 replays drop cleanly.
  it.effect(
    "preserves historical shared-terminal ownership when 256-entry eviction occurs before Turn 1 fails",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-eviction-before-fail-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        let sendNotification:
          | ((update: EffectAcpSchema.SessionUpdate) => Effect.Effect<void>)
          | undefined;
        let commandToolCallId = "";
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: Effect.gen(function* () {
              yield* writeInvalidArgumentError;
              if (sendNotification !== undefined) {
                yield* sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "old_evict_pre_fail",
                  title: "Previous check",
                  kind: "execute",
                  status: "completed",
                  content: [{ type: "terminal", terminalId: "term-pre-fail-shared" }],
                });
                yield* sendNotification({
                  sessionUpdate: "tool_call_content_chunk",
                  toolCallId: commandToolCallId,
                  content: { type: "terminal", terminalId: "term-pre-fail-shared" },
                });
                // Exceed the 256-entry cache cap BEFORE Turn 1 fails and detaches the command.
                for (let index = 0; index < 260; index += 1) {
                  yield* sendNotification({
                    sessionUpdate: "tool_call",
                    toolCallId: `turn1-evict-${index}`,
                    title: `Check ${index}`,
                    kind: "execute",
                    status: "completed",
                    content: [{ type: "terminal", terminalId: `term-turn1-evict-${index}` }],
                  });
                }
              }
            }),
          },
        );
        sendNotification = (update) => opened.send(update).pipe(Effect.orDie);
        commandToolCallId = opened.command.toolCallId;

        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-pre-fail-shared",
          data: Buffer.from("shared output\n").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "old_evict_pre_fail",
          content: { type: "terminal", terminalId: "term-pre-fail-shared" },
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "old_evict_pre_fail",
          kind: "execute",
          status: "in_progress",
          content: [{ type: "terminal", terminalId: "term-pre-fail-shared" }],
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const resurrected = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "old_evict_pre_fail",
        );
        assert.deepEqual(resurrected, []);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
        assert.isTrue(Exit.isSuccess(yield* opened.startTurn(3, false).pipe(Effect.exit)));
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 11 P1-2 a late update on an ALREADY-ENDED detached command referencing a
  // live Turn 2 synthetic terminal must never steal or prematurely complete that Turn 2 terminal.
  it.effect(
    "does not let a late update on an ended detached command steal a live Turn 2 terminal",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-ended-detached-no-steal-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: writeInvalidArgumentError,
          },
        );
        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Turn 1's detached command completes first, then Turn 2 spawns a fresh standalone terminal.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-fresh-t2",
          command: "node live_turn2_work.mjs",
        });

        // Late in_progress update on the already-ended detached command tries to link term-fresh-t2.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "in_progress",
          content: [{ type: "terminal", terminalId: "term-fresh-t2" }],
        });

        // term-fresh-t2 must remain running on Turn 2 (NOT prematurely completed or stolen).
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* opened.startTurn(3, false).pipe(Effect.exit)));

        // Output and exit on term-fresh-t2 must land on Turn 2 and finish Turn 2 after 10s.
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-fresh-t2",
          data: Buffer.from("live turn 2 output\n").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "terminal_update",
          terminalId: "term-fresh-t2",
          exitStatus: { exitCode: 0 },
        });
        yield* TestClock.adjust("10 seconds");

        const turn2Events = yield* opened.throughTerminal;
        const freshTerminalItems = turn2Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
          event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-fresh-t2"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          freshTerminalItems.map((item) => item.status),
          ["running", "running", "completed"],
        );
        const lastFresh = freshTerminalItems.at(-1);
        assert.include(
          lastFresh?.type === "command_execution" ? (lastFresh.output ?? "") : "",
          "live turn 2 output",
        );
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 12 P1 triggering the 257th cache entry right when the running command links
  // terminal A (or evicting a completed historical tool on terminal C) must never let late output
  // on historical terminals B or C spawn running synthetic orphans on Turn 2.
  it.effect("does not let evicted historical terminal output spawn a Turn 2 orphan", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-agy-evicted-hist-terminal-",
      });
      const conversations = path.join(profile, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const databasePath = path.join(conversations, "mock-session-1.db");
      const writeInvalidArgumentError = Effect.sync(() => {
        const payload = Buffer.concat([
          Buffer.from([0x0a, 0x24]),
          Buffer.from(
            "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
          ),
        ]);
        const db = new NodeSqlite.DatabaseSync(databasePath);
        try {
          db.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
            1,
            17,
            3,
            1,
            payload,
          );
        } finally {
          db.close();
        }
      });
      let sendNotification:
        | ((update: EffectAcpSchema.SessionUpdate) => Effect.Effect<void>)
        | undefined;
      let commandToolCallId = "";
      const opened = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 500 },
        undefined,
        undefined,
        {
          profileDirectory: profile,
          beforeFirstPromptEnds: Effect.gen(function* () {
            yield* writeInvalidArgumentError;
            if (sendNotification !== undefined) {
              // Historical completed tool `old_ab` links [A, B]; `old_c` links unrelated [C].
              yield* sendNotification({
                sessionUpdate: "tool_call",
                toolCallId: "old_c",
                title: "Historical C",
                kind: "execute",
                status: "completed",
                content: [{ type: "terminal", terminalId: "term-hist-c" }],
              });
              yield* sendNotification({
                sessionUpdate: "tool_call",
                toolCallId: "old_ab",
                title: "Historical AB",
                kind: "execute",
                status: "completed",
                content: [
                  { type: "terminal", terminalId: "term-hist-a" },
                  { type: "terminal", terminalId: "term-hist-b" },
                ],
              });
              // Push cache to 257 entries right when running command links term-hist-a.
              for (let index = 0; index < 255; index += 1) {
                yield* sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: `turn1-pad-${index}`,
                  title: `Pad ${index}`,
                  kind: "execute",
                  status: "completed",
                  content: [{ type: "terminal", terminalId: `term-pad-${index}` }],
                });
              }
              yield* sendNotification({
                sessionUpdate: "tool_call_content_chunk",
                toolCallId: commandToolCallId,
                content: { type: "terminal", terminalId: "term-hist-a" },
              });
            }
          }),
        },
      );
      sendNotification = (update) => opened.send(update).pipe(Effect.orDie);
      commandToolCallId = opened.command.toolCallId;

      yield* opened.startTurn(1, false);
      const turn1Terminal = (yield* opened.throughTerminal).at(-1);
      assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

      yield* opened.startTurn(2, false);
      yield* Deferred.await(opened.steered);
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Turn 2 reply." },
      });
      writePlannerStep(databasePath, 2, { status: 3 });
      yield* opened.send(opened.usage);

      // Late outputs arrive on historical term-hist-b AND evicted term-hist-c without exitStatus.
      yield* opened.send({
        sessionUpdate: "terminal_output_chunk",
        terminalId: "term-hist-b",
        data: Buffer.from("late output b\n").toString("base64"),
      });
      yield* opened.send({
        sessionUpdate: "terminal_output_chunk",
        terminalId: "term-hist-c",
        data: Buffer.from("late output c\n").toString("base64"),
      });
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        toolCallId: opened.command.toolCallId,
        status: "completed",
      });

      yield* TestClock.adjust("10 seconds");
      const turn2Events = yield* opened.throughTerminal;
      const orphans = turn2Events.filter(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
          (event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-hist-b" ||
            event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-hist-c"),
      );
      assert.deepEqual(orphans, []);
      const turn2Terminal = turn2Events.at(-1);
      assert.isTrue(
        turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
      );
      assert.isTrue(Exit.isSuccess(yield* opened.startTurn(3, false).pipe(Effect.exit)));
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 13 P1-1 & P1-2 replacing a Turn 1 tool's terminal list [A, B] -> [A] must
  // retire B cleanly, and evicting a completed Turn 1 tool after 256 tools must still drop late
  // unflagged terminal-link chunks/updates for that evicted tool without blocking new tools.
  it.effect(
    "retires unlinked terminals on list replacement and drops late links for evicted Turn 1 tools",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-replace-and-evict-history-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const writeInvalidArgumentError = Effect.sync(() => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              1,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        });
        let sendNotification:
          | ((update: EffectAcpSchema.SessionUpdate) => Effect.Effect<void>)
          | undefined;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory: profile,
            beforeFirstPromptEnds: Effect.gen(function* () {
              yield* writeInvalidArgumentError;
              if (sendNotification !== undefined) {
                // P1-1: running tool links [A, B], then completes with replaced list [A].
                yield* sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "shrink_tool",
                  title: "Shrink terminals",
                  kind: "execute",
                  status: "in_progress",
                  content: [
                    { type: "terminal", terminalId: "term-shrink-a" },
                    { type: "terminal", terminalId: "term-shrink-b" },
                  ],
                });
                yield* sendNotification({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "shrink_tool",
                  status: "completed",
                  content: [{ type: "terminal", terminalId: "term-shrink-a" }],
                });
                // P1-2: completed tool `old_evicted` links [E1, E2], then 256 tools evict it.
                yield* sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "old_evicted_tool",
                  title: "Old evicted tool",
                  kind: "execute",
                  status: "completed",
                  content: [
                    { type: "terminal", terminalId: "term-evict-e1" },
                    { type: "terminal", terminalId: "term-evict-e2" },
                  ],
                });
                for (let index = 0; index < 256; index += 1) {
                  yield* sendNotification({
                    sessionUpdate: "tool_call",
                    toolCallId: `turn1-evict-fill-${index}`,
                    title: `Fill ${index}`,
                    kind: "execute",
                    status: "completed",
                    content: [{ type: "terminal", terminalId: `term-fill-${index}` }],
                  });
                }
              }
            }),
          },
        );
        sendNotification = (update) => opened.send(update).pipe(Effect.orDie);

        yield* opened.startTurn(1, false);
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "failed");

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* opened.send(opened.usage);

        // Complete the detached command, then send late unflagged replays for BOTH P1-1 & P1-2.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-shrink-b",
          data: Buffer.from("late shrink B output\n").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "old_evicted_tool",
          content: { type: "terminal", terminalId: "term-evict-e2" },
        });
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-evict-e2",
          data: Buffer.from("late evicted E2 output\n").toString("base64"),
        });

        // Turn 2 must still finish in 10 seconds with zero orphans or resurrected tools.
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const badItems = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            (event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-shrink-b" ||
              event.turnItem.nativeItemRef?.nativeId === "old_evicted_tool" ||
              event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-evict-e2"),
        );
        assert.deepEqual(badItems, []);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
        assert.isTrue(Exit.isSuccess(yield* opened.startTurn(3, false).pipe(Effect.exit)));
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 14 P1 & P2 on a normal postSettleCommandHold timeout (no Turn 1 failure /
  // no detached outliving command), late real completion of a terminal-linked command must clear
  // runningWireCommands so future turns recycle, and replayed original [A, B] tool_calls after
  // list shrink must drop cleanly.
  it.effect(
    "clears runningWireCommands after command hold timeout and drops replayed shrunk [A, B] tool_calls",
    () =>
      Effect.gen(function* () {
        let sendNotification:
          | ((update: EffectAcpSchema.SessionUpdate) => Effect.Effect<void>)
          | undefined;
        let commandToolCallId = "";
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            beforeFirstPromptEnds: Effect.gen(function* () {
              if (sendNotification !== undefined) {
                yield* sendNotification({
                  sessionUpdate: "tool_call_content_chunk",
                  toolCallId: commandToolCallId,
                  content: { type: "terminal", terminalId: "term-hold-cmd" },
                });
                yield* sendNotification({
                  sessionUpdate: "tool_call",
                  toolCallId: "old_hold_shrink",
                  title: "Shrink in hold turn",
                  kind: "execute",
                  status: "in_progress",
                  content: [
                    { type: "terminal", terminalId: "term-hold-a" },
                    { type: "terminal", terminalId: "term-hold-b" },
                  ],
                });
                yield* sendNotification({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "old_hold_shrink",
                  status: "completed",
                  content: [{ type: "terminal", terminalId: "term-hold-a" }],
                });
              }
            }),
          },
        );
        sendNotification = (update) => opened.send(update).pipe(Effect.orDie);
        commandToolCallId = opened.command.toolCallId;

        // Turn 1 ends normally via prompt end_turn, then settles after the 30m postSettleCommandHold.
        yield* opened.startTurn(1, false);
        yield* TestClock.adjust("30 minutes");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "completed",
        );
        assert.equal(opened.runtimeCount(), 1);

        // Late real completion of Turn 1's timed-out command arrives after command hold timeout.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        // Advance past 50m runtime age threshold: Turn 2 must recycle cleanly (runtimeCount === 2),
        // AND an unflagged Turn 2 replay of original [A, B] tool_call for old_hold_shrink must drop
        // cleanly without holding Turn 2 open for 30 minutes.
        yield* TestClock.adjust("21 minutes");
        yield* opened.startTurn(2, false);
        assert.equal(opened.runtimeCount(), 2);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "old_hold_shrink",
          title: "Shrink in hold turn",
          kind: "execute",
          status: "in_progress",
          content: [
            { type: "terminal", terminalId: "term-hold-a" },
            { type: "terminal", terminalId: "term-hold-b" },
          ],
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseSteer;
        yield* TestClock.adjust("5 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const resurrected = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "old_hold_shrink",
        );
        assert.deepEqual(resurrected, []);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 16 P1 terminal-linked tools that arrive while idle and are drained by a
  // continuation turn must adopt that continuation turn's ownership (including across 256-entry
  // eviction) so a later turn's unflagged direct or contentless replay drops without a 30m hold
  // or blocking runtime recycling.
  it.effect.each(["direct_replay", "contentless_chunk_replay", "evicted_replay"] as const)(
    "adopts embedded terminal ownership during continuation drain so later replays drop (%s)",
    (mode) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: true });
        // Turn 1 completes cleanly (daemon does not hold Turn 1 open).
        yield* opened.startTurn(1, false);
        yield* TestClock.adjust("5 seconds");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "completed",
        );

        // Daemon completes, then idle wake traffic arrives BEFORE continuation Turn 2 starts.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_exec_1",
          title: "Continuation tool",
          kind: "execute",
          status: "in_progress",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "cont_exec_1",
          content: { type: "terminal", terminalId: "term-cont-a" },
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "cont_exec_1",
          status: "completed",
        });
        if (mode === "evicted_replay") {
          for (let index = 0; index < 256; index += 1) {
            yield* opened.send({
              sessionUpdate: "tool_call",
              toolCallId: `cont-pad-${index}`,
              title: `Pad ${index}`,
              kind: "execute",
              status: "completed",
              content: [{ type: "terminal", terminalId: `term-cont-pad-${index}` }],
            });
          }
        }
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Continuation reply." },
        });
        yield* opened.send(opened.usage);

        // Turn 2 (continuation turn) drains the buffered idle notifications and completes.
        yield* opened.startTurn(2, true);
        yield* TestClock.adjust("5 seconds");
        const turn2Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        // Turn 3 replays the continuation tool unflagged; must drop cleanly in 5s (not 30m!).
        yield* opened.startTurn(3, false);
        yield* Deferred.await(opened.steered);
        if (mode === "contentless_chunk_replay") {
          yield* opened.send({
            sessionUpdate: "tool_call",
            toolCallId: "cont_exec_1",
            title: "Continuation tool",
            kind: "execute",
            status: "in_progress",
          });
          yield* opened.send({
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: "cont_exec_1",
            content: { type: "terminal", terminalId: "term-cont-a" },
          });
        } else {
          yield* opened.send({
            sessionUpdate: "tool_call",
            toolCallId: "cont_exec_1",
            title: "Continuation tool",
            kind: "execute",
            status: "in_progress",
            content: [{ type: "terminal", terminalId: "term-cont-a" }],
          });
        }
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 3 reply." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseSteer;
        yield* TestClock.adjust("5 seconds");

        const turn3Events = yield* opened.throughTerminal;
        const resurrected = turn3Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-3") &&
            event.turnItem.nativeItemRef?.nativeId === "cont_exec_1",
        );
        assert.deepEqual(resurrected, []);
        const turn3Terminal = turn3Events.at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );

        // Advance past 50m age threshold: Turn 4 must recycle cleanly (runtimeCount === 2).
        yield* TestClock.adjust("51 minutes");
        yield* opened.startTurn(4, false);
        assert.equal(opened.runtimeCount(), 2);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 17 P1-1 when an idle tool is evicted by 256 idle padding tools BEFORE its
  // real completed/failed status arrives while still idle, that real terminal update must NOT be
  // dropped as historical and must finish the continuation turn in 5s with the exact real status.
  it.effect.each(["completed", "failed"] as const)(
    "preserves real idle %s status after 256-entry idle eviction before continuation starts",
    (terminalStatus) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: true });
        yield* opened.startTurn(1, false);
        yield* TestClock.adjust("5 seconds");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "completed",
        );

        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        // Idle tool starts and links terminal, then 256 padding tools evict it BEFORE completion.
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_evicted_before_done",
          title: "Evicted before done",
          kind: "execute",
          status: "in_progress",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "cont_evicted_before_done",
          content: { type: "terminal", terminalId: "term-idle-evict" },
        });
        for (let index = 0; index < 256; index += 1) {
          yield* opened.send({
            sessionUpdate: "tool_call",
            toolCallId: `idle-evict-pad-${index}`,
            title: `Pad ${index}`,
            kind: "execute",
            status: "completed",
            content: [{ type: "terminal", terminalId: `term-idle-pad-${index}` }],
          });
        }
        // Real terminal update arrives AFTER 256-entry idle eviction, while still idle.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "cont_evicted_before_done",
          status: terminalStatus,
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Continuation reply after eviction." },
        });
        yield* opened.send(opened.usage);

        // Continuation Turn 2 must finish in 5s (not 30m) with the exact real status.
        yield* opened.startTurn(2, true);
        yield* TestClock.adjust("5 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const toolStatuses = turn2Events
          .filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "cont_evicted_before_done",
          )
          .map((event) => (event.type === "turn_item.updated" ? event.turnItem.status : undefined));
        assert.equal(toolStatuses.at(-1), terminalStatus);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 17 P1-2 when a user turn preempts a preserved continuation wakeBuffer and
  // the buffered tool's real completed/failed status arrives during the preempting user turn,
  // that status must route to the preserved wakeBuffer (never leak onto the user turn) so the
  // subsequent continuation turn finishes in 5s with the real status.
  it.effect.each(["completed", "failed"] as const)(
    "routes pending wakeBuffer tool %s status past a preempting user turn into continuation",
    (terminalStatus) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: true });
        yield* opened.startTurn(1, false);
        yield* TestClock.adjust("5 seconds");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "completed",
        );

        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        // Idle period: tool starts and links terminal + reply triggers continuation request.
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_preempted_tool",
          title: "Pending continuation tool",
          kind: "execute",
          status: "in_progress",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "cont_preempted_tool",
          content: { type: "terminal", terminalId: "term-preempted-a" },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply awaiting continuation." },
        });
        yield* opened.send(opened.usage);

        // User Turn 2 preempts continuation Turn 3, preserving wakeBuffer.
        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);

        // Real terminal output + completion/failure + post-terminal rawOutput patch arrive DURING
        // User Turn 2, followed by 256 padding tools and a late unflagged in_progress replay.
        yield* opened.send({
          sessionUpdate: "terminal_output_chunk",
          terminalId: "term-preempted-a",
          data: Buffer.from("hello from preempted terminal", "utf8").toString("base64"),
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "cont_preempted_tool",
          status: terminalStatus,
        });
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "cont_preempted_tool",
          kind: "execute",
          rawOutput: { output: "post-terminal patch output" },
        });
        for (let index = 0; index < 256; index += 1) {
          yield* opened.send({
            sessionUpdate: "tool_call",
            toolCallId: `preempt-pad-${index}`,
            title: `Preempt pad ${index}`,
            kind: "execute",
            status: "completed",
            content: [{ type: "terminal", terminalId: `term-preempt-pad-${index}` }],
          });
        }
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_preempted_tool",
          title: "Pending continuation tool",
          kind: "execute",
          status: "in_progress",
          content: [{ type: "terminal", terminalId: "term-preempted-a" }],
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "User turn 2 reply." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseSteer;
        yield* TestClock.adjust("5 seconds");

        const turn2Events = yield* opened.throughTerminal;
        const leakedIntoUserTurn = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "cont_preempted_tool",
        );
        assert.deepEqual(leakedIntoUserTurn, []);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        // Continuation Turn 3 drains the preserved wakeBuffer (including the idle terminal link,
        // buffered terminal output surviving 256 padding tools, and post-terminal patch) in 5s.
        yield* opened.startTurn(3, true);
        yield* TestClock.adjust("5 seconds");
        const turn3Events = yield* opened.throughTerminal;
        const turn3ToolItems = turn3Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.runId === RunId.make("run-antigravity-wake-3") &&
          event.turnItem.nativeItemRef?.nativeId === "cont_preempted_tool"
            ? [event.turnItem]
            : [],
        );
        const finalTurn3Tool = turn3ToolItems.at(-1);
        assert.equal(finalTurn3Tool?.status, terminalStatus);
        assert.isTrue(
          turn3ToolItems.some((item) =>
            JSON.stringify(item).includes("hello from preempted terminal"),
          ),
          "buffered terminal output received during preemption must survive 256 tools into Turn 3",
        );
        assert.isTrue(
          JSON.stringify(finalTurn3Tool).includes("post-terminal patch output"),
          "post-terminal rawOutput patch received during preemption must survive into Turn 3",
        );
        const turn3Terminal = turn3Events.at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 18 & 19 P1-1/P1-2 late unflagged in_progress/inProgress replays, status-less
  // execute patches, or duplicate terminal updates arriving in either the post-preempt idle gap or
  // inside Turn 3 after wakeBuffer drain must not regress failed status, stall 120s, or block recycle.
  it.effect.each(["post_preempt_idle", "after_continuation_drain"] as const)(
    "drops late in_progress replays for terminal wake tools without regressing failed status (%s)",
    (window) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: true });
        yield* opened.startTurn(1, false);
        yield* TestClock.adjust("5 seconds");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "completed",
        );

        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_r18_failed",
          title: "Wake failed tool",
          kind: "execute",
          status: "in_progress",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "cont_r18_failed",
          content: { type: "terminal", terminalId: "term-r18-a" },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);

        // Preempting User Turn 2 receives the real failed status with original stderr output.
        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "cont_r18_failed",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "stderr-original" } }],
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "User turn 2 reply." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseSteer;
        yield* TestClock.adjust("5 seconds");
        const turn2Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        const sendLateReplay = Effect.gen(function* () {
          yield* opened.send({
            sessionUpdate: "tool_call",
            toolCallId: "cont_r18_failed",
            title: "Wake failed tool",
            kind: "execute",
            status: "in_progress",
            content: [{ type: "terminal", terminalId: "term-r18-a" }],
          });
          yield* opened.send({
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: "cont_r18_failed",
            content: { type: "terminal", terminalId: "term-r18-a" },
          });
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r18_failed",
            status: "in_progress",
          });
          // CamelCase inProgress replay (supported by normalizeToolCallStatus).
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r18_failed",
            status: "inProgress" as unknown as "in_progress",
          });
          // Pure omitted-status terminal-link update replay must drop without wiping stderr-original.
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r18_failed",
            content: [{ type: "terminal", terminalId: "term-r18-a" }],
          });
          // Status-less execute patch carrying BOTH locations AND known terminal link (Round 23
          // P1: must preserve stderr-original, keep locations, and not re-register
          // runningWireCommands), plus contradictory completed and duplicate failed updates.
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r18_failed",
            kind: "execute",
            locations: [{ path: "src/r18-check.ts" }],
            content: [{ type: "terminal", terminalId: "term-r18-a" }],
          });
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r18_failed",
            status: "completed",
          });
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r18_failed",
            status: "completed",
            rawOutput: { output: "stale completed output" },
          });
          yield* opened.send({
            sessionUpdate: "tool_call",
            toolCallId: "cont_r18_failed",
            title: "Wake failed tool",
            kind: "execute",
            status: "completed",
            content: [
              { type: "terminal", terminalId: "term-r18-a" },
              { type: "terminal", terminalId: "term-r22-new" },
            ],
            rawOutput: { output: "conflicting mixed-terminal output" },
          });
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r18_failed",
            status: "failed",
          });
        });

        if (window === "post_preempt_idle") {
          yield* sendLateReplay;
        }

        yield* opened.startTurn(3, true);
        if (window === "after_continuation_drain") {
          yield* sendLateReplay;
        }
        yield* TestClock.adjust("5 seconds");
        const turn3Events = yield* opened.throughTerminal;
        const turn3ToolItems = turn3Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.runId === RunId.make("run-antigravity-wake-3") &&
          event.turnItem.nativeItemRef?.nativeId === "cont_r18_failed"
            ? [event.turnItem]
            : [],
        );
        const finalTurn3Tool = turn3ToolItems.at(-1);
        assert.equal(finalTurn3Tool?.status, "failed");
        assert.isTrue(
          JSON.stringify(finalTurn3Tool).includes("stderr-original"),
          "terminal-link-only content alongside locations must not wipe original stderr content",
        );
        assert.isFalse(
          JSON.stringify(finalTurn3Tool).includes("conflicting mixed-terminal output"),
          "conflicting completed tool_call carrying a new terminal ID must be dropped",
        );
        const turn3Terminal = turn3Events.at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );

        // Runtime must recycle cleanly after 51m (runningWireCommands not poisoned by replay/patch).
        yield* TestClock.adjust("51 minutes");
        yield* opened.startTurn(4, false);
        assert.equal(opened.runtimeCount(), 2);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 18 P1-2, Round 19 P1-3 & Round 20 P1-1 when a pending wakeBuffer tool
  // finishes either in the idle gap before Turn 3 OR inside Turn 3 after wakeBuffer drain (via
  // tool_call_update or full tool_call with/without content), Turn 3 must settle in 5s (not 120s).
  it.effect.each([
    { window: "post_preempt_idle", status: "completed", shape: "update" },
    { window: "post_preempt_idle", status: "failed", shape: "update" },
    { window: "after_continuation_drain", status: "completed", shape: "update" },
    { window: "after_continuation_drain", status: "failed", shape: "update" },
    { window: "after_continuation_drain", status: "completed", shape: "full_tool_call_linked" },
    { window: "after_continuation_drain", status: "failed", shape: "full_tool_call_contentless" },
  ] as const)(
    "settles continuation in 5s when pending wakeBuffer tool finishes $status ($window, $shape)",
    ({ window, status: terminalStatus, shape }) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: true });
        yield* opened.startTurn(1, false);
        yield* TestClock.adjust("5 seconds");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "completed",
        );

        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_post_preempt_idle",
          title: "Post preempt idle tool",
          kind: "execute",
          status: "in_progress",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "cont_post_preempt_idle",
          content: { type: "terminal", terminalId: "term-ppi-a" },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "User turn 2 reply." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseSteer;
        yield* TestClock.adjust("5 seconds");
        const turn2Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        const sendTerminal =
          shape === "update"
            ? opened.send({
                sessionUpdate: "tool_call_update",
                toolCallId: "cont_post_preempt_idle",
                status: terminalStatus,
              })
            : shape === "full_tool_call_linked"
              ? opened.send({
                  sessionUpdate: "tool_call",
                  toolCallId: "cont_post_preempt_idle",
                  title: "Post preempt idle tool",
                  kind: "execute",
                  status: terminalStatus,
                  content: [{ type: "terminal", terminalId: "term-ppi-a" }],
                })
              : opened.send({
                  sessionUpdate: "tool_call",
                  toolCallId: "cont_post_preempt_idle",
                  title: "Post preempt idle tool",
                  kind: "execute",
                  status: terminalStatus,
                });

        if (window === "post_preempt_idle") {
          yield* sendTerminal;
        }

        yield* opened.startTurn(3, true);
        if (window === "after_continuation_drain") {
          yield* sendTerminal;
        }
        yield* TestClock.adjust("5 seconds");
        const turn3Events = yield* opened.throughTerminal;
        const turn3Statuses = turn3Events
          .filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.runId === RunId.make("run-antigravity-wake-3") &&
              event.turnItem.nativeItemRef?.nativeId === "cont_post_preempt_idle",
          )
          .map((event) => (event.type === "turn_item.updated" ? event.turnItem.status : undefined));
        assert.equal(turn3Statuses.at(-1), terminalStatus);
        const turn3Terminal = turn3Events.at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 21 P1 full tool_call post-terminal output patches (both same-status and
  // status-omitted, both terminal-linked and contentless) must preserve the existing failed status
  // and deliver their rawOutput across all three windows without stalling or blocking recycling.
  it.effect.each([
    { window: "during_preempt", statusMode: "same_status", linked: true },
    { window: "during_preempt", statusMode: "omitted_status", linked: false },
    { window: "post_preempt_idle", statusMode: "omitted_status", linked: true },
    { window: "after_continuation_drain", statusMode: "omitted_status", linked: false },
  ] as const)(
    "preserves failed status and delivers full tool_call output patch ($window, $statusMode, linked=$linked)",
    ({ window, statusMode, linked }) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: true });
        yield* opened.startTurn(1, false);
        yield* TestClock.adjust("5 seconds");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "completed",
        );

        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_r21_patch",
          title: "R21 failed tool",
          kind: "execute",
          status: "in_progress",
        });
        yield* opened.send({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "cont_r21_patch",
          content: { type: "terminal", terminalId: "term-r21-a" },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);

        const marker = `r21-output-${window}-${statusMode}-${linked}`;
        const sendOutputPatch = opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_r21_patch",
          title: "R21 failed tool",
          kind: "execute",
          ...(statusMode === "same_status" ? { status: "failed" as const } : {}),
          ...(linked ? { content: [{ type: "terminal" as const, terminalId: "term-r21-a" }] } : {}),
          rawOutput: { output: marker },
        });

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "cont_r21_patch",
          status: "failed",
        });
        if (window === "during_preempt") {
          yield* sendOutputPatch;
        }
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "User turn 2 reply." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseSteer;
        yield* TestClock.adjust("5 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const leakedIntoTurn2 = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "cont_r21_patch",
        );
        assert.deepEqual(leakedIntoTurn2, []);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        if (window === "post_preempt_idle") {
          yield* sendOutputPatch;
        }

        yield* opened.startTurn(3, true);
        if (window === "after_continuation_drain") {
          yield* sendOutputPatch;
        }
        yield* TestClock.adjust("5 seconds");
        const turn3Events = yield* opened.throughTerminal;
        const turn3Items = turn3Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.runId === RunId.make("run-antigravity-wake-3") &&
          event.turnItem.nativeItemRef?.nativeId === "cont_r21_patch"
            ? [event.turnItem]
            : [],
        );
        const finalTool = turn3Items.at(-1);
        assert.equal(finalTool?.status, "failed");
        assert.isTrue(
          JSON.stringify(finalTool).includes(marker),
          "full tool_call post-terminal output patch must survive into Turn 3",
        );
        const turn3Terminal = turn3Events.at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );

        yield* TestClock.adjust("51 minutes");
        yield* opened.startTurn(4, false);
        assert.equal(opened.runtimeCount(), 2);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 22 P2 & Round 23 P2 file-emptying diffs (both full tool_call and
  // tool_call_content_chunk, plus ACP v2 structured changes-only and changes+patch chunks) must
  // preserve fileName, changes, and diffStr across all three windows.
  it.effect.each([
    { window: "during_preempt", mode: "full_v1_clear" },
    { window: "post_preempt_idle", mode: "full_v1_clear" },
    { window: "after_continuation_drain", mode: "full_v1_clear" },
    { window: "during_preempt", mode: "chunk_v1_clear" },
    { window: "post_preempt_idle", mode: "chunk_v1_clear" },
    { window: "after_continuation_drain", mode: "chunk_v1_clear" },
    { window: "after_continuation_drain", mode: "chunk_v2_changes_only" },
    { window: "after_continuation_drain", mode: "chunk_v2_changes_and_patch" },
  ] as const)(
    "preserves structured diff patch on a completed edit tool ($window, $mode)",
    ({ window, mode }) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: true });
        yield* opened.startTurn(1, false);
        yield* TestClock.adjust("5 seconds");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "completed",
        );

        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_r22_edit",
          title: "Clear file",
          kind: "edit",
          status: "in_progress",
          locations: [{ path: "src/previous.ts" }],
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);

        const sendDiffPatch =
          mode === "full_v1_clear"
            ? opened.send({
                sessionUpdate: "tool_call",
                toolCallId: "cont_r22_edit",
                title: "Clear file",
                kind: "edit",
                content: [
                  {
                    type: "diff",
                    path: "src/cleared.ts",
                    oldText: "before",
                    newText: "",
                  },
                ],
              })
            : mode === "chunk_v1_clear"
              ? opened.send({
                  sessionUpdate: "tool_call_content_chunk",
                  toolCallId: "cont_r22_edit",
                  content: {
                    type: "diff",
                    path: "src/cleared.ts",
                    oldText: "before",
                    newText: "",
                  },
                })
              : mode === "chunk_v2_changes_only"
                ? opened.send({
                    sessionUpdate: "tool_call_content_chunk",
                    toolCallId: "cont_r22_edit",
                    content: {
                      type: "diff",
                      changes: [{ operation: "edit", path: "src/v2-only.ts" }],
                    },
                  })
                : opened.send({
                    sessionUpdate: "tool_call_content_chunk",
                    toolCallId: "cont_r22_edit",
                    content: {
                      type: "diff",
                      changes: [{ operation: "edit", path: "src/v2-patch.ts" }],
                      patch: {
                        format: "git_patch",
                        text: "@@ -1 +1 @@\n-old line\n+new line\n",
                      },
                    },
                  });

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "cont_r22_edit",
          status: "completed",
        });
        if (window === "during_preempt") {
          yield* sendDiffPatch;
        }
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "User turn 2 reply." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseSteer;
        yield* TestClock.adjust("5 seconds");
        const turn2Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        if (window === "post_preempt_idle") {
          yield* sendDiffPatch;
        }

        yield* opened.startTurn(3, true);
        if (window === "after_continuation_drain") {
          yield* sendDiffPatch;
        }
        yield* TestClock.adjust("5 seconds");
        const turn3Events = yield* opened.throughTerminal;
        const turn3Items = turn3Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.runId === RunId.make("run-antigravity-wake-3") &&
          event.turnItem.nativeItemRef?.nativeId === "cont_r22_edit"
            ? [event.turnItem]
            : [],
        );
        const finalTool = turn3Items.at(-1);
        assert.equal(finalTool?.status, "completed");
        assert.isTrue(finalTool?.type === "file_change");
        if (finalTool?.type === "file_change") {
          if (mode === "full_v1_clear" || mode === "chunk_v1_clear") {
            assert.equal(finalTool.fileName, "src/cleared.ts");
            assert.include(finalTool.diffStr ?? "", "-before");
          } else if (mode === "chunk_v2_changes_only") {
            assert.equal(finalTool.fileName, "src/v2-only.ts");
            assert.equal(finalTool.changes?.[0]?.path, "src/v2-only.ts");
          } else {
            assert.equal(finalTool.fileName, "src/v2-patch.ts");
            assert.equal(finalTool.changes?.[0]?.path, "src/v2-patch.ts");
            assert.include(finalTool.diffStr ?? "", "+new line");
          }
        }
        const turn3Terminal = turn3Events.at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 24 P1-1 on an already-failed wake tool linked to [A, B], shrinking to [A]
  // must detach B so late B output cannot overwrite stderr-original, and explicit content: null / []
  // must clear existing output and detach terminals across all three windows.
  it.effect.each([
    { window: "during_preempt", action: "shrink_AB_to_A" },
    { window: "post_preempt_idle", action: "shrink_AB_to_A" },
    { window: "after_continuation_drain", action: "shrink_AB_to_A" },
    { window: "during_preempt", action: "clear_content_null" },
    { window: "post_preempt_idle", action: "clear_content_null" },
    { window: "after_continuation_drain", action: "clear_content_empty_array" },
  ] as const)(
    "honors terminal-list shrink and explicit content clear on a failed wake tool ($window, $action)",
    ({ window, action }) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: true });
        yield* opened.startTurn(1, false);
        yield* TestClock.adjust("5 seconds");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "completed",
        );

        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_r24_ctrl",
          title: "R24 terminal control",
          kind: "execute",
          status: "in_progress",
          content: [
            { type: "terminal", terminalId: "term-r24-a" },
            { type: "terminal", terminalId: "term-r24-b" },
          ],
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);

        const applyActionAndLateB = Effect.gen(function* () {
          if (action === "shrink_AB_to_A") {
            yield* opened.send({
              sessionUpdate: "tool_call_update",
              toolCallId: "cont_r24_ctrl",
              content: [{ type: "terminal", terminalId: "term-r24-a" }],
            });
          } else if (action === "clear_content_null") {
            yield* opened.send({
              sessionUpdate: "tool_call_update",
              toolCallId: "cont_r24_ctrl",
              content: null,
            });
          } else {
            yield* opened.send({
              sessionUpdate: "tool_call_update",
              toolCallId: "cont_r24_ctrl",
              content: [],
            });
          }
          // Round 25 P1: replaying historical locations + [A, B] after shrink/clear must NOT
          // reactivate detached terminal B or erase its retirement marker.
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r24_ctrl",
            locations: [{ path: "src/r25-replay.ts" }],
            content: [
              { type: "terminal", terminalId: "term-r24-a" },
              { type: "terminal", terminalId: "term-r24-b" },
            ],
          });
          // Late output on detached terminal B must be retired and never overwrite/repopulate.
          yield* opened.send({
            sessionUpdate: "terminal_output_chunk",
            terminalId: "term-r24-b",
            data: Buffer.from("stale-b-output", "utf8").toString("base64"),
          });
        });

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "cont_r24_ctrl",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "stderr-original" } }],
        });
        if (window === "during_preempt") {
          yield* applyActionAndLateB;
        }
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "User turn 2 reply." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseSteer;
        yield* TestClock.adjust("5 seconds");
        const turn2Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        if (window === "post_preempt_idle") {
          yield* applyActionAndLateB;
        }

        yield* opened.startTurn(3, true);
        if (window === "after_continuation_drain") {
          yield* applyActionAndLateB;
        }
        yield* TestClock.adjust("5 seconds");
        const turn3Events = yield* opened.throughTerminal;
        const turn3Items = turn3Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.runId === RunId.make("run-antigravity-wake-3") &&
          event.turnItem.nativeItemRef?.nativeId === "cont_r24_ctrl"
            ? [event.turnItem]
            : [],
        );
        const finalTool = turn3Items.at(-1);
        assert.equal(finalTool?.status, "failed");
        const serialized = JSON.stringify(finalTool);
        assert.isFalse(
          serialized.includes("stale-b-output"),
          "detached terminal B output must not overwrite or repopulate after shrink/clear",
        );
        if (action === "shrink_AB_to_A") {
          assert.isTrue(
            serialized.includes("stderr-original"),
            "shrinking [A, B] -> [A] must preserve existing stderr-original content",
          );
        } else {
          assert.isFalse(
            serialized.includes("stderr-original"),
            "explicit content clear (null / []) must clear stderr-original",
          );
        }
        const turn3Terminal = turn3Events.at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 26 P1 & P2 after [A, B] -> [A] shrink and adding a genuinely new terminal C
  // (including via tool_call_content_chunk during preemption!), replaying stale [A, B] (with or
  // without locations) must NOT unbind C or reactivate B, and C's real output must land on the tool.
  it.effect.each(["during_preempt", "post_preempt_idle", "after_continuation_drain"] as const)(
    "preserves newly added terminal C across stale [A, B] replays and preemption chunk links (%s)",
    (window) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ IsDaemon: true });
        yield* opened.startTurn(1, false);
        yield* TestClock.adjust("5 seconds");
        const turn1Terminal = (yield* opened.throughTerminal).at(-1);
        assert.isTrue(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status === "completed",
        );

        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: opened.command.toolCallId,
          status: "completed",
        });

        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "cont_r26_fresh",
          title: "R26 terminal C",
          kind: "execute",
          status: "in_progress",
          content: [
            { type: "terminal", terminalId: "term-r26-a" },
            { type: "terminal", terminalId: "term-r26-b" },
          ],
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);

        const shrinkLinkCReplayABAndSendC = Effect.gen(function* () {
          // 1. Shrink [A, B] -> [A]
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r26_fresh",
            content: [{ type: "terminal", terminalId: "term-r26-a" }],
          });
          // 2. Link brand-new terminal C via tool_call_content_chunk -> [A, C]
          yield* opened.send({
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: "cont_r26_fresh",
            content: { type: "terminal", terminalId: "term-r26-c" },
          });
          // 3. Replay stale [A, B] without locations, with empty text block, and with locations
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r26_fresh",
            content: [
              { type: "terminal", terminalId: "term-r26-a" },
              { type: "terminal", terminalId: "term-r26-b" },
            ],
          });
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r26_fresh",
            content: [
              { type: "terminal", terminalId: "term-r26-a" },
              { type: "terminal", terminalId: "term-r26-b" },
              { type: "content", content: { type: "text", text: "" } },
            ],
          });
          yield* opened.send({
            sessionUpdate: "tool_call_update",
            toolCallId: "cont_r26_fresh",
            locations: [{ path: "src/r26-loc.ts" }],
            content: [
              { type: "terminal", terminalId: "term-r26-a" },
              { type: "terminal", terminalId: "term-r26-b" },
            ],
          });
          // 4. Stale output on B must drop; fresh output on C must land on cont_r26_fresh!
          yield* opened.send({
            sessionUpdate: "terminal_output_chunk",
            terminalId: "term-r26-b",
            data: Buffer.from("stale-r26-b", "utf8").toString("base64"),
          });
          yield* opened.send({
            sessionUpdate: "terminal_output_chunk",
            terminalId: "term-r26-c",
            data: Buffer.from("r26-fresh-c", "utf8").toString("base64"),
          });
        });

        yield* opened.startTurn(2, false);
        yield* Deferred.await(opened.steered);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "cont_r26_fresh",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "stderr-original" } }],
        });
        if (window === "during_preempt") {
          yield* shrinkLinkCReplayABAndSendC;
        }
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "User turn 2 reply." },
        });
        yield* opened.send(opened.usage);
        yield* opened.releaseSteer;
        yield* TestClock.adjust("5 seconds");
        const turn2Events = yield* opened.throughTerminal;
        const orphanOnTurn2 = turn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2") &&
            event.turnItem.nativeItemRef?.nativeId === "acp-agent-terminal:term-r26-c",
        );
        assert.deepEqual(orphanOnTurn2, []);
        const turn2Terminal = turn2Events.at(-1);
        assert.isTrue(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status === "completed",
        );

        if (window === "post_preempt_idle") {
          yield* shrinkLinkCReplayABAndSendC;
        }

        yield* opened.startTurn(3, true);
        if (window === "after_continuation_drain") {
          yield* shrinkLinkCReplayABAndSendC;
        }
        yield* TestClock.adjust("5 seconds");
        const turn3Events = yield* opened.throughTerminal;
        const turn3Items = turn3Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.runId === RunId.make("run-antigravity-wake-3") &&
          event.turnItem.nativeItemRef?.nativeId === "cont_r26_fresh"
            ? [event.turnItem]
            : [],
        );
        const finalTool = turn3Items.at(-1);
        assert.equal(finalTool?.status, "failed");
        const serialized = JSON.stringify(finalTool);
        assert.include(serialized, "r26-fresh-c");
        assert.isFalse(serialized.includes("stale-r26-b"));
        const turn3Terminal = turn3Events.at(-1);
        assert.isTrue(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status === "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 subagent reads", () => {
  it.effect("completes a read T3 served when the agent later fails it with a step error", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-reads-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-reads-outside-",
      });
      const served = path.join(workspace, "served.ts");
      yield* fileSystem.writeFileString(served, "export {};");
      const denied = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(denied, "secret");
      const unseen = path.join(workspace, "unseen.ts");
      const retried = path.join(workspace, "retried.ts");
      const stepError = 'Model produced invalid output. ("model output error")';
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-subagent-reads-test");
      const threadId = ThreadId.make("thread-antigravity-subagent-reads");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              // agy_acp_server announces a subagent's client_view_file on the parent session,
              // never completes it, then fails every open call with the next step error.
              prompt: () =>
                Effect.gen(function* () {
                  if (sessionUpdate === undefined || readTextFile === undefined) {
                    return yield* Effect.die("the adapter must handle updates and reads");
                  }
                  const send = sessionUpdate;
                  const handleRead = readTextFile;
                  const update = (update: EffectAcpSchema.SessionUpdate) =>
                    send(
                      normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }),
                    );
                  // The agent's own view_file never reaches T3, so it must not take a served read.
                  const reads = [
                    ["call_native", served, "Running view_file"],
                    ["call_served", served, "Running client_view_file"],
                    ["call_missing", retried, "Running client_view_file"],
                    ["call_retried", retried, "Running client_view_file"],
                    ["call_denied", denied, "Running client_view_file"],
                    ["call_unseen", unseen, "Running client_view_file"],
                  ] as const;
                  for (const [toolCallId, target, title] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title,
                      kind: "read",
                      status: "in_progress",
                      rawInput: { absolute_path: target },
                      locations: [{ path: target }],
                    });
                  }
                  const serve = (target: string) =>
                    handleRead(
                      { sessionId: "subagent-conversation", path: target },
                      { requestId: `read-${target}`, method: "fs/read_text_file" },
                    ).pipe(Effect.exit);
                  yield* serve(served);
                  yield* serve(retried);
                  yield* fileSystem.writeFileString(retried, "export {};").pipe(Effect.orDie);
                  yield* serve(retried);
                  yield* serve(denied);
                  for (const [toolCallId] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "failed",
                      rawOutput: stepError,
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-subagent-reads"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-subagent-reads"),
          title: "Antigravity subagent reads",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: workspace,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-subagent-reads"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-subagent-reads"),
        rootNodeId: NodeId.make("node-antigravity-subagent-reads"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-subagent-reads"),
          text: "review the codebase",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const read = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? { status: event.turnItem.status, output: event.turnItem.output }
          : undefined;
      };

      const firstEvent = (nativeId: string, status: string) =>
        events.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId &&
            event.turnItem.status === status,
        );
      // T3 completes a served read itself instead of leaving it running until the flush.
      assert.isAbove(firstEvent("call_served", "completed"), -1);
      assert.isBelow(firstEvent("call_served", "completed"), firstEvent("call_native", "failed"));
      const failed = { status: "failed" as const, output: stepError };
      assert.deepEqual(read("call_served"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_retried"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_native"), failed);
      assert.deepEqual(read("call_missing"), failed);
      assert.deepEqual(read("call_denied"), failed);
      assert.deepEqual(read("call_unseen"), failed);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 runtime mode ceiling", () => {
  const modesSetFor = (
    pickedMode: string,
    modes: Pick<ProviderAdapter.ProviderAdapterV2RuntimePolicy, "runtimeMode" | "maxRuntimeMode">,
  ) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const modesSet: Array<string> = [];
      const instanceId = ProviderInstanceId.make("antigravity-ceiling-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              setMode: (modeId) =>
                Effect.sync(() => {
                  modesSet.push(modeId);
                }).pipe(Effect.andThen(runtime.setMode(modeId))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-ceiling");
      yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-ceiling"),
        modelSelection: {
          instanceId,
          model: "gemini-test-low",
          options: [{ id: "_t3/session-mode", value: pickedMode }],
        },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...modes,
          interactionMode: "default",
          cwd: process.cwd(),
        }),
      });
      return modesSet;
    }).pipe(Effect.provide(layerSession), Effect.scoped);

  it.effect("does not apply a picked session mode above the thread's runtime mode", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* modesSetFor("yolo", { runtimeMode: "approval-required" }), [
        "default",
      ]);
      assert.deepEqual(
        yield* modesSetFor("auto_edit", {
          runtimeMode: "approval-required",
          maxRuntimeMode: "auto-accept-edits",
        }),
        ["default"],
      );
      // A narrower mode is still the user's to pick.
      assert.deepEqual(yield* modesSetFor("default", { runtimeMode: "auto-accept-edits" }), [
        "auto_edit",
        "default",
      ]);
    }),
  );

  it.effect("leaving Plan keeps the permission mode the thread has now", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      let runtime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-plan-exit-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.tap((made) =>
              Effect.sync(() => {
                runtime = made;
              }),
            ),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-plan-exit");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const planPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "plan",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-plan-exit"),
        modelSelection,
        runtimePolicy: planPolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: planPolicy,
      });
      const supervisedPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy: supervisedPolicy,
          modelSelection,
          now: yield* DateTime.now,
        }),
      );
      yield* Stream.fromQueue(events).pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal((yield* runtime!.getModeState)?.currentModeId, "default");
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

// regression: #39917 a runtime that replaced a dead agent loaded the session, lost the model list,
// and every later send failed on the rejected model.
describe("AntigravityAdapterV2 runtime restart", () => {
  const threadAfterAgentExit = (env: Record<string, string>) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const activations: Array<"load" | "resume"> = [];
      let terminate: AntigravityAdapterV2RuntimeInput["onTermination"];
      const instanceId = ProviderInstanceId.make("antigravity-restart-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) => {
          terminate = input.onTermination;
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", ...env },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              loadSession: (sessionId, options) =>
                Effect.sync(() => void activations.push("load")).pipe(
                  Effect.andThen(runtime.loadSession(sessionId, options)),
                ),
              resumeSession: (sessionId, options) =>
                Effect.sync(() => void activations.push("resume")).pipe(
                  Effect.andThen(runtime.resumeSession(sessionId, options)),
                ),
            })),
          );
        },
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-restart");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-restart"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const send = (ordinal: number) =>
        Effect.gen(function* () {
          yield* session.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          const terminal = yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          );
          return Option.map(terminal, (event) => event.status);
        });
      assert.deepEqual(yield* send(1), Option.some("completed"));
      yield* terminate!(
        new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
      );
      return { send, activations };
    });

  it.effect("resumes the session when loading it would drop the model list", () =>
    Effect.gen(function* () {
      const thread = yield* threadAfterAgentExit({ T3_ACP_LOAD_OMITS_CONFIG_OPTIONS: "1" });
      assert.deepEqual(yield* thread.send(2), Option.some("completed"));
      assert.deepEqual(thread.activations, ["resume"]);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("activates the session again on the send after its model was rejected", () =>
    Effect.gen(function* () {
      const thread = yield* threadAfterAgentExit({ T3_ACP_RESUMES_OMITTING_CONFIG_OPTIONS: "1" });
      const rejected = yield* Effect.flip(thread.send(2));
      assert.instanceOf(rejected, ProviderAdapter.ProviderAdapterTurnStartError);
      assert.deepEqual(yield* thread.send(3), Option.some("completed"));
      assert.deepEqual(thread.activations, ["resume", "resume"]);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 session system prompt", () => {
  it.effect.each(["1.5.0"])(
    "carries PR linking once per turn on %s, which does not advertise a system prompt append",
    (agentVersion) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-log-" });
        const requestLog = path.join(logs, "requests.ndjson");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
        const instanceId = ProviderInstanceId.make("antigravity-system-prompt-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AGENT_VERSION: agentVersion,
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                  T3_ACP_HANG_PROMPT_FOREVER: "1",
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                prompt: (request) =>
                  Deferred.succeed(promptReceived, request).pipe(
                    Effect.andThen(runtime.prompt(request)),
                  ),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-sp-" });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const threadId = ThreadId.make("thread-antigravity-system-prompt");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-system-prompt"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session
          .startTurn({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-antigravity-system-prompt"),
              title: "Antigravity system prompt",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: providerThread.id,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            threadId,
            runId: RunId.make("run-antigravity-system-prompt"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-antigravity-system-prompt"),
            rootNodeId: NodeId.make("node-antigravity-system-prompt"),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("message-antigravity-system-prompt"),
              text: "open a PR",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        const sent = JSON.stringify((yield* Deferred.await(promptReceived)).prompt);
        const sessionNew = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string; params?: { _meta?: unknown } })
          .find((request) => request.method === "session/new");
        const append = JSON.stringify(sessionNew?.params?._meta ?? null);
        // Identity stays per turn either way.
        assert.include(sent, "through the Antigravity harness, as gemini-test-low");
        assert.notInclude(append, "systemPrompt");
        assert.include(sent, "<pull_request_linking>");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "silently injects computeMode in ACP runtime instructions and updates it on the next turn when switched",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const prompts: Array<Parameters<RuntimeService["prompt"]>[0]> = [];
        const instanceId = ProviderInstanceId.make("antigravity-compute-mode-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AGENT_VERSION: "1.5.0",
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                prompt: (request) => {
                  prompts.push(request);
                  return runtime.prompt(request);
                },
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-cm-" });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const threadId = ThreadId.make("thread-antigravity-compute-mode");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-compute-mode"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const sendTurn = (
          ordinal: number,
          text: string,
          computeMode: "mixed" | "google_only" | "codex_only",
        ) =>
          Effect.gen(function* () {
            const runId = RunId.make(`run-antigravity-cm-${ordinal}`);
            yield* session.startTurn({
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId: ProjectId.make("project-antigravity-compute-mode"),
                title: "Antigravity compute mode",
                providerInstanceId: instanceId,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
              threadId,
              runId,
              runOrdinal: ordinal,
              providerTurnOrdinal: ordinal,
              attemptId: RunAttemptId.make(`attempt-antigravity-cm-${ordinal}`),
              rootNodeId: NodeId.make(`node-antigravity-cm-${ordinal}`),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make(`message-antigravity-cm-${ordinal}`),
                text,
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
              computeMode,
            });
            const terminal = yield* Stream.fromQueue(events).pipe(
              Stream.filter((event) => event.type === "turn.terminal"),
              Stream.runHead,
            );
            assert.deepEqual(
              Option.map(terminal, (event) => event.status),
              Option.some("completed"),
            );
          });

        yield* sendTurn(1, "```ts\nconst unclosedFirstTurn = 1;", "mixed");
        yield* sendTurn(2, "第二轮还是混搭", "mixed");
        yield* sendTurn(3, "第三轮切纯谷歌", "google_only");

        assert.equal(prompts.length, 3);
        const promptText = (index: number) =>
          (prompts[index]?.prompt ?? [])
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n");

        assert.match(promptText(0), /<compute_mode mode="mixed" origin="[0-9a-f]{16}">/);
        assert.include(promptText(0), "<runtime_info>");
        // Turn 2 keeps the same mode: it omits `<runtime_info>` to save tokens, yet still
        // appends a compact origin-bound `<compute_mode>` so long sessions never drift back.
        assert.notInclude(promptText(1), "<runtime_info>");
        assert.match(promptText(1), /<compute_mode mode="mixed" origin="[0-9a-f]{16}">/);
        assert.equal(stripComputeModeInstructions(promptText(1)), "第二轮还是混搭");
        // Direct user_message_chunk concatenation (no extra `\n` inserted between chunks) also strips cleanly.
        const directConcatTurn2 = (prompts[1]?.prompt ?? [])
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("");
        assert.equal(stripComputeModeInstructions(directConcatTurn2), "第二轮还是混搭");
        assert.include(promptText(2), "<runtime_info>");
        assert.match(promptText(2), /<compute_mode mode="google_only" origin="[0-9a-f]{16}">/);
        // Replaying the real first turn (which ended in an unclosed Markdown code fence) must
        // strip T3's origin-bound `<compute_mode>` cleanly while keeping the user's code intact.
        const strippedFirstTurn = stripComputeModeInstructions(promptText(0));
        assert.include(strippedFirstTurn, "```ts\nconst unclosedFirstTurn = 1;");
        assert.notInclude(strippedFirstTurn, "<compute_mode");
        assert.equal(prompts[2]?.prompt[0]?.type, "text");
        if (prompts[2]?.prompt[0]?.type === "text") {
          assert.equal(prompts[2].prompt[0].text, "第三轮切纯谷歌");
        }
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "strips injected computeMode blocks when replaying native ACP session/load user messages",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-replay-" });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const instanceId = ProviderInstanceId.make("antigravity-replay-strip-test");
        const threadId = ThreadId.make("thread-antigravity-replay-strip");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const singleRuntime = buildRuntimeInstructions({
          harness: "Antigravity",
          pullRequestLinking: false,
          computeMode: "google_only",
        });
        const splitAt = Math.floor(singleRuntime.length / 2);
        const multiFolderRuntime = buildRuntimeInstructions({
          harness: "Antigravity",
          pullRequestLinking: false,
          computeMode: "google_only",
          runtimePolicy: {
            cwd: "/work/app",
            workspace: {
              folders: [
                { name: "api", path: "/work/api", isGitRepository: true },
                { name: "web", path: "/work/web", isGitRepository: false },
              ],
              extraRoots: [],
            },
          },
        });
        const quotedMixedRuntime = buildRuntimeInstructions({
          harness: "Antigravity",
          pullRequestLinking: false,
          computeMode: "mixed",
        });
        const multiFolderCodexRuntime = buildRuntimeInstructions({
          harness: "Antigravity",
          pullRequestLinking: false,
          computeMode: "codex_only",
          runtimePolicy: {
            cwd: "/work/app",
            workspace: {
              folders: [
                { name: "api", path: "/work/api", isGitRepository: true },
                { name: "web", path: "/work/web", isGitRepository: false },
              ],
              extraRoots: [],
            },
          },
        });
        const longSlug = `${"m".repeat(157)}-v2`;
        const longCustomMultiFolderRuntime = buildRuntimeInstructions({
          harness: "Antigravity",
          pullRequestLinking: false,
          computeMode: "mixed",
          computeModeProfile: {
            primary: {
              providerInstanceId: "p".repeat(160),
              model: `${"m".repeat(157)}-v1`,
              effort: "e".repeat(160),
            },
            engineering: {
              providerInstanceId: "q".repeat(160),
              model: longSlug,
              effort: "f".repeat(160),
            },
            review: {
              providerInstanceId: "r".repeat(160),
              model: longSlug,
              effort: "g".repeat(160),
            },
          },
          runtimePolicy: {
            cwd: "/work/app",
            workspace: {
              folders: [
                { name: "api", path: "/work/api", isGitRepository: true },
                { name: "web", path: "/work/web", isGitRepository: false },
              ],
              extraRoots: [],
            },
          },
        });
        const unclosedFenceCustomQuote = `\`\`\`xml\n${buildComputeModeInstructions("mixed", {
          primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
          review: { providerInstanceId: "claudeAgent", model: "claude-opus-5-5", effort: "max" },
        })}`;
        const unclosedFenceFullRuntimeQuote = `\`\`\`xml\n${singleRuntime}`;
        const unclosedCodePrompt = "```ts\nconst keepUnclosedUserFence = 1;";
        const originBoundUnclosedRuntime = buildRuntimeInstructions({
          harness: "Antigravity",
          pullRequestLinking: false,
          computeMode: "mixed",
          computeModeProfile: {
            primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
            engineering: null,
            review: { providerInstanceId: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
          },
          computeModeOrigin: computeModeOriginToken(unclosedCodePrompt),
        });
        const pastedOriginBoundQuote = `\`\`\`xml\n${originBoundUnclosedRuntime}`;
        const angleBracketModelRuntime = buildRuntimeInstructions({
          harness: "Antigravity",
          pullRequestLinking: false,
          model: "model-1<preview>",
          computeMode: "google_only",
        });
        const runtimeInfoCut = multiFolderRuntime.indexOf("</runtime_info>") + 9;
        const computeModeCut = multiFolderRuntime.indexOf("<compute_mode") + 9;
        const workspaceCut = multiFolderRuntime.indexOf("<workspace_folders>") + 10;
        const fencedUserExample = `请看示例：\n\`\`\`xml\n${singleRuntime}\n\`\`\``;
        const truncatedFenceExample = `截断日志：\n\`\`\`xml\n${quotedMixedRuntime}\n\n<workspace_folders>\n...\n\`\`\``;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;

        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (runtimeInput) =>
            makeAntigravityAcpRuntime({
              ...runtimeInput,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: runtimeInput.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_AGENT_VERSION: "1.5.0" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) => {
                  sessionUpdateHandler = handler;
                  return runtime.handleSessionUpdate(handler);
                },
                loadSession: (sessionId, options) =>
                  Effect.gen(function* () {
                    const result = yield* runtime.loadSession(sessionId, options);
                    if (sessionUpdateHandler !== undefined) {
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message_chunk",
                          messageId: "u-1",
                          content: {
                            type: "text",
                            text: `请检查流程卡\n\n${singleRuntime.slice(0, splitAt)}`,
                          },
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message_chunk",
                          messageId: "u-1",
                          content: { type: "text", text: singleRuntime.slice(splitAt) },
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-2",
                          content: [
                            { type: "text", text: singleRuntime.slice(0, splitAt) },
                            { type: "text", text: singleRuntime.slice(splitAt) },
                          ],
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-3",
                          content: [
                            { type: "text", text: "    indentedCode()" },
                            { type: "text", text: singleRuntime.slice(0, splitAt) },
                            { type: "text", text: singleRuntime.slice(splitAt) },
                          ],
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-4",
                          content: [
                            { type: "text", text: "多目录测试" },
                            { type: "text", text: multiFolderRuntime.slice(0, runtimeInfoCut) },
                            {
                              type: "text",
                              text: multiFolderRuntime.slice(runtimeInfoCut, computeModeCut),
                            },
                            {
                              type: "text",
                              text: multiFolderRuntime.slice(computeModeCut, workspaceCut),
                            },
                            { type: "text", text: multiFolderRuntime.slice(workspaceCut) },
                          ],
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-5",
                          content: [
                            { type: "text", text: fencedUserExample },
                            { type: "text", text: singleRuntime },
                          ],
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-6",
                          content: [
                            { type: "text", text: truncatedFenceExample },
                            { type: "text", text: multiFolderCodexRuntime },
                          ],
                        },
                      });
                      // 160-char custom tokens + interspersed empty chunks (>3,400 chars with newlines)
                      // + trailing multi-folder `<workspace_folders>` must still strip completely.
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-7",
                          content: [
                            { type: "text", text: "长模型空片段测试" },
                            ...Array.from(longCustomMultiFolderRuntime).flatMap((ch) => [
                              { type: "text" as const, text: ch },
                              { type: "text" as const, text: "" },
                              { type: "text" as const, text: "" },
                            ]),
                          ],
                        },
                      });
                      // User prompt containing an unclosed XML fence pasting a custom `<compute_mode>`
                      // block (no T3 runtime block appended) must stay intact verbatim.
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-8",
                          content: [{ type: "text", text: unclosedFenceCustomQuote }],
                        },
                      });
                      // User prompt containing an unclosed XML fence pasting full runtime instructions
                      // must stay intact verbatim whether replayed as a single block or split after the fence.
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-9-single",
                          content: [{ type: "text", text: unclosedFenceFullRuntimeQuote }],
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-9-split",
                          content: [
                            { type: "text", text: "```xml" },
                            { type: "text", text: singleRuntime },
                          ],
                        },
                      });
                      // Runtime instructions whose active model ID contains `<` must still strip `<compute_mode>`.
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-10-angle-model",
                          content: [
                            { type: "text", text: "尖括号模型测试" },
                            { type: "text", text: angleBracketModelRuntime },
                          ],
                        },
                      });
                      // Large multi-block user message replays linearly without quadratic suffix rescans.
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-11-many-blocks",
                          content: Array.from({ length: 4_000 }, (_, i) => ({
                            type: "text" as const,
                            text: `plain line ${i} payload text`,
                          })),
                        },
                      });
                      // Real T3 origin-bound injection after an unclosed user code fence strips
                      // cleanly, while pasting that exact logged block in an unclosed XML fence
                      // (single or split) preserves it verbatim.
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-12-origin-unclosed",
                          content: [
                            { type: "text", text: unclosedCodePrompt },
                            { type: "text", text: originBoundUnclosedRuntime },
                          ],
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message",
                          messageId: "u-13-pasted-origin-split",
                          content: [
                            { type: "text", text: "```xml" },
                            { type: "text", text: originBoundUnclosedRuntime },
                          ],
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message_chunk",
                          messageId: "u-13-followup-chunk",
                          content: { type: "text", text: "第16轮继续推进" },
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "user_message_chunk",
                          messageId: "u-13-followup-chunk",
                          content: {
                            type: "text",
                            text: `\n\n${buildComputeModeInstructions("google_only", undefined, {
                              origin: computeModeOriginToken("第16轮继续推进"),
                            })}`,
                          },
                        },
                      });
                      yield* sessionUpdateHandler({
                        sessionId: result.sessionId,
                        _meta: { isReplay: true },
                        update: {
                          sessionUpdate: "agent_message",
                          messageId: "a-1",
                          content: [{ type: "text", text: "收到，已处理。" }],
                        },
                      });
                    }
                    return result;
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const replaySession = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-replay"),
          modelSelection,
          runtimePolicy,
        });
        const created = yield* replaySession.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const providerThread = {
          ...created,
          nativeThreadRef:
            created.nativeThreadRef === null
              ? null
              : {
                  ...created.nativeThreadRef,
                  nativeId: "native-replay-compute-mode",
                },
        };

        const snapshot = yield* replaySession.readThreadSnapshot({ providerThread });
        const userTexts = snapshot.messages
          .filter((message) => message.role === "user")
          .map((message) => message.text);
        const firstUserText = userTexts.find((text) => text.startsWith("请检查流程卡"));
        assert.isDefined(firstUserText);
        assert.notInclude(firstUserText!, "<compute_mode");
        const indentedUserText = userTexts.find((text) => text.startsWith("    indentedCode()"));
        assert.isDefined(indentedUserText);
        assert.notInclude(indentedUserText!, "<compute_mode");
        const multiFolderUserText = userTexts.find((text) => text.startsWith("多目录测试"));
        assert.isDefined(multiFolderUserText);
        assert.notInclude(multiFolderUserText!, "<compute_mode");
        assert.notInclude(multiFolderUserText!, "Global compute mode:");
        const fencedUserText = userTexts.find((text) => text.startsWith("请看示例："));
        assert.isDefined(fencedUserText);
        assert.include(fencedUserText!, `\`\`\`xml\n${singleRuntime}\n\`\`\``);
        assert.equal(fencedUserText!.split("<compute_mode").length - 1, 1);
        const truncatedFenceUserText = userTexts.find((text) => text.startsWith("截断日志："));
        assert.isDefined(truncatedFenceUserText);
        assert.include(truncatedFenceUserText!, truncatedFenceExample);
        assert.include(truncatedFenceUserText!, '<compute_mode mode="mixed">');
        assert.notInclude(truncatedFenceUserText!, '<compute_mode mode="codex_only">');
        const longSplitUserText = userTexts.find((text) => text.startsWith("长模型空片段测试"));
        assert.isDefined(longSplitUserText);
        assert.notInclude(longSplitUserText!, "<compute_mode");
        assert.notInclude(longSplitUserText!, longSlug);
        assert.include(userTexts, unclosedFenceCustomQuote);
        const unclosedFullMatches = userTexts.filter(
          (text) => text === unclosedFenceFullRuntimeQuote,
        );
        assert.equal(unclosedFullMatches.length, 2);
        const angleModelUserText = userTexts.find((text) => text.startsWith("尖括号模型测试"));
        assert.isDefined(angleModelUserText);
        assert.notInclude(angleModelUserText!, "<compute_mode");
        assert.notInclude(angleModelUserText!, "Global compute mode:");
        const manyBlocksUserText = userTexts.find((text) =>
          text.startsWith("plain line 0 payload text"),
        );
        assert.isDefined(manyBlocksUserText);
        const originUnclosedUserText = userTexts.find((text) =>
          text.startsWith(unclosedCodePrompt),
        );
        assert.isDefined(originUnclosedUserText);
        assert.notInclude(originUnclosedUserText!, "<compute_mode");
        assert.notInclude(originUnclosedUserText!, "gpt-6.3-astra");
        assert.include(userTexts, pastedOriginBoundQuote);
        assert.include(userTexts, "第16轮继续推进");
        for (const text of userTexts) {
          if (
            text !== fencedUserText &&
            text !== truncatedFenceUserText &&
            text !== unclosedFenceCustomQuote &&
            text !== unclosedFenceFullRuntimeQuote &&
            text !== pastedOriginBoundQuote
          ) {
            assert.notInclude(text, "<compute_mode");
            assert.notInclude(text, "Global compute mode:");
          }
        }
        assert.include(
          snapshot.messages
            .filter((message) => message.role === "assistant")
            .map((message) => message.text),
          "收到，已处理。",
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 failed edits", () => {
  // Frames as agy 1.5.21 sent them for an `edit_file` whose Target was not in the file.
  it.effect("keeps the tool's error on a failed file change", () =>
    Effect.gen(function* () {
      const error =
        "target content not found in the file; the Target must exactly match existing file text, including whitespace";
      const edit = {
        toolCallId: "call_failed_edit",
        kind: "edit",
        title: "File example.py",
        locations: [{ path: "/project/example.py" }],
        rawInput: {
          Path: "/project/example.py",
          Replacement: 'return "bye"',
          Target: 'return "goodbye"',
        },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...edit, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...edit,
              status: "failed",
              rawOutput: error,
              content: [{ type: "content", content: { type: "text", text: error } }],
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));
      const failedEdit = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call_failed_edit",
      );
      assert.isTrue(failedEdit?.type === "turn_item.updated");
      const item = failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : undefined;
      assert.equal(item?.type, "file_change");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "file_change" ? item.diffStr : undefined, error);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the tool's error when the failed update resends no content", () =>
    Effect.gen(function* () {
      const error =
        "target content not found in the file; the Target must exactly match existing file text, including whitespace";
      const edit = {
        toolCallId: "call_failed_edit",
        kind: "edit",
        title: "File example.py",
        locations: [{ path: "/project/example.py" }],
        rawInput: {
          Path: "/project/example.py",
          Replacement: 'return "bye"',
          Target: 'return "goodbye"',
        },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...edit, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...edit,
              status: "failed",
              rawOutput: error,
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));
      const failedEdit = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call_failed_edit",
      );
      assert.isTrue(failedEdit?.type === "turn_item.updated");
      const item = failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : undefined;
      assert.equal(item?.type, "file_change");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "file_change" ? item.diffStr : undefined, error);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the tool's error after a pending approval preview diff", () =>
    Effect.gen(function* () {
      const error = "permission denied while writing /project/example.py";
      const edit = {
        toolCallId: "call_failed_after_preview",
        kind: "edit",
        title: "File example.py",
        locations: [{ path: "/project/example.py" }],
        rawInput: {
          Path: "/project/example.py",
          Replacement: 'return "bye"',
          Target: 'return "hello"',
        },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              ...edit,
              status: "pending",
              content: [
                {
                  type: "diff",
                  path: "/project/example.py",
                  oldText: 'def greet():\n    return "hello"\n',
                  newText: 'def greet():\n    return "bye"\n',
                },
              ],
            },
            {
              sessionUpdate: "tool_call_update",
              ...edit,
              status: "failed",
              rawOutput: error,
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));
      const editUpdates = events.filter(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "turn_item.updated" }
        > =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call_failed_after_preview",
      );
      const previewItem = editUpdates.find((event) => event.turnItem.status !== "failed")?.turnItem;
      assert.equal(previewItem?.type, "file_change");
      assert.include(
        previewItem?.type === "file_change" ? (previewItem.diffStr ?? "") : "",
        '-    return "hello"',
      );
      const finalItem = editUpdates.at(-1)?.turnItem;
      assert.equal(finalItem?.type, "file_change");
      assert.equal(finalItem?.status, "failed");
      assert.equal(
        finalItem?.type === "file_change" ? finalItem.fileName : undefined,
        "/project/example.py",
      );
      assert.equal(finalItem?.type === "file_change" ? finalItem.diffStr : undefined, error);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "falls back to failed content error text when rawOutput is empty after a pending preview diff",
    () =>
      Effect.gen(function* () {
        const error = "target content not found in /project/example.py";
        const edit = {
          toolCallId: "call_failed_empty_raw_output",
          kind: "edit",
          title: "File example.py",
          locations: [{ path: "/project/example.py" }],
          rawInput: {
            Path: "/project/example.py",
            Replacement: 'return "bye"',
            Target: 'return "hello"',
          },
        } as const;
        const { usage, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                ...edit,
                status: "pending",
                content: [
                  {
                    type: "diff",
                    path: "/project/example.py",
                    oldText: 'def greet():\n    return "hello"\n',
                    newText: 'def greet():\n    return "bye"\n',
                  },
                ],
              },
              {
                sessionUpdate: "tool_call_update",
                ...edit,
                status: "failed",
                rawOutput: "",
                content: [{ type: "content", content: { type: "text", text: error } }],
              },
            ],
          });
        yield* startTurn(1, false);
        const events = [...(yield* throughPromptSettled)];
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        events.push(...(yield* until((event) => event.type === "turn.terminal")));
        const failedEdit = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_failed_empty_raw_output",
        );
        assert.isTrue(failedEdit?.type === "turn_item.updated");
        const item = failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : undefined;
        assert.equal(item?.type, "file_change");
        assert.equal(item?.status, "failed");
        assert.equal(
          item?.type === "file_change" ? item.fileName : undefined,
          "/project/example.py",
        );
        assert.equal(item?.type === "file_change" ? item.diffStr : undefined, error);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the edit diff when a pending approval preview diff completes", () =>
    Effect.gen(function* () {
      const edit = {
        toolCallId: "call_completed_after_preview",
        kind: "edit",
        title: "File example.py",
        locations: [{ path: "/project/example.py" }],
        rawInput: {
          Path: "/project/example.py",
          Replacement: 'return "bye"',
          Target: 'return "hello"',
        },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              ...edit,
              status: "pending",
              content: [
                {
                  type: "diff",
                  path: "/project/example.py",
                  oldText: 'def greet():\n    return "hello"\n',
                  newText: 'def greet():\n    return "bye"\n',
                },
              ],
            },
            {
              sessionUpdate: "tool_call_update",
              ...edit,
              status: "completed",
              rawOutput: "Edited /project/example.py",
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));
      const completedEdit = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call_completed_after_preview",
      );
      assert.isTrue(completedEdit?.type === "turn_item.updated");
      const item = completedEdit?.type === "turn_item.updated" ? completedEdit.turnItem : undefined;
      assert.equal(item?.type, "file_change");
      assert.equal(item?.status, "completed");
      const diffStr = item?.type === "file_change" ? (item.diffStr ?? "") : "";
      assert.include(diffStr, '-    return "hello"');
      assert.include(diffStr, '+    return "bye"');
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 profile MCP servers", () => {
  it.effect(
    "leaves out of every session a server the profile's mcp_config.json already loads",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-profile-mcp-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const t3 = { name: "t3-code", command: "t3", args: [], env: [] };
        const echoes = { name: "echoes", command: "node", args: ["echoes.mjs"], env: [] };
        const other = { name: "other", command: "node", args: ["other.mjs"], env: [] };
        const runtime = yield* makeAntigravityAcpRuntime({
          cwd: logs,
          childProcessSpawner,
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            cwd: logs,
            env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_REQUEST_LOG_PATH: requestLog },
          },
          mcpServers: [t3, echoes, other],
          profileMcpNames: ["echoes"],
        });
        const started = yield* runtime.start();
        yield* runtime.resumeSession(started.sessionId, { mcpServers: [t3, echoes, other] });
        const mcpRequests = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { mcpServers?: ReadonlyArray<{ name: string }> };
              },
          )
          .filter(
            (request) => request.method === "session/new" || request.method === "session/resume",
          )
          .map((request) => [
            request.method,
            request.params?.mcpServers?.map((server) => server.name),
          ]);
        // agy keeps both copies of a same-named server and renames the second `echoes_<hash>`.
        assert.deepEqual(mcpRequests, [
          ["session/new", ["t3-code", "other"]],
          ["session/resume", ["t3-code", "other"]],
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

const writePlannerStep = (
  databasePath: string,
  index: number,
  options?: { readonly status?: number; readonly withToolCall?: boolean },
) => {
  const varint = (value: number) => {
    const bytes: number[] = [];
    let remaining = value;
    do {
      let byte = remaining & 0x7f;
      remaining >>>= 7;
      if (remaining > 0) byte |= 0x80;
      bytes.push(byte);
    } while (remaining > 0);
    return Buffer.from(bytes);
  };
  const protoField = (field: number, body: Uint8Array) =>
    Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
  const body =
    options?.withToolCall === true
      ? Buffer.concat([
          protoField(1, Buffer.from("Running tool.")),
          protoField(7, protoField(1, Buffer.from("call_1"))),
        ])
      : protoField(1, Buffer.from("Recovered reply."));
  const database = new NodeSqlite.DatabaseSync(databasePath);
  try {
    database.exec(
      "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
    );
    database
      .prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)")
      .run(index, 15, options?.status ?? 3, 0, protoField(20, body));
  } finally {
    database.close();
  }
};

describe("AntigravityAdapterV2 OAuth runtime recovery", () => {
  const retryBarriers = ["runtime startup", "MCP wait"] as const;

  const openThread = Effect.fn("openOAuthRecoveryThread")(function* (options?: {
    readonly firstRuntimeReply?: string;
    readonly replacementReply?: string;
    readonly plannerActivity?: boolean;
    readonly retryBarrier?: (typeof retryBarriers)[number];
    readonly initialLog?: "missing" | "corrupt" | "valid";
    readonly onUsageLimitObserved?: AntigravityAdapterV2Options["onUsageLimitObserved"];
  }) {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const mockAgent = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    const profileDirectory = yield* fs.makeTempDirectoryScoped();
    const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
    yield* fs.makeDirectory(conversations, { recursive: true });
    const sessionId = "mock-session-1";
    const database = path.join(conversations, `${sessionId}.db`);
    switch (options?.initialLog) {
      case "missing":
        break;
      case "corrupt":
        yield* fs.writeFileString(database, "not a database");
        break;
      default:
        writePlannerStep(database, 0);
    }
    const starts: Array<string | undefined> = [];
    const prompts: Array<{ readonly runtime: number; readonly payload: unknown }> = [];
    const wirePrompts: Array<number> = [];
    const firstPromptOnWire = yield* Deferred.make<void>();
    const firstPromptReturned = yield* Deferred.make<void>();
    const busySteer = yield* Deferred.make<void>();
    const replacementStarted = yield* Deferred.make<void>();
    const releaseReplacement = yield* Deferred.make<void>();
    const retryMcpRequest = Promise.withResolvers<NodeHttp.ServerResponse>();
    const sendMcpReady = (response: NodeHttp.ServerResponse) => {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_READY" }],
        }),
      );
    };
    const mcpPort = yield* Effect.gen(function* () {
      if (options?.retryBarrier !== "MCP wait") return undefined;
      const configDir = path.join(profileDirectory, "config");
      yield* fs.makeDirectory(configDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(configDir, "mcp_config.json"),
        JSON.stringify({ mcpServers: { slow: { command: "x" } } }),
      );
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const httpServer = NodeHttp.createServer((request, response) => {
                if (
                  request.url !== "/exa.language_server_pb.LanguageServerService/GetMcpServerStates"
                ) {
                  response.writeHead(404).end();
                  return;
                }
                if (starts.length === 1) {
                  sendMcpReady(response);
                } else {
                  retryMcpRequest.resolve(response);
                }
              });
              httpServer.listen(0, "127.0.0.1", () => resolve(httpServer));
            }),
        ),
        (server) =>
          Effect.sync(() => {
            server.close();
            server.closeAllConnections();
          }),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");
      return address.port;
    });
    let native!: AcpSessionRuntime.AcpSessionRuntime["Service"];
    let firstRuntimeUpdate: Parameters<typeof native.handleSessionUpdate>[0] | undefined;
    const instanceId = ProviderInstanceId.make("antigravity-oauth-test");
    const adapter = yield* makeAntigravityAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      profileDirectory,
      ...(options?.onUsageLimitObserved === undefined
        ? {}
        : { onUsageLimitObserved: options.onUsageLimitObserved }),
      makeRuntime: (input) =>
        Effect.gen(function* () {
          starts.push(input.resumeSessionId);
          const ordinal = starts.length;
          if (options?.retryBarrier === "runtime startup" && ordinal === 2) {
            yield* Deferred.succeed(replacementStarted, undefined);
            yield* Deferred.await(releaseReplacement);
          }
          if (mcpPort !== undefined && input.profileMcpLogFile !== undefined) {
            yield* fs
              .makeDirectory(path.dirname(input.profileMcpLogFile), { recursive: true })
              .pipe(Effect.orDie);
            yield* fs
              .writeFileString(
                input.profileMcpLogFile,
                `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${mcpPort} for HTTP\n`,
              )
              .pipe(Effect.orDie);
          }
          const reply = ordinal === 1 ? options?.firstRuntimeReply : options?.replacementReply;
          const runtime = yield* makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            requestLogger: (event) =>
              Effect.gen(function* () {
                if (event.method !== "session/prompt") return;
                if (event.status === "started") {
                  wirePrompts.push(ordinal);
                  if (prompts.length === 1) yield* Deferred.succeed(firstPromptOnWire, undefined);
                } else if (event.status === "failed" && prompts.length === 2) {
                  yield* Deferred.succeed(busySteer, undefined);
                }
              }),
            spawn: {
              command: process.execPath,
              args: [mockAgent],
              cwd: input.cwd,
              env: {
                T3_ACP_ANTIGRAVITY: "1",
                T3_ACP_AGENT_VERSION: "1.5.31",
                ...(reply === undefined ? {} : { T3_ACP_EMPTY_PROMPT: reply }),
              },
            },
          }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
          native = runtime;
          return {
            ...runtime,
            handleSessionUpdate: (handler) => {
              if (ordinal === 1) firstRuntimeUpdate = handler;
              return runtime.handleSessionUpdate(handler);
            },
            prompt: (payload, promptOptions) =>
              Effect.sync(() => void prompts.push({ runtime: ordinal, payload })).pipe(
                Effect.andThen(runtime.prompt(payload, promptOptions)),
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (options?.plannerActivity) writePlannerStep(database, prompts.length);
                  }),
                ),
                Effect.tap(() =>
                  ordinal === 1 ? Deferred.succeed(firstPromptReturned, undefined) : Effect.void,
                ),
              ),
          } satisfies AcpSessionRuntime.AcpSessionRuntime["Service"];
        }),
      withProcess: (_stop, task) => task,
      defaultModel: Effect.undefined,
    });
    const threadId = ThreadId.make("thread-antigravity-oauth");
    const modelSelection = { instanceId, model: "gemini-test-low" } as const;
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-antigravity-oauth"),
      modelSelection,
      runtimePolicy,
    });
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const reportedThreads: Array<typeof providerThread.status> = [];
    yield* session.events.pipe(
      Stream.tap((event) =>
        Effect.sync(() => {
          if (event.type === "provider_thread.updated") {
            reportedThreads.push(event.providerThread.status);
          }
        }),
      ),
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
    assert.equal(providerThread.nativeThreadRef?.nativeId, sessionId);
    const turn = (ordinal: number) =>
      DateTime.now.pipe(
        Effect.map((now) =>
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal,
          }),
        ),
      );
    const start = (ordinal: number) => turn(ordinal).pipe(Effect.flatMap(session.startTurn));
    const running = Stream.fromQueue(events).pipe(
      Stream.filter((event) => event.type === "provider_turn.updated"),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    const terminal = Stream.fromQueue(events).pipe(
      Stream.filter((event) => event.type === "turn.terminal"),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    return {
      terminal,
      turn,
      start,
      running,
      starts,
      prompts,
      wirePrompts,
      database,
      instanceId,
      reportedThreads,
      sessionId,
      session,
      providerThread,
      firstPromptOnWire: Deferred.await(firstPromptOnWire),
      firstPromptReturned: Deferred.await(firstPromptReturned),
      busySteer: Deferred.await(busySteer),
      retryBlocked:
        mcpPort === undefined
          ? Deferred.await(replacementStarted)
          : Effect.promise(() => retryMcpRequest.promise).pipe(Effect.asVoid),
      unblockRetry:
        mcpPort === undefined
          ? Deferred.succeed(releaseReplacement, undefined)
          : Effect.promise(() => retryMcpRequest.promise).pipe(Effect.map(sendMcpReady)),
      releasePrompt: () => native.request("_test/finish-cancel", {}),
      lateFirstRuntimeUpdate: (update: EffectAcpSchema.SessionUpdate) =>
        firstRuntimeUpdate!(normalizeAntigravitySessionUpdate({ sessionId, update })),
    };
  });

  it.effect(
    "reuses the process until 50 minutes and resumes the same session at the threshold",
    () =>
      Effect.gen(function* () {
        const thread = yield* openThread();
        yield* TestClock.adjust("49 minutes");
        yield* thread.start(1);
        assert.equal((yield* thread.terminal).status, "completed");
        assert.deepEqual(thread.starts, [undefined]);
        yield* TestClock.adjust("1 minute");
        yield* thread.start(2);
        assert.equal((yield* thread.terminal).status, "completed");
        assert.deepEqual(thread.starts, [undefined, thread.sessionId]);
        assert.deepEqual(
          thread.prompts.map((prompt) => prompt.runtime),
          [1, 2],
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each([false, true])(
    "retries a clean empty reply once (still empty: %s)",
    (stillEmpty) =>
      Effect.gen(function* () {
        const thread = yield* openThread({
          firstRuntimeReply: "empty",
          ...(stillEmpty ? { replacementReply: "empty" } : {}),
        });
        yield* thread.start(1);
        const result = yield* thread.terminal;
        assert.equal(result.status, stillEmpty ? "failed" : "completed");
        assert.deepEqual(
          thread.starts,
          stillEmpty
            ? [undefined, thread.sessionId, thread.sessionId]
            : [undefined, thread.sessionId],
        );
        assert.deepEqual(
          thread.prompts.map((prompt) => prompt.runtime),
          [1, 2],
        );
        assert.deepEqual(thread.prompts[0]?.payload, thread.prompts[1]?.payload);
        if (stillEmpty) assert.equal(result.failure?.code, "ACP_EMPTY_REPLY");
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each(["missing", "corrupt", "valid"] as const)(
    "does not retry an unproven %s log when runtime age crosses 50 minutes mid-turn",
    (initialLog) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const thread = yield* openThread({ firstRuntimeReply: "held", initialLog });
        yield* TestClock.adjust("49 minutes");
        yield* thread.start(1);
        yield* thread.firstPromptOnWire;
        yield* TestClock.adjust("1 minute");
        if (initialLog !== "missing") {
          yield* fs.rename(thread.database, `${thread.database}.original`);
          writePlannerStep(thread.database, 1);
        }
        yield* thread.releasePrompt();
        assert.equal((yield* thread.terminal).status, "completed");
        assert.deepEqual(thread.starts, [undefined]);
        assert.deepEqual(
          thread.prompts.map((prompt) => prompt.runtime),
          [1],
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each(
    [
      { step: "PLANNER_RESPONSE", type: 15, payload: "Late reply" },
      { step: "TOOL", type: 8, payload: "Late tool call" },
      {
        step: "QUOTA_EXHAUSTED",
        type: 17,
        payload:
          "Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED, Details: [reason:QUOTA_EXHAUSTED metadata:map[quotaResetDelay:3600s]]",
      },
      {
        step: "INVALID_THINKING_SIGNATURE",
        type: 17,
        payload:
          'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
      },
    ].flatMap((test) => retryBarriers.map((retryBarrier) => ({ ...test, retryBarrier }))),
  )(
    "does not retry after a late $step step during $retryBarrier",
    ({ step, type, payload, retryBarrier }) =>
      Effect.gen(function* () {
        const cooldownStore = yield* AntigravityCooldown.AntigravityCooldownStore;
        const thread = yield* openThread({
          firstRuntimeReply: "empty",
          retryBarrier,
          onUsageLimitObserved: cooldownStore.record,
        });
        yield* thread.start(1);
        yield* thread.retryBlocked;
        assert.deepEqual(thread.wirePrompts, [1]);
        const database = new NodeSqlite.DatabaseSync(thread.database);
        try {
          database
            .prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)")
            .run(1, type, 3, 0, Buffer.from(payload));
        } finally {
          database.close();
        }
        yield* thread.unblockRetry;
        const terminal = yield* thread.terminal;
        assert.deepEqual(thread.starts, [undefined, thread.sessionId]);
        assert.deepEqual(
          thread.prompts.map((prompt) => prompt.runtime),
          [1],
        );
        assert.deepEqual(thread.wirePrompts, [1]);
        const cooldown = yield* cooldownStore.current(thread.instanceId);
        if (step === "QUOTA_EXHAUSTED") {
          assert.equal(terminal.status, "failed");
          assert.equal(terminal.failure?.class, "usage_limit");
          assert.equal(terminal.failure?.code, "RESOURCE_EXHAUSTED");
          assert.equal(cooldown?.resetAt, "1970-01-01T01:00:00.000Z");
          assert.equal(thread.reportedThreads.at(-1), "active");
        } else if (step === "INVALID_THINKING_SIGNATURE") {
          assert.equal(terminal.status, "failed");
          assert.equal(terminal.failure?.code, "INVALID_THINKING_SIGNATURE");
          assert.equal(thread.reportedThreads.at(-1), "error");
          assert.isNull(cooldown);
        } else {
          assert.equal(terminal.status, "completed");
          assert.isNull(cooldown);
        }
      }).pipe(
        Effect.provide(Layer.mergeAll(layerSession, AntigravityCooldown.layer)),
        Effect.scoped,
      ),
  );

  it.effect.each([
    { retryBarrier: "runtime startup", change: "replaced" },
    { retryBarrier: "MCP wait", change: "removed" },
    { retryBarrier: "MCP wait", change: "replaced" },
  ] as const)(
    "does not retry when the original log is $change during $retryBarrier",
    ({ retryBarrier, change }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const thread = yield* openThread({ firstRuntimeReply: "empty", retryBarrier });
        yield* thread.start(1);
        yield* thread.retryBlocked;
        assert.deepEqual(thread.wirePrompts, [1]);
        yield* fs.rename(thread.database, `${thread.database}.original`);
        if (change === "replaced") writePlannerStep(thread.database, 0);
        yield* thread.unblockRetry;
        assert.equal((yield* thread.terminal).status, "completed");
        assert.deepEqual(thread.starts, [undefined, thread.sessionId]);
        assert.deepEqual(
          thread.prompts.map((prompt) => prompt.runtime),
          [1],
        );
        assert.deepEqual(thread.wirePrompts, [1]);
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each(retryBarriers)(
    "does not retry on a late original-runtime notification with no trajectory step during %s",
    (retryBarrier) =>
      Effect.gen(function* () {
        const thread = yield* openThread({ firstRuntimeReply: "empty", retryBarrier });
        yield* thread.start(1);
        yield* thread.retryBlocked;
        assert.deepEqual(thread.wirePrompts, [1]);
        yield* thread.lateFirstRuntimeUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Late reply" },
        });
        yield* thread.unblockRetry;
        assert.equal((yield* thread.terminal).status, "completed");
        assert.deepEqual(thread.starts, [undefined, thread.sessionId]);
        assert.deepEqual(
          thread.prompts.map((prompt) => prompt.runtime),
          [1],
        );
        assert.deepEqual(thread.wirePrompts, [1]);
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("retries exactly once after the MCP wait when the original reply is still empty", () =>
    Effect.gen(function* () {
      const thread = yield* openThread({ firstRuntimeReply: "empty", retryBarrier: "MCP wait" });
      yield* thread.start(1);
      yield* thread.retryBlocked;
      assert.deepEqual(thread.wirePrompts, [1]);
      yield* thread.unblockRetry;
      assert.equal((yield* thread.terminal).status, "completed");
      assert.deepEqual(thread.starts, [undefined, thread.sessionId]);
      assert.deepEqual(thread.wirePrompts, [1, 2]);
      assert.deepEqual(thread.prompts[0]?.payload, thread.prompts[1]?.payload);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each(["message", "thought", "tool", "cancelled", "planner"])(
    "keeps the process when the first completion contains %s activity",
    (activity) =>
      Effect.gen(function* () {
        const thread = yield* openThread({
          firstRuntimeReply: activity,
          plannerActivity: activity === "planner",
        });
        yield* thread.start(1);
        assert.equal(
          (yield* thread.terminal).status,
          activity === "cancelled" ? "cancelled" : "completed",
        );
        assert.deepEqual(thread.starts, [undefined]);
        assert.lengthOf(thread.prompts, 1);
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("keeps an active turn and its steer on the same process across the age limit", () =>
    Effect.gen(function* () {
      const thread = yield* openThread({ firstRuntimeReply: "held" });
      yield* TestClock.adjust("49 minutes");
      const input = yield* thread.turn(1);
      yield* thread.session.startTurn(input);
      const running = yield* thread.running;
      yield* thread.firstPromptOnWire;
      yield* TestClock.adjust("1 minute");
      const unrelated = yield* thread.start(2).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(unrelated));
      const steer = yield* thread.session.steerTurn!({
        ...input,
        providerTurnId: running.providerTurn.id,
        message: { ...input.message, text: "Steer the active prompt." },
      }).pipe(Effect.forkScoped);
      yield* thread.busySteer;
      assert.deepEqual(thread.starts, [undefined]);
      yield* thread.releasePrompt();
      yield* thread.firstPromptReturned;
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(steer);
      assert.equal((yield* thread.terminal).status, "completed");
      assert.deepEqual(thread.starts, [undefined]);
      assert.isTrue(thread.prompts.every((prompt) => prompt.runtime === 1));
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("does not resend after Stop even when the agent answers with a clean end_turn", () =>
    Effect.gen(function* () {
      const thread = yield* openThread({ firstRuntimeReply: "cancel_then_end" });
      yield* thread.start(1);
      const running = yield* thread.running;
      yield* thread.firstPromptOnWire;
      yield* thread.session.interruptTurn({
        providerThread: thread.providerThread,
        providerTurnId: running.providerTurn.id,
      });
      assert.equal((yield* thread.terminal).status, "interrupted");
      assert.deepEqual(thread.starts, [undefined]);
      assert.lengthOf(thread.prompts, 1);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("honors Stop while the replacement process is starting", () =>
    Effect.gen(function* () {
      const thread = yield* openThread({
        firstRuntimeReply: "empty",
        retryBarrier: "runtime startup",
      });
      yield* thread.start(1);
      const running = yield* thread.running;
      yield* thread.retryBlocked;
      const stopped = yield* thread.session
        .interruptTurn({
          providerThread: thread.providerThread,
          providerTurnId: running.providerTurn.id,
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* thread.unblockRetry;
      yield* Fiber.join(stopped);
      assert.equal((yield* thread.terminal).status, "interrupted");
      assert.deepEqual(thread.starts, [undefined, thread.sessionId]);
      assert.lengthOf(thread.prompts, 1);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 mid-turn restart recovery", () => {
  // regression: #47620 an off-by-one agy process emits usage_update and writes PLANNER_RESPONSE
  // DONE without settling session/prompt; verify shortly after usage_update and recycle the process.
  it.effect(
    "completes a silent prompt after usage_update once the native log finishes and recycles the runtime",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-silent-" });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let pendingReply = true;
        const resumedSessions: Array<string> = [];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const usageSent = yield* Deferred.make<void>();
        const pendingReplyHeld = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-silent-verify-test");
        const selfInvocation = yield* resolveSelfInvocation();
        const baseFlavor = makeAntigravityAcpAdapterFlavor({
          instanceId,
          selfInvocation,
          profileDirectory: profile,
          random: crypto,
          fileSystem,
          path,
          host: yield* ProviderHost.ProviderHost,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: (input) => {
            const runtimeOrdinal = ++runtimeCount;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                resumeSession: (targetSessionId, activationOptions) =>
                  Effect.sync(() => void resumedSessions.push(targetSessionId)).pipe(
                    Effect.andThen(runtime.resumeSession(targetSessionId, activationOptions)),
                  ),
                prompt: (payload, promptOptions) => {
                  if (runtimeOrdinal > 1) return runtime.prompt(payload, promptOptions);
                  return Effect.gen(function* () {
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Recovered reply." },
                      },
                    });
                    writePlannerStep(databasePath, 0, { status: 3 });
                    yield* sessionUpdate!({
                      sessionId,
                      update: { sessionUpdate: "usage_update", used: 9000, size: 1048576 },
                    });
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  });
                },
              })),
            );
          },
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            ...baseFlavor,
            hasPendingReply: () =>
              Effect.sync(() => pendingReply).pipe(
                Effect.tap((pending) =>
                  pending ? Deferred.succeed(pendingReplyHeld, undefined) : Effect.void,
                ),
              ),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-antigravity-silent-verify");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-silent-verify"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(usageSent);

        // While a queued wake reply is still pending, verification must leave the turn open.
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(pendingReplyHeld);
        const blocked = yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(blocked), "a pending wake reply must hold the unsettled turn");

        // Once the follow-up reply finishes with no pending wake, verification settles the turn.
        pendingReply = false;
        yield* sessionUpdate!({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " Done." },
          },
        });
        writePlannerStep(databasePath, 1, { status: 3 });
        yield* sessionUpdate!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 9100, size: 1048576 },
        });
        yield* TestClock.adjust("10 seconds");

        // The next turn (such as a recurring scheduled run) replaces the wedged agy process.
        // Calling startTurn immediately also proves turn 1 already settled within the grace window.
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 2,
          }),
        );
        const [firstTerminal, secondTerminal] = [
          Option.getOrThrow(
            yield* Stream.fromQueue(events).pipe(
              Stream.filter((event) => event.type === "turn.terminal"),
              Stream.runHead,
            ),
          ),
          Option.getOrThrow(
            yield* Stream.fromQueue(events).pipe(
              Stream.filter((event) => event.type === "turn.terminal"),
              Stream.runHead,
            ),
          ),
        ];
        assert.equal(firstTerminal.status, "completed");
        assert.equal(firstTerminal.failure, null);
        assert.equal(secondTerminal.status, "completed");
        assert.equal(
          runtimeCount,
          2,
          "the wedged agy process must be replaced before the next run",
        );
        assert.deepEqual(resumedSessions, [sessionId]);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #47620 Stop on an unsettled prompt must recycle the desynchronized agy process.
  it.effect("recycles the Antigravity runtime after Stop on an unsettled prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let runtimeCount = 0;
      let firstRuntimePrompts = 0;
      const resumedSessions: Array<string> = [];
      const promptStarted = yield* Deferred.make<void>();
      const promptCancelled = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("antigravity-stop-recycle-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        makeRuntime: (input) => {
          const runtimeOrdinal = ++runtimeCount;
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              resumeSession: (targetSessionId, activationOptions) =>
                Effect.sync(() => void resumedSessions.push(targetSessionId)).pipe(
                  Effect.andThen(runtime.resumeSession(targetSessionId, activationOptions)),
                ),
              cancel:
                runtimeOrdinal === 1
                  ? Deferred.succeed(promptCancelled, undefined).pipe(Effect.asVoid)
                  : runtime.cancel,
              prompt: (payload, promptOptions) => {
                if (runtimeOrdinal > 1 || ++firstRuntimePrompts > 1) {
                  return runtime.prompt(payload, promptOptions);
                }
                return Effect.gen(function* () {
                  if (promptOptions?.dispatched) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  yield* Deferred.succeed(promptStarted, undefined);
                  yield* Deferred.await(promptCancelled);
                  return { stopReason: "cancelled" as const };
                });
              },
            })),
          );
        },
      });
      const threadId = ThreadId.make("thread-antigravity-stop-recycle");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-stop-recycle"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
        }),
      );
      yield* Deferred.await(promptStarted);
      const startedTurn = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "provider_turn.updated"),
          Stream.runHead,
        ),
      );
      yield* session.interruptTurn({
        providerThread,
        providerTurnId: startedTurn.providerTurn.id,
        requestRuntimeRestart: true,
      });
      const firstTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(firstTerminal.status, "interrupted");

      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 2,
        }),
      );
      const secondTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(secondTerminal.status, "completed");
      assert.equal(
        runtimeCount,
        2,
        "Stop on an unsettled Antigravity prompt must replace the runtime process",
      );
      assert.deepEqual(resumedSessions, ["mock-session-1"]);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #47620 agy auto-resumes interrupted turns during startup before session/resume
  // attaches client MCP servers; cancel that auto-resume before RestartContinuation prompts.
  it.effect.each([
    {
      label: "cancels before a restart continuation on a freshly resumed session",
      restartContinuation: true,
      withDetachedSubagent: false,
      expectedOps: ["cancel", "prompt", "prompt"],
    },
    {
      label: "skips cancel when detached subagents are still at work on disk",
      restartContinuation: true,
      withDetachedSubagent: true,
      expectedOps: ["prompt", "prompt"],
    },
    {
      label: "skips cancel on a regular turn after session/resume",
      restartContinuation: false,
      withDetachedSubagent: false,
      expectedOps: ["prompt", "prompt"],
    },
  ] as const)("$label", ({ restartContinuation, withDetachedSubagent, expectedOps }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-resume-" });
      const subagentRecordPath = path.join(
        profile,
        "antigravity-acp",
        "brain",
        "mock-session-1",
        ".system_generated",
        "subagents",
        "child-1.json",
      );
      if (withDetachedSubagent) {
        const write = (conversationId: string, kind: string, name: string, value: unknown) => {
          const directory = path.join(
            profile,
            "antigravity-acp",
            "brain",
            conversationId,
            ".system_generated",
            kind,
          );
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        };
        yield* write("mock-session-1", "subagents", "child-1.json", {});
        yield* write("child-1", "messages", "launch.json", {
          sender: "mock-session-1",
          sourceMetadata: { tool: { toolCall: { id: "call_child", name: "invoke_subagent" } } },
        });
      }
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const ops: Array<"cancel" | "prompt"> = [];
      const instanceId = ProviderInstanceId.make("antigravity-resume-cancel-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        profileDirectory: profile,
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              cancel: Effect.sync(() => void ops.push("cancel")).pipe(
                Effect.andThen(runtime.cancel),
              ),
              prompt: (payload, promptOptions) =>
                Effect.gen(function* () {
                  ops.push("prompt");
                  // Clear the detached child after pre-prompt checks so turn 1 can settle.
                  if (withDetachedSubagent && ops.length === 1) {
                    yield* fileSystem.remove(subagentRecordPath).pipe(Effect.ignore);
                  }
                  return yield* runtime.prompt(payload, promptOptions);
                }),
            })),
          ),
      });
      const threadId = ThreadId.make("thread-antigravity-resume-cancel");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-resume-cancel"),
        initialNativeThreadId: "mock-session-1",
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageCreatedBy: restartContinuation ? "agent" : "user",
          messageCreationSource: restartContinuation ? "server" : "web",
          messageText: restartContinuation ? "Continue where you left off." : "Hello",
        }),
        ...(restartContinuation ? { restartContinuationOfRunId: RunId.make("run:cut-short") } : {}),
      });
      const firstTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(firstTerminal.status, "completed");

      yield* session.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 2,
        }),
        // A second continuation proves the first prompt consumed the resume marker.
        ...(restartContinuation ? { restartContinuationOfRunId: RunId.make("run:cut-short") } : {}),
      });
      const secondTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(secondTerminal.status, "completed");
      assert.deepEqual(ops, [...expectedOps]);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: P1 #3 & P2 #5 disk-only detached subagents block silent-prompt retirement,
  // and onTurnSucceeded only fires once the turn truly reaches terminal "completed".
  it.effect(
    "holds a silent prompt open while a disk detached subagent runs and calls onTurnSucceeded only on final completion",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-disk-subagent-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);
        const writeDisk = (conversationId: string, kind: string, name: string, value: unknown) => {
          const directory = path.join(
            profile,
            "antigravity-acp",
            "brain",
            conversationId,
            ".system_generated",
            kind,
          );
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        };
        yield* writeDisk(sessionId, "subagents", "child-1.json", {});
        yield* writeDisk("child-1", "messages", "launch.json", {
          sender: sessionId,
          sourceMetadata: { tool: { toolCall: { id: "call_child", name: "invoke_subagent" } } },
        });
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let succeededCalls = 0;
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const usageSent = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-disk-subagent-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) => {
            const runtimeOrdinal = ++runtimeCount;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload, promptOptions) => {
                  if (runtimeOrdinal > 1) return runtime.prompt(payload, promptOptions);
                  return Effect.gen(function* () {
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Waiting on subagent." },
                      },
                    });
                    writePlannerStep(databasePath, 0, { status: 3 });
                    yield* sessionUpdate!({
                      sessionId,
                      update: { sessionUpdate: "usage_update", used: 5000, size: 1048576 },
                    });
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  });
                },
              })),
            );
          },
        });
        const threadId = ThreadId.make("thread-antigravity-disk-subagent");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-disk-subagent"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(usageSent);

        // Even after 10s grace AND full 15-minute watchdog (10s + 890s = 900s), the disk-only
        // detached subagent must keep the turn open, prevent runtime retirement, and suppress onTurnSucceeded.
        yield* TestClock.adjust("10 seconds");
        yield* TestClock.adjust("890 seconds");
        const blocked = yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(
          Exit.isFailure(blocked),
          "disk-only detached subagent must block both 10s silent retirement and 15m inactivity retirement",
        );
        assert.equal(
          succeededCalls,
          0,
          "onTurnSucceeded must not fire while a silent prompt is still held open",
        );
        assert.equal(runtimeCount, 1);

        // Once the detached child reports to parent's inbox and follow-up usage_update lands, turn settles cleanly.
        yield* writeDisk(sessionId, "messages", "child-report.json", { sender: "child-1" });
        yield* sessionUpdate!({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " Subagent done." },
          },
        });
        writePlannerStep(databasePath, 1, { status: 3 });
        yield* sessionUpdate!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 5200, size: 1048576 },
        });
        yield* TestClock.adjust("10 seconds");
        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "completed");
        assert.equal(
          succeededCalls,
          1,
          "onTurnSucceeded must fire exactly once on terminal completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: P1 #3 & P1 #4 half-written partial JSON beside a valid launch fails closed across
  // 10s silent probe, 15m watchdog, and restart continuation auto-cancel.
  it.effect(
    "fails closed across 10s probe, 15m watchdog, and restart auto-cancel when partial JSON sits beside a detached subagent",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-partial-subagent-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);
        const writeRawDisk = (
          conversationId: string,
          kind: string,
          name: string,
          contents: string,
        ) => {
          const directory = path.join(
            profile,
            "antigravity-acp",
            "brain",
            conversationId,
            ".system_generated",
            kind,
          );
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), contents)));
        };
        yield* writeRawDisk(sessionId, "subagents", "child-1.json", JSON.stringify({}));
        yield* writeRawDisk(
          "child-1",
          "messages",
          "launch.json",
          JSON.stringify({
            sender: sessionId,
            sourceMetadata: { tool: { toolCall: { id: "call_child", name: "invoke_subagent" } } },
          }),
        );
        yield* writeRawDisk("child-1", "messages", "partial.json", '{"sender":"half-written');

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let succeededCalls = 0;
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const usageSent = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-partial-subagent-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) => {
            runtimeCount += 1;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Waiting on subagent." },
                      },
                    });
                    writePlannerStep(databasePath, 0, { status: 3 });
                    yield* sessionUpdate!({
                      sessionId,
                      update: { sessionUpdate: "usage_update", used: 5000, size: 1048576 },
                    });
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  }),
              })),
            );
          },
        });
        const threadId = ThreadId.make("thread-antigravity-partial-subagent");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-partial-subagent"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(usageSent);

        // Both 10s silent probe and 15m watchdog must fail closed when partial.json is present.
        yield* TestClock.adjust("10 seconds");
        yield* TestClock.adjust("890 seconds");
        const blocked = yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(blocked));
        assert.equal(succeededCalls, 0);
        assert.equal(runtimeCount, 1);

        // Restart continuation auto-cancel on a resumed session must also skip cancel on partial JSON.
        const ops: Array<string> = [];
        const resumeAdapter = yield* makeAntigravityAdapterV2({
          instanceId: ProviderInstanceId.make("antigravity-partial-resume-test"),
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                cancel: Effect.sync(() => void ops.push("cancel")).pipe(
                  Effect.andThen(runtime.cancel),
                ),
                prompt: (payload, promptOptions) =>
                  Effect.sync(() => void ops.push("prompt")).pipe(
                    Effect.andThen(runtime.prompt(payload, promptOptions)),
                  ),
              })),
            ),
        });
        const resumeThreadId = ThreadId.make("thread-antigravity-partial-resume");
        const resumeModel = {
          instanceId: ProviderInstanceId.make("antigravity-partial-resume-test"),
          model: "gemini-test-low",
        } as const;
        const resumeSession = yield* resumeAdapter.openSession({
          threadId: resumeThreadId,
          providerSessionId: ProviderSessionId.make("provider-session-partial-resume"),
          initialNativeThreadId: sessionId,
          modelSelection: resumeModel,
          runtimePolicy,
        });
        const resumeEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          resumeSession.events.pipe(
            Stream.runForEach((event) => Queue.offer(resumeEvents, event).pipe(Effect.asVoid)),
          ),
        );
        const resumedThread = yield* resumeSession.ensureThread({
          threadId: resumeThreadId,
          modelSelection: resumeModel,
          runtimePolicy,
        });
        yield* resumeSession.startTurn({
          ...makeTurnInput({
            threadId: resumeThreadId,
            providerThread: resumedThread,
            instanceId: resumeModel.instanceId,
            runtimePolicy,
            modelSelection: resumeModel,
            now,
            ordinal: 1,
          }),
          restartContinuationOfRunId: RunId.make("run:cut-short"),
        });
        const resumedTerminal = Option.getOrThrow(
          yield* Stream.fromQueue(resumeEvents).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(resumedTerminal.status, "completed");
        assert.deepEqual(ops, ["prompt"]);
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 profile MCP wait", () => {
  it.live.each(["ready", "stopped"] as const)(
    "waits for enabled profile and plugin MCP servers while skipping unloaded plugins when %s",
    (outcome) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
        const configDir = path.join(profileDirectory, "config");
        const pluginsDir = path.join(configDir, "plugins");
        yield* fileSystem.makeDirectory(configDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(configDir, "mcp_config.json"),
          JSON.stringify({
            mcpServers: {
              slow: { command: "x" },
              disabled: { command: "y", disabled: true },
            },
          }),
        );
        const pluginMcpConfig = JSON.stringify({ mcpServers: { srv: { command: "x" } } });
        // Loaded plugin -> must be waited for (`on_srv`)
        yield* fileSystem.makeDirectory(path.join(pluginsDir, "on"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(pluginsDir, "on", "plugin.json"),
          JSON.stringify({ name: "on" }),
        );
        yield* fileSystem.writeFileString(
          path.join(pluginsDir, "on", "mcp_config.json"),
          pluginMcpConfig,
        );
        // Skipped plugins (disabled / missing manifest / corrupt high-priority manifest) -> must NOT block
        yield* fileSystem.makeDirectory(path.join(pluginsDir, "shipoff"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(pluginsDir, "shipoff", "plugin.json"),
          JSON.stringify({ name: "shipoff", disabled: true }),
        );
        yield* fileSystem.writeFileString(
          path.join(pluginsDir, "shipoff", "mcp_config.json"),
          pluginMcpConfig,
        );
        yield* fileSystem.makeDirectory(path.join(pluginsDir, "nomanifest"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(pluginsDir, "nomanifest", "mcp_config.json"),
          pluginMcpConfig,
        );
        yield* fileSystem.makeDirectory(
          path.join(pluginsDir, "shadowedbad", ".antigravity-plugin"),
          { recursive: true },
        );
        yield* fileSystem.writeFileString(
          path.join(pluginsDir, "shadowedbad", ".antigravity-plugin", "plugin.json"),
          "{corrupt",
        );
        yield* fileSystem.writeFileString(
          path.join(pluginsDir, "shadowedbad", "plugin.json"),
          JSON.stringify({ name: "shadowedbad" }),
        );
        yield* fileSystem.writeFileString(
          path.join(pluginsDir, "shadowedbad", "mcp_config.json"),
          pluginMcpConfig,
        );

        const checked = Promise.withResolvers<void>();
        let serverReady = false;
        const requests: Array<string | undefined> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const httpServer = NodeHttp.createServer((request, response) => {
                  requests.push(request.url);
                  response.setHeader("Content-Type", "application/json");
                  response.end(
                    JSON.stringify({
                      states: [
                        {
                          spec: { serverName: "slow" },
                          status: serverReady
                            ? "MCP_SERVER_STATUS_READY"
                            : "MCP_SERVER_STATUS_PENDING",
                        },
                        {
                          spec: { serverName: "on_srv" },
                          status: "MCP_SERVER_STATUS_READY",
                        },
                      ],
                    }),
                  );
                  checked.resolve();
                });
                httpServer.listen(0, "127.0.0.1", () => resolve(httpServer));
              }),
          ),
          (httpServer) =>
            Effect.sync(() => {
              httpServer.close();
              httpServer.closeAllConnections();
            }),
        );
        const address = server.address();
        assert.isObject(address);
        if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const calls: Array<string> = [];
        const inner = {
          prompt: () =>
            Effect.sync(() => calls.push("prompt")).pipe(Effect.as({ stopReason: "end_turn" })),
          cancel: Effect.sync(() => void calls.push("cancel")),
        } as unknown as RuntimeService;
        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-mcp-wait-test"),
          random,
          fileSystem,
          path,
          host: undefined as never,
          selfInvocation: undefined as never,
          makeRuntime: ({ profileMcpLogFile }) =>
            Effect.gen(function* () {
              assert.isDefined(profileMcpLogFile);
              yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
                recursive: true,
              });
              yield* fileSystem.writeFileString(
                profileMcpLogFile!,
                `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
              );
              return inner;
            }).pipe(Effect.orDie),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          profileDirectory,
        });
        const runtime = yield* flavor.makeRuntime({
          cwd: profileDirectory,
          mcpServers: [],
        } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
        const dispatched = yield* Deferred.make<void>();
        const prompt = yield* Effect.forkChild(runtime.prompt({ prompt: [] }, { dispatched }), {
          startImmediately: true,
        });

        yield* Effect.promise(() => checked.promise);
        assert.deepEqual(calls, []);
        assert.deepEqual(requests, [
          "/exa.language_server_pb.LanguageServerService/GetMcpServerStates",
        ]);

        if (outcome === "stopped") {
          yield* runtime.cancel;
          assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "cancelled" });
          assert.isTrue(yield* Deferred.isDone(dispatched));
          assert.deepEqual(calls, ["cancel"]);
        } else {
          serverReady = true;
          assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "end_turn" });
          assert.isAtLeast(requests.length, 2);
          assert.deepEqual(calls, ["prompt"]);
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live(
    "re-checks profile MCP on the next prompt after a degraded timed_out first prompt and skips once ready",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
        const configDir = path.join(profileDirectory, "config");
        yield* fileSystem.makeDirectory(configDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(configDir, "mcp_config.json"),
          JSON.stringify({ mcpServers: { slow: { command: "x" } } }),
        );

        let hits = 0;
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const httpServer = NodeHttp.createServer((_request, response) => {
                  hits += 1;
                  if (hits === 1) {
                    response.statusCode = 503;
                    response.end("warming up");
                    return;
                  }
                  response.setHeader("Content-Type", "application/json");
                  response.end(
                    JSON.stringify({
                      states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_READY" }],
                    }),
                  );
                });
                httpServer.listen(0, "127.0.0.1", () => resolve(httpServer));
              }),
          ),
          (httpServer) =>
            Effect.sync(() => {
              httpServer.close();
              httpServer.closeAllConnections();
            }),
        );
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const calls: Array<string> = [];
        let capturedLogFile: string | undefined;
        const inner = {
          prompt: () =>
            Effect.sync(() => calls.push("prompt")).pipe(Effect.as({ stopReason: "end_turn" })),
          cancel: Effect.sync(() => void calls.push("cancel")),
        } as unknown as RuntimeService;
        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-mcp-degraded-test"),
          random,
          fileSystem,
          path,
          host: undefined as never,
          selfInvocation: undefined as never,
          makeRuntime: ({ profileMcpLogFile }) =>
            Effect.sync(() => {
              capturedLogFile = profileMcpLogFile;
              return inner;
            }),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          profileDirectory,
          profileMcpWait: { pollInterval: "20 millis", timeout: "80 millis" },
        });
        const runtime = yield* flavor.makeRuntime({
          cwd: profileDirectory,
          mcpServers: [],
        } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
        assert.isDefined(capturedLogFile);

        // Prompt 1: log file does not exist yet -> times out degraded, lets prompt proceed, does NOT mark ready.
        assert.deepEqual(yield* runtime.prompt({ prompt: [] }), { stopReason: "end_turn" });
        assert.deepEqual(calls, ["prompt"]);
        assert.equal(hits, 0);

        // Now write the port line; Prompt 2 must re-check, retry past HTTP 503, and mark ready on READY.
        yield* fileSystem.makeDirectory(path.dirname(capturedLogFile!), { recursive: true });
        yield* fileSystem.writeFileString(
          capturedLogFile!,
          `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
        );
        assert.deepEqual(yield* runtime.prompt({ prompt: [] }), { stopReason: "end_turn" });
        assert.deepEqual(calls, ["prompt", "prompt"]);
        assert.equal(hits, 2);

        // Prompt 3: now that readiness was proven, no further HTTP probes are issued.
        assert.deepEqual(yield* runtime.prompt({ prompt: [] }), { stopReason: "end_turn" });
        assert.deepEqual(calls, ["prompt", "prompt", "prompt"]);
        assert.equal(hits, 2);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // regression: P1 #1 concurrent prompt + steer waiters must ALL cancel on interruptTurn without
  // leaking session/prompt after session/cancel once MCP transitions to READY.
  it.live(
    "cancels all concurrent profile MCP waiters on interruptTurn(requestRuntimeRestart=true) and never leaks prompt after READY",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-multi-mcp-wait-",
        });
        const configDir = path.join(profileDirectory, "config");
        yield* fileSystem.makeDirectory(configDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(configDir, "mcp_config.json"),
          JSON.stringify({ mcpServers: { slow: { command: "x" } } }),
        );

        let serverReady = false;
        let httpRequests = 0;
        const heldInitialResponses: Array<NodeHttp.ServerResponse> = [];
        const firstWaiterPolling = Promise.withResolvers<void>();
        const respondMcpState = (response: NodeHttp.ServerResponse, onFinished?: () => void) => {
          response.setHeader("Content-Type", "application/json");
          response.end(
            JSON.stringify({
              states: [
                {
                  spec: { serverName: "slow" },
                  status: serverReady ? "MCP_SERVER_STATUS_READY" : "MCP_SERVER_STATUS_PENDING",
                },
              ],
            }),
            onFinished,
          );
        };
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const httpServer = NodeHttp.createServer((_request, response) => {
                  httpRequests += 1;
                  // Hold the singleflight MCP request open until after interruptTurn so flushing
                  // READY deterministically exposes any uncancelled waiter without real-clock sleeps.
                  heldInitialResponses.push(response);
                  if (heldInitialResponses.length === 1) {
                    firstWaiterPolling.resolve();
                  }
                });
                httpServer.listen(0, "127.0.0.1", () => resolve(httpServer));
              }),
          ),
          (httpServer) =>
            Effect.sync(() => {
              httpServer.close();
              httpServer.closeAllConnections();
            }),
        );
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const rpcLog: Array<"cancel" | "prompt"> = [];
        const instanceId = ProviderInstanceId.make("antigravity-multi-mcp-cancel-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory,
          profileMcpWait: { pollInterval: "25 millis", timeout: "10 seconds" },
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: (input) =>
            Effect.gen(function* () {
              assert.isDefined(input.profileMcpLogFile);
              yield* fileSystem.makeDirectory(path.dirname(input.profileMcpLogFile!), {
                recursive: true,
              });
              yield* fileSystem.writeFileString(
                input.profileMcpLogFile!,
                `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
              );
              const runtime = yield* makeAntigravityAcpRuntime({
                ...input,
                childProcessSpawner,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  cwd: input.cwd,
                  env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_AGENT_VERSION: "1.5.11" },
                },
              }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto));
              return {
                ...runtime,
                cancel: Effect.sync(() => void rpcLog.push("cancel")).pipe(
                  Effect.andThen(runtime.cancel),
                ),
                prompt: (payload, promptOptions) =>
                  Effect.sync(() => void rpcLog.push("prompt")).pipe(
                    Effect.andThen(runtime.prompt(payload, promptOptions)),
                  ),
              } satisfies RuntimeService;
            }).pipe(Effect.orDie),
        });

        const threadId = ThreadId.make("thread-antigravity-multi-mcp-cancel");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-multi-mcp-cancel"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "Initial prompt waiting on MCP",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        // Wait until the first prompt has entered the singleflight MCP HTTP probe, then queue steer.
        yield* Effect.promise(() => firstWaiterPolling.promise);
        const steerFiber = yield* Effect.forkChild(
          session.steerTurn!({
            ...firstTurn,
            providerTurnId: runningTurn.providerTurn.id,
            message: {
              ...firstTurn.message,
              messageId: MessageId.make("msg-concurrent-steer"),
              text: "Steer arriving during MCP wait",
            },
          }),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;
        assert.equal(httpRequests, 1, "concurrent steer must share the singleflight MCP check");
        assert.deepEqual(rpcLog, []);

        yield* session.interruptTurn({
          providerThread,
          providerTurnId: runningTurn.providerTurn.id,
          requestRuntimeRestart: true,
        });
        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "interrupted");
        yield* Fiber.join(steerFiber).pipe(Effect.exit);

        // Now release READY to any held HTTP response still open and confirm neither waiter leaked prompt.
        serverReady = true;
        yield* Effect.promise(() =>
          Promise.all(
            heldInitialResponses.map(
              (held) =>
                new Promise<void>((resolve) => {
                  if (held.destroyed || held.writableEnded) {
                    resolve();
                    return;
                  }
                  held.once("close", resolve);
                  respondMcpState(held, resolve);
                }),
            ),
          ),
        );
        yield* Effect.yieldNow;
        assert.isTrue(rpcLog.includes("cancel"), "cancel must be sent on interruptTurn");
        assert.isFalse(
          rpcLog.includes("prompt"),
          "no session/prompt may leak after session/cancel",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 5 P1 #1 real ACP v2 makeAntigravityAcpRuntime + acp-mock-agent.ts 1.5.11
  // (unmocked runtime.prompt) shares a singleflight MCP wait and dispatches original -> steer in
  // FIFO order without hitting "already has an active prompt." or replaying original after completion.
  it.live(
    "shares a singleflight MCP wait and dispatches original then steer in FIFO order without late replay after completion",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-fifo-mcp-wait-",
        });
        const requestLog = path.join(profileDirectory, "requests.ndjson");
        const configDir = path.join(profileDirectory, "config");
        yield* fileSystem.makeDirectory(configDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(configDir, "mcp_config.json"),
          JSON.stringify({ mcpServers: { slow: { command: "x" } } }),
        );

        let httpRequests = 0;
        const firstProbeEntered = Promise.withResolvers<void>();
        const heldResponses: Array<NodeHttp.ServerResponse> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const httpServer = NodeHttp.createServer((_request, response) => {
                  httpRequests += 1;
                  heldResponses.push(response);
                  if (httpRequests === 1) {
                    firstProbeEntered.resolve();
                  }
                });
                httpServer.listen(0, "127.0.0.1", () => resolve(httpServer));
              }),
          ),
          (httpServer) =>
            Effect.sync(() => {
              httpServer.close();
              httpServer.closeAllConnections();
            }),
        );
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

        const instanceId = ProviderInstanceId.make("antigravity-fifo-mcp-wait-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory,
          profileMcpWait: { pollInterval: "25 millis", timeout: "10 seconds" },
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: (input) =>
            Effect.gen(function* () {
              assert.isDefined(input.profileMcpLogFile);
              yield* fileSystem.makeDirectory(path.dirname(input.profileMcpLogFile!), {
                recursive: true,
              });
              yield* fileSystem.writeFileString(
                input.profileMcpLogFile!,
                `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
              );
              return yield* makeAntigravityAcpRuntime({
                ...input,
                childProcessSpawner,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  cwd: input.cwd,
                  env: {
                    T3_ACP_ANTIGRAVITY: "1",
                    T3_ACP_AGENT_VERSION: "1.5.11",
                    T3_ACP_PROMPT_DELAY_MS: "250",
                    T3_ACP_REQUEST_LOG_PATH: requestLog,
                  },
                },
              }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto));
            }).pipe(Effect.orDie),
        });

        const threadId = ThreadId.make("thread-antigravity-fifo-mcp-wait");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-fifo-mcp-wait"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_PROMPT_MARKER",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        // Wait until the singleflight MCP HTTP probe is in flight, then submit a steer (no Stop).
        yield* Effect.promise(() => firstProbeEntered.promise);
        const steerFiber = yield* Effect.forkChild(
          session.steerTurn!({
            ...firstTurn,
            providerTurnId: runningTurn.providerTurn.id,
            message: {
              ...firstTurn.message,
              messageId: MessageId.make("msg-fifo-steer"),
              text: "STEER_PROMPT_MARKER",
            },
          }),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;
        assert.equal(httpRequests, 1, "steer must not start a duplicate MCP HTTP probe");

        // Release READY on the singleflight HTTP probe; real subprocess must receive original -> steer.
        const readyBody = JSON.stringify({
          states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_READY" }],
        });
        for (const held of heldResponses) {
          held.setHeader("Content-Type", "application/json");
          held.end(readyBody);
        }

        yield* Fiber.join(steerFiber);
        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "completed");
        yield* Effect.yieldNow;

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { prompt?: ReadonlyArray<{ type?: string; text?: string }> };
              },
          )
          .filter((request) => request.method === "session/prompt")
          .map((request) =>
            (request.params?.prompt ?? [])
              .filter((block) => block.type === "text")
              .map((block) => block.text ?? "")
              .join("\n"),
          );
        assert.equal(httpRequests, 1, "only one singleflight MCP HTTP probe should be issued");
        assert.equal(wirePrompts.length, 2);
        assert.include(wirePrompts[0]!, "ORIGINAL_PROMPT_MARKER");
        assert.include(wirePrompts[1]!, "STEER_PROMPT_MARKER");
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 5 P1 #1 holding original on real ACP v2 subprocess and submitting two steers
  // back-to-back must deliver [original, steer1, steer2] in strict FIFO order without dropping steer1.
  it.live(
    "delivers original, steer1, and steer2 in strict FIFO order on real ACP v2 subprocess without dropping steers",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-two-steers-",
        });
        const requestLog = path.join(logsDir, "requests.ndjson");
        const instanceId = ProviderInstanceId.make("antigravity-two-steers-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AGENT_VERSION: "1.5.11",
                  T3_ACP_PROMPT_DELAY_MS: "350",
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                },
              },
            }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto)),
        });

        const threadId = ThreadId.make("thread-antigravity-two-steers");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-two-steers"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_HELD_MARKER",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        // Submit steer1 and steer2 back-to-back while original is actively held in acp-mock-agent.
        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-steer-1"),
            text: "STEER_1_MARKER",
          },
        });
        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-steer-2"),
            text: "STEER_2_MARKER",
          },
        });

        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "completed");

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { prompt?: ReadonlyArray<{ type?: string; text?: string }> };
              },
          )
          .filter((request) => request.method === "session/prompt")
          .map((request) =>
            (request.params?.prompt ?? [])
              .filter((block) => block.type === "text")
              .map((block) => block.text ?? "")
              .join("\n"),
          );
        assert.equal(wirePrompts.length, 3);
        assert.include(wirePrompts[0]!, "ORIGINAL_HELD_MARKER");
        assert.include(wirePrompts[1]!, "STEER_1_MARKER");
        assert.include(wirePrompts[2]!, "STEER_2_MARKER");
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 6 P1 #1 when the active prompt hangs forever and 1-2 queued steers are still
  // retrying "already has an active prompt.", 10s silent retirement must fail the turn (never
  // falsely report completed or invoke onTurnSucceeded) and recycle the runtime for the next turn.
  it.effect.each([1, 2] as const)(
    "fails turn instead of completing on 10s silent retirement when %d queued steer(s) never reached the wire",
    (steerCount) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-undelivered-10s-${steerCount}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const requestLog = path.join(profile, "requests.ndjson");
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let succeededCalls = 0;
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const busyErrorObserved = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make(`antigravity-undelivered-10s-${steerCount}`);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) => {
            const ordinal = ++runtimeCount;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AGENT_VERSION: "1.5.11",
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                  ...(ordinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {}),
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload, promptOptions) =>
                  runtime
                    .prompt(payload, promptOptions)
                    .pipe(
                      Effect.tapError((error) =>
                        error._tag === "AcpRequestError" &&
                        error.errorMessage.endsWith("already has an active prompt.")
                          ? Deferred.succeed(busyErrorObserved, undefined).pipe(Effect.asVoid)
                          : Effect.void,
                      ),
                    ),
              })),
            );
          },
        });

        const threadId = ThreadId.make(`thread-undelivered-10s-${steerCount}`);
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-undelivered-10s-${steerCount}`),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_HUNG_10S",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        for (let idx = 1; idx <= steerCount; idx += 1) {
          yield* session.steerTurn!({
            ...firstTurn,
            providerTurnId: runningTurn.providerTurn.id,
            message: {
              ...firstTurn.message,
              messageId: MessageId.make(`msg-undelivered-10s-${idx}`),
              text: `STEER_UNDELIVERED_${idx}`,
            },
          });
        }
        // Confirm real ACP v2 client rejected steer1 with busy error while original hangs.
        yield* Deferred.await(busyErrorObserved);

        // Simulate original finishing in native DB + emitting output and usage_update without settling wire.
        yield* sessionUpdate!({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Original reply." },
          },
        });
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* sessionUpdate!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 5000, size: 1048576 },
        });

        yield* TestClock.adjust("10 seconds");
        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "failed");
        assert.include(terminal.failure?.message ?? "", "queued follow-up");
        assert.equal(succeededCalls, 0);

        const wirePromptsBeforeTurn2 = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string })
          .filter((request) => request.method === "session/prompt");
        assert.equal(wirePromptsBeforeTurn2.length, 1);

        // Recycled runtime must cleanly serve the next turn.
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 2,
            messageText: "NEXT_TURN_AFTER_RECYCLE",
          }),
        );
        const terminal2 = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal2.status, "completed");
        assert.equal(runtimeCount, 2);
        assert.equal(succeededCalls, 1);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 6 P1 #1 on 15m inactivity timeout (no usage_update) with an undelivered
  // steer still retrying, retirement must fail the turn (never completed) and stop retrying.
  it.effect(
    "fails turn instead of completing on 15m inactivity timeout when a queued steer never reached the wire",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-undelivered-15m-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const requestLog = path.join(profile, "requests.ndjson");
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let succeededCalls = 0;
        const busyErrorObserved = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-undelivered-15m");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) => {
            const ordinal = ++runtimeCount;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AGENT_VERSION: "1.5.11",
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                  ...(ordinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {}),
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                prompt: (payload, promptOptions) =>
                  runtime
                    .prompt(payload, promptOptions)
                    .pipe(
                      Effect.tapError((error) =>
                        error._tag === "AcpRequestError" &&
                        error.errorMessage.endsWith("already has an active prompt.")
                          ? Deferred.succeed(busyErrorObserved, undefined).pipe(Effect.asVoid)
                          : Effect.void,
                      ),
                    ),
              })),
            );
          },
        });

        const threadId = ThreadId.make("thread-undelivered-15m");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-undelivered-15m"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_HUNG_15M",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-undelivered-15m-1"),
            text: "STEER_UNDELIVERED_15M",
          },
        });
        yield* Deferred.await(busyErrorObserved);

        // Write DONE to native DB without sending usage_update, then hit 15m inactivity watchdog.
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* TestClock.adjust("15 minutes");

        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "failed");
        assert.include(terminal.failure?.message ?? "", "queued follow-up");
        assert.equal(succeededCalls, 0);

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string })
          .filter((request) => request.method === "session/prompt");
        assert.equal(wirePrompts.length, 1);

        // Advancing further must not spin retries; next turn succeeds on fresh runtime.
        yield* TestClock.adjust("5 seconds");
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 2,
            messageText: "NEXT_TURN_AFTER_15M",
          }),
        );
        const terminal2 = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal2.status, "completed");
        assert.equal(runtimeCount, 2);
        assert.equal(succeededCalls, 1);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 6 P1 #1 positive counterpart — once the final queued steer reaches the wire
  // (no undelivered steers remain behind it) and that steer itself hangs silently after
  // usage_update, 10s silent retirement still completes the turn cleanly.
  it.effect(
    "completes turn on 10s silent retirement when the final delivered steer itself hangs silently",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-delivered-steer-silent-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const requestLog = path.join(profile, "requests.ndjson");
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let acceptedPromptCount = 0;
        let succeededCalls = 0;
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const busyErrorObserved = yield* Deferred.make<void>();
        const firstPromptFinished = yield* Deferred.make<void>();
        const steerDeliveredAndHung = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-delivered-steer-silent");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) => {
            const ordinal = ++runtimeCount;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AGENT_VERSION: "1.5.11",
                  T3_ACP_PROMPT_DELAY_MS: "400",
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    if (ordinal === 1) sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload, promptOptions) =>
                  runtime.prompt(payload, promptOptions).pipe(
                    Effect.tapError((error) =>
                      error._tag === "AcpRequestError" &&
                      error.errorMessage.endsWith("already has an active prompt.")
                        ? Deferred.succeed(busyErrorObserved, undefined).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                    Effect.flatMap((response) => {
                      if (ordinal !== 1) return Effect.succeed(response);
                      acceptedPromptCount += 1;
                      if (acceptedPromptCount === 1) {
                        return Deferred.succeed(firstPromptFinished, undefined).pipe(
                          Effect.as(response),
                        );
                      }
                      return Deferred.succeed(steerDeliveredAndHung, undefined).pipe(
                        Effect.andThen(Effect.never),
                      );
                    }),
                  ),
              })),
            );
          },
        });

        const threadId = ThreadId.make("thread-delivered-steer-silent");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-delivered-steer-silent"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_BEFORE_DELIVERED_STEER",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-delivered-steer-1"),
            text: "DELIVERED_STEER_THAT_HANGS",
          },
        });
        // Real v2 client rejects steer1 as busy while original runs; wait for original to finish.
        yield* Deferred.await(busyErrorObserved);
        yield* Deferred.await(firstPromptFinished);
        // Advance TestClock past busy retry interval so steer1 delivers onto the wire and hangs.
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(steerDeliveredAndHung);

        yield* sessionUpdate!({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "delivered steer final answer" },
          },
        });
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* sessionUpdate!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 128, size: 4096 },
        });

        yield* TestClock.adjust("10 seconds");

        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "completed");
        assert.equal(succeededCalls, 1);

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string })
          .filter((request) => request.method === "session/prompt");
        assert.equal(wirePrompts.length, 2);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 6 P1 #2 when steer1 (ordinal 2) fails with a non-busy error (-32603 Mock
  // prompt failure) while steer2 is queued behind it, steer1's error must fail the turn instead of
  // being swallowed by superseded() and masked as completed by steer2 (and ordinal 3 still fails).
  it.live.each([2, 3] as const)(
    "surfaces Mock prompt failure and fails turn when prompt ordinal %d fails in original+steer1+steer2",
    (failOrdinal) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-steer-fail-${failOrdinal}-`,
        });
        const requestLog = path.join(logsDir, "requests.ndjson");
        let succeededCalls = 0;
        const instanceId = ProviderInstanceId.make(`antigravity-steer-fail-${failOrdinal}`);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AGENT_VERSION: "1.5.11",
                  T3_ACP_PROMPT_DELAY_MS: "550",
                  T3_ACP_FAIL_PROMPT_ORDINAL: String(failOrdinal),
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                },
              },
            }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto)),
        });

        const threadId = ThreadId.make(`thread-steer-fail-${failOrdinal}`);
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-steer-fail-${failOrdinal}`),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_FAIL_TEST",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        // Both steerTurn RPCs must return cleanly without hanging.
        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-steer-fail-1"),
            text: "STEER_1_FAIL_TEST",
          },
        });
        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-steer-fail-2"),
            text: "STEER_2_FAIL_TEST",
          },
        });

        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "failed");
        assert.include(terminal.failure?.message ?? "", "Mock prompt failure");
        assert.equal(succeededCalls, 0);

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string })
          .filter((request) => request.method === "session/prompt");
        assert.equal(wirePrompts.length, failOrdinal);
      }).pipe(Effect.provide(layerSession)),
  );

  const writeRound7AcpAgentScript = (fileSystem: FileSystem.FileSystem, scriptPath: string) =>
    fileSystem.writeFileString(
      scriptPath,
      [
        'import * as fs from "node:fs";',
        'import * as readline from "node:readline";',
        'import * as sqlite from "node:sqlite";',
        "const requestLog = process.env.T3_ROUND7_REQUEST_LOG;",
        'const firstDelayMs = Number(process.env.T3_ROUND7_FIRST_DELAY_MS ?? "0");',
        'const emitFirstUsage = process.env.T3_ROUND7_EMIT_FIRST_USAGE === "1";',
        'const hangOrdinal = Number(process.env.T3_ROUND7_HANG_ORDINAL ?? "0");',
        'const stopReasonOrdinal = Number(process.env.T3_ROUND7_STOP_REASON_ORDINAL ?? "0");',
        'const stopReasonValue = process.env.T3_ROUND7_STOP_REASON_VALUE ?? "error";',
        "const dbPath = process.env.T3_ROUND7_DB_PATH;",
        'const errorStepOrdinal = Number(process.env.T3_ROUND7_ERROR_STEP_ORDINAL ?? "0");',
        'const errorStepKind = process.env.T3_ROUND7_ERROR_STEP_KIND ?? "none";',
        'const errorStepEmitUsage = process.env.T3_ROUND7_ERROR_STEP_EMIT_USAGE === "1";',
        'const errorStepHang = process.env.T3_ROUND7_ERROR_STEP_HANG === "1";',
        "const errorStepWriteTriggerFile = process.env.T3_ROUND7_ERROR_STEP_WRITE_TRIGGER_FILE;",
        "const errorStepIdxOverride = process.env.T3_ROUND7_ERROR_STEP_IDX;",
        "const errorStepReleaseFile = process.env.T3_ROUND7_ERROR_STEP_RELEASE_FILE;",
        "const buildErrorPayload = (detail) => Buffer.concat([Buffer.from([0x0a, 0x24]), Buffer.from(`Agent execution terminated due to error.\\u0012agent executor error: ${detail}: ${detail}\\n(1) attached stack trace\\n  -- stack trace:`)]);",
        "const writeErrorStep = (idx, kind) => {",
        "  if (!dbPath) return;",
        '  const detail = kind === "429"',
        '    ? "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]"',
        '    : kind === "429_no_reset"',
        '      ? "Error 429, Message: Quota exhausted without reset time., Status: RESOURCE_EXHAUSTED, Details: []"',
        '      : "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []";',
        "  const db = new sqlite.DatabaseSync(dbPath);",
        "  try {",
        '    db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)");',
        '    db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(idx, 17, 3, 1, buildErrorPayload(detail));',
        "  } finally {",
        "    db.close();",
        "  }",
        "};",
        'const sessionId = "mock-session-1";',
        "const configOptions = [",
        '  { configId: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-test-low", options: [{ value: "gemini-test-low", name: "Gemini Test Low" }] },',
        '  { configId: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "yolo", name: "Full Access" }] },',
        "];",
        "const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\\n`);",
        'const sendUpdate = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });',
        "let promptOrdinal = 0;",
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        '  if (msg.method === "initialize") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "t3-round7-agent", version: "1.5.11" }, capabilities: { session: {} } } });',
        "    return;",
        "  }",
        '  if (msg.method === "session/new") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions } });',
        "    return;",
        "  }",
        '  if (msg.method === "session/load" || msg.method === "session/resume") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });',
        "    return;",
        "  }",
        '  if (msg.method === "session/set_config_option") {',
        "    const match = configOptions.find((o) => o.configId === msg.params?.configId);",
        '    if (match && typeof msg.params?.value === "string") match.currentValue = msg.params.value;',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });',
        "    return;",
        "  }",
        '  if (msg.method === "session/prompt") {',
        "    promptOrdinal += 1;",
        "    const ordinal = promptOrdinal;",
        "    if (requestLog) {",
        '      fs.appendFileSync(requestLog, `${JSON.stringify({ method: "session/prompt", ordinal, prompt: msg.params?.prompt })}\\n`);',
        "    }",
        '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        "    const completeNormal = () => {",
        '      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply-${ordinal}` } });',
        "      if (ordinal === 1 && emitFirstUsage) {",
        '        sendUpdate({ sessionUpdate: "usage_update", used: 512, size: 1048576 });',
        "      }",
        '      sendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });',
        "    };",
        "    if (ordinal === 1 && firstDelayMs > 0) {",
        "      setTimeout(completeNormal, firstDelayMs);",
        "      return;",
        "    }",
        "    if (ordinal === hangOrdinal) {",
        '      sendUpdate({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "round7_hang_received", description: "marker" }] });',
        "      return;",
        "    }",
        "    if (ordinal === stopReasonOrdinal) {",
        '      const update = stopReasonValue === "error"',
        '        ? { sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "Protocol prompt error" } }',
        '        : { sessionUpdate: "state_update", state: "idle", stopReason: stopReasonValue };',
        "      sendUpdate(update);",
        "      return;",
        "    }",
        '    if (ordinal === errorStepOrdinal && errorStepKind !== "none") {',
        "      const runErrorStep = () => {",
        "        const stepIdx = errorStepIdxOverride !== undefined ? Number(errorStepIdxOverride) : ordinal;",
        "        writeErrorStep(stepIdx, errorStepKind);",
        '        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `upstream-${errorStepKind}` } });',
        "        if (errorStepEmitUsage) {",
        '          sendUpdate({ sessionUpdate: "usage_update", used: 600, size: 1048576 });',
        '          sendUpdate({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "round7_hang_received", description: "marker" }] });',
        "        }",
        "        if (errorStepHang) {",
        "          return;",
        "        }",
        "        if (errorStepReleaseFile) {",
        "          const finish = () => {",
        '            sendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });',
        "          };",
        "          if (fs.existsSync(errorStepReleaseFile)) {",
        "            finish();",
        "            return;",
        "          }",
        "          const timer = setInterval(() => {",
        "            if (fs.existsSync(errorStepReleaseFile)) {",
        "              clearInterval(timer);",
        "              finish();",
        "            }",
        "          }, 15);",
        "          return;",
        "        }",
        '        sendUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });',
        "      };",
        "      if (errorStepWriteTriggerFile) {",
        '        sendUpdate({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "round7_s1_received", description: "barrier" }] });',
        "        const waitWrite = setInterval(() => {",
        "          if (fs.existsSync(errorStepWriteTriggerFile)) {",
        "            clearInterval(waitWrite);",
        "            runErrorStep();",
        "          }",
        "        }, 15);",
        "        return;",
        "      }",
        "      runErrorStep();",
        "      return;",
        "    }",
        "    completeNormal();",
        "    return;",
        "  }",
        "  if (msg.id !== undefined) {",
        '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        "  }",
        "});",
      ].join("\n"),
    );

  // regression: Round 7 P1 #1 when original writes idx=0 DONE after steer queued (with or without
  // usage_update) and steer then enters the wire and hangs with no new DB step, neither 10s silent
  // retirement nor 15m inactivity watchdog may treat original's idx=0 DONE as steer completion.
  it.effect.each([true, false] as const)(
    "does not let original idx=0 DONE prove a delivered hung steer completed (originalUsageUpdate=%s)",
    (originalUsageUpdate) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-r7-baseline-${originalUsageUpdate ? "usage" : "nousage"}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const agentScript = path.join(profile, "round7-agent.mjs");
        yield* writeRound7AcpAgentScript(fileSystem, agentScript);
        const requestLog = path.join(profile, "requests.ndjson");
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let succeededCalls = 0;
        const busyErrorObserved = yield* Deferred.make<void>();
        const firstPromptFinished = yield* Deferred.make<void>();
        const steerHungOnWire = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make(
          `antigravity-r7-baseline-${originalUsageUpdate ? "usage" : "nousage"}`,
        );
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [agentScript],
                cwd: input.cwd,
                env: {
                  T3_ROUND7_REQUEST_LOG: requestLog,
                  T3_ROUND7_FIRST_DELAY_MS: "650",
                  T3_ROUND7_EMIT_FIRST_USAGE: originalUsageUpdate ? "1" : "0",
                  T3_ROUND7_HANG_ORDINAL: "2",
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  runtime.handleSessionUpdate((notification) =>
                    Effect.gen(function* () {
                      yield* handler(notification);
                      if (
                        notification.update.sessionUpdate === "available_commands_update" &&
                        notification.update.availableCommands.some(
                          (command) => command.name === "round7_hang_received",
                        )
                      ) {
                        yield* Deferred.succeed(steerHungOnWire, undefined);
                      }
                    }),
                  ),
                prompt: (payload, promptOptions) =>
                  runtime.prompt(payload, promptOptions).pipe(
                    Effect.tapError((error) =>
                      error._tag === "AcpRequestError" &&
                      error.errorMessage.endsWith("already has an active prompt.")
                        ? Deferred.succeed(busyErrorObserved, undefined).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                    Effect.tap(() => Deferred.succeed(firstPromptFinished, undefined)),
                  ),
              })),
            ),
        });

        const threadId = ThreadId.make(
          `thread-r7-baseline-${originalUsageUpdate ? "usage" : "nousage"}`,
        );
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            `session-r7-baseline-${originalUsageUpdate ? "usage" : "nousage"}`,
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const observedEvents: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                observedEvents.push(event);
              }).pipe(Effect.andThen(Queue.offer(events, event)), Effect.asVoid),
            ),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_R7_BASELINE",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-r7-baseline-steer"),
            text: "STEER_R7_HANGS_WITHOUT_DB_STEP",
          },
        });
        // Wait for steer to be rejected as busy while original is still running, then write
        // original's idx=0 DONE before original finishes at 650ms.
        yield* Deferred.await(busyErrorObserved);
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* Deferred.await(firstPromptFinished);

        // Retry delivers steer onto the real wire where it hangs with no new DB record.
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(steerHungOnWire);

        // 10s must NOT falsely complete the turn using original's usage_update or idx=0 DONE.
        yield* TestClock.adjust("10 seconds");
        assert.isFalse(observedEvents.some((event) => event.type === "turn.terminal"));
        assert.equal(succeededCalls, 0);

        // Remaining 890s (10s + 890s = 15m) must fail the turn rather than mistaking idx=0 DONE for completion.
        yield* TestClock.adjust("890 seconds");
        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "failed");
        assert.equal(succeededCalls, 0);

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string })
          .filter((request) => request.method === "session/prompt");
        assert.equal(wirePrompts.length, 2);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 7 P1 #1 positive & tool-call control — after original's idx=0 DONE, a
  // delivered hung steer stays open when its idx=1 step has tool calls, and completes at 10s only
  // once the steer itself writes a newer tool-free DONE step.
  it.effect(
    "completes delivered hung steer only after steer writes a newer tool-free DONE and holds open on idx=1 tool calls",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-r7-positive-ctrl-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const agentScript = path.join(profile, "round7-agent.mjs");
        yield* writeRound7AcpAgentScript(fileSystem, agentScript);
        const requestLog = path.join(profile, "requests.ndjson");
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let succeededCalls = 0;
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const busyErrorObserved = yield* Deferred.make<void>();
        const firstPromptFinished = yield* Deferred.make<void>();
        const steerHungOnWire = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-r7-positive-ctrl");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [agentScript],
                cwd: input.cwd,
                env: {
                  T3_ROUND7_REQUEST_LOG: requestLog,
                  T3_ROUND7_FIRST_DELAY_MS: "650",
                  T3_ROUND7_EMIT_FIRST_USAGE: "1",
                  T3_ROUND7_HANG_ORDINAL: "2",
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) => {
                  sessionUpdate = handler;
                  return runtime.handleSessionUpdate((notification) =>
                    Effect.gen(function* () {
                      yield* handler(notification);
                      if (
                        notification.update.sessionUpdate === "available_commands_update" &&
                        notification.update.availableCommands.some(
                          (command) => command.name === "round7_hang_received",
                        )
                      ) {
                        yield* Deferred.succeed(steerHungOnWire, undefined);
                      }
                    }),
                  );
                },
                prompt: (payload, promptOptions) =>
                  runtime.prompt(payload, promptOptions).pipe(
                    Effect.tapError((error) =>
                      error._tag === "AcpRequestError" &&
                      error.errorMessage.endsWith("already has an active prompt.")
                        ? Deferred.succeed(busyErrorObserved, undefined).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                    Effect.tap(() => Deferred.succeed(firstPromptFinished, undefined)),
                  ),
              })),
            ),
        });

        const threadId = ThreadId.make("thread-r7-positive-ctrl");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-r7-positive-ctrl"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const observedEvents: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                observedEvents.push(event);
              }).pipe(Effect.andThen(Queue.offer(events, event)), Effect.asVoid),
            ),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_R7_CTRL",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-r7-ctrl-steer"),
            text: "STEER_R7_CTRL",
          },
        });
        yield* Deferred.await(busyErrorObserved);
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* Deferred.await(firstPromptFinished);
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(steerHungOnWire);

        // Steer writes idx=1 WITH tool calls + emits usage_update -> 10s must hold open.
        writePlannerStep(databasePath, 1, { status: 3, withToolCall: true });
        yield* sessionUpdate!({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "calling tool..." },
          },
        });
        yield* sessionUpdate!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 600, size: 1048576 },
        });
        yield* TestClock.adjust("10 seconds");
        assert.isFalse(observedEvents.some((event) => event.type === "turn.terminal"));
        assert.equal(succeededCalls, 0);

        // Steer writes idx=2 tool-free DONE + emits usage_update -> 10s completes cleanly.
        writePlannerStep(databasePath, 2, { status: 3 });
        yield* sessionUpdate!({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "steer finished." },
          },
        });
        yield* sessionUpdate!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 700, size: 1048576 },
        });
        yield* TestClock.adjust("10 seconds");

        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "completed");
        assert.equal(succeededCalls, 1);

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string })
          .filter((request) => request.method === "session/prompt");
        assert.equal(wirePrompts.length, 2);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 7 P1 #2 ACP v2 protocol failure (stopReason: "error" or "refusal") on an
  // intermediate queued steer (ordinal 2) must fail the turn immediately without letting steer2
  // reach the wire or mask the failure as completed (and ordinal 3 also fails cleanly).
  it.live.each([
    { stopReason: "error", failOrdinal: 2 },
    { stopReason: "refusal", failOrdinal: 2 },
    { stopReason: "error", failOrdinal: 3 },
    { stopReason: "refusal", failOrdinal: 3 },
  ] as const)(
    "fails turn on ACP v2 stopReason=$stopReason at prompt ordinal $failOrdinal in original+steer1+steer2 without sending later steers",
    ({ stopReason, failOrdinal }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const logsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-r7-stop-${stopReason}-${failOrdinal}-`,
        });
        const agentScript = path.join(logsDir, "round7-agent.mjs");
        yield* writeRound7AcpAgentScript(fileSystem, agentScript);
        const requestLog = path.join(logsDir, "requests.ndjson");
        let succeededCalls = 0;
        const instanceId = ProviderInstanceId.make(
          `antigravity-r7-stop-${stopReason}-${failOrdinal}`,
        );
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [agentScript],
                cwd: input.cwd,
                env: {
                  T3_ROUND7_REQUEST_LOG: requestLog,
                  T3_ROUND7_FIRST_DELAY_MS: "550",
                  T3_ROUND7_STOP_REASON_ORDINAL: String(failOrdinal),
                  T3_ROUND7_STOP_REASON_VALUE: stopReason,
                },
              },
            }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto)),
        });

        const threadId = ThreadId.make(`thread-r7-stop-${stopReason}-${failOrdinal}`);
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-r7-stop-${stopReason}-${failOrdinal}`),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_R7_STOP_REASON",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        // Both steerTurn RPCs must return cleanly without hanging.
        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-r7-stop-1"),
            text: "STEER_1_R7_STOP_REASON",
          },
        });
        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-r7-stop-2"),
            text: "STEER_2_R7_STOP_REASON",
          },
        });

        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "failed");
        assert.equal(succeededCalls, 0);

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string })
          .filter((request) => request.method === "session/prompt");
        assert.equal(wirePrompts.length, failOrdinal);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 8 P1 when an intermediate queued steer (ordinal 2) hits a native SQLite
  // step_type=17 error (400 INVALID_ARGUMENT or 429 QUOTA_EXHAUSTED) disguised as end_turn, the
  // pre-permit outcome check must catch it once, record 429 quota cooldown exactly once, fail the
  // turn, and abort steer2 before it reaches the wire (plus ordinal 3 failure and clean controls).
  it.live.each([
    { errorKind: "400", failOrdinal: 2, expectedWire: 2, expectedUsageLimits: 0 },
    { errorKind: "429", failOrdinal: 2, expectedWire: 2, expectedUsageLimits: 1 },
    { errorKind: "400", failOrdinal: 3, expectedWire: 3, expectedUsageLimits: 0 },
    { errorKind: "429", failOrdinal: 3, expectedWire: 3, expectedUsageLimits: 1 },
    { errorKind: "none", failOrdinal: 0, expectedWire: 3, expectedUsageLimits: 0 },
  ] as const)(
    "handles native step_type=17 errorKind=$errorKind at prompt ordinal $failOrdinal in original+s1+s2",
    ({ errorKind, failOrdinal, expectedWire, expectedUsageLimits }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-r8-step17-${errorKind}-${failOrdinal}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const agentScript = path.join(profile, "round7-agent.mjs");
        yield* writeRound7AcpAgentScript(fileSystem, agentScript);
        const requestLog = path.join(profile, "requests.ndjson");
        const databasePath = path.join(conversations, "mock-session-1.db");
        let succeededCalls = 0;
        let usageLimitObservedCalls = 0;
        const instanceId = ProviderInstanceId.make(
          `antigravity-r8-step17-${errorKind}-${failOrdinal}`,
        );
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          onUsageLimitObserved: () =>
            Effect.sync(() => {
              usageLimitObservedCalls += 1;
            }),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [agentScript],
                cwd: input.cwd,
                env: {
                  T3_ROUND7_REQUEST_LOG: requestLog,
                  T3_ROUND7_FIRST_DELAY_MS: "550",
                  T3_ROUND7_DB_PATH: databasePath,
                  T3_ROUND7_ERROR_STEP_ORDINAL: String(failOrdinal),
                  T3_ROUND7_ERROR_STEP_KIND: errorKind,
                },
              },
            }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto)),
        });

        const threadId = ThreadId.make(`thread-r8-step17-${errorKind}-${failOrdinal}`);
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            `session-r8-step17-${errorKind}-${failOrdinal}`,
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_R8_STEP17",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        // Both steerTurn RPCs must return cleanly without hanging.
        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-r8-s1"),
            text: "STEER_1_R8_STEP17",
          },
        });
        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-r8-s2"),
            text: "STEER_2_R8_STEP17",
          },
        });

        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        if (errorKind === "none") {
          assert.equal(terminal.status, "completed");
          assert.equal(succeededCalls, 1);
        } else {
          assert.equal(terminal.status, "failed");
          assert.equal(succeededCalls, 0);
        }
        assert.equal(usageLimitObservedCalls, expectedUsageLimits);

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string })
          .filter((request) => request.method === "session/prompt");
        assert.equal(wirePrompts.length, expectedWire);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 9 P2 when a prompt writes a single 429 step_type=17 (no explicit resetAt)
  // and emits usage_update, the 10s silent probe records the real AntigravityCooldown once; a late
  // end_turn +30s later must still fail the turn (and abort s2) without calling onUsageLimitObserved
  // a second time or extending the cooldown's observedAt beyond the initial 10s observation.
  it.effect.each([1, 2] as const)(
    "deduplicates onUsageLimitObserved across 10s silent probe and +30s late end_turn (%d steer(s)) without extending AntigravityCooldown",
    (steerCount) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const cooldownStore = yield* AntigravityCooldown.AntigravityCooldownStore;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-r9-cooldown-30s-${steerCount}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const agentScript = path.join(profile, "round7-agent.mjs");
        yield* writeRound7AcpAgentScript(fileSystem, agentScript);
        const requestLog = path.join(profile, "requests.ndjson");
        const releaseFile = path.join(profile, "release-end-turn.flag");
        const databasePath = path.join(conversations, "mock-session-1.db");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let succeededCalls = 0;
        let usageLimitObservedCalls = 0;
        const busyErrorObserved = yield* Deferred.make<void>();
        const firstPromptFinished = yield* Deferred.make<void>();
        const steerErrorUsageSent = yield* Deferred.make<void>();
        const firstCooldownRecorded = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make(`antigravity-r9-cooldown-30s-${steerCount}`);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          onUsageLimitObserved: (cooldown) =>
            cooldownStore.record(cooldown).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  usageLimitObservedCalls += 1;
                }),
              ),
              Effect.andThen(Deferred.succeed(firstCooldownRecorded, undefined)),
              Effect.asVoid,
            ),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [agentScript],
                cwd: input.cwd,
                env: {
                  T3_ROUND7_REQUEST_LOG: requestLog,
                  T3_ROUND7_FIRST_DELAY_MS: "550",
                  T3_ROUND7_DB_PATH: databasePath,
                  T3_ROUND7_ERROR_STEP_ORDINAL: "2",
                  T3_ROUND7_ERROR_STEP_KIND: "429_no_reset",
                  T3_ROUND7_ERROR_STEP_EMIT_USAGE: "1",
                  T3_ROUND7_ERROR_STEP_RELEASE_FILE: releaseFile,
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  runtime.handleSessionUpdate((notification) =>
                    Effect.gen(function* () {
                      yield* handler(notification);
                      if (
                        notification.update.sessionUpdate === "available_commands_update" &&
                        notification.update.availableCommands.some(
                          (command) => command.name === "round7_hang_received",
                        )
                      ) {
                        yield* Deferred.succeed(steerErrorUsageSent, undefined);
                      }
                    }),
                  ),
                prompt: (payload, promptOptions) =>
                  runtime.prompt(payload, promptOptions).pipe(
                    Effect.tapError((error) =>
                      error._tag === "AcpRequestError" &&
                      error.errorMessage.endsWith("already has an active prompt.")
                        ? Deferred.succeed(busyErrorObserved, undefined).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                    Effect.tap(() => Deferred.succeed(firstPromptFinished, undefined)),
                  ),
              })),
            ),
        });

        const threadId = ThreadId.make(`thread-r9-cooldown-30s-${steerCount}`);
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-r9-cooldown-30s-${steerCount}`),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_R9_30S",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        for (let idx = 1; idx <= steerCount; idx += 1) {
          yield* session.steerTurn!({
            ...firstTurn,
            providerTurnId: runningTurn.providerTurn.id,
            message: {
              ...firstTurn.message,
              messageId: MessageId.make(`msg-r9-30s-${idx}`),
              text: `STEER_R9_30S_${idx}`,
            },
          });
        }
        yield* Deferred.await(busyErrorObserved);
        yield* Deferred.await(firstPromptFinished);
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(steerErrorUsageSent);

        // At t=11s (10s silent probe), the 429 step is observed and recorded once.
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(firstCooldownRecorded);
        const initialCooldown = yield* cooldownStore.current(instanceId);
        assert.isNotNull(initialCooldown);
        assert.equal(initialCooldown!.observedAt, "1970-01-01T00:00:11.000Z");
        assert.equal(usageLimitObservedCalls, 1);

        // +30s later (t=41s), subprocess finally returns end_turn. Turn must fail without
        // sending s2 and without overwriting observedAt from 11s to 41s.
        yield* TestClock.adjust("30 seconds");
        yield* fileSystem.writeFileString(releaseFile, "release");

        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "failed");
        assert.equal(succeededCalls, 0);
        assert.equal(usageLimitObservedCalls, 1);

        const afterTerminalCooldown = yield* cooldownStore.current(instanceId);
        assert.isNotNull(afterTerminalCooldown);
        assert.equal(afterTerminalCooldown!.observedAt, "1970-01-01T00:00:11.000Z");

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string })
          .filter((request) => request.method === "session/prompt");
        assert.equal(wirePrompts.length, 2);

        // Real 15m fallback cooldown must expire at 11s + 900s = 911s (not 41s + 900s = 941s).
        yield* TestClock.adjust("869 seconds"); // t = 910s (1s before expiry)
        assert.isNotNull(yield* cooldownStore.current(instanceId));
        yield* TestClock.adjust("1 second"); // t = 911s (exact 15m from 11s)
        assert.isNull(yield* cooldownStore.current(instanceId));
      }).pipe(Effect.provide(Layer.mergeAll(layerSession, AntigravityCooldown.layer))),
  );

  // regression: Round 9 P2 when a prompt writes a single 429 step_type=17 (no explicit resetAt)
  // and never returns end_turn, the 10s silent probe and 15m inactivity watchdog must still fire
  // onUsageLimitObserved only once and preserve the original 11s observedAt.
  it.effect(
    "deduplicates onUsageLimitObserved across 10s silent probe and 15m watchdog without extending AntigravityCooldown",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const cooldownStore = yield* AntigravityCooldown.AntigravityCooldownStore;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-r9-cooldown-15m-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const agentScript = path.join(profile, "round7-agent.mjs");
        yield* writeRound7AcpAgentScript(fileSystem, agentScript);
        const requestLog = path.join(profile, "requests.ndjson");
        const databasePath = path.join(conversations, "mock-session-1.db");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let succeededCalls = 0;
        let usageLimitObservedCalls = 0;
        const busyErrorObserved = yield* Deferred.make<void>();
        const firstPromptFinished = yield* Deferred.make<void>();
        const steerErrorUsageSent = yield* Deferred.make<void>();
        const firstCooldownRecorded = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-r9-cooldown-15m");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          onUsageLimitObserved: (cooldown) =>
            cooldownStore.record(cooldown).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  usageLimitObservedCalls += 1;
                }),
              ),
              Effect.andThen(Deferred.succeed(firstCooldownRecorded, undefined)),
              Effect.asVoid,
            ),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [agentScript],
                cwd: input.cwd,
                env: {
                  T3_ROUND7_REQUEST_LOG: requestLog,
                  T3_ROUND7_FIRST_DELAY_MS: "550",
                  T3_ROUND7_DB_PATH: databasePath,
                  T3_ROUND7_ERROR_STEP_ORDINAL: "2",
                  T3_ROUND7_ERROR_STEP_KIND: "429_no_reset",
                  T3_ROUND7_ERROR_STEP_EMIT_USAGE: "1",
                  T3_ROUND7_ERROR_STEP_HANG: "1",
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  runtime.handleSessionUpdate((notification) =>
                    Effect.gen(function* () {
                      yield* handler(notification);
                      if (
                        notification.update.sessionUpdate === "available_commands_update" &&
                        notification.update.availableCommands.some(
                          (command) => command.name === "round7_hang_received",
                        )
                      ) {
                        yield* Deferred.succeed(steerErrorUsageSent, undefined);
                      }
                    }),
                  ),
                prompt: (payload, promptOptions) =>
                  runtime.prompt(payload, promptOptions).pipe(
                    Effect.tapError((error) =>
                      error._tag === "AcpRequestError" &&
                      error.errorMessage.endsWith("already has an active prompt.")
                        ? Deferred.succeed(busyErrorObserved, undefined).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                    Effect.tap(() => Deferred.succeed(firstPromptFinished, undefined)),
                  ),
              })),
            ),
        });

        const threadId = ThreadId.make("thread-r9-cooldown-15m");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-r9-cooldown-15m"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "ORIGINAL_R9_15M",
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-r9-15m-1"),
            text: "STEER_R9_15M_HANGS",
          },
        });
        yield* Deferred.await(busyErrorObserved);
        yield* Deferred.await(firstPromptFinished);
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(steerErrorUsageSent);

        // At t=11s (10s silent probe), first cooldown observation is recorded.
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(firstCooldownRecorded);
        assert.equal(
          (yield* cooldownStore.current(instanceId))?.observedAt,
          "1970-01-01T00:00:11.000Z",
        );
        assert.equal(usageLimitObservedCalls, 1);

        // Remaining 890s hits 15m inactivity watchdog (t=901s): turn fails with usage_limit,
        // onUsageLimitObserved stays 1, and observedAt remains 11s (not 901s).
        yield* TestClock.adjust("890 seconds");
        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "failed");
        assert.equal(succeededCalls, 0);
        assert.equal(usageLimitObservedCalls, 1);
        assert.equal(
          (yield* cooldownStore.current(instanceId))?.observedAt,
          "1970-01-01T00:00:11.000Z",
        );

        // Cooldown expires strictly at 11s + 900s = 911s (+10s from t=901s), never extended to 901s + 900s.
        yield* TestClock.adjust("10 seconds");
        assert.isNull(yield* cooldownStore.current(instanceId));
      }).pipe(Effect.provide(Layer.mergeAll(layerSession, AntigravityCooldown.layer))),
  );

  // regression: Round 9 P2 control — within one prompt, an initial undecided (undefined) probe
  // does not suppress a later 429 step, and a newer 429 step at a higher SQLite idx is not
  // swallowed by an earlier reported idx.
  it.effect(
    "does not cache undefined probes and reports newer higher-idx 429 steps within the same prompt",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-r9-new-idx-",
        });
        const sessionId = "mock-session-new-idx";
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, `${sessionId}.db`);

        let usageLimitObservedCalls = 0;
        const observedAtLog: Array<string> = [];
        const testFlavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-r9-new-idx"),
          random: undefined as never,
          fileSystem,
          path,
          host: undefined as never,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          makeRuntime: () => Effect.die("not spawned in this test"),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onUsageLimitObserved: (cooldown) =>
            Effect.sync(() => {
              usageLimitObservedCalls += 1;
              observedAtLog.push(cooldown.observedAt);
            }),
        });
        const check = yield* testFlavor.watchPromptOutcome!(sessionId);

        // Probe 1 before any step exists -> undefined, must not cache or block later 429.
        assert.isUndefined(yield* check({ stopReason: "end_turn" }, { retired: true }));
        assert.equal(usageLimitObservedCalls, 0);

        const write429Row = (idx: number) => {
          const payload = Buffer.concat([
            Buffer.from([0x0a, 0x24]),
            Buffer.from(
              "Agent execution terminated due to error.\u0012agent executor error: Error 429, Message: Quota exhausted without reset time., Status: RESOURCE_EXHAUSTED, Details: []",
            ),
          ]);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?)").run(
              idx,
              17,
              3,
              1,
              payload,
            );
          } finally {
            db.close();
          }
        };

        // Write first 429 at idx=2 -> probe 2 reports once; probe 3 of same idx=2 dedupes but still fails.
        yield* TestClock.adjust("10 seconds");
        write429Row(2);
        const outcomeA = yield* check({ stopReason: "end_turn" }, { retired: true });
        assert.isDefined(outcomeA);
        assert.notEqual(outcomeA, "completed");
        assert.equal(usageLimitObservedCalls, 1);

        yield* TestClock.adjust("30 seconds");
        const outcomeB = yield* check({ stopReason: "end_turn" });
        assert.isDefined(outcomeB);
        assert.notEqual(outcomeB, "completed");
        assert.equal(usageLimitObservedCalls, 1);

        // Write a brand-new 429 at higher idx=3 -> probe 4 must report again.
        yield* TestClock.adjust("20 seconds");
        write429Row(3);
        const outcomeC = yield* check({ stopReason: "end_turn" });
        assert.isDefined(outcomeC);
        assert.notEqual(outcomeC, "completed");
        assert.equal(usageLimitObservedCalls, 2);
        assert.deepEqual(observedAtLog, ["1970-01-01T00:00:10.000Z", "1970-01-01T00:01:00.000Z"]);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 10 P2 staggered enqueue — when s1 is already running on the wire and s2 (or
  // s2+s3) is enqueued later before s1 writes idx=1 429 + usage_update, queueing s2/s3 must NOT
  // overwrite s1's in-flight outcome watcher; s1's 10s probe and +30s late end_turn precheck share
  // s1's single watcher so onUsageLimitObserved fires once and AntigravityCooldown keeps 11s.
  it.effect.each([
    { label: "s1+s2", extraSteers: 1 },
    { label: "s1+s2+s3", extraSteers: 2 },
  ] as const)(
    "preserves in-flight s1 watcher on staggered enqueue ($label) so 10s probe and +30s end_turn fire onUsageLimitObserved once",
    ({ label, extraSteers }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const cooldownStore = yield* AntigravityCooldown.AntigravityCooldownStore;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-r10-stagger-${extraSteers}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const agentScript = path.join(profile, "round7-agent.mjs");
        yield* writeRound7AcpAgentScript(fileSystem, agentScript);
        const requestLog = path.join(profile, "requests.ndjson");
        const writeTriggerFile = path.join(profile, "write-429.flag");
        const releaseFile = path.join(profile, "release-end-turn.flag");
        const databasePath = path.join(conversations, "mock-session-1.db");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let succeededCalls = 0;
        let usageLimitObservedCalls = 0;
        const busyErrorObserved = yield* Deferred.make<void>();
        const firstPromptFinished = yield* Deferred.make<void>();
        const s1ReceivedOnWire = yield* Deferred.make<void>();
        const s1ErrorUsageSent = yield* Deferred.make<void>();
        const firstCooldownRecorded = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make(`antigravity-r10-stagger-${extraSteers}`);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          onUsageLimitObserved: (cooldown) =>
            cooldownStore.record(cooldown).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  usageLimitObservedCalls += 1;
                }),
              ),
              Effect.andThen(Deferred.succeed(firstCooldownRecorded, undefined)),
              Effect.asVoid,
            ),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [agentScript],
                cwd: input.cwd,
                env: {
                  T3_ROUND7_REQUEST_LOG: requestLog,
                  T3_ROUND7_FIRST_DELAY_MS: "550",
                  T3_ROUND7_DB_PATH: databasePath,
                  T3_ROUND7_ERROR_STEP_ORDINAL: "2",
                  T3_ROUND7_ERROR_STEP_KIND: "429_no_reset",
                  T3_ROUND7_ERROR_STEP_IDX: "1",
                  T3_ROUND7_ERROR_STEP_EMIT_USAGE: "1",
                  T3_ROUND7_ERROR_STEP_WRITE_TRIGGER_FILE: writeTriggerFile,
                  T3_ROUND7_ERROR_STEP_RELEASE_FILE: releaseFile,
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  runtime.handleSessionUpdate((notification) =>
                    Effect.gen(function* () {
                      yield* handler(notification);
                      if (notification.update.sessionUpdate === "available_commands_update") {
                        if (
                          notification.update.availableCommands.some(
                            (command) => command.name === "round7_s1_received",
                          )
                        ) {
                          yield* Deferred.succeed(s1ReceivedOnWire, undefined);
                        }
                        if (
                          notification.update.availableCommands.some(
                            (command) => command.name === "round7_hang_received",
                          )
                        ) {
                          yield* Deferred.succeed(s1ErrorUsageSent, undefined);
                        }
                      }
                    }),
                  ),
                prompt: (payload, promptOptions) =>
                  runtime.prompt(payload, promptOptions).pipe(
                    Effect.tapError((error) =>
                      error._tag === "AcpRequestError" &&
                      error.errorMessage.endsWith("already has an active prompt.")
                        ? Deferred.succeed(busyErrorObserved, undefined).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                    Effect.tap(() => Deferred.succeed(firstPromptFinished, undefined)),
                  ),
              })),
            ),
        });

        const threadId = ThreadId.make(`thread-r10-stagger-${extraSteers}`);
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-r10-stagger-${extraSteers}`),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          session.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event).pipe(Effect.asVoid)),
          ),
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const firstTurn = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: `ORIGINAL_R10_${label}`,
        });
        yield* session.startTurn(firstTurn);
        const runningTurn = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );

        // Enqueue ONLY s1 while original is running; write original's idx=0 step so max(idx)=0.
        yield* session.steerTurn!({
          ...firstTurn,
          providerTurnId: runningTurn.providerTurn.id,
          message: {
            ...firstTurn.message,
            messageId: MessageId.make("msg-r10-s1"),
            text: "STEER_R10_S1",
          },
        });
        yield* Deferred.await(busyErrorObserved);
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* Deferred.await(firstPromptFinished);

        // Retry delivers s1 onto the real wire (NDJSON=[original, s1], max(idx)=0).
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(s1ReceivedOnWire);

        // Staggered enqueue: enqueue s2 (and s3) AFTER s1 is already active on the wire.
        for (let idx = 2; idx <= 1 + extraSteers; idx += 1) {
          yield* session.steerTurn!({
            ...firstTurn,
            providerTurnId: runningTurn.providerTurn.id,
            message: {
              ...firstTurn.message,
              messageId: MessageId.make(`msg-r10-s${idx}`),
              text: `STEER_R10_S${idx}`,
            },
          });
        }

        // Now let s1 write idx=1 step_type=17 (429 without resetAt) and emit usage_update.
        yield* fileSystem.writeFileString(writeTriggerFile, "write");
        yield* Deferred.await(s1ErrorUsageSent);

        // t=11s: 10s silent probe records real AntigravityCooldown once at 11s.
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(firstCooldownRecorded);
        assert.equal(usageLimitObservedCalls, 1);
        assert.equal(
          (yield* cooldownStore.current(instanceId))?.observedAt,
          "1970-01-01T00:00:11.000Z",
        );

        // t=41s (+30s): s1 returns end_turn. s1's precheck must reuse the SAME watcher as the 10s
        // probe, keeping onUsageLimitObserved === 1 and observedAt === 11s (never 41s).
        yield* TestClock.adjust("30 seconds");
        yield* fileSystem.writeFileString(releaseFile, "release");

        const terminal = Option.getOrThrow(
          yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(terminal.status, "failed");
        assert.equal(succeededCalls, 0);
        assert.equal(usageLimitObservedCalls, 1);
        assert.equal(
          (yield* cooldownStore.current(instanceId))?.observedAt,
          "1970-01-01T00:00:11.000Z",
        );

        const wirePrompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string })
          .filter((request) => request.method === "session/prompt");
        assert.equal(wirePrompts.length, 2);

        // Fallback 15m cooldown expires strictly at 11s + 900s = 911s (not 41s + 900s = 941s).
        yield* TestClock.adjust("869 seconds"); // t = 910s
        assert.isNotNull(yield* cooldownStore.current(instanceId));
        yield* TestClock.adjust("1 second"); // t = 911s
        assert.isNull(yield* cooldownStore.current(instanceId));
      }).pipe(Effect.provide(Layer.mergeAll(layerSession, AntigravityCooldown.layer))),
  );

  // regression: closing the runtime scope while waiting on profile MCP cancels waiters with zero prompt.
  it.live("cancels profile MCP wait with zero prompt when runtime scope closes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-agy-scope-close-mcp-",
      });
      yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { slow: { command: "x" } } }),
      );

      let heldResponse: NodeHttp.ServerResponse | undefined;
      const probeEntered = Promise.withResolvers<void>();
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const httpServer = NodeHttp.createServer((_request, response) => {
                heldResponse = response;
                probeEntered.resolve();
              });
              httpServer.listen(0, "127.0.0.1", () => resolve(httpServer));
            }),
        ),
        (httpServer) =>
          Effect.sync(() => {
            httpServer.close();
            httpServer.closeAllConnections();
          }),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

      const calls: Array<string> = [];
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-scope-close-mcp-test"),
        profileDirectory,
        profileMcpWait: { pollInterval: "25 millis", timeout: "10 seconds" },
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: ({ profileMcpLogFile }) =>
          Effect.gen(function* () {
            yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), { recursive: true });
            yield* fileSystem.writeFileString(
              profileMcpLogFile!,
              `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
            );
            return {
              prompt: () =>
                Effect.sync(() => {
                  calls.push("prompt");
                  return { stopReason: "end_turn" as const };
                }),
              cancel: Effect.void,
            } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
          }).pipe(Effect.orDie),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });

      const innerScope = yield* Scope.make();
      const runtime = yield* flavor
        .makeRuntime({
          cwd: profileDirectory,
          onTermination: () => Effect.void,
        } as never)
        .pipe(Effect.provideService(Scope.Scope, innerScope));

      const promptFiber = yield* Effect.forkChild(runtime.prompt({ prompt: [] }), {
        startImmediately: true,
      });
      yield* Effect.promise(() => probeEntered.promise);

      yield* Scope.close(innerScope, Exit.void);
      const result = yield* Fiber.join(promptFiber);
      assert.deepEqual(result, { stopReason: "cancelled" });

      if (heldResponse && !heldResponse.destroyed && !heldResponse.writableEnded) {
        heldResponse.setHeader("Content-Type", "application/json");
        heldResponse.end(
          JSON.stringify({
            states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_READY" }],
          }),
        );
      }
      yield* Effect.yieldNow;
      assert.deepEqual(calls, []);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapterV2 Round 3 concurrency and fail-closed regressions", () => {
  // regression: P1 #3 15m watchdog must re-check promptActivitySeq after async disk/DB probes and
  // rearm if agent_message_chunk or in_progress tool_call arrived while the probe was paused.
  it.effect.each(["agent_message_chunk", "in_progress_tool_call"] as const)(
    "rearms 15m watchdog instead of retiring when %s arrives during paused disk check",
    (midProbeEvent) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-15m-activity-${midProbeEvent}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let succeededCalls = 0;
        let diskChecks = 0;
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const usageSent = yield* Deferred.make<void>();
        const firstCheckDone = yield* Deferred.make<void>();
        const secondCheckPaused = yield* Deferred.make<void>();
        const releaseSecondCheck = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make(`antigravity-15m-${midProbeEvent}`);
        const selfInvocation = yield* resolveSelfInvocation();
        const baseFlavor = makeAntigravityAcpAdapterFlavor({
          instanceId,
          random: crypto,
          fileSystem,
          path,
          host: yield* ProviderHost.ProviderHost,
          selfInvocation,
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) => {
            const runtimeOrdinal = ++runtimeCount;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload, promptOptions) => {
                  if (runtimeOrdinal > 1) return runtime.prompt(payload, promptOptions);
                  return Effect.gen(function* () {
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Working." },
                      },
                    });
                    writePlannerStep(databasePath, 0, { status: 3 });
                    yield* sessionUpdate!({
                      sessionId,
                      update: { sessionUpdate: "usage_update", used: 5000, size: 1048576 },
                    });
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  });
                },
              })),
            );
          },
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            ...baseFlavor,
            outlivingSubagentsAtWork: () =>
              Effect.gen(function* () {
                diskChecks += 1;
                if (diskChecks === 1) {
                  // 10s check sees active subagent on disk.
                  yield* Deferred.succeed(firstCheckDone, undefined);
                  return ["call_child"];
                }
                if (diskChecks === 2) {
                  // 15m watchdog check pauses so test can inject live activity mid-probe.
                  yield* Deferred.succeed(secondCheckPaused, undefined);
                  yield* Deferred.await(releaseSecondCheck);
                  return [];
                }
                return [];
              }),
          },
        });

        const threadId = ThreadId.make(`thread-15m-${midProbeEvent}`);
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-15m-${midProbeEvent}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(usageSent);

        // 10s check sees disk work -> turn stays open.
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(firstCheckDone);
        assert.equal(diskChecks, 1);

        // Advance remaining 890s (total 15m) until second check pauses inside outlivingSubagentsAtWork.
        yield* TestClock.adjust("890 seconds");
        yield* Deferred.await(secondCheckPaused);

        // Deliver fresh activity concurrently while the 15m watchdog holds runtimeCallbackPermit
        // paused inside outlivingSubagentsAtWork (mirroring the transport reader fiber).
        const updateFiber = yield* Effect.forkChild(
          midProbeEvent === "agent_message_chunk"
            ? sessionUpdate!({
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: " More output." },
                },
              })
            : sessionUpdate!({
                sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "call_mid_probe",
                  title: "Running tool",
                  kind: "execute",
                  status: "in_progress",
                },
              }),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;

        // Release the second disk check (returning empty []) and confirm update projected & rearmed.
        yield* Deferred.succeed(releaseSecondCheck, undefined);
        yield* Fiber.join(updateFiber);
        assert.equal(diskChecks, 2);

        // Turn MUST stay open (rearmed): no retirement, no onTurnSucceeded, runtimeCount === 1.
        const blocked = yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(
          Exit.isFailure(blocked),
          "fresh activity arriving during 15m disk probe must keep turn open",
        );
        assert.equal(succeededCalls, 0);
        assert.equal(runtimeCount, 1);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: P2 #5 corrupt read.json alongside a valid MESSAGE_PRIORITY_HIGH wake must fail
  // closed across BOTH 10s silent probe and 15m inactivity watchdog.
  it.effect(
    "blocks 10s and 15m retirement when read.json is corrupt alongside a high-priority wake",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-agy-corrupt-readjson-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);
        const messagesDir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        yield* fileSystem.makeDirectory(messagesDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(messagesDir, "high-1.json"),
          JSON.stringify({
            id: "high-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: `${sessionId}/task-1`,
          }),
        );
        yield* fileSystem.writeFileString(path.join(messagesDir, "read.json"), '{"high-1":tr');

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let succeededCalls = 0;
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const usageSent = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-corrupt-readjson-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) => {
            runtimeCount += 1;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Done." },
                      },
                    });
                    writePlannerStep(databasePath, 0, { status: 3 });
                    yield* sessionUpdate!({
                      sessionId,
                      update: { sessionUpdate: "usage_update", used: 5000, size: 1048576 },
                    });
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  }),
              })),
            );
          },
        });

        const threadId = ThreadId.make("thread-corrupt-readjson");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-corrupt-readjson"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(usageSent);

        yield* TestClock.adjust("10 seconds");
        yield* TestClock.adjust("890 seconds");
        const blocked = yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(
          Exit.isFailure(blocked),
          "corrupt read.json with a high-priority wake must block both 10s and 15m retirement",
        );
        assert.equal(succeededCalls, 0);
        assert.equal(runtimeCount, 1);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: P1 #4 ALIVE unreported detached child without launch message (missing inbox or
  // read.json-only) must still block 10s retirement and skip restart auto-cancel.
  it.effect.each(["missing_inbox", "read_json_only"] as const)(
    "blocks 10s retirement and skips restart cancel for ALIVE child without launch (%s)",
    (inboxState) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-alive-nolaunch-adapter-${inboxState}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const childUuid = "66666666-6666-4666-8666-666666666666";
        const databasePath = path.join(conversations, `${sessionId}.db`);
        const writeJson = (conversationId: string, kind: string, name: string, value: unknown) => {
          const directory = path.join(
            profile,
            "antigravity-acp",
            "brain",
            conversationId,
            ".system_generated",
            kind,
          );
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        };
        yield* writeJson(sessionId, "subagents", `${childUuid}.json`, {
          conversationId: childUuid,
          state: "SUBAGENT_STATE_ALIVE",
        });
        if (inboxState === "read_json_only") {
          yield* writeJson(childUuid, "messages", "read.json", {});
        }

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let succeededCalls = 0;
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const usageSent = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make(`antigravity-alive-nolaunch-${inboxState}`);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) => {
            runtimeCount += 1;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Waiting." },
                      },
                    });
                    writePlannerStep(databasePath, 0, { status: 3 });
                    yield* sessionUpdate!({
                      sessionId,
                      update: { sessionUpdate: "usage_update", used: 5000, size: 1048576 },
                    });
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  }),
              })),
            );
          },
        });

        const threadId = ThreadId.make(`thread-alive-nolaunch-${inboxState}`);
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-alive-nolaunch-${inboxState}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(usageSent);

        yield* TestClock.adjust("10 seconds");
        const blocked = yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(blocked));
        assert.equal(succeededCalls, 0);
        assert.equal(runtimeCount, 1);

        // Resumed session restart continuation must also skip cancel while ALIVE child has no launch.
        const ops: Array<"cancel" | "prompt"> = [];
        const resumeInstanceId = ProviderInstanceId.make(
          `antigravity-alive-nolaunch-resume-${inboxState}`,
        );
        const resumeAdapter = yield* makeAntigravityAdapterV2({
          instanceId: resumeInstanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                cancel: Effect.sync(() => void ops.push("cancel")).pipe(
                  Effect.andThen(runtime.cancel),
                ),
                prompt: (payload, promptOptions) =>
                  Effect.sync(() => void ops.push("prompt")).pipe(
                    Effect.andThen(runtime.prompt(payload, promptOptions)),
                  ),
              })),
            ),
        });
        const resumeThreadId = ThreadId.make(`thread-alive-nolaunch-resume-${inboxState}`);
        const resumeModel = { instanceId: resumeInstanceId, model: "gemini-test-low" } as const;
        const resumeSession = yield* resumeAdapter.openSession({
          threadId: resumeThreadId,
          providerSessionId: ProviderSessionId.make(`session-alive-nolaunch-resume-${inboxState}`),
          initialNativeThreadId: sessionId,
          modelSelection: resumeModel,
          runtimePolicy,
        });
        const resumeEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Effect.forkScoped(
          resumeSession.events.pipe(
            Stream.runForEach((event) => Queue.offer(resumeEvents, event).pipe(Effect.asVoid)),
          ),
        );
        const resumedThread = yield* resumeSession.ensureThread({
          threadId: resumeThreadId,
          modelSelection: resumeModel,
          runtimePolicy,
        });
        yield* resumeSession.startTurn({
          ...makeTurnInput({
            threadId: resumeThreadId,
            providerThread: resumedThread,
            instanceId: resumeInstanceId,
            runtimePolicy,
            modelSelection: resumeModel,
            now,
            ordinal: 1,
          }),
          restartContinuationOfRunId: RunId.make("run:cut-short"),
        });
        const resumedTerminal = Option.getOrThrow(
          yield* Stream.fromQueue(resumeEvents).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        );
        assert.equal(resumedTerminal.status, "completed");
        assert.deepEqual(ops, ["prompt"]);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 4 P1 #2 an inbox exceeding the 256-message cap (257 messages with an unread
  // high-priority wake, with or without corrupt read.json) must fail closed across 10s and 15m.
  it.effect.each(["no_read_json", "corrupt_read_json"] as const)(
    "blocks 10s and 15m retirement when inbox exceeds 256 message files (%s)",
    (receiptMode) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `t3-agy-inbox-overflow-${receiptMode}-`,
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);
        const messagesDir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        yield* fileSystem.makeDirectory(messagesDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(messagesDir, "high-unread.json"),
          JSON.stringify({
            id: "high-unread",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: `${sessionId}/task-1`,
          }),
        );
        for (let index = 0; index < 256; index += 1) {
          yield* fileSystem.writeFileString(
            path.join(messagesDir, `low-${String(index).padStart(3, "0")}.json`),
            JSON.stringify({ id: `low-${index}`, priority: "MESSAGE_PRIORITY_LOW" }),
          );
        }
        if (receiptMode === "corrupt_read_json") {
          yield* fileSystem.writeFileString(path.join(messagesDir, "read.json"), '{"high-unread":');
        }

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let succeededCalls = 0;
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const usageSent = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make(`antigravity-overflow-${receiptMode}`);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          profileDirectory: profile,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          onTurnSucceeded: () =>
            Effect.sync(() => {
              succeededCalls += 1;
            }),
          makeRuntime: (input) => {
            runtimeCount += 1;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Done." },
                      },
                    });
                    writePlannerStep(databasePath, 0, { status: 3 });
                    yield* sessionUpdate!({
                      sessionId,
                      update: { sessionUpdate: "usage_update", used: 5000, size: 1048576 },
                    });
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  }),
              })),
            );
          },
        });

        const threadId = ThreadId.make(`thread-overflow-${receiptMode}`);
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-overflow-${receiptMode}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(usageSent);

        yield* TestClock.adjust("10 seconds");
        yield* TestClock.adjust("890 seconds");
        const blocked = yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(
          Exit.isFailure(blocked),
          "inbox exceeding 256 message files must block both 10s and 15m retirement",
        );
        assert.equal(succeededCalls, 0);
        assert.equal(runtimeCount, 1);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: Round 5 P1 #2 an unread high-priority inbox message exceeding 1 MiB or failing with
  // EBUSY must fail closed across BOTH 10s silent probe and 15m inactivity watchdog.
  it.effect.each(["oversized_over_1mib", "ebusy_unreadable"] as const)(
    "blocks 10s and 15m retirement when an unread inbox message fails (%s)",
    (failureMode) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-mf-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);
        const messagesDir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "messages",
        );
        yield* fileSystem.makeDirectory(messagesDir, { recursive: true });
        const messagePath = path.join(messagesDir, "high-unread.json");
        if (failureMode === "oversized_over_1mib") {
          yield* fileSystem.writeFileString(
            messagePath,
            JSON.stringify({
              id: "high-unread",
              priority: "MESSAGE_PRIORITY_HIGH",
              content: "x".repeat(1_100_000),
            }),
          );
        } else {
          // Use LOW priority so the test ONLY passes if the exclusive lock truly causes EBUSY fail-closed.
          yield* fileSystem.writeFileString(
            messagePath,
            JSON.stringify({
              id: "high-unread",
              priority: "MESSAGE_PRIORITY_LOW",
              sender: `${sessionId}/task-1`,
            }),
          );
        }

        const lockExclusivelyScoped = (targetPath: string) =>
          Effect.acquireRelease(
            Effect.promise(async () => {
              if (HostProcess.Platform.defaultValue() === "win32") {
                const winLockPath = targetPath.startsWith("\\\\?\\")
                  ? targetPath
                  : `\\\\?\\${targetPath}`;
                const child = NodeChildProcess.spawn(
                  "powershell.exe",
                  [
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "$ErrorActionPreference = 'Stop'; $s = [System.IO.File]::Open($env:T3_LOCK_FILE, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [System.Threading.Thread]::Sleep(60000); $s.Dispose()",
                  ],
                  {
                    env: { ...process.env, T3_LOCK_FILE: winLockPath },
                    stdio: ["ignore", "pipe", "pipe"],
                  },
                );
                await new Promise<void>((resolve, reject) => {
                  let out = "";
                  let err = "";
                  child.stdout.on("data", (chunk: Buffer) => {
                    out += chunk.toString("utf8");
                    if (out.includes("LOCKED")) resolve();
                  });
                  child.stderr.on("data", (chunk: Buffer) => {
                    err += chunk.toString("utf8");
                  });
                  child.once("error", reject);
                  child.once("exit", (code) => {
                    if (!out.includes("LOCKED")) {
                      reject(
                        new Error(`Exclusive lock helper exited early with code ${code}: ${err}`),
                      );
                    }
                  });
                });
                return async () => {
                  await new Promise<void>((resolve) => {
                    if (child.exitCode !== null || child.killed) {
                      resolve();
                      return;
                    }
                    child.once("exit", () => resolve());
                    child.kill();
                  });
                };
              }
              await NodeFSP.chmod(targetPath, 0o000);
              return async () => {
                await NodeFSP.chmod(targetPath, 0o600).catch(() => undefined);
              };
            }),
            (release) => Effect.promise(release),
          );

        if (failureMode === "ebusy_unreadable") {
          yield* lockExclusivelyScoped(messagePath);
        }

        yield* Effect.gen(function* () {
          type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
          let runtimeCount = 0;
          let succeededCalls = 0;
          let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
          const usageSent = yield* Deferred.make<void>();
          const instanceId = ProviderInstanceId.make(`antigravity-msgfail-${failureMode}`);
          const adapter = yield* makeAntigravityAdapterV2({
            instanceId,
            selfInvocation: yield* resolveSelfInvocation(),
            profileDirectory: profile,
            withProcess: (_stop, task) => task,
            defaultModel: Effect.undefined,
            onTurnSucceeded: () =>
              Effect.sync(() => {
                succeededCalls += 1;
              }),
            makeRuntime: (input) => {
              runtimeCount += 1;
              return makeAntigravityAcpRuntime({
                ...input,
                childProcessSpawner,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  cwd: input.cwd,
                  env: { T3_ACP_ANTIGRAVITY: "1" },
                },
              }).pipe(
                Effect.provideService(SecureRandom.SecureRandom, crypto),
                Effect.map((runtime): RuntimeService => ({
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdate = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  prompt: (_payload, promptOptions) =>
                    Effect.gen(function* () {
                      if (promptOptions?.dispatched) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      yield* sessionUpdate!({
                        sessionId,
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "Done." },
                        },
                      });
                      writePlannerStep(databasePath, 0, { status: 3 });
                      yield* sessionUpdate!({
                        sessionId,
                        update: { sessionUpdate: "usage_update", used: 5000, size: 1048576 },
                      });
                      yield* Deferred.succeed(usageSent, undefined);
                      return yield* Effect.never;
                    }),
                })),
              );
            },
          });

          const threadId = ThreadId.make(`thread-msgfail-${failureMode}`);
          const modelSelection = { instanceId, model: "gemini-test-low" } as const;
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const session = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`session-msgfail-${failureMode}`),
            modelSelection,
            runtimePolicy,
          });
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const now = yield* DateTime.now;
          yield* session.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal: 1,
            }),
          );
          yield* Deferred.await(usageSent);

          yield* TestClock.adjust("10 seconds");
          yield* TestClock.adjust("890 seconds");
          const blocked = yield* session
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                modelSelection,
                now,
                ordinal: 2,
              }),
            )
            .pipe(Effect.exit);
          assert.isTrue(
            Exit.isFailure(blocked),
            `unread inbox failure (${failureMode}) must block both 10s and 15m retirement`,
          );
          assert.equal(succeededCalls, 0);
          assert.equal(runtimeCount, 1);
        });
      }).pipe(Effect.provide(layerSession)),
  );
});

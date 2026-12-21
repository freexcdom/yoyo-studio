import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CodexSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { copySnapshotProvenance } from "@t3tools/provider-core/server/driver";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";

import {
  getPromptControlledTraits,
  getTraitSelectChange,
} from "../../../../packages/client-runtime/src/modelTraits.ts";
import { buildCodexTurnStartParams } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";

import {
  applyPreferredCodexDefaultModel,
  checkCodexProviderStatus,
  CODEX_CATALOG_REFRESH_TIMEOUT_MS,
  codexCustomEndpoint,
  codexDefaultReasoningEffortOverride,
  codexDefaultServiceTierOverride,
  codexRoutesSpendNativeQuota,
  makeCodexSkillsProbe,
  mapCodexModelCapabilities,
  readEnvCaseInsensitive,
  resolveCodexModelsCacheHome,
  sameCodexHomePath,
  shouldRefreshCodexProviderOnInterval,
} from "./CodexProvider.ts";

function makeFakeCodexAppServers() {
  const helpers: Array<{
    readonly codexHome: unknown;
    readonly crash: Effect.Effect<void>;
    readonly requests: Array<unknown>;
    closed: boolean;
  }> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const crash = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      const helper = {
        codexHome: command._tag === "StandardCommand" ? command.options.env?.CODEX_HOME : undefined,
        crash,
        requests: [] as Array<unknown>,
        closed: false,
      };
      helpers.push(helper);
      yield* Effect.addFinalizer(() => Effect.sync(() => (helper.closed = true)));
      const respond = (id: unknown, result: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_000 + helpers.length),
        exitCode: Deferred.await(exited),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => crash,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => {
              const frame = JSON.parse(line) as {
                readonly id?: number;
                readonly method: string;
                readonly params?: { readonly cwds: ReadonlyArray<string> };
              };
              if (frame.id === undefined) return Effect.void;
              if (frame.method === "initialize") {
                return respond(frame.id, {
                  codexHome: "/codex-home",
                  platformFamily: "unix",
                  platformOs: "linux",
                  userAgent: "codex/0.0.0",
                });
              }
              helper.requests.push(frame.params);
              return respond(frame.id, {
                data: (frame.params?.cwds ?? []).map((cwd) => ({
                  cwd,
                  errors: [],
                  skills: [
                    {
                      name: `skill-in-${cwd}`,
                      path: `${cwd}/SKILL.md`,
                      enabled: true,
                      description: "",
                      scope: "repo",
                    },
                  ],
                })),
              });
            },
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { helpers, spawner };
}

it.effect("reuses one Codex skills helper per launch until it idles out", () =>
  Effect.gen(function* () {
    const { helpers, spawner } = makeFakeCodexAppServers();
    const providerScope = yield* Scope.make();
    const probe = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Scope.provide(providerScope),
    );
    const read = (cwd: string, homePath = "/home-a") =>
      probe({ binaryPath: "codex", homePath, cwd, environment: {} }).pipe(
        Effect.map((skills) => skills.map((skill) => skill.name)),
      );

    assert.deepStrictEqual(yield* read("/alpha"), ["skill-in-/alpha"]);
    assert.deepStrictEqual(yield* read("/beta"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 1);
    assert.deepStrictEqual(helpers[0]!.requests, [
      { cwds: ["/alpha"], forceReload: true },
      { cwds: ["/beta"], forceReload: true },
    ]);

    // Another home is another launch identity; the previous helper retires at once.
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 2);
    assert.strictEqual(helpers[0]!.closed, true);
    assert.strictEqual(helpers[1]!.codexHome, "/home-b");

    // A helper that exits is replaced within the same read.
    yield* helpers[1]!.crash;
    assert.deepStrictEqual(yield* read("/beta", "/home-b"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 3);

    yield* TestClock.adjust("29 seconds");
    assert.strictEqual(helpers[2]!.closed, false);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(helpers[2]!.closed, true);
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 4);

    yield* Scope.close(providerScope, Exit.void);
    assert.strictEqual(helpers[3]!.closed, true);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);

it("maps current Codex model capability fields", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: [],
    defaultReasoningEffort: "super-high",
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] },
    defaultServiceTier: "flex",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "Lower latency responses.",
      },
      {
        id: "flex",
        name: "Flex",
        description: "Lower-cost asynchronous routing.",
      },
    ],
    supportedReasoningEfforts: [
      {
        description: "Maximum reasoning",
        reasoningEffort: "super-high",
      },
    ],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [{ id: "super-high", label: "super-high", isDefault: true }],
      currentValue: "super-high",
    },
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard" },
        {
          id: "priority",
          label: "Fast",
          description: "Lower latency responses.",
        },
        {
          id: "flex",
          label: "Flex",
          description: "Lower-cost asynchronous routing.",
          isDefault: true,
        },
      ],
      currentValue: "flex",
    },
    {
      id: "cyberAccessProgram",
      label: "Cyber Access",
      type: "select",
      options: [
        { id: "standard", label: "Standard", isDefault: true },
        { id: "daybreakBlue", label: "Daybreak Blue" },
      ],
      currentValue: "standard",
    },
  ]);
});

it("uses standard routing when the catalog has no default service tier", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: ["fast"],
    defaultReasoningEffort: "medium",
    defaultServiceTier: null,
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "1.5x speed, increased usage",
      },
      {
        id: "ultrafast",
        name: "Ultrafast",
        description: "The fastest available responses for latency-sensitive work.",
      },
    ],
    supportedReasoningEfforts: [],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard", isDefault: true },
        {
          id: "priority",
          label: "Fast",
          description: "1.5x speed, increased usage",
        },
        {
          id: "ultrafast",
          label: "Ultrafast",
          description: "Even faster, more expensive",
        },
      ],
      currentValue: "default",
    },
  ]);
});

it("elevates gpt-6 series Codex defaults to high reasoning and standard service tier without locking manual choices", () => {
  for (const { slug, defaultReasoningEffort, defaultServiceTier } of [
    { slug: "gpt-6.2-sol", defaultReasoningEffort: "low", defaultServiceTier: "priority" },
    { slug: "gpt-6.2-astra", defaultReasoningEffort: "low", defaultServiceTier: null },
    { slug: "gpt-6.1-sol", defaultReasoningEffort: "low", defaultServiceTier: "priority" },
    { slug: "gpt-6-sol", defaultReasoningEffort: "medium", defaultServiceTier: null },
    { slug: "gpt-6-astra", defaultReasoningEffort: "medium", defaultServiceTier: "priority" },
    { slug: "openai.gpt-6.2-sol", defaultReasoningEffort: "low", defaultServiceTier: "priority" },
  ] as const) {
    assert.strictEqual(codexDefaultReasoningEffortOverride(slug), "high");
    assert.strictEqual(codexDefaultServiceTierOverride(slug), "default");

    const capabilities = mapCodexModelCapabilities({
      additionalSpeedTiers: [],
      defaultReasoningEffort,
      defaultServiceTier,
      description: "GPT-6 model",
      displayName: slug,
      hidden: false,
      id: slug,
      isDefault: false,
      model: slug,
      serviceTiers: [
        { id: "priority", name: "Fast", description: "1.5x speed" },
        { id: "ultrafast", name: "Ultrafast", description: "Fastest" },
      ],
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"].map(
        (reasoningEffort) => ({ reasoningEffort, description: reasoningEffort }),
      ),
    });

    const reasoning = capabilities.optionDescriptors?.find((d) => d.id === "reasoningEffort");
    assert.strictEqual(reasoning?.type, "select");
    if (reasoning?.type === "select") {
      assert.strictEqual(reasoning.currentValue, "high");
      assert.deepStrictEqual(
        reasoning.options.map((o) => ({ id: o.id, isDefault: o.isDefault })),
        [
          { id: "low", isDefault: undefined },
          { id: "medium", isDefault: undefined },
          { id: "high", isDefault: true },
          { id: "xhigh", isDefault: undefined },
          { id: "max", isDefault: undefined },
        ],
      );
    }

    const tier = capabilities.optionDescriptors?.find((d) => d.id === "serviceTier");
    assert.strictEqual(tier?.type, "select");
    if (tier?.type === "select") {
      assert.strictEqual(tier.currentValue, "default");
      assert.deepStrictEqual(
        tier.options.map((o) => ({ id: o.id, isDefault: o.isDefault })),
        [
          { id: "default", isDefault: true },
          { id: "priority", isDefault: undefined },
          { id: "ultrafast", isDefault: undefined },
        ],
      );
    }
  }
});

it("falls back to the catalog default effort when a gpt-6 model does not support high", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: [],
    defaultReasoningEffort: "medium",
    defaultServiceTier: "priority",
    description: "Special model",
    displayName: "GPT-6 Mini",
    hidden: false,
    id: "gpt-6-mini",
    isDefault: false,
    model: "gpt-6-mini",
    serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }],
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Low" },
      { reasoningEffort: "medium", description: "Medium" },
    ],
  });

  const reasoning = capabilities.optionDescriptors?.find((d) => d.id === "reasoningEffort");
  assert.strictEqual(reasoning?.type, "select");
  if (reasoning?.type === "select") {
    assert.strictEqual(reasoning.currentValue, "medium");
    assert.deepStrictEqual(
      reasoning.options.filter((o) => o.isDefault).map((o) => o.id),
      ["medium"],
    );
  }

  const tier = capabilities.optionDescriptors?.find((d) => d.id === "serviceTier");
  assert.strictEqual(tier?.type, "select");
  if (tier?.type === "select") {
    assert.strictEqual(tier.currentValue, "default");
  }
});

it("preserves non-gpt-6 Codex catalog defaults untouched", () => {
  assert.strictEqual(codexDefaultReasoningEffortOverride("gpt-5.4"), undefined);
  assert.strictEqual(codexDefaultServiceTierOverride("gpt-5.4"), undefined);
  assert.strictEqual(codexDefaultReasoningEffortOverride("gpt-60-future"), undefined);

  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: [],
    defaultReasoningEffort: "low",
    defaultServiceTier: "priority",
    description: "GPT-5.4",
    displayName: "GPT-5.4",
    hidden: false,
    id: "gpt-5.4",
    isDefault: false,
    model: "gpt-5.4",
    serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }],
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Low" },
      { reasoningEffort: "high", description: "High" },
    ],
  });

  const reasoning = capabilities.optionDescriptors?.find((d) => d.id === "reasoningEffort");
  assert.strictEqual(reasoning?.type, "select");
  if (reasoning?.type === "select") {
    assert.strictEqual(reasoning.currentValue, "low");
  }
  const tier = capabilities.optionDescriptors?.find((d) => d.id === "serviceTier");
  assert.strictEqual(tier?.type, "select");
  if (tier?.type === "select") {
    assert.strictEqual(tier.currentValue, "priority");
  }
});

it("marks the most preferred available model as default", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-terra", name: "GPT-5.6-Terra", isCustom: false, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(
    models.map((model) => ({ slug: model.slug, isDefault: model.isDefault })),
    [
      { slug: "gpt-5.6-terra", isDefault: true },
      { slug: "gpt-5.4", isDefault: undefined },
    ],
  );
});

it("ranks qualified Codex models while preserving their wire ids", () => {
  const models = applyPreferredCodexDefaultModel([
    {
      slug: "openai.gpt-5.6-luna",
      name: "Luna",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
    { slug: "openai.gpt-5.6-sol", name: "Sol", isCustom: false, capabilities: null },
  ]);
  assert.deepStrictEqual(
    models.filter((model) => model.isDefault).map((model) => model.slug),
    ["openai.gpt-5.6-sol"],
  );
});

it("ignores custom models that shadow a preferred slug", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-sol", name: "gpt-5.6-sol", isCustom: true, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(models.find((model) => model.isDefault)?.slug, "gpt-5.4");
});

it("refreshes on the interval only for recovery or a failed usage probe", () => {
  const checkedAt = "2026-12-18T00:00:00.000Z";
  const ready: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    skills: [],
    slashCommands: [],
  };
  const probeFailed = makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  const cases = [
    ["ready without usage limits", ready, false],
    ["ready with usage limits", { ...ready, usageLimits: { checkedAt, windows: [] } }, false],
    ["ready with unsupported usage limits", { ...ready, usageLimits: unsupported }, false],
    ["ready with a failed usage probe", { ...ready, usageLimits: probeFailed }, true],
    ["error with unknown auth", { ...ready, status: "error", auth: { status: "unknown" } }, true],
    ["warning with authenticated auth", { ...ready, status: "warning" }, true],
    [
      "signed out with a failed usage probe",
      { ...ready, status: "error", auth: { status: "unauthenticated" }, usageLimits: probeFailed },
      false,
    ],
  ] satisfies ReadonlyArray<readonly [string, ServerProvider, boolean]>;
  for (const [name, snapshot, expected] of cases) {
    assert.strictEqual(shouldRefreshCodexProviderOnInterval(snapshot), expected, name);
  }
});

it("reports native quota only for an OpenAI login on a native route", () => {
  const chatgpt = { type: "chatgpt", email: "a@example.com", planType: "pro" } as const;
  const hub = {
    model_provider: "hub",
    model_providers: { hub: { base_url: "https://hub.example.com/v1" } },
  };
  const cases = [
    ["default route", chatgpt, true, {}, true],
    ["openai base url", chatgpt, true, { openai_base_url: "https://chatgpt.com/x" }, true],
    ["openai proxy url", chatgpt, true, { openai_base_url: "https://proxy.example.com" }, false],
    ["custom provider", chatgpt, true, hub, false],
    ["unknown provider id", chatgpt, true, { model_provider: "missing" }, false],
    ["unreadable config", chatgpt, true, null, false],
    ["login not required", chatgpt, false, {}, false],
    ["api key", { type: "apiKey" }, true, {}, false],
  ] as const;
  for (const [name, account, requiresOpenaiAuth, config, expected] of cases) {
    assert.strictEqual(
      codexRoutesSpendNativeQuota({ account, requiresOpenaiAuth }, config),
      expected,
      name,
    );
  }
  // The custom endpoint is what a usage-limit hub is matched against.
  assert.strictEqual(codexCustomEndpoint(hub), "https://hub.example.com");
  assert.strictEqual(
    codexCustomEndpoint({ openai_base_url: "http://127.0.0.1:8317/v1" }),
    "http://127.0.0.1:8317",
  );
  assert.strictEqual(codexCustomEndpoint({ openai_base_url: "https://chatgpt.com/x" }), undefined);
  assert.strictEqual(codexCustomEndpoint({}), undefined);
});

it.effect(
  "resolves Codex models_cache home across Windows defaults, custom homePath, env variants, and verbatim paths",
  () =>
    Effect.gen(function* () {
      const winPath = yield* Path.Path;
      const winHome = "C:\\Users\\alice";

      assert.strictEqual(
        readEnvCaseInsensitive({ codex_home: "D:\\CustomCodex" }, "CODEX_HOME"),
        "D:\\CustomCodex",
      );
      assert.strictEqual(
        readEnvCaseInsensitive({ codex_home: "D:\\Lower", CODEX_HOME: "D:\\Exact" }, "CODEX_HOME"),
        "D:\\Exact",
      );

      // Default Windows ~/.codex fallback
      assert.strictEqual(
        resolveCodexModelsCacheHome({
          environment: {},
          homeDirectory: winHome,
          path: winPath,
        }),
        "C:\\Users\\alice\\.codex",
      );

      // Lowercase Windows env var with ~ expansion
      assert.strictEqual(
        resolveCodexModelsCacheHome({
          environment: { codex_home: "~/work-codex" },
          homeDirectory: winHome,
          path: winPath,
        }),
        "C:\\Users\\alice\\work-codex",
      );

      // Custom homePath overrides CODEX_HOME env
      assert.strictEqual(
        resolveCodexModelsCacheHome({
          homePath: "  ~/custom-home  ",
          environment: { CODEX_HOME: "D:\\EnvCodex" },
          homeDirectory: winHome,
          path: winPath,
        }),
        "C:\\Users\\alice\\custom-home",
      );

      // Blank initialize.codexHome falls back cleanly to custom homePath
      assert.strictEqual(
        resolveCodexModelsCacheHome({
          initializeCodexHome: "   ",
          homePath: "C:\\Users\\alice\\.t3\\managed\\codex-1",
          environment: { CODEX_HOME: "D:\\EnvCodex" },
          homeDirectory: winHome,
          path: winPath,
        }),
        "C:\\Users\\alice\\.t3\\managed\\codex-1",
      );

      // Windows verbatim \\?\ path from initialize.codexHome is preserved intact
      assert.strictEqual(
        resolveCodexModelsCacheHome({
          initializeCodexHome: "\\\\?\\C:\\Users\\alice\\.codex",
          homePath: "D:\\Ignored",
          environment: { CODEX_HOME: "D:\\EnvIgnored" },
          homeDirectory: winHome,
          path: winPath,
        }),
        "\\\\?\\C:\\Users\\alice\\.codex",
      );

      // Equivalent Windows drive & UNC paths (including verbatim \\?\ and \\?\UNC\) compare equal.
      assert.strictEqual(
        sameCodexHomePath("\\\\?\\C:\\Users\\alice\\.codex\\", "C:\\Users\\Alice\\.codex", "win32"),
        true,
      );
      assert.strictEqual(
        sameCodexHomePath(
          "\\\\?\\UNC\\fileserver\\share\\codex\\",
          "\\\\fileserver\\share\\codex",
          "win32",
        ),
        true,
      );
      assert.strictEqual(
        sameCodexHomePath(
          "\\\\?\\unc\\FileServer\\Share\\Codex",
          "//fileserver/share/codex/",
          "win32",
        ),
        true,
      );
      assert.strictEqual(
        sameCodexHomePath(
          "\\\\?\\UNC\\serverA\\share\\codex",
          "\\\\serverB\\share\\codex",
          "win32",
        ),
        false,
      );
    }).pipe(Effect.provide(NodePath.layerWin32)),
);

function makeFakeCodexCatalogModel(slug: string, displayName: string, isDefault = false) {
  return {
    id: slug,
    model: slug,
    displayName,
    description: `${displayName} model`,
    hidden: false,
    isDefault,
    defaultReasoningEffort: "medium",
    defaultServiceTier: null as string | null,
    supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Balanced" }],
    additionalSpeedTiers: [] as Array<string>,
    serviceTiers: [] as Array<{
      readonly id: string;
      readonly name: string;
      readonly description: string;
    }>,
  };
}

type FakeCodexListResponse =
  | ReadonlyArray<ReturnType<typeof makeFakeCodexCatalogModel>>
  | { readonly error: { readonly code: number; readonly message: string } };

function makeFakeCodexProbeSpawner(options: {
  readonly codexHome: string;
  readonly email?: string;
  readonly accountId?: string | null;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly failConfigRead?: boolean;
  readonly listResponses: ReadonlyArray<FakeCodexListResponse>;
  readonly onInitialize?: () => Effect.Effect<void>;
}) {
  let listCalls = 0;
  const spawner = ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const close = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      const respond = (id: unknown, result: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
      const respondError = (
        id: unknown,
        error: { readonly code: number; readonly message: string },
      ) => Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, error })}\n`));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(901_000_000),
        exitCode: Deferred.await(exited),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => close,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => {
              const frame = JSON.parse(line) as {
                readonly id?: number;
                readonly method: string;
              };
              if (frame.id === undefined) return Effect.void;
              switch (frame.method) {
                case "initialize":
                  return (options.onInitialize ? options.onInitialize() : Effect.void).pipe(
                    Effect.andThen(
                      respond(frame.id, {
                        codexHome: options.codexHome,
                        platformFamily: "windows",
                        platformOs: "windows",
                        userAgent: "codex/0.171.0",
                      }),
                    ),
                  );
                case "account/read":
                  return respond(frame.id, {
                    account: {
                      type: "chatgpt",
                      email: options.email ?? "boss@example.com",
                      planType: "pro",
                    },
                    requiresOpenaiAuth: true,
                  });
                case "skills/list":
                  return respond(frame.id, { data: [] });
                case "config/read":
                  return options.failConfigRead
                    ? respondError(frame.id, { code: -32000, message: "config read failed" })
                    : respond(frame.id, { config: options.config ?? {}, origins: {} });
                case "account/rateLimits/read":
                  return respond(frame.id, {
                    accountId: options.accountId === undefined ? "ws-1" : options.accountId,
                    rateLimits: {
                      limitId: "codex",
                      planType: "pro",
                      primary: null,
                      secondary: null,
                    },
                    rateLimitsByLimitId: null,
                    rateLimitResetCredits: null,
                  });
                case "model/list": {
                  const index = Math.min(listCalls, options.listResponses.length - 1);
                  listCalls += 1;
                  const entry = options.listResponses[index];
                  if (entry && !Array.isArray(entry) && "error" in entry) {
                    return respondError(frame.id, entry.error);
                  }
                  return respond(frame.id, {
                    data: entry ?? [],
                    nextCursor: null,
                  });
                }
                default:
                  return respond(frame.id, {});
              }
            },
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return {
    spawner,
    getListCalls: () => listCalls,
  };
}

const defaultCodexTestSettings = Schema.decodeSync(CodexSettings)({});
const staleCliModel = makeFakeCodexCatalogModel("gpt-5.4", "GPT-5.4", true);
const solModel = makeFakeCodexCatalogModel("gpt-6.2-sol", "GPT-6.2-Sol", false);

function makeInMemoryModelsCacheFs(initialContent: string) {
  let content = initialContent;
  let readCount = 0;
  let onSecondRead: (() => void) | undefined;
  return {
    setContent: (next: string) => {
      content = next;
    },
    waitForPollRead: () =>
      Effect.callback<void>((resume) => {
        if (readCount >= 2) {
          resume(Effect.void);
          return;
        }
        onSecondRead = () => resume(Effect.void);
      }),
    wrap: (baseFs: FileSystem.FileSystem): FileSystem.FileSystem => ({
      ...baseFs,
      readFileString: (filePath, encoding) => {
        if (filePath.endsWith("models_cache.json")) {
          return Effect.sync(() => {
            readCount += 1;
            if (readCount >= 2 && onSecondRead) {
              const notify = onSecondRead;
              onSecondRead = undefined;
              notify();
            }
            return content;
          });
        }
        return baseFs.readFileString(filePath, encoding);
      },
    }),
  };
}

it.effect(
  "waits up to CODEX_CATALOG_REFRESH_TIMEOUT_MS (10s) so slow 5s catalog refreshes still surface gpt-6.2-sol",
  () =>
    Effect.gen(function* () {
      assert.strictEqual(CODEX_CATALOG_REFRESH_TIMEOUT_MS, 10_000);
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      const cacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T13:59:00.000000000Z" }),
      );
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      const { spawner, getListCalls } = makeFakeCodexProbeSpawner({
        codexHome,
        listResponses: [[staleCliModel], [solModel, staleCliModel]],
      });

      const probeFiber = yield* checkCodexProviderStatus(
        { ...defaultCodexTestSettings, homePath: codexHome },
        undefined,
        {},
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, cacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );

      // Wait until the catalog-refresh poll loop reads models_cache.json at least once after model/list.
      yield* cacheFs.waitForPollRead();
      // Advance 5 seconds (> old 3s timeout, well within new 10s window), then write refreshed cache with nanosecond precision.
      yield* TestClock.adjust("5 seconds");
      cacheFs.setContent(JSON.stringify({ fetched_at: "2026-11-29T14:00:05.772558600Z" }));
      yield* TestClock.adjust("200 millis");

      const status = yield* Fiber.join(probeFiber);
      assert.strictEqual(status.status, "ready");
      assert.strictEqual(getListCalls(), 2);
      assert.deepStrictEqual(
        status.models.map((model) => model.slug),
        ["gpt-6.2-sol", "gpt-5.4"],
      );
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect(
  "performs a final model/list after catalog refresh poll timeout and respects probe deadlineMs",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      // Case 1: models_cache.json never changes over 10s (e.g. HTTP 304) -> final model/list still runs and picks up gpt-6.2-sol.
      const cacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T13:00:00.000Z" }),
      );
      const { spawner, getListCalls } = makeFakeCodexProbeSpawner({
        codexHome,
        listResponses: [[staleCliModel], [solModel, staleCliModel]],
      });
      const probeFiber = yield* checkCodexProviderStatus(
        { ...defaultCodexTestSettings, homePath: codexHome },
        undefined,
        {},
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, cacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );

      yield* cacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const status = yield* Fiber.join(probeFiber);
      assert.strictEqual(status.status, "ready");
      assert.strictEqual(getListCalls(), 2);
      assert.deepStrictEqual(
        status.models.map((model) => model.slug),
        ["gpt-6.2-sol", "gpt-5.4"],
      );

      // Case 2: slow initialize consumes 15s of the 20s probe budget -> poll is capped at 4s by deadlineMs instead of tripping the outer 20s timeout.
      const slowCacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T13:00:00.000Z" }),
      );
      const initStarted = yield* Deferred.make<void>();
      const releaseInit = yield* Deferred.make<void>();
      const slowSpawner = makeFakeCodexProbeSpawner({
        codexHome,
        listResponses: [[staleCliModel], [solModel, staleCliModel]],
        onInitialize: () =>
          Deferred.succeed(initStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseInit)),
          ),
      });
      const slowFiber = yield* checkCodexProviderStatus(
        { ...defaultCodexTestSettings, homePath: codexHome },
        undefined,
        {},
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, slowCacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, slowSpawner.spawner),
        Effect.forkChild,
      );

      yield* Deferred.await(initStarted);
      yield* TestClock.adjust("15 seconds");
      yield* Deferred.succeed(releaseInit, undefined);
      yield* slowCacheFs.waitForPollRead();
      yield* TestClock.adjust("4750 millis");
      const slowStatus = yield* Fiber.join(slowFiber);
      assert.strictEqual(slowStatus.status, "ready");
      assert.deepStrictEqual(
        slowStatus.models.map((model) => model.slug),
        ["gpt-5.4"],
      );
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect(
  "preserves gpt-6.2-sol from previousSnapshot on catalog refresh timeout only for the same account",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      const previousSnapshot = {
        enabled: true,
        installed: true,
        auth: {
          status: "authenticated" as const,
          type: "chatgpt",
          email: "boss@example.com",
          workspaceId: "ws-1",
        },
        models: [
          { slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", isCustom: false, capabilities: null },
          { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
        ],
      };

      // Same account + catalog refresh times out with only stale gpt-5.4 -> keeps gpt-6.2-sol.
      const sameCacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T13:00:00.000Z" }),
      );
      const sameAccountSpawner = makeFakeCodexProbeSpawner({
        codexHome,
        email: "boss@example.com",
        listResponses: [[staleCliModel], [staleCliModel]],
      });
      const sameFiber = yield* checkCodexProviderStatus(
        { ...defaultCodexTestSettings, homePath: codexHome },
        undefined,
        {},
        undefined,
        previousSnapshot,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, sameCacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sameAccountSpawner.spawner),
        Effect.forkChild,
      );
      yield* sameCacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const sameStatus = yield* Fiber.join(sameFiber);
      assert.strictEqual(sameStatus.status, "ready");
      assert.deepStrictEqual(
        sameStatus.models.map((model) => model.slug),
        ["gpt-5.4", "gpt-6.2-sol"],
      );

      // Different account + catalog refresh times out -> must NOT carry over previous account's gpt-6.2-sol.
      const otherCacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T13:00:00.000Z" }),
      );
      const otherAccountSpawner = makeFakeCodexProbeSpawner({
        codexHome,
        email: "other@example.com",
        listResponses: [[staleCliModel], [staleCliModel]],
      });
      const otherFiber = yield* checkCodexProviderStatus(
        { ...defaultCodexTestSettings, homePath: codexHome },
        undefined,
        {},
        undefined,
        previousSnapshot,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, otherCacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, otherAccountSpawner.spawner),
        Effect.forkChild,
      );
      yield* otherCacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const otherStatus = yield* Fiber.join(otherFiber);
      assert.strictEqual(otherStatus.status, "ready");
      assert.deepStrictEqual(
        otherStatus.models.map((model) => model.slug),
        ["gpt-5.4"],
      );
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect(
  "waits for a changed models_cache fetched_at stamp when pre-spawn timestamp is ahead of clock",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      // Pre-spawn stamp is ahead of current wall clock (e.g. NTP stepped clock backward).
      const cacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T14:05:00.000Z" }),
      );
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      const { spawner, getListCalls } = makeFakeCodexProbeSpawner({
        codexHome,
        listResponses: [[staleCliModel], [solModel, staleCliModel]],
      });

      const probeFiber = yield* checkCodexProviderStatus(
        { ...defaultCodexTestSettings, homePath: codexHome },
        undefined,
        {},
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, cacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );

      yield* cacheFs.waitForPollRead();
      // After 1s with unchanged future stamp, probe must still be waiting (only 1 list call so far).
      yield* TestClock.adjust("1 second");
      assert.strictEqual(getListCalls(), 1);

      // App-server writes the new stamp -> polling detects change and runs second model/list.
      cacheFs.setContent(JSON.stringify({ fetched_at: "2026-11-29T14:00:01.500Z" }));
      yield* TestClock.adjust("200 millis");

      const status = yield* Fiber.join(probeFiber);
      assert.strictEqual(getListCalls(), 2);
      assert.deepStrictEqual(
        status.models.map((model) => model.slug),
        ["gpt-6.2-sol", "gpt-5.4"],
      );
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect(
  "keeps the initial model/list catalog when the fallback model/list RPC fails after refresh timeout",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      const cacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T13:00:00.000Z" }),
      );
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      const { spawner, getListCalls } = makeFakeCodexProbeSpawner({
        codexHome,
        listResponses: [
          [staleCliModel],
          { error: { code: -32000, message: "transient RPC error" } },
        ],
      });

      const probeFiber = yield* checkCodexProviderStatus(
        { ...defaultCodexTestSettings, homePath: codexHome },
        undefined,
        {},
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, cacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );

      yield* cacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const status = yield* Fiber.join(probeFiber);
      assert.strictEqual(status.status, "ready");
      assert.strictEqual(getListCalls(), 2);
      assert.deepStrictEqual(
        status.models.map((model) => model.slug),
        ["gpt-5.4"],
      );
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect(
  "rejects model retention on catalog refresh timeout when workspaceId becomes missing for the same email",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      const cacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T13:00:00.000Z" }),
      );
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      const previousSnapshot = {
        enabled: true,
        installed: true,
        auth: {
          status: "authenticated" as const,
          type: "chatgpt",
          email: "boss@example.com",
          workspaceId: "ws-1",
        },
        models: [
          { slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", isCustom: false, capabilities: null },
          { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
        ],
      };

      const { spawner } = makeFakeCodexProbeSpawner({
        codexHome,
        email: "boss@example.com",
        accountId: null,
        listResponses: [[staleCliModel], [staleCliModel]],
      });

      const probeFiber = yield* checkCodexProviderStatus(
        { ...defaultCodexTestSettings, homePath: codexHome },
        undefined,
        {},
        undefined,
        previousSnapshot,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, cacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );

      yield* cacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const status = yield* Fiber.join(probeFiber);
      assert.strictEqual(status.status, "ready");
      assert.deepStrictEqual(
        status.models.map((model) => model.slug),
        ["gpt-5.4"],
      );
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect(
  "does not retain previous models when config/read fails and the active endpoint could not be verified",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      const cacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T13:00:00.000Z" }),
      );
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      const previousSnapshot = {
        enabled: true,
        installed: true,
        auth: {
          status: "authenticated" as const,
          type: "chatgpt",
          email: "boss@example.com",
        },
        models: [
          { slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", isCustom: false, capabilities: null },
          { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
        ],
      };

      const { spawner } = makeFakeCodexProbeSpawner({
        codexHome,
        email: "boss@example.com",
        failConfigRead: true,
        listResponses: [[staleCliModel], [staleCliModel]],
      });

      const probeFiber = yield* checkCodexProviderStatus(
        { ...defaultCodexTestSettings, homePath: codexHome },
        undefined,
        {},
        undefined,
        previousSnapshot,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, cacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );

      yield* cacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const status = yield* Fiber.join(probeFiber);
      assert.strictEqual(status.status, "ready");
      assert.deepStrictEqual(
        status.models.map((model) => model.slug),
        ["gpt-5.4"],
      );
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect(
  "keeps gpt-6 series models on high reasoning and standard service tier even when Codex config sets priority",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      const cacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T14:00:00.000Z" }),
      );
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      const gpt62Sol = {
        ...makeFakeCodexCatalogModel("gpt-6.2-sol", "GPT-6.2-Sol", false),
        defaultReasoningEffort: "low",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Low" },
          { reasoningEffort: "high", description: "High" },
          { reasoningEffort: "xhigh", description: "Extra High" },
        ],
        serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }],
      };
      const gpt54 = {
        ...makeFakeCodexCatalogModel("gpt-5.4", "GPT-5.4", true),
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "Medium" },
          { reasoningEffort: "high", description: "High" },
        ],
        serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }],
      };

      const { spawner } = makeFakeCodexProbeSpawner({
        codexHome,
        config: { service_tier: "priority" },
        listResponses: [[gpt62Sol, gpt54]],
      });

      const probeFiber = yield* checkCodexProviderStatus(
        {
          ...defaultCodexTestSettings,
          homePath: codexHome,
          customModels: ["gpt-6-custom-alias"],
        },
        undefined,
        {},
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, cacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );

      yield* cacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const status = yield* Fiber.join(probeFiber);

      const sol = status.models.find((m) => m.slug === "gpt-6.2-sol");
      const solReasoning = sol?.capabilities?.optionDescriptors?.find(
        (d) => d.id === "reasoningEffort",
      );
      const solTier = sol?.capabilities?.optionDescriptors?.find((d) => d.id === "serviceTier");
      assert.strictEqual(
        solReasoning?.type === "select" ? solReasoning.currentValue : null,
        "high",
      );
      assert.strictEqual(solTier?.type === "select" ? solTier.currentValue : null, "default");

      const legacy = status.models.find((m) => m.slug === "gpt-5.4");
      const legacyTier = legacy?.capabilities?.optionDescriptors?.find(
        (d) => d.id === "serviceTier",
      );
      assert.strictEqual(
        legacyTier?.type === "select" ? legacyTier.currentValue : null,
        "priority",
      );

      const customAlias = status.models.find((m) => m.slug === "gpt-6-custom-alias");
      assert.strictEqual(customAlias?.isCustom, true);
      const customTier = customAlias?.capabilities?.optionDescriptors?.find(
        (d) => d.id === "serviceTier",
      );
      assert.strictEqual(
        customTier?.type === "select" ? customTier.currentValue : null,
        "priority",
      );
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect(
  "borrows raw un-overridden capabilities for custom aliases so single-trait composer edits never leak gpt-6 high/default overrides",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      const cacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T14:00:00.000Z" }),
      );
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      const gpt62Sol = {
        ...makeFakeCodexCatalogModel("gpt-6.2-sol", "GPT-6.2-Sol", false),
        defaultReasoningEffort: "low",
        defaultServiceTier: "priority",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Low" },
          { reasoningEffort: "medium", description: "Medium" },
          { reasoningEffort: "high", description: "High" },
        ],
        serviceTiers: [
          { id: "priority", name: "Fast", description: "1.5x speed" },
          { id: "ultrafast", name: "Ultrafast", description: "Fastest" },
        ],
      };

      const { spawner } = makeFakeCodexProbeSpawner({
        codexHome,
        listResponses: [[gpt62Sol]],
      });

      const probeFiber = yield* checkCodexProviderStatus(
        {
          ...defaultCodexTestSettings,
          homePath: codexHome,
          customModels: ["gpt-6-custom-alias"],
        },
        undefined,
        {},
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, cacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );

      yield* cacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const status = yield* Fiber.join(probeFiber);

      const builtInSol = status.models.find((m) => m.slug === "gpt-6.2-sol");
      assert.strictEqual(builtInSol?.isCustom, false);
      const builtInReasoning = builtInSol?.capabilities?.optionDescriptors?.find(
        (d) => d.id === "reasoningEffort",
      );
      const builtInTier = builtInSol?.capabilities?.optionDescriptors?.find(
        (d) => d.id === "serviceTier",
      );
      assert.strictEqual(
        builtInReasoning?.type === "select" ? builtInReasoning.currentValue : null,
        "high",
      );
      assert.strictEqual(
        builtInTier?.type === "select" ? builtInTier.currentValue : null,
        "default",
      );

      const customAlias = status.models.find((m) => m.slug === "gpt-6-custom-alias");
      assert.strictEqual(customAlias?.isCustom, true);
      assert.isNotNull(customAlias?.capabilities);
      const descriptors = getProviderOptionDescriptors({ caps: customAlias!.capabilities! });
      const reasoningDescriptor = descriptors.find(
        (d): d is Extract<(typeof descriptors)[number], { type: "select" }> =>
          d.type === "select" && d.id === "reasoningEffort",
      );
      const serviceTierDescriptor = descriptors.find(
        (d): d is Extract<(typeof descriptors)[number], { type: "select" }> =>
          d.type === "select" && d.id === "serviceTier",
      );
      assert.strictEqual(reasoningDescriptor?.currentValue, "low");
      assert.strictEqual(serviceTierDescriptor?.currentValue, "priority");

      const selected = {
        ...getPromptControlledTraits(descriptors, ""),
        descriptors,
      };
      const policy = { runtimeMode: "full-access", interactionMode: "default", cwd: null } as const;

      // Single-selecting ultrafast must NOT leak borrowed gpt-6 effort="high".
      const pickUltrafast = getTraitSelectChange(selected, serviceTierDescriptor!, "", "ultrafast");
      assert.isNotNull(pickUltrafast?.modelOptions);
      const ultrafastTurn = yield* buildCodexTurnStartParams({
        nativeThreadId: "native-custom-ultrafast",
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: policy,
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6-custom-alias",
          options: pickUltrafast!.modelOptions!,
        },
        defaultReasoningEffort: null,
        defaultServiceTier: null,
      });
      assert.strictEqual(ultrafastTurn.serviceTier, "ultrafast");
      assert.notStrictEqual(ultrafastTurn.effort, "high");
      assert.strictEqual(ultrafastTurn.effort, "low");

      // Single-selecting low effort must NOT leak borrowed gpt-6 serviceTier="default".
      const pickLow = getTraitSelectChange(selected, reasoningDescriptor!, "", "low");
      assert.isNotNull(pickLow?.modelOptions);
      const lowTurn = yield* buildCodexTurnStartParams({
        nativeThreadId: "native-custom-low",
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: policy,
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6-custom-alias",
          options: pickLow!.modelOptions!,
        },
        defaultReasoningEffort: null,
        defaultServiceTier: null,
      });
      assert.strictEqual(lowTurn.effort, "low");
      assert.notStrictEqual(lowTurn.serviceTier, "default");
      assert.strictEqual(lowTurn.serviceTier, "priority");
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect(
  "retains raw custom-model fallback capabilities across same-account transient models=undefined probes without cross-account leakage",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      const cacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T14:00:00.000Z" }),
      );
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      const gpt62Sol = {
        ...makeFakeCodexCatalogModel("gpt-6.2-sol", "GPT-6.2-Sol", false),
        defaultReasoningEffort: "low",
        defaultServiceTier: null,
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Low" },
          { reasoningEffort: "medium", description: "Medium" },
          { reasoningEffort: "high", description: "High" },
        ],
        serviceTiers: [
          { id: "priority", name: "Fast", description: "1.5x speed" },
          { id: "ultrafast", name: "Ultrafast", description: "Fastest" },
        ],
      };
      const gpt54 = {
        ...makeFakeCodexCatalogModel("gpt-5.4", "GPT-5.4", true),
        defaultReasoningEffort: "medium",
        defaultServiceTier: null,
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        serviceTiers: [],
      };

      const explicitCustomCapabilities = {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select" as const,
            options: [{ id: "xhigh", label: "Extra High", isDefault: true }],
            currentValue: "xhigh",
          },
        ],
      };
      const codexSettings = {
        ...defaultCodexTestSettings,
        homePath: codexHome,
        customModels: [
          "gpt-6-custom-alias",
          {
            slug: "gpt-6-explicit-custom",
            capabilities: explicitCustomCapabilities,
          },
        ],
      };

      const { spawner } = makeFakeCodexProbeSpawner({
        codexHome,
        email: "boss@example.com",
        accountId: "ws-1",
        listResponses: [[gpt62Sol, gpt54]],
      });

      const firstFiber = yield* checkCodexProviderStatus(codexSettings, undefined, {}).pipe(
        Effect.provideService(FileSystem.FileSystem, cacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );
      yield* cacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const firstStatus = yield* Fiber.join(firstFiber);

      const firstAlias = firstStatus.models.find((m) => m.slug === "gpt-6-custom-alias");
      const firstAliasEffort = firstAlias?.capabilities?.optionDescriptors?.find(
        (d) => d.id === "reasoningEffort",
      );
      const firstAliasTier = firstAlias?.capabilities?.optionDescriptors?.find(
        (d) => d.id === "serviceTier",
      );
      assert.strictEqual(
        firstAliasEffort?.type === "select" ? firstAliasEffort.currentValue : null,
        "low",
      );
      assert.strictEqual(
        firstAliasTier?.type === "select" &&
          firstAliasTier.options.some((o) => o.id === "ultrafast"),
        true,
      );

      // Propagate through copySnapshotProvenance just like applyCodexModelCatalog / ProviderRegistry.
      const clonedPrevious = copySnapshotProvenance(firstStatus, { ...firstStatus });

      const secondStatus = yield* checkCodexProviderStatus(
        codexSettings,
        () =>
          Effect.succeed({
            account: {
              account: { type: "chatgpt", email: "boss@example.com", planType: "pro" },
              requiresOpenaiAuth: true,
            },
            rateLimits: {
              accountId: "ws-1",
              snapshot: { limitId: "codex", planType: "pro", primary: null, secondary: null },
              rateLimitsByLimitId: null,
              resetCredits: null,
            },
            version: "0.171.0",
            models: undefined,
            skills: [],
          }),
        {},
        undefined,
        clonedPrevious,
      );

      assert.deepStrictEqual(
        secondStatus.models.filter((m) => !m.isCustom).map((m) => m.slug),
        ["gpt-6.2-sol", "gpt-5.4"],
      );
      const retainedAlias = secondStatus.models.find((m) => m.slug === "gpt-6-custom-alias");
      assert.isNotNull(retainedAlias?.capabilities);
      const savedSelections = [
        { id: "reasoningEffort", value: "low" },
        { id: "serviceTier", value: "ultrafast" },
      ] as const;
      const descriptors = getProviderOptionDescriptors({
        caps: retainedAlias!.capabilities!,
        selections: savedSelections,
      });
      const normalizedOptions = buildExplicitProviderOptionSelectionsFromDescriptors(
        descriptors,
        savedSelections,
      );
      assert.deepStrictEqual(normalizedOptions, [
        { id: "reasoningEffort", value: "low" },
        { id: "serviceTier", value: "ultrafast" },
      ]);
      const turn = yield* buildCodexTurnStartParams({
        nativeThreadId: "native-retained-custom",
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6-custom-alias",
          options: normalizedOptions!,
        },
        defaultReasoningEffort: null,
        defaultServiceTier: null,
      });
      assert.strictEqual(turn.effort, "low");
      assert.strictEqual(turn.serviceTier, "ultrafast");

      const retainedExplicit = secondStatus.models.find((m) => m.slug === "gpt-6-explicit-custom");
      assert.deepStrictEqual(retainedExplicit?.capabilities, explicitCustomCapabilities);

      // Different account with models: undefined must NOT inherit previous raw fallback capabilities.
      const otherAccountStatus = yield* checkCodexProviderStatus(
        codexSettings,
        () =>
          Effect.succeed({
            account: {
              account: { type: "chatgpt", email: "other@example.com", planType: "pro" },
              requiresOpenaiAuth: true,
            },
            rateLimits: {
              accountId: "ws-2",
              snapshot: { limitId: "codex", planType: "pro", primary: null, secondary: null },
              rateLimitsByLimitId: null,
              resetCredits: null,
            },
            version: "0.171.0",
            models: undefined,
            skills: [],
          }),
        {},
        undefined,
        clonedPrevious,
      );
      const otherAlias = otherAccountStatus.models.find((m) => m.slug === "gpt-6-custom-alias");
      assert.strictEqual(otherAlias?.capabilities, null);
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

it.effect(
  "retains raw custom-model fallback across same-account catalogRefreshTimedOut partial lists and updates on the next fresh refresh",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const codexHome = "C:\\Users\\alice\\.codex";
      const freshCacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T14:00:00.000Z" }),
      );
      yield* TestClock.setTime(Date.parse("2026-11-29T14:00:00.000Z"));

      const gpt62Sol = {
        ...makeFakeCodexCatalogModel("gpt-6.2-sol", "GPT-6.2-Sol", false),
        defaultReasoningEffort: "low",
        defaultServiceTier: null,
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Low" },
          { reasoningEffort: "medium", description: "Medium" },
          { reasoningEffort: "high", description: "High" },
        ],
        serviceTiers: [
          { id: "priority", name: "Fast", description: "1.5x speed" },
          { id: "ultrafast", name: "Ultrafast", description: "Fastest" },
        ],
      };
      const gpt54 = {
        ...makeFakeCodexCatalogModel("gpt-5.4", "GPT-5.4", true),
        defaultReasoningEffort: "medium",
        defaultServiceTier: null,
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
        serviceTiers: [],
      };
      const codexSettings = {
        ...defaultCodexTestSettings,
        homePath: codexHome,
        customModels: ["gpt-6-custom-alias"],
      };

      // 1. Fresh probe returns [gpt-6.2-sol (low, ultrafast), gpt-5.4 (medium, no service tiers)].
      const firstProbe = makeFakeCodexProbeSpawner({
        codexHome,
        email: "boss@example.com",
        accountId: "ws-1",
        listResponses: [[gpt62Sol, gpt54]],
      });
      const firstFiber = yield* checkCodexProviderStatus(codexSettings, undefined, {}).pipe(
        Effect.provideService(FileSystem.FileSystem, freshCacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, firstProbe.spawner),
        Effect.forkChild,
      );
      yield* freshCacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const firstStatus = yield* Fiber.join(firstFiber);

      const firstAlias = firstStatus.models.find((m) => m.slug === "gpt-6-custom-alias");
      assert.strictEqual(
        firstAlias?.capabilities?.optionDescriptors?.find((d) => d.id === "reasoningEffort")
          ?.type === "select"
          ? firstAlias.capabilities.optionDescriptors.find((d) => d.id === "reasoningEffort")
              ?.currentValue
          : null,
        "low",
      );

      // 2. Same-account refresh times out and returns only partial list [gpt-5.4].
      const staleCacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T13:00:00.000Z" }),
      );
      const partialTimeoutProbe = makeFakeCodexProbeSpawner({
        codexHome,
        email: "boss@example.com",
        accountId: "ws-1",
        listResponses: [[gpt54], [gpt54]],
      });
      const clonedFirst = copySnapshotProvenance(firstStatus, { ...firstStatus });
      const secondFiber = yield* checkCodexProviderStatus(
        codexSettings,
        undefined,
        {},
        undefined,
        clonedFirst,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, staleCacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, partialTimeoutProbe.spawner),
        Effect.forkChild,
      );
      yield* staleCacheFs.waitForPollRead();
      yield* TestClock.adjust("10 seconds");
      const secondStatus = yield* Fiber.join(secondFiber);

      assert.deepStrictEqual(
        secondStatus.models.filter((m) => !m.isCustom).map((m) => m.slug),
        ["gpt-5.4", "gpt-6.2-sol"],
      );
      const timedOutAlias = secondStatus.models.find((m) => m.slug === "gpt-6-custom-alias");
      assert.isNotNull(timedOutAlias?.capabilities);
      const savedSelections = [
        { id: "reasoningEffort", value: "low" },
        { id: "serviceTier", value: "ultrafast" },
      ] as const;
      const normalizedOptions = buildExplicitProviderOptionSelectionsFromDescriptors(
        getProviderOptionDescriptors({
          caps: timedOutAlias!.capabilities!,
          selections: savedSelections,
        }),
        savedSelections,
      );
      assert.deepStrictEqual(normalizedOptions, [
        { id: "reasoningEffort", value: "low" },
        { id: "serviceTier", value: "ultrafast" },
      ]);
      const turn = yield* buildCodexTurnStartParams({
        nativeThreadId: "native-partial-timeout-custom",
        codexInput: [{ type: "text", text: "test" }],
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6-custom-alias",
          options: normalizedOptions!,
        },
        defaultReasoningEffort: null,
        defaultServiceTier: null,
      });
      assert.strictEqual(turn.effort, "low");
      assert.strictEqual(turn.serviceTier, "ultrafast");

      // 3. Subsequent genuinely fresh (non-timed-out) refresh updates custom fallback to the new first model.
      const nextFirstModel = {
        ...makeFakeCodexCatalogModel("gpt-5.5", "GPT-5.5", true),
        defaultReasoningEffort: "xhigh",
        defaultServiceTier: "priority",
        supportedReasoningEfforts: [{ reasoningEffort: "xhigh", description: "Extra High" }],
        serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }],
      };
      const refreshedCacheFs = makeInMemoryModelsCacheFs(
        JSON.stringify({ fetched_at: "2026-11-29T13:00:00.000Z" }),
      );
      const thirdProbe = makeFakeCodexProbeSpawner({
        codexHome,
        email: "boss@example.com",
        accountId: "ws-1",
        listResponses: [[gpt54], [nextFirstModel]],
      });
      const clonedSecond = copySnapshotProvenance(secondStatus, { ...secondStatus });
      const thirdFiber = yield* checkCodexProviderStatus(
        codexSettings,
        undefined,
        {},
        undefined,
        clonedSecond,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, refreshedCacheFs.wrap(baseFs)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, thirdProbe.spawner),
        Effect.forkChild,
      );
      yield* refreshedCacheFs.waitForPollRead();
      refreshedCacheFs.setContent(JSON.stringify({ fetched_at: "2026-11-29T14:01:00.000Z" }));
      yield* TestClock.adjust("1 second");
      const thirdStatus = yield* Fiber.join(thirdFiber);

      const updatedAlias = thirdStatus.models.find((m) => m.slug === "gpt-6-custom-alias");
      const updatedEffort = updatedAlias?.capabilities?.optionDescriptors?.find(
        (d) => d.id === "reasoningEffort",
      );
      const updatedTier = updatedAlias?.capabilities?.optionDescriptors?.find(
        (d) => d.id === "serviceTier",
      );
      assert.strictEqual(
        updatedEffort?.type === "select" ? updatedEffort.currentValue : null,
        "xhigh",
      );
      assert.strictEqual(
        updatedTier?.type === "select" ? updatedTier.currentValue : null,
        "priority",
      );
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
);

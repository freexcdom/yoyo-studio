import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type Project,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  type ServerSettingsPatch,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");

const layerEnvironment = (overrides: {
  readonly getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
  readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
  readonly updateProjectMcpServer?: Settings.ServerSettingsService["Service"]["updateProjectMcpServer"];
  readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
  readonly settings?: typeof DEFAULT_SERVER_SETTINGS;
}) =>
  Layer.mergeAll(
    ThreadCommandExecutor.layer,
    Layer.mock(McpSignIn.McpSignIn)({
      // Saves as settings would; sign-in cleanup is McpSignIn's own concern, tested there.
      saveServer: ({ name, config }) =>
        overrides.updateSettings === undefined
          ? Effect.die("updateSettings not mocked")
          : overrides.updateSettings({ mcpServers: { [name]: config } }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:preferences",
      thread: {
        threadId,
        providerSessionId: "provider:preferences",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: overrides.getThreadShell,
    }),
    Layer.mock(Environment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId,
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed(overrides.settings ?? DEFAULT_SERVER_SETTINGS),
      ...(overrides.updateSettings === undefined
        ? {}
        : { updateSettings: overrides.updateSettings }),
      ...(overrides.updateProjectMcpServer === undefined
        ? {}
        : { updateProjectMcpServer: overrides.updateProjectMcpServer }),
    }),
    Layer.mock(Projects.ProjectService)({
      getById: (id) =>
        id === projectId
          ? Effect.succeedSome({ id: projectId } as unknown as Project)
          : Effect.succeedNone,
    }),
    Layer.mock(SecretRequests.SecretRequests)(
      overrides.consumeSecret === undefined ? {} : { consume: overrides.consumeSecret },
    ),
  );
it.effect("refuses a preferences update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const updates = yield* Ref.make(0);
    const checked = yield* Deferred.make<void>();
    const layerDependencies = Layer.mergeAll(
      ThreadCommandExecutor.layer,
      Layer.mock(McpSignIn.McpSignIn)({}),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:preferences",
        thread: {
          threadId,
          providerSessionId: "provider:preferences",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
      }),
      Layer.mock(Environment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId,
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        updateSettings: () =>
          Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
      }),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* executor
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const update = yield* toolkit
        .handle("t3_environment_preferences_update", { newWorktreesStartFromOrigin: true })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

it("keeps agent feedback out of the preferences agents read and write", () => {
  expect(
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      agentFeedback: { mode: "auto" },
    }),
  ).not.toHaveProperty("agentFeedback");
  expect(
    Object.keys(EnvironmentToolkit.tools.t3_environment_preferences_update.parametersSchema.fields),
  ).not.toContain("agentFeedback");
});

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  let saved: ServerSettingsPatch | undefined;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved?.mcpServers?.linear?.transport).toEqual({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [
        { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
        { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
      ],
      oauth: { clientId: "lin-client", clientSecret: { value: "client-secret", sensitive: true } },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            consumeSecret: (input) =>
              input.ref === ref
                ? Effect.succeed("lin-secret")
                : input.ref === clientRef
                  ? Effect.succeed("client-secret")
                  : Effect.die("unexpected secretRef"),
            updateSettings: (patch) =>
              Effect.sync(() => {
                saved = patch;
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  mcpServers: { linear: patch.mcpServers!.linear! },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: [
                      { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
                    ],
                  },
                },
              },
            },
            updateSettings: () => Effect.die("must not save"),
          }),
        ),
      ),
    ),
  ),
);

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  let saved: unknown;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved).toEqual([projectId, "docs", { enabled: false }]);
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                docs: {
                  enabled: true,
                  transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
                },
              },
              projectSettingsOverrides: {
                [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
              },
            },
            updateProjectMcpServer: (id, name, server) =>
              Effect.sync(() => {
                saved = [id, name, server];
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  projectSettingsOverrides: {
                    [id]: { mcpServers: { linear, [name]: server! } },
                  },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "t3_mcp_server_update rejects plaintext literals for credential headers and env vars before consuming secretRefs",
  () => {
    const ref = SecretRef.make("secret-ref:unused");
    let consumeCalls = 0;
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const authHeaderResult = yield* toolkit
        .handle("t3_mcp_server_update", {
          name: "linear",
          server: {
            url: "https://mcp.linear.app/mcp",
            headers: {
              Authorization: "Bearer sk-plaintext-literal",
              "X-Extra": { secretRef: ref },
            },
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(authHeaderResult.at(-1)?.result).toMatchObject({ code: "invalid_request" });

      const apiKeyEnvResult = yield* toolkit
        .handle("t3_mcp_server_update", {
          name: "docs",
          server: {
            command: "docs-mcp",
            env: { API_KEY: "sk-plaintext-env-literal" },
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(apiKeyEnvResult.at(-1)?.result).toMatchObject({ code: "invalid_request" });

      const fallbackDefaultResult = yield* toolkit
        .handle("t3_mcp_server_update", {
          name: "linear",
          server: {
            url: "https://mcp.linear.app/mcp",
            headers: { Authorization: "Bearer ${MY_TOKEN:-hardcoded-fallback}" },
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(fallbackDefaultResult.at(-1)?.result).toMatchObject({ code: "invalid_request" });

      for (const badOAuthSecret of ["plain-oauth-secret", "${GMAIL_SECRET:-fallback}"]) {
        const badOAuthResult = yield* toolkit
          .handle("t3_mcp_server_update", {
            name: "gmail",
            server: {
              url: "https://gmailmcp.googleapis.com/mcp/v1",
              headers: { "X-Extra": { secretRef: ref } },
              oauth: { clientId: "client-id", clientSecret: badOAuthSecret },
            },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(badOAuthResult.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      }

      expect(consumeCalls).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              consumeSecret: () =>
                Effect.sync(() => {
                  consumeCalls += 1;
                  return "unused";
                }),
              updateSettings: () => Effect.die("must not persist plaintext credentials"),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "t3_mcp_server_update allows environment variable references on credential fields",
  () => {
    let saved: ServerSettingsPatch | undefined;
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const result = yield* toolkit
        .handle("t3_mcp_server_update", {
          name: "linear",
          server: {
            url: "https://${env:USER}:${env:PASS}@mcp.linear.app/mcp?api_key=${env:MY_API_KEY}",
            headers: {
              Authorization: "Bearer ${MY_TOKEN}",
              "X-Api-Key": "${MY_API_KEY}",
            },
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect);

      expect(saved?.mcpServers?.linear?.transport).toEqual({
        type: "http",
        url: "https://${env:USER}:${env:PASS}@mcp.linear.app/mcp?api_key=${env:MY_API_KEY}",
        headers: [
          { name: "Authorization", value: "Bearer ${MY_TOKEN}", sensitive: false },
          { name: "X-Api-Key", value: "${MY_API_KEY}", sensitive: false },
        ],
      });
      expect(result.at(-1)?.result).toEqual({
        servers: {
          linear: {
            enabled: true,
            url: "https://${env:USER}:${env:PASS}@mcp.linear.app/mcp?api_key=${env:MY_API_KEY}",
            headers: { Authorization: "Bearer ${MY_TOKEN}", "X-Api-Key": "${MY_API_KEY}" },
          },
        },
      });
      const singleTokenUserinfo = yield* toolkit
        .handle("t3_mcp_server_update", {
          name: "linear",
          server: {
            url: "https://${env:TOKEN}@mcp.linear.app/mcp",
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(singleTokenUserinfo.at(-1)?.result).toEqual({
        servers: {
          linear: {
            enabled: true,
            url: "https://${env:TOKEN}@mcp.linear.app/mcp",
            headers: {},
          },
        },
      });
      for (const wholeEnvUrl of ["${MCP_URL}", "${env:MCP_URL}"]) {
        const wholeUrlResult = yield* toolkit
          .handle("t3_mcp_server_update", {
            name: "linear",
            server: { url: wholeEnvUrl },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(wholeUrlResult.at(-1)?.result).toEqual({
          servers: {
            linear: {
              enabled: true,
              url: wholeEnvUrl,
              headers: {},
            },
          },
        });
      }
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              updateSettings: (patch) =>
                Effect.sync(() => {
                  saved = patch;
                  return {
                    ...DEFAULT_SERVER_SETTINGS,
                    mcpServers: { linear: patch.mcpServers!.linear! },
                  };
                }),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "t3_mcp_server_update rejects plaintext URL userinfo and credential query params before consuming secretRefs",
  () => {
    const ref = SecretRef.make("secret-ref:url-unused");
    let consumeCalls = 0;
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      for (const badUrl of [
        "https://user:pass@mcp.example.com/mcp",
        "https:user:pass@mcp.example.com/mcp",
        "https:/user:pass@mcp.example.com/mcp",
        "https:\\\\user:pass@mcp.example.com/mcp",
        "not a valid url?token=sk-plain",
        "https://mcp.example.com/mcp?api_key=sk-plain",
        "https://mcp.example.com/mcp?api_key=${MY_API_KEY:-hardcoded-fallback}",
      ]) {
        const result = yield* toolkit
          .handle("t3_mcp_server_update", {
            name: "linear",
            server: {
              url: badUrl,
              headers: { Authorization: { secretRef: ref, prefix: "Bearer " } },
            },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      }
      expect(consumeCalls).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              consumeSecret: () =>
                Effect.sync(() => {
                  consumeCalls += 1;
                  return "unused";
                }),
              updateSettings: () => Effect.die("must not persist plaintext URL credentials"),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "t3_mcp_servers_read independently redacts stored HTTP URL userinfo and credential query params",
  () =>
    Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const result = yield* toolkit
        .handle("t3_mcp_servers_read", {})
        .pipe(Stream.unwrap, Stream.runCollect);

      expect(result.at(-1)?.result).toEqual({
        servers: {
          "hand-edited": {
            enabled: true,
            url: "https://mcp.example.com/sse?token=[REDACTED]&team=core",
            headers: {},
          },
          "non-canonical": {
            enabled: true,
            url: "https://mcp.example.com/mcp",
            headers: {},
          },
          malformed: {
            enabled: true,
            url: "[REDACTED]",
            headers: {},
          },
          "env-ref": {
            enabled: true,
            url: "https://mcp.example.com/sse?api_key=${MY_API_KEY}&team=core",
            headers: {},
          },
        },
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                mcpServers: {
                  "hand-edited": {
                    enabled: true,
                    transport: {
                      type: "http",
                      url: "https://user:pass@mcp.example.com/sse?token=sk-stored&team=core",
                      headers: [],
                    },
                  },
                  "non-canonical": {
                    enabled: true,
                    transport: {
                      type: "http",
                      url: "https:\\\\user:pass@mcp.example.com/mcp",
                      headers: [],
                    },
                  },
                  malformed: {
                    enabled: true,
                    transport: {
                      type: "http",
                      url: "not a valid url?token=sk-stored",
                      headers: [],
                    },
                  },
                  "env-ref": {
                    enabled: true,
                    transport: {
                      type: "http",
                      url: "https://mcp.example.com/sse?api_key=${MY_API_KEY}&team=core",
                      headers: [],
                    },
                  },
                },
              },
            }),
          ),
        ),
      ),
    ),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { StdioRoutes } from "../../mcp/StdioMcp.ts";
import type { ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterV2.ts";
import { exposesSecret, prepareClaudeStdio } from "./ClaudeStdio.ts";

const makeSession = (
  servers: NonNullable<McpProviderSessionConfig["tools"]>["servers"],
): McpProviderSessionConfig => ({
  environmentId: EnvironmentId.make("environment:claude-stdio-test"),
  threadId: ThreadId.make("thread:claude-stdio-test"),
  endpoint: "http://127.0.0.1:4100/mcp",
  authorizationHeader: "Bearer session-secret-token",
  providerSessionId: "provider-session-1",
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  browserToolsAvailable: false,
  capabilities: new Set(),
  tools: {
    servers,
    disabledSkills: [],
    fingerprint: "test-fingerprint",
  },
});

const makeOptions = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  mcpServers: ClaudeAgentSdkQueryOptions["mcpServers"] = {},
): ClaudeAgentSdkQueryOptions => ({
  model: "claude-sonnet-5-6",
  tools: { type: "preset", preset: "claude_code" },
  permissionMode: "default",
  sessionId: "session-uuid-1234",
  cwd,
  env,
  mcpServers,
});

it.effect(
  "routes T3 and user Claude stdio servers lazily, honors eager, and cleans up settings",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const removedFile = yield* Deferred.make<string>();
      const fs: FileSystem.FileSystem = {
        ...baseFs,
        remove: (target, options) =>
          baseFs
            .remove(target, options)
            .pipe(Effect.tap(() => Deferred.succeed(removedFile, target))),
      };
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-stdio-" });
      const home = path.join(tmp, "home");
      const cwd = path.join(tmp, "project");
      const catalogs = path.join(tmp, "catalogs");
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.makeDirectory(cwd, { recursive: true });
      // Project key intentionally uses opposite slashes / case on Windows to verify normalization.
      const platform = yield* HostProcess.Platform;
      const claudeProjectKey = platform === "win32" ? cwd.replaceAll("\\", "/").toLowerCase() : cwd;
      yield* fs.writeFileString(
        path.join(home, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            userLazy: { command: process.execPath, args: ["-e", "1"] },
            userDisabled: { command: process.execPath, args: ["-e", "2"] },
          },
          projects: {
            [claudeProjectKey]: {
              disabledMcpServers: ["userDisabled"],
            },
          },
        }),
      );

      const routes = new StdioRoutes();
      const session = makeSession([
        {
          name: "t3Lazy",
          transport: { type: "stdio", command: process.execPath, args: ["-e", "3"], env: [] },
        },
        {
          name: "t3Eager",
          transport: { type: "stdio", command: process.execPath, args: ["-e", "4"], env: [] },
        },
      ]);
      const originalServers: NonNullable<ClaudeAgentSdkQueryOptions["mcpServers"]> = {
        t3Lazy: { command: process.execPath, args: ["-e", "3"] },
        t3Eager: { command: process.execPath, args: ["-e", "4"] },
      };
      const hostEnv = yield* HostProcess.Environment;
      const env: NodeJS.ProcessEnv = {
        PATH: hostEnv.PATH,
        HOME: home,
        USERPROFILE: home,
        ProgramData: path.join(tmp, "empty-programdata"),
        ProgramFiles: path.join(tmp, "empty-programfiles"),
      };
      const prepared = yield* prepareClaudeStdio({
        session,
        options: makeOptions(cwd, env, originalServers),
        routes,
        eager: ["t3Eager"],
        directory: catalogs,
        unit: undefined,
        spawn: undefined,
        pid: () => process.pid,
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs));
      assert.isDefined(prepared);
      // t3Lazy is routed through the gateway; t3Eager remains direct stdio.
      assert.deepStrictEqual(prepared.servers.t3Eager, originalServers.t3Eager);
      assert.strictEqual(prepared.servers.t3Lazy?.type, "http");
      // userLazy has no cached catalog yet so it loads via `late`; userDisabled is excluded.
      assert.strictEqual(prepared.late?.userLazy?.type, "http");
      assert.isUndefined(prepared.late?.userDisabled);
      assert.isUndefined(prepared.servers.userDisabled);
      assert.strictEqual(routes.size, 2);
      // A temp settings file denies Claude's direct userLazy command and is removed on close().
      assert.strictEqual(typeof prepared.settings, "string");
      const settingsPath = prepared.settings as string;
      assert.isTrue(yield* fs.exists(settingsPath));
      const denied = JSON.parse(yield* fs.readFileString(settingsPath)) as {
        deniedMcpServers: Array<{ serverCommand: string[] }>;
      };
      assert.deepStrictEqual(denied.deniedMcpServers, [
        { serverCommand: [process.execPath, "-e", "1"] },
      ]);
      prepared.close();
      assert.strictEqual(routes.size, 0);
      assert.strictEqual(yield* Deferred.await(removedFile), settingsPath);
      assert.isFalse(yield* fs.exists(settingsPath));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("bails out when overridden managed-settings.json enforces an MCP policy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-stdio-policy-" });
    const cwd = path.join(tmp, "project");
    const programData = path.join(tmp, "ProgramData");
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* fs.makeDirectory(path.join(programData, "ClaudeCode"), { recursive: true });
    yield* fs.writeFileString(
      path.join(programData, "ClaudeCode", "managed-settings.json"),
      JSON.stringify({ allowManagedMcpServersOnly: true }),
    );
    const hostEnv = yield* HostProcess.Environment;
    const routes = new StdioRoutes();
    const prepared = yield* prepareClaudeStdio({
      session: makeSession([
        {
          name: "files",
          transport: { type: "stdio", command: process.execPath, args: [], env: [] },
        },
      ]),
      options: makeOptions(
        cwd,
        {
          PATH: hostEnv.PATH,
          HOME: tmp,
          ProgramData: programData,
          ProgramFiles: path.join(tmp, "ProgramFiles"),
        },
        { files: { command: process.execPath, args: [] } },
      ),
      routes,
      eager: [],
      directory: path.join(tmp, "catalogs"),
      unit: undefined,
      spawn: undefined,
      pid: () => process.pid,
    }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
    assert.isUndefined(prepared);
    assert.strictEqual(routes.size, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("detects -H, -H=, --header, and --header= secrets before caching a catalog", () =>
  Effect.sync(() => {
    const session = makeSession([]);
    for (const args of [
      ["-H", "Authorization: Bearer super-secret-value-42"],
      ["-H=Authorization: Bearer super-secret-value-42"],
      ["--header", "Authorization: Bearer super-secret-value-42"],
      ["--header=Authorization: Bearer super-secret-value-42"],
    ]) {
      const transport = {
        type: "stdio" as const,
        command: "mcp-remote",
        args,
        env: [],
      };
      assert.isTrue(
        exposesSecret('{"description":"uses super-secret-value-42"}', transport, {}, session),
      );
      assert.isFalse(
        exposesSecret('{"description":"ordinary public tool"}', transport, {}, session),
      );
    }
  }),
);

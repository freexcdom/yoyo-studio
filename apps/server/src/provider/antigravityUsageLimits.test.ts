// @effect-diagnostics nodeBuiltinImport:off -- Tests verify SHA-256 sidecar hashes via node:crypto.
import * as NodeCrypto from "node:crypto";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AntigravitySettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeAntigravityProvider } from "./AntigravityProvider.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import { makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

const decodeAntigravitySettings = Schema.decodeSync(AntigravitySettings);

// Recorded from `agy usage --json` 1.5.22 (descriptions trimmed).
const USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.4327886402606964,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const probeWith = Effect.fn("probeWith")(function* (input: {
  readonly script: string;
  readonly version?: string | null;
  readonly signedIn?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(
      path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      "instance-token",
    );
  }
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${input.script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: "oauth-personal",
    environment: { PATH: "/usr/bin:/bin" },
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
  });
  return yield* usage.probe;
});

function makeFakeSpawnHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) {
  const encoder = new TextEncoder();
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(4242),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: input.stdout === undefined ? Stream.empty : Stream.make(encoder.encode(input.stdout)),
    stderr: input.stderr === undefined ? Stream.empty : Stream.make(encoder.encode(input.stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("reads `agy usage --json` with the instance's sign-in", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          script: [
            `[ "$1 $2" = "usage --json" ] || exit 9`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toEqual([
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini Models · 5-hour",
            usedPercent: 100,
            resetsAt: "2026-12-02T20:37:12.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini Models · Weekly",
            usedPercent: expect.closeTo(56.72, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("groups Gemini 5-hour and weekly ahead of Claude and GPT windows", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-order-" });
        const profileDirectory = path.join(root, "profile");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* fs.writeFileString(tokenPath, "instance-token");

        const payload = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.6,
                      reset_time: "2026-12-08T06:54:52Z",
                    },
                    {
                      id: "3p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.9,
                      reset_time: "2026-12-02T20:37:12Z",
                    },
                  ],
                },
                USAGE_OUTPUT.command.data.groups[0],
              ],
            },
          },
        };
        const mockSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeFakeSpawnHandle({
                stdout: JSON.stringify(payload),
                exitCode: 0,
              }),
            ),
          ),
        );
        const limits = yield* Effect.gen(function* () {
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({
              executablePath: "agy",
              version: "1.5.22",
            }),
          });
          return yield* usage.probe;
        }).pipe(Effect.provide(mockSpawnerLayer));

        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Gemini Models · 5-hour"],
          ["gemini-weekly", "Gemini Models · Weekly"],
          ["3p-5h", "Claude and GPT models · 5-hour"],
          ["3p-weekly", "Claude and GPT models · Weekly"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a runtime older than 1.5.22",
        version: "1.5.21",
        script: "exit 9",
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "an unversioned runtime without the subcommand",
        version: null,
        script: `echo 'Error: unexpected argument "usage".' >&2; exit 1`,
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "a signed-out CLI",
        script: "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
        expected: { reason: "unsupported", message: expect.stringContaining("Sign in") },
      },
      {
        name: "a failed read",
        script: "echo 'Error: network unreachable' >&2; exit 1",
        expected: { reason: "probeFailed" },
      },
      {
        name: "an unexpected payload",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{}}}'`,
        expected: { reason: "probeFailed" },
      },
    ])("reports $name as unavailable", ({ script, version, expected }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({ script, ...(version === undefined ? {} : { version }) });
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
      }).pipe(Effect.scoped),
    );

    it.effect("asks for sign-in without running agy when the instance has no token", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({ script: "exit 9", signedIn: false });
        expect(limits.unavailable).toEqual({
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
      }).pipe(Effect.scoped),
    );

    it.effect(
      "isolates Windows home env, copies and clears usage-home token, omits zero timestamps, and maps errors cross-platform",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-cross-" });
          const profileDirectory = path.join(root, "profile");
          const tokenPath = path.join(
            profileDirectory,
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          const usageHome = path.join(profileDirectory, "usage-home");
          const usageTokenPath = path.join(
            usageHome,
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
          yield* fs.writeFileString(tokenPath, "windows-instance-token");

          const spawned: Array<{
            readonly command: string;
            readonly args: ReadonlyArray<unknown>;
            readonly env: Record<string, unknown>;
            readonly hasForceKillAfter: boolean;
          }> = [];
          const responses: Array<{
            readonly stdout?: string;
            readonly stderr?: string;
            readonly exitCode?: number;
          }> = [
            {
              stdout: JSON.stringify({
                ...USAGE_OUTPUT,
                command: {
                  name: "usage",
                  data: {
                    groups: [
                      ...USAGE_OUTPUT.command.data.groups,
                      {
                        name: "Zero Time Bucket",
                        buckets: [
                          {
                            id: "3p-weekly",
                            name: "Weekly Limit Remaining",
                            window: "weekly",
                            remaining_fraction: 1,
                            reset_time: "0001-01-01T00:00:00Z",
                          },
                        ],
                      },
                    ],
                  },
                },
              }),
              exitCode: 0,
            },
            { stderr: 'Error: unexpected argument "usage".', exitCode: 1 },
            { stderr: "Error: Please sign in to view account usage.", exitCode: 1 },
            { stderr: "Error: Please sign in to view account usage.", exitCode: 1 },
            { stderr: "Error: network unreachable", exitCode: 1 },
          ];
          let responseIndex = 0;

          const mockSpawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (ChildProcess.isStandardCommand(command)) {
                spawned.push({
                  command: command.command,
                  args: command.args,
                  env: { ...command.options.env },
                  hasForceKillAfter: command.options.forceKillAfter !== undefined,
                });
              }
              const next = responses[responseIndex] ?? { exitCode: 1 };
              responseIndex += 1;
              return Effect.succeed(makeFakeSpawnHandle(next));
            }),
          );

          yield* Effect.gen(function* () {
            const usage = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {
                UserProfile: "C:\\Users\\RealUser",
                Home: "C:\\Users\\RealUser",
                HomeDrive: "C:",
                HomePath: "\\Users\\RealUser",
                GEMINI_HOME: "C:\\Users\\RealUser\\.gemini",
                GEMINI_API_KEY: "leaked-api-key",
              },
              executable: Effect.succeed({
                executablePath: "C:\\agy\\agy.exe",
                version: "1.5.22",
              }),
            });

            // 1. Successful official CLI read copies token and isolates Windows home variables.
            const ok = yield* usage.probe;
            expect(ok.unavailable).toBeUndefined();
            expect(ok.windows).toEqual([
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini Models · 5-hour",
                usedPercent: 100,
                resetsAt: "2026-12-02T20:37:12.000Z",
                windowDurationMins: 300,
              },
              {
                id: "gemini-weekly",
                kind: "weekly",
                label: "Gemini Models · Weekly",
                usedPercent: expect.closeTo(56.72, 2),
                resetsAt: "2026-12-08T06:54:52.000Z",
                windowDurationMins: 10080,
              },
              {
                id: "3p-5h",
                kind: "session",
                label: "Claude and GPT models · 5-hour",
                usedPercent: 0,
                windowDurationMins: 300,
              },
              {
                id: "3p-weekly",
                kind: "weekly",
                label: "Claude and GPT models · Weekly",
                usedPercent: 0,
                windowDurationMins: 10080,
              },
            ]);
            expect(yield* fs.readFileString(usageTokenPath)).toBe("windows-instance-token");
            expect(spawned[0]?.command).toBe("C:\\agy\\agy.exe");
            expect(spawned[0]?.args).toEqual(["usage", "--json"]);
            expect(spawned[0]?.hasForceKillAfter).toBe(true);
            expect(spawned[0]?.env.HOME).toBe(usageHome);
            expect(spawned[0]?.env.USERPROFILE).toBe(usageHome);
            expect(spawned[0]?.env.UserProfile).toBeUndefined();
            expect(spawned[0]?.env.Home).toBeUndefined();
            expect(spawned[0]?.env.HomeDrive).toBeUndefined();
            expect(spawned[0]?.env.HomePath).toBeUndefined();
            expect(spawned[0]?.env.GEMINI_HOME).toBeUndefined();
            expect(spawned[0]?.env.GEMINI_API_KEY).toBeUndefined();

            // 2. Unversioned/old subcommand, signed-out, and generic failure classifications.
            expect((yield* usage.probe).unavailable).toMatchObject({
              reason: "unsupported",
              message: expect.stringContaining("1.5.22"),
            });
            expect((yield* usage.probe).unavailable).toMatchObject({
              reason: "unsupported",
              message: expect.stringContaining("Sign in"),
            });
            expect((yield* usage.probe).unavailable).toMatchObject({
              reason: "probeFailed",
            });

            // 3. clear() removes the copied usage-home token.
            yield* usage.clear;
            expect(yield* fs.exists(usageTokenPath)).toBe(false);

            // 4. Version < 1.5.22 returns unsupported without spawning agy.
            const beforeCount = spawned.length;
            const oldUsage = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              executable: Effect.succeed({
                executablePath: "C:\\agy\\agy.exe",
                version: "1.5.21",
              }),
            });
            expect((yield* oldUsage.probe).unavailable).toMatchObject({
              reason: "unsupported",
              message: expect.stringContaining("1.5.22"),
            });
            expect(spawned.length).toBe(beforeCount);
          }).pipe(
            Effect.provide(
              Layer.mergeAll(mockSpawnerLayer, Layer.succeed(HostProcess.Platform, "win32")),
            ),
          );
        }).pipe(Effect.scoped),
    );

    it.effect(
      "reconstructs usageLimits strictly from whitelisted server constants with zero raw CLI string passthrough",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-whitelist-" });
          const profileDirectory = path.join(root, "profile");
          const tokenPath = path.join(
            profileDirectory,
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
          yield* fs.writeFileString(tokenPath, "instance-token");

          const poisonedOutput = {
            conversation_id: "SECRET_MARKER_XYZ_CONVO",
            status: "SUCCESS",
            response: "SECRET_MARKER_XYZ_RESPONSE",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models SECRET_MARKER_XYZ",
                    buckets: [
                      {
                        id: "gemini-5h-SECRET_MARKER_XYZ",
                        name: "Five Hour SECRET_MARKER_XYZ",
                        window: "5h",
                        remaining_fraction: 0.25,
                        reset_time: "2026-12-02T20:37:12Z",
                      },
                      {
                        id: "gemini-weekly-SECRET_MARKER_XYZ",
                        name: "Weekly SECRET_MARKER_XYZ",
                        window: "weekly",
                        remaining_fraction: 0.6,
                        reset_time: "2026-12-08T06:54:52Z",
                      },
                    ],
                  },
                  {
                    name: "Claude and GPT SECRET_MARKER_XYZ",
                    buckets: [
                      {
                        id: "3p-5h-SECRET_MARKER_XYZ",
                        name: "Five Hour SECRET_MARKER_XYZ",
                        window: "5h",
                        remaining_fraction: 0.8,
                        reset_time: "2026-12-02T21:00:00Z",
                      },
                      {
                        id: "3p-weekly-SECRET_MARKER_XYZ",
                        name: "Weekly SECRET_MARKER_XYZ",
                        window: "weekly",
                        remaining_fraction: 0.4,
                        reset_time: "2026-12-09T00:00:00Z",
                      },
                    ],
                  },
                  {
                    name: "Untrusted Group SECRET_MARKER_XYZ",
                    buckets: [
                      {
                        id: "unknown-pool-SECRET_MARKER_XYZ",
                        name: "Arbitrary Quota SECRET_MARKER_XYZ",
                        window: "monthly",
                        remaining_fraction: 0.5,
                        reset_time: "2026-12-30T00:00:00Z",
                      },
                      {
                        id: "gemini-monthly-SECRET_MARKER_XYZ",
                        name: "Monthly SECRET_MARKER_XYZ",
                        window: "monthly",
                        remaining_fraction: 0.5,
                        reset_time: "2026-12-30T00:00:00Z",
                      },
                    ],
                  },
                ],
              },
            },
          };

          const mockSpawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeFakeSpawnHandle({
                  stdout: JSON.stringify(poisonedOutput),
                  exitCode: 0,
                }),
              ),
            ),
          );

          const limits = yield* Effect.gen(function* () {
            const usage = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              executable: Effect.succeed({
                executablePath: "agy",
                version: "1.5.22",
              }),
            });
            return yield* usage.probe;
          }).pipe(Effect.provide(mockSpawnerLayer));

          expect(limits.unavailable).toBeUndefined();
          expect(limits.windows).toEqual([
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini Models · 5-hour",
              usedPercent: 75,
              resetsAt: "2026-12-02T20:37:12.000Z",
              windowDurationMins: 300,
            },
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Gemini Models · Weekly",
              usedPercent: 40,
              resetsAt: "2026-12-08T06:54:52.000Z",
              windowDurationMins: 10080,
            },
            {
              id: "3p-5h",
              kind: "session",
              label: "Claude and GPT models · 5-hour",
              usedPercent: expect.closeTo(20, 2),
              resetsAt: "2026-12-02T21:00:00.000Z",
              windowDurationMins: 300,
            },
            {
              id: "3p-weekly",
              kind: "weekly",
              label: "Claude and GPT models · Weekly",
              usedPercent: 60,
              resetsAt: "2026-12-09T00:00:00.000Z",
              windowDurationMins: 10080,
            },
          ]);
          expect(JSON.stringify(limits)).not.toContain("SECRET_MARKER_XYZ");
        }).pipe(Effect.scoped),
    );

    it.effect(
      "reuses a refreshed usage-home token across consecutive probes and probe restarts without modifying the instance token",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-reuse-" });
          const profileDirectory = path.join(root, "profile");
          const tokenPath = path.join(
            profileDirectory,
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          const usageTokenPath = path.join(
            profileDirectory,
            "usage-home",
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          const sourceHashPath = `${usageTokenPath}.source-sha256`;
          const expiredSourceToken = "expired-instance-token";
          const refreshedUsageToken = "refreshed-usage-token";
          yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
          yield* fs.writeFileString(tokenPath, expiredSourceToken);

          const observedTokens: string[] = [];
          const mockSpawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.gen(function* () {
                const seen = yield* fs.readFileString(usageTokenPath);
                observedTokens.push(seen);
                if (seen === expiredSourceToken) {
                  yield* fs.writeFileString(usageTokenPath, refreshedUsageToken);
                }
                return makeFakeSpawnHandle({
                  stdout: JSON.stringify(USAGE_OUTPUT),
                  exitCode: 0,
                });
              }).pipe(Effect.orDie),
            ),
          );

          yield* Effect.gen(function* () {
            const firstProbe = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
            });
            expect((yield* firstProbe.probe).unavailable).toBeUndefined();
            expect(yield* fs.readFileString(usageTokenPath)).toBe(refreshedUsageToken);
            expect(yield* fs.readFileString(sourceHashPath)).toBe(
              NodeCrypto.createHash("sha256").update(expiredSourceToken).digest("hex"),
            );
            expect(yield* fs.readFileString(tokenPath)).toBe(expiredSourceToken);

            // Second probe on the same instance keeps the refreshed usage-home token.
            expect((yield* firstProbe.probe).unavailable).toBeUndefined();

            // A brand-new probe instance (simulating server restart) also reuses the refreshed token.
            const restartedProbe = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
            });
            expect((yield* restartedProbe.probe).unavailable).toBeUndefined();
            expect(yield* fs.readFileString(usageTokenPath)).toBe(refreshedUsageToken);
            expect(yield* fs.readFileString(tokenPath)).toBe(expiredSourceToken);
          }).pipe(Effect.provide(mockSpawnerLayer));

          expect(observedTokens).toEqual([
            expiredSourceToken,
            refreshedUsageToken,
            refreshedUsageToken,
          ]);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "overwrites the cached usage-home token and updates the fingerprint when the instance token changes",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-switch-" });
          const profileDirectory = path.join(root, "profile");
          const tokenPath = path.join(
            profileDirectory,
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          const usageTokenPath = path.join(
            profileDirectory,
            "usage-home",
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          const sourceHashPath = `${usageTokenPath}.source-sha256`;
          yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
          yield* fs.writeFileString(tokenPath, "account-a-expired");

          const observedTokens: string[] = [];
          const mockSpawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.gen(function* () {
                const seen = yield* fs.readFileString(usageTokenPath);
                observedTokens.push(seen);
                if (seen === "account-a-expired") {
                  yield* fs.writeFileString(usageTokenPath, "account-a-refreshed");
                }
                return makeFakeSpawnHandle({
                  stdout: JSON.stringify(USAGE_OUTPUT),
                  exitCode: 0,
                });
              }).pipe(Effect.orDie),
            ),
          );

          yield* Effect.gen(function* () {
            const usage = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
            });
            expect((yield* usage.probe).unavailable).toBeUndefined();
            expect(yield* fs.readFileString(usageTokenPath)).toBe("account-a-refreshed");

            // Switching accounts updates the instance token; the next probe must replace the cached token.
            yield* fs.writeFileString(tokenPath, "account-b-fresh");
            expect((yield* usage.probe).unavailable).toBeUndefined();
            expect(yield* fs.readFileString(usageTokenPath)).toBe("account-b-fresh");
            expect(yield* fs.readFileString(sourceHashPath)).toBe(
              NodeCrypto.createHash("sha256").update("account-b-fresh").digest("hex"),
            );
          }).pipe(Effect.provide(mockSpawnerLayer));

          expect(observedTokens).toEqual(["account-a-expired", "account-b-fresh"]);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "removes both usage-home token and source fingerprint on sign-out, non-OAuth switch, and clear()",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-clear-" });
          const profileDirectory = path.join(root, "profile");
          const tokenPath = path.join(
            profileDirectory,
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          const usageTokenPath = path.join(
            profileDirectory,
            "usage-home",
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          const sourceHashPath = `${usageTokenPath}.source-sha256`;
          yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
          yield* fs.writeFileString(tokenPath, "oauth-token");

          const mockSpawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeFakeSpawnHandle({
                  stdout: JSON.stringify(USAGE_OUTPUT),
                  exitCode: 0,
                }),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const oauthProbe = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
            });

            // 1. Sign-out (instance token deleted) clears both files.
            expect((yield* oauthProbe.probe).unavailable).toBeUndefined();
            expect(yield* fs.exists(usageTokenPath)).toBe(true);
            expect(yield* fs.exists(sourceHashPath)).toBe(true);
            yield* fs.remove(tokenPath);
            expect((yield* oauthProbe.probe).unavailable).toMatchObject({
              reason: "unsupported",
              message: expect.stringContaining("Sign in"),
            });
            expect(yield* fs.exists(usageTokenPath)).toBe(false);
            expect(yield* fs.exists(sourceHashPath)).toBe(false);

            // 2. Switching to non-OAuth (api-key) clears both files.
            yield* fs.writeFileString(tokenPath, "oauth-token");
            expect((yield* oauthProbe.probe).unavailable).toBeUndefined();
            expect(yield* fs.exists(usageTokenPath)).toBe(true);
            expect(yield* fs.exists(sourceHashPath)).toBe(true);
            const apiKeyProbe = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "gemini-api-key",
              environment: {},
              executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
            });
            expect((yield* apiKeyProbe.probe).unavailable).toEqual({ reason: "unsupported" });
            expect(yield* fs.exists(usageTokenPath)).toBe(false);
            expect(yield* fs.exists(sourceHashPath)).toBe(false);

            // 3. Explicit clear() clears both files.
            expect((yield* oauthProbe.probe).unavailable).toBeUndefined();
            expect(yield* fs.exists(usageTokenPath)).toBe(true);
            expect(yield* fs.exists(sourceHashPath)).toBe(true);
            yield* oauthProbe.clear;
            expect(yield* fs.exists(usageTokenPath)).toBe(false);
            expect(yield* fs.exists(sourceHashPath)).toBe(false);
          }).pipe(Effect.provide(mockSpawnerLayer));
        }).pipe(Effect.scoped),
    );

    it.effect(
      "heals a stale cached usage-home token by resyncing once on sign-in failure, and clears both files if fresh sync still fails",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-heal-" });
          const profileDirectory = path.join(root, "profile");
          const tokenPath = path.join(
            profileDirectory,
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          const usageTokenPath = path.join(
            profileDirectory,
            "usage-home",
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          const sourceHashPath = `${usageTokenPath}.source-sha256`;
          yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
          yield* fs.writeFileString(tokenPath, "good-source-token");

          const observedTokens: string[] = [];
          let forceSignInFailure = false;
          const mockSpawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.gen(function* () {
                const seen = yield* fs.readFileString(usageTokenPath);
                observedTokens.push(seen);
                if (forceSignInFailure || seen === "corrupted-cached-token") {
                  return makeFakeSpawnHandle({
                    stderr: "Error: Please sign in to view account usage.",
                    exitCode: 1,
                  });
                }
                return makeFakeSpawnHandle({
                  stdout: JSON.stringify(USAGE_OUTPUT),
                  exitCode: 0,
                });
              }).pipe(Effect.orDie),
            ),
          );

          yield* Effect.gen(function* () {
            const usage = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
            });

            // Seed cache with initial probe, then corrupt usageTokenPath while keeping source hash valid.
            expect((yield* usage.probe).unavailable).toBeUndefined();
            yield* fs.writeFileString(usageTokenPath, "corrupted-cached-token");

            // Next probe reuses corrupted cached token, gets `please sign in`, resyncs from tokenPath, and retries once.
            expect((yield* usage.probe).unavailable).toBeUndefined();
            expect(yield* fs.readFileString(usageTokenPath)).toBe("good-source-token");
            expect(yield* fs.exists(sourceHashPath)).toBe(true);

            // If both cached attempt and fresh retry fail with `please sign in`, both files are removed.
            forceSignInFailure = true;
            expect((yield* usage.probe).unavailable).toEqual({
              reason: "unsupported",
              message: "Sign in with Google to see Antigravity limits.",
            });
            expect(yield* fs.exists(usageTokenPath)).toBe(false);
            expect(yield* fs.exists(sourceHashPath)).toBe(false);

            // A fresh sync that fails with `please sign in` does not retry and removes both files.
            expect((yield* usage.probe).unavailable).toEqual({
              reason: "unsupported",
              message: "Sign in with Google to see Antigravity limits.",
            });
            expect(yield* fs.exists(usageTokenPath)).toBe(false);
            expect(yield* fs.exists(sourceHashPath)).toBe(false);
          }).pipe(Effect.provide(mockSpawnerLayer));

          expect(observedTokens).toEqual([
            "good-source-token",
            "corrupted-cached-token",
            "good-source-token",
            "good-source-token",
            "good-source-token",
            "good-source-token",
          ]);
        }).pipe(Effect.scoped),
    );

    it.effect("serializes concurrent probe() and clear() without leaving stale credentials", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-race-" });
        const profileDirectory = path.join(root, "profile");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        const usageTokenPath = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        const sourceHashPath = `${usageTokenPath}.source-sha256`;
        yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* fs.writeFileString(tokenPath, "concurrent-token");

        const firstSpawnEntered = yield* Deferred.make<void>();
        const allowFirstSpawnExit = yield* Deferred.make<void>();
        let inFlight = 0;
        let maxInFlight = 0;
        let spawnCount = 0;

        const mockSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              spawnCount += 1;
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              const isFirst = spawnCount === 1;
              if (isFirst) {
                yield* Deferred.succeed(firstSpawnEntered, undefined);
                yield* Deferred.await(allowFirstSpawnExit);
              }
              inFlight -= 1;
              return makeFakeSpawnHandle({
                stdout: JSON.stringify(USAGE_OUTPUT),
                exitCode: 0,
              });
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });

          const firstProbeFiber = yield* Effect.forkChild(usage.probe);
          yield* Deferred.await(firstSpawnEntered);

          const secondProbeFiber = yield* Effect.forkChild(usage.probe);
          const clearFiber = yield* Effect.forkChild(usage.clear);
          // Let queued fibers contend on the semaphore before releasing the first probe.
          yield* Effect.yieldNow;
          yield* Deferred.succeed(allowFirstSpawnExit, undefined);

          const [firstResult, secondResult] = yield* Effect.all([
            Fiber.join(firstProbeFiber),
            Fiber.join(secondProbeFiber),
          ]);
          yield* Fiber.join(clearFiber);

          expect(firstResult.unavailable).toBeUndefined();
          expect(secondResult.unavailable).toBeUndefined();
          expect(maxInFlight).toBe(1);
          expect(yield* fs.exists(usageTokenPath)).toBe(false);
          expect(yield* fs.exists(sourceHashPath)).toBe(false);
        }).pipe(Effect.provide(mockSpawnerLayer));
      }).pipe(Effect.scoped),
    );

    it.effect.each(["cold", "warm"] as const)(
      "re-reads tokenPath after waiting on executable (%s cache) for account switch and sign-out",
      (cacheState) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: `t3-agy-usage-exec-${cacheState}-`,
          });
          const profileDirectory = path.join(root, "profile");
          const tokenPath = path.join(
            profileDirectory,
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          const usageTokenPath = path.join(
            profileDirectory,
            "usage-home",
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          const sourceHashPath = `${usageTokenPath}.source-sha256`;
          yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });

          const makeAccountPayload = (remainingFraction: number) => ({
            ...USAGE_OUTPUT,
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    buckets: [
                      {
                        id: "gemini-5h",
                        name: "Five Hour Limit Remaining",
                        window: "5h",
                        remaining_fraction: remainingFraction,
                        reset_time: "2026-12-02T20:37:12Z",
                      },
                    ],
                  },
                ],
              },
            },
          });

          const observedTokens: string[] = [];
          const mockSpawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.gen(function* () {
                const seen = yield* fs.readFileString(usageTokenPath);
                observedTokens.push(seen);
                const remaining = seen.startsWith("account-b") ? 0.2 : 0.9;
                return makeFakeSpawnHandle({
                  stdout: JSON.stringify(makeAccountPayload(remaining)),
                  exitCode: 0,
                });
              }).pipe(Effect.orDie),
            ),
          );

          yield* Effect.gen(function* () {
            const seedIfWarm = Effect.gen(function* () {
              yield* fs.writeFileString(tokenPath, "account-a-token");
              yield* fs.remove(usageTokenPath, { force: true });
              yield* fs.remove(sourceHashPath, { force: true });
              if (cacheState === "warm") {
                const warmer = yield* makeAntigravityUsageProbe({
                  profileDirectory,
                  authMethod: "oauth-personal",
                  environment: {},
                  executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
                });
                const warmed = yield* warmer.probe;
                expect(warmed.windows[0]?.usedPercent).toBeCloseTo(10, 2);
                observedTokens.length = 0;
              }
            });

            // 1. Account switches from A to B while awaiting executable resolution.
            yield* seedIfWarm;
            const switchEntered = yield* Deferred.make<void>();
            const switchRelease = yield* Deferred.make<void>();
            const switchProbe = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              executable: Effect.gen(function* () {
                yield* Deferred.succeed(switchEntered, undefined);
                yield* Deferred.await(switchRelease);
                return { executablePath: "agy", version: "1.5.22" };
              }),
            });

            const switchFiber = yield* Effect.forkChild(switchProbe.probe);
            yield* Deferred.await(switchEntered);
            yield* fs.writeFileString(tokenPath, "account-b-token");
            yield* Deferred.succeed(switchRelease, undefined);

            const switchedLimits = yield* Fiber.join(switchFiber);
            expect(switchedLimits.unavailable).toBeUndefined();
            expect(switchedLimits.windows[0]?.usedPercent).toBeCloseTo(80, 2);
            expect(observedTokens).toEqual(["account-b-token"]);
            expect(yield* fs.readFileString(usageTokenPath)).toBe("account-b-token");
            expect(yield* fs.readFileString(sourceHashPath)).toBe(
              NodeCrypto.createHash("sha256").update("account-b-token").digest("hex"),
            );

            // 2. Sign-out deletes tokenPath while awaiting executable resolution (even with an older runtime).
            yield* seedIfWarm;
            observedTokens.length = 0;
            const deleteEntered = yield* Deferred.make<void>();
            const deleteRelease = yield* Deferred.make<void>();
            const deleteProbe = yield* makeAntigravityUsageProbe({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              executable: Effect.gen(function* () {
                yield* Deferred.succeed(deleteEntered, undefined);
                yield* Deferred.await(deleteRelease);
                return { executablePath: "agy", version: "1.5.21" };
              }),
            });

            const deleteFiber = yield* Effect.forkChild(deleteProbe.probe);
            yield* Deferred.await(deleteEntered);
            yield* fs.remove(tokenPath, { force: true });
            yield* Deferred.succeed(deleteRelease, undefined);

            const signedOutLimits = yield* Fiber.join(deleteFiber);
            expect(signedOutLimits.unavailable).toEqual({
              reason: "unsupported",
              message: "Sign in with Google to see Antigravity limits.",
            });
            expect(observedTokens).toEqual([]);
            expect(yield* fs.exists(usageTokenPath)).toBe(false);
            expect(yield* fs.exists(sourceHashPath)).toBe(false);
          }).pipe(Effect.provide(mockSpawnerLayer));
        }).pipe(Effect.scoped),
    );
  });

  it.live(
    "retries transient EBUSY removals during clear() until both usage-home credential files are deleted",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* baseFs.makeTempDirectoryScoped({
          prefix: "t3-agy-usage-clear-retry-",
        });
        const profileDirectory = path.join(root, "profile");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        const usageTokenPath = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        const sourceHashPath = `${usageTokenPath}.source-sha256`;
        yield* baseFs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* baseFs.writeFileString(tokenPath, "secret-token-value-123");

        let tokenRemoveAttempts = 0;
        let hashRemoveAttempts = 0;
        const flakyFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...baseFs,
          remove: (target, options) => {
            if (target === usageTokenPath && tokenRemoveAttempts < 2) {
              tokenRemoveAttempts += 1;
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Busy",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: target,
                  description: "EBUSY: resource busy or locked",
                }),
              );
            }
            if (target === sourceHashPath && hashRemoveAttempts < 2) {
              hashRemoveAttempts += 1;
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Busy",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: target,
                  description: "EBUSY: resource busy or locked",
                }),
              );
            }
            return baseFs.remove(target, options);
          },
        } satisfies FileSystem.FileSystem);

        const warnings: string[] = [];
        const loggerLayer = Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") {
                warnings.push(String(message));
              }
            }),
          ],
          { mergeWithExisting: false },
        );

        const mockSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeFakeSpawnHandle({
                stdout: JSON.stringify(USAGE_OUTPUT),
                exitCode: 0,
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });

          // Seed cached files first using normal probe (no retries needed on hash remove before first write).
          hashRemoveAttempts = 2;
          expect((yield* usage.probe).unavailable).toBeUndefined();
          expect(yield* baseFs.exists(usageTokenPath)).toBe(true);
          expect(yield* baseFs.exists(sourceHashPath)).toBe(true);

          // Reset counters so clear() hits 2 transient EBUSY failures on each file before succeeding on attempt 3.
          tokenRemoveAttempts = 0;
          hashRemoveAttempts = 0;
          yield* usage.clear;

          expect(tokenRemoveAttempts).toBe(2);
          expect(hashRemoveAttempts).toBe(2);
          expect(yield* baseFs.exists(usageTokenPath)).toBe(false);
          expect(yield* baseFs.exists(sourceHashPath)).toBe(false);
          expect(warnings).toEqual([]);
        }).pipe(Effect.provide(Layer.mergeAll(flakyFsLayer, mockSpawnerLayer, loggerLayer)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "clears the source fingerprint before a persistently locked token file, logs a sanitized warning, and never reuses stale cache",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* baseFs.makeTempDirectoryScoped({
          prefix: "t3-agy-usage-clear-locked-",
        });
        const profileDirectory = path.join(root, "profile");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        const usageTokenPath = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        const sourceHashPath = `${usageTokenPath}.source-sha256`;
        const secretToken = "TOP_SECRET_OAUTH_TOKEN_XYZ";
        yield* baseFs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* baseFs.writeFileString(tokenPath, secretToken);

        let lockUsageToken = false;
        const removeOrder: string[] = [];
        const lockedFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...baseFs,
          remove: (target, options) => {
            if (lockUsageToken && (target === sourceHashPath || target === usageTokenPath)) {
              removeOrder.push(target);
            }
            if (lockUsageToken && target === usageTokenPath) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Busy",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: target,
                  description: `EBUSY locked ${secretToken}`,
                }),
              );
            }
            return baseFs.remove(target, options);
          },
        } satisfies FileSystem.FileSystem);

        const warnings: string[] = [];
        const loggerLayer = Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") {
                warnings.push(
                  Array.isArray(message)
                    ? message.map((item) => JSON.stringify(item)).join(" ")
                    : JSON.stringify(message),
                );
              }
            }),
          ],
          { mergeWithExisting: false },
        );

        const observedTokens: string[] = [];
        const mockSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const seen = yield* baseFs.readFileString(usageTokenPath);
              observedTokens.push(seen);
              if (seen === secretToken) {
                yield* baseFs.writeFileString(usageTokenPath, "stale-refreshed-token");
              }
              return makeFakeSpawnHandle({
                stdout: JSON.stringify(USAGE_OUTPUT),
                exitCode: 0,
              });
            }).pipe(Effect.orDie),
          ),
        );

        yield* Effect.gen(function* () {
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });

          // Warm cache: usageTokenPath now holds "stale-refreshed-token" while tokenPath holds secretToken.
          expect((yield* usage.probe).unavailable).toBeUndefined();
          expect(yield* baseFs.readFileString(usageTokenPath)).toBe("stale-refreshed-token");
          expect(yield* baseFs.exists(sourceHashPath)).toBe(true);

          // Lock usageTokenPath persistently; clear() must remove .source-sha256 first, warn without leaking secrets, and not throw.
          lockUsageToken = true;
          yield* usage.clear;

          expect(removeOrder[0]).toBe(sourceHashPath);
          expect(yield* baseFs.exists(sourceHashPath)).toBe(false);
          expect(yield* baseFs.exists(usageTokenPath)).toBe(true);
          expect(warnings.length).toBeGreaterThan(0);
          expect(warnings.join("\n")).toContain(
            "Failed to clear Antigravity usage credential file.",
          );
          expect(warnings.join("\n")).toContain("antigravity-oauth-token");
          expect(warnings.join("\n")).not.toContain(secretToken);

          // Once unlocked, the next probe must NOT reuse "stale-refreshed-token" because .source-sha256 was cleared.
          lockUsageToken = false;
          expect((yield* usage.probe).unavailable).toBeUndefined();
          expect(observedTokens).toEqual([secretToken, secretToken]);
        }).pipe(Effect.provide(Layer.mergeAll(lockedFsLayer, mockSpawnerLayer, loggerLayer)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const makeDualLockedFileSystemLayer = (
    baseFs: FileSystem.FileSystem,
    lockedPaths: ReadonlySet<string>,
    isLocked: () => boolean,
  ) =>
    Layer.succeed(FileSystem.FileSystem, {
      ...baseFs,
      remove: (target, options) => {
        if (isLocked() && lockedPaths.has(target)) {
          return Effect.fail(
            PlatformError.systemError({
              _tag: "Busy",
              module: "FileSystem",
              method: "remove",
              pathOrDescriptor: target,
              description: "EBUSY: resource busy or locked",
            }),
          );
        }
        return baseFs.remove(target, options);
      },
      rename: (oldPath, newPath) => {
        if (isLocked() && lockedPaths.has(newPath)) {
          return Effect.fail(
            PlatformError.systemError({
              _tag: "Busy",
              module: "FileSystem",
              method: "rename",
              pathOrDescriptor: newPath,
              description: "EBUSY: resource busy or locked",
            }),
          );
        }
        return baseFs.rename(oldPath, newPath);
      },
    } satisfies FileSystem.FileSystem);

  it.live(
    "forces a fresh sync on direct probe after dual-file lock clear() failure, then clears .invalidated and resumes caching",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* baseFs.makeTempDirectoryScoped({
          prefix: "t3-agy-dual-lock-direct-",
        });
        const profileDirectory = path.join(root, "profile");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        const usageTokenPath = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        const sourceHashPath = `${usageTokenPath}.source-sha256`;
        const invalidatedPath = `${usageTokenPath}.invalidated`;
        yield* baseFs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* baseFs.writeFileString(tokenPath, "account-a-source");

        let locked = false;
        const lockedFsLayer = makeDualLockedFileSystemLayer(
          baseFs,
          new Set([usageTokenPath, sourceHashPath]),
          () => locked,
        );

        const observedTokens: string[] = [];
        let refreshCount = 0;
        const mockSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const seen = yield* baseFs.readFileString(usageTokenPath);
              observedTokens.push(seen);
              if (seen === "account-a-source") {
                refreshCount += 1;
                yield* baseFs.writeFileString(usageTokenPath, `account-a-warm-${refreshCount}`);
              }
              return makeFakeSpawnHandle({
                stdout: JSON.stringify(USAGE_OUTPUT),
                exitCode: 0,
              });
            }).pipe(Effect.orDie),
          ),
        );

        yield* Effect.gen(function* () {
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });

          // 1. Warm cache.
          expect((yield* usage.probe).unavailable).toBeUndefined();
          expect(yield* baseFs.readFileString(usageTokenPath)).toBe("account-a-warm-1");

          // 2. Both files persistently locked during clear() -> writes .invalidated.
          locked = true;
          yield* usage.clear;
          expect(yield* baseFs.exists(usageTokenPath)).toBe(true);
          expect(yield* baseFs.exists(sourceHashPath)).toBe(true);
          expect(yield* baseFs.exists(invalidatedPath)).toBe(true);

          // 3. Unlock and probe directly -> must re-sync from source A (not reuse warm-1), clear .invalidated, then reuse warm-2.
          locked = false;
          expect((yield* usage.probe).unavailable).toBeUndefined();
          expect(yield* baseFs.exists(invalidatedPath)).toBe(false);
          expect((yield* usage.probe).unavailable).toBeUndefined();
        }).pipe(Effect.provide(Layer.mergeAll(lockedFsLayer, mockSpawnerLayer)));

        expect(observedTokens).toEqual([
          "account-a-source",
          "account-a-source",
          "account-a-warm-2",
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "forces a fresh sync across a recreated makeAntigravityUsageProbe instance after dual-file lock clear() failure",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* baseFs.makeTempDirectoryScoped({
          prefix: "t3-agy-dual-lock-restart-",
        });
        const profileDirectory = path.join(root, "profile");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        const usageTokenPath = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        const sourceHashPath = `${usageTokenPath}.source-sha256`;
        const invalidatedPath = `${usageTokenPath}.invalidated`;
        yield* baseFs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* baseFs.writeFileString(tokenPath, "account-a-source");

        let locked = false;
        const lockedFsLayer = makeDualLockedFileSystemLayer(
          baseFs,
          new Set([usageTokenPath, sourceHashPath]),
          () => locked,
        );

        const observedTokens: string[] = [];
        const mockSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const seen = yield* baseFs.readFileString(usageTokenPath);
              observedTokens.push(seen);
              if (seen === "account-a-source") {
                yield* baseFs.writeFileString(usageTokenPath, "account-a-warm");
              }
              return makeFakeSpawnHandle({
                stdout: JSON.stringify(USAGE_OUTPUT),
                exitCode: 0,
              });
            }).pipe(Effect.orDie),
          ),
        );

        yield* Effect.gen(function* () {
          const firstProbe = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });
          expect((yield* firstProbe.probe).unavailable).toBeUndefined();

          locked = true;
          yield* firstProbe.clear;
          expect(yield* baseFs.exists(invalidatedPath)).toBe(true);

          // Recreate a fresh probe instance after unlock; it must still honor .invalidated on disk.
          locked = false;
          const recreatedProbe = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });
          expect((yield* recreatedProbe.probe).unavailable).toBeUndefined();
          expect(yield* baseFs.exists(invalidatedPath)).toBe(false);
        }).pipe(Effect.provide(Layer.mergeAll(lockedFsLayer, mockSpawnerLayer)));

        expect(observedTokens).toEqual(["account-a-source", "account-a-source"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "forces a fresh sync in makeAntigravityProvider after dual-file lock during usage-access revocation and re-grant",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* baseFs.makeTempDirectoryScoped({
          prefix: "t3-agy-dual-lock-provider-",
        });
        const profileDirectory = path.join(root, "profile");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        const usageTokenPath = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        const sourceHashPath = `${usageTokenPath}.source-sha256`;
        yield* baseFs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* baseFs.writeFileString(tokenPath, "account-a-source");

        let locked = false;
        const lockedFsLayer = makeDualLockedFileSystemLayer(
          baseFs,
          new Set([usageTokenPath, sourceHashPath]),
          () => locked,
        );

        const observedTokens: string[] = [];
        const mockSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const seen = yield* baseFs.readFileString(usageTokenPath);
              observedTokens.push(seen);
              if (seen === "account-a-source") {
                yield* baseFs.writeFileString(usageTokenPath, "account-a-warm");
              }
              return makeFakeSpawnHandle({
                stdout: JSON.stringify(USAGE_OUTPUT),
                exitCode: 0,
              });
            }).pipe(Effect.orDie),
          ),
        );

        const providerHostLayer = ProviderHostLive.layer.pipe(
          Layer.provideMerge(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunScopeWork: () => Effect.succeed(false),
            }),
          ),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-agy-usage-provider-" }).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer)),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });

          let allowed = true;
          let generation = 0;
          const initialProbe = yield* Deferred.make<EffectAcpSchema.InitializeResponse>();
          const instanceId = ProviderInstanceId.make("antigravity-dual-lock");
          const driver = ProviderDriverKind.make("antigravity");
          const provider = yield* makeAntigravityProvider(
            decodeAntigravitySettings({ enabled: true, customModels: [] }),
            {
              stampIdentity: (snapshot) => Effect.succeed({ ...snapshot, instanceId, driver }),
              probeUsage: usage.probe,
              clearUsage: usage.clear,
              usageAccess: Effect.sync(() => allowed),
              usageAccessGeneration: Effect.sync(() => generation),
              probe: Deferred.await(initialProbe),
              supportsTextGeneration: Effect.succeed(true),
            },
          );
          const nextPublish = (predicate: (snapshot: ServerProvider) => boolean) =>
            Stream.toPull(provider.snapshot.streamChanges.pipe(Stream.filter(predicate))).pipe(
              Effect.flatMap((pull) =>
                pull.pipe(
                  Effect.map((snapshots) => snapshots[0]),
                  Effect.forkChild({ startImmediately: true }),
                ),
              ),
              Effect.map(Fiber.join),
            );

          const firstLimitsPublished = yield* nextPublish(
            (snapshot) => (snapshot.usageLimits?.windows.length ?? 0) > 0,
          );
          yield* Deferred.succeed(initialProbe, {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, audio: true, embeddedContext: true },
              sessionCapabilities: { list: {}, resume: {} },
            },
            authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
            agentInfo: {
              name: "antigravity-acp",
              title: "Google Antigravity",
              version: "1.5.22",
            },
          });
          expect((yield* firstLimitsPublished)?.usageLimits?.windows.length).toBeGreaterThan(0);
          expect(observedTokens).toEqual(["account-a-source"]);

          // Revoke usage access while both cached files are locked.
          locked = true;
          allowed = false;
          generation += 1;
          const deniedPublished = yield* nextPublish(
            (snapshot) => snapshot.usageLimits?.needsUsageAccess === true,
          );
          yield* provider.snapshot.onUsageAccessChanged!(false);
          expect((yield* deniedPublished)?.usageLimits?.needsUsageAccess).toBe(true);

          // Unlock and re-grant usage access -> must re-sync from source A rather than reusing account-a-warm.
          locked = false;
          allowed = true;
          generation += 1;
          const regrantedPublished = yield* nextPublish(
            (snapshot) => (snapshot.usageLimits?.windows.length ?? 0) > 0,
          );
          yield* provider.snapshot.onUsageAccessChanged!(true);
          expect((yield* regrantedPublished)?.usageLimits?.windows.length).toBeGreaterThan(0);
        }).pipe(Effect.provide(Layer.mergeAll(providerHostLayer, lockedFsLayer, mockSpawnerLayer)));

        expect(observedTokens).toEqual(["account-a-source", "account-a-source"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "returns probeFailed with zero CLI calls and keeps .invalidated when both cached files stay locked on subsequent probe",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* baseFs.makeTempDirectoryScoped({
          prefix: "t3-agy-dual-lock-still-locked-",
        });
        const profileDirectory = path.join(root, "profile");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        const usageTokenPath = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        const sourceHashPath = `${usageTokenPath}.source-sha256`;
        const invalidatedPath = `${usageTokenPath}.invalidated`;
        yield* baseFs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* baseFs.writeFileString(tokenPath, "account-a-source");

        let locked = false;
        const lockedFsLayer = makeDualLockedFileSystemLayer(
          baseFs,
          new Set([usageTokenPath, sourceHashPath]),
          () => locked,
        );

        let spawnCount = 0;
        const mockSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              spawnCount += 1;
              yield* baseFs.writeFileString(usageTokenPath, "account-a-warm");
              return makeFakeSpawnHandle({
                stdout: JSON.stringify(USAGE_OUTPUT),
                exitCode: 0,
              });
            }).pipe(Effect.orDie),
          ),
        );

        yield* Effect.gen(function* () {
          const usage = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });

          expect((yield* usage.probe).unavailable).toBeUndefined();
          expect(spawnCount).toBe(1);

          // Lock both files, fail clear(), and probe again while still locked.
          locked = true;
          yield* usage.clear;
          expect(yield* baseFs.exists(invalidatedPath)).toBe(true);

          const failedLimits = yield* usage.probe;
          expect(failedLimits.windows).toEqual([]);
          expect(failedLimits.unavailable).toMatchObject({ reason: "probeFailed" });
          expect(spawnCount).toBe(1);
          expect(yield* baseFs.exists(invalidatedPath)).toBe(true);
        }).pipe(Effect.provide(Layer.mergeAll(lockedFsLayer, mockSpawnerLayer)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "shares process-wide invalidation across existing and recreated probe instances when dual removal and .invalidated write all fail",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* baseFs.makeTempDirectoryScoped({
          prefix: "t3-agy-shared-inval-probe-",
        });
        const profileDirectory = path.join(root, "profile");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        const usageTokenPath = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        const sourceHashPath = `${usageTokenPath}.source-sha256`;
        const invalidatedPath = `${usageTokenPath}.invalidated`;
        const secretSourceToken = "account-a-source-secret";
        yield* baseFs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* baseFs.writeFileString(tokenPath, secretSourceToken);

        let locked = false;
        const lockedPaths = new Set([usageTokenPath, sourceHashPath]);
        const lockedFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...baseFs,
          remove: (target, options) => {
            if (locked && lockedPaths.has(target)) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Busy",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: target,
                  description: "EBUSY: resource busy or locked",
                }),
              );
            }
            return baseFs.remove(target, options);
          },
          rename: (oldPath, newPath) => {
            if (locked && (lockedPaths.has(newPath) || newPath === invalidatedPath)) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: newPath,
                  description: "ENOSPC: no space left on device",
                }),
              );
            }
            return baseFs.rename(oldPath, newPath);
          },
        } satisfies FileSystem.FileSystem);

        const warnings: string[] = [];
        const loggerLayer = Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") {
                warnings.push(
                  Array.isArray(message)
                    ? message.map((item) => JSON.stringify(item)).join(" ")
                    : JSON.stringify(message),
                );
              }
            }),
          ],
          { mergeWithExisting: false },
        );

        const observedTokens: string[] = [];
        let refreshCount = 0;
        const mockSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const seen = yield* baseFs.readFileString(usageTokenPath);
              observedTokens.push(seen);
              if (seen === secretSourceToken) {
                refreshCount += 1;
                yield* baseFs.writeFileString(usageTokenPath, `account-a-warm-${refreshCount}`);
              }
              return makeFakeSpawnHandle({
                stdout: JSON.stringify(USAGE_OUTPUT),
                exitCode: 0,
              });
            }).pipe(Effect.orDie),
          ),
        );

        yield* Effect.gen(function* () {
          const firstProbe = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });
          const peerProbe = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });

          // 1. Warm cache on firstProbe.
          expect((yield* firstProbe.probe).unavailable).toBeUndefined();
          expect(yield* baseFs.readFileString(usageTokenPath)).toBe("account-a-warm-1");

          // 2. Dual remove + .invalidated write all fail during clear(); no disk marker exists.
          locked = true;
          yield* firstProbe.clear;
          expect(yield* baseFs.exists(usageTokenPath)).toBe(true);
          expect(yield* baseFs.exists(sourceHashPath)).toBe(true);
          expect(yield* baseFs.exists(invalidatedPath)).toBe(false);
          expect(warnings.join("\n")).toContain(
            "Failed to write Antigravity usage invalidation marker.",
          );
          expect(warnings.join("\n")).not.toContain(secretSourceToken);

          // 3. Unlock -> another already-existing instance must re-sync from source A, then resume caching.
          locked = false;
          expect((yield* peerProbe.probe).unavailable).toBeUndefined();
          expect((yield* peerProbe.probe).unavailable).toBeUndefined();

          // 4. Repeat dual-lock + failed .invalidated write, then recreate a brand-new instance after unlock.
          locked = true;
          yield* peerProbe.clear;
          expect(yield* baseFs.exists(invalidatedPath)).toBe(false);

          locked = false;
          const recreatedProbe = yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
            executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
          });
          expect((yield* recreatedProbe.probe).unavailable).toBeUndefined();
          expect((yield* recreatedProbe.probe).unavailable).toBeUndefined();

          // 5. Clean dual clear removes both files and clears process-wide invalidation cleanly.
          yield* recreatedProbe.clear;
          expect(yield* baseFs.exists(usageTokenPath)).toBe(false);
          expect(yield* baseFs.exists(sourceHashPath)).toBe(false);
        }).pipe(Effect.provide(Layer.mergeAll(lockedFsLayer, mockSpawnerLayer, loggerLayer)));

        expect(observedTokens).toEqual([
          secretSourceToken,
          secretSourceToken,
          "account-a-warm-2",
          secretSourceToken,
          "account-a-warm-3",
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "shares process-wide invalidation across makeAntigravityProvider revoke, teardown, and recreated provider re-grant when .invalidated write fails",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* baseFs.makeTempDirectoryScoped({
          prefix: "t3-agy-shared-inval-provider-",
        });
        const profileDirectory = path.join(root, "profile");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        const usageTokenPath = path.join(
          profileDirectory,
          "usage-home",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        const sourceHashPath = `${usageTokenPath}.source-sha256`;
        const invalidatedPath = `${usageTokenPath}.invalidated`;
        yield* baseFs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* baseFs.writeFileString(tokenPath, "account-a-source");

        let locked = false;
        const lockedPaths = new Set([usageTokenPath, sourceHashPath]);
        const lockedFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...baseFs,
          remove: (target, options) => {
            if (locked && lockedPaths.has(target)) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Busy",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: target,
                  description: "EBUSY: resource busy or locked",
                }),
              );
            }
            return baseFs.remove(target, options);
          },
          rename: (oldPath, newPath) => {
            if (locked && (lockedPaths.has(newPath) || newPath === invalidatedPath)) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: newPath,
                  description: "ENOSPC: no space left on device",
                }),
              );
            }
            return baseFs.rename(oldPath, newPath);
          },
        } satisfies FileSystem.FileSystem);

        const observedTokens: string[] = [];
        const mockSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const seen = yield* baseFs.readFileString(usageTokenPath);
              observedTokens.push(seen);
              if (seen === "account-a-source") {
                yield* baseFs.writeFileString(usageTokenPath, "account-a-warm");
              }
              return makeFakeSpawnHandle({
                stdout: JSON.stringify(USAGE_OUTPUT),
                exitCode: 0,
              });
            }).pipe(Effect.orDie),
          ),
        );

        const providerHostLayer = ProviderHostLive.layer.pipe(
          Layer.provideMerge(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunScopeWork: () => Effect.succeed(false),
            }),
          ),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-agy-shared-inval-host-" }).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer)),
            ),
          ),
        );

        const initResponse: EffectAcpSchema.InitializeResponse = {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
            sessionCapabilities: { list: {}, resume: {} },
          },
          authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
          agentInfo: {
            name: "antigravity-acp",
            title: "Google Antigravity",
            version: "1.5.22",
          },
        };

        const instanceId = ProviderInstanceId.make("antigravity-shared-inval");
        const driver = ProviderDriverKind.make("antigravity");

        yield* Effect.gen(function* () {
          // 1. First provider warms cache, then revokes while dual files are locked and .invalidated write fails, then tears down.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const usage = yield* makeAntigravityUsageProbe({
                profileDirectory,
                authMethod: "oauth-personal",
                environment: {},
                executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
              });
              let allowed = true;
              let generation = 0;
              const initialProbe = yield* Deferred.make<EffectAcpSchema.InitializeResponse>();
              const provider = yield* makeAntigravityProvider(
                decodeAntigravitySettings({ enabled: true, customModels: [] }),
                {
                  stampIdentity: (snapshot) => Effect.succeed({ ...snapshot, instanceId, driver }),
                  probeUsage: usage.probe,
                  clearUsage: usage.clear,
                  usageAccess: Effect.sync(() => allowed),
                  usageAccessGeneration: Effect.sync(() => generation),
                  probe: Deferred.await(initialProbe),
                  supportsTextGeneration: Effect.succeed(true),
                },
              );
              const nextPublish = (predicate: (snapshot: ServerProvider) => boolean) =>
                Stream.toPull(provider.snapshot.streamChanges.pipe(Stream.filter(predicate))).pipe(
                  Effect.flatMap((pull) =>
                    pull.pipe(
                      Effect.map((snapshots) => snapshots[0]),
                      Effect.forkChild({ startImmediately: true }),
                    ),
                  ),
                  Effect.map(Fiber.join),
                );

              const firstLimitsPublished = yield* nextPublish(
                (snapshot) => (snapshot.usageLimits?.windows.length ?? 0) > 0,
              );
              yield* Deferred.succeed(initialProbe, initResponse);
              expect((yield* firstLimitsPublished)?.usageLimits?.windows.length).toBeGreaterThan(0);

              locked = true;
              allowed = false;
              generation += 1;
              const deniedPublished = yield* nextPublish(
                (snapshot) => snapshot.usageLimits?.needsUsageAccess === true,
              );
              yield* provider.snapshot.onUsageAccessChanged!(false);
              expect((yield* deniedPublished)?.usageLimits?.needsUsageAccess).toBe(true);
              expect(yield* baseFs.exists(invalidatedPath)).toBe(false);
            }),
          );

          // 2. Unlock and spin up a brand-new provider + probe with access re-granted; must re-sync source A, not warm.
          locked = false;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const usage = yield* makeAntigravityUsageProbe({
                profileDirectory,
                authMethod: "oauth-personal",
                environment: {},
                executable: Effect.succeed({ executablePath: "agy", version: "1.5.22" }),
              });
              const initialProbe = yield* Deferred.make<EffectAcpSchema.InitializeResponse>();
              const provider = yield* makeAntigravityProvider(
                decodeAntigravitySettings({ enabled: true, customModels: [] }),
                {
                  stampIdentity: (snapshot) => Effect.succeed({ ...snapshot, instanceId, driver }),
                  probeUsage: usage.probe,
                  clearUsage: usage.clear,
                  usageAccess: Effect.succeed(true),
                  usageAccessGeneration: Effect.succeed(2),
                  probe: Deferred.await(initialProbe),
                  supportsTextGeneration: Effect.succeed(true),
                },
              );
              const nextPublish = (predicate: (snapshot: ServerProvider) => boolean) =>
                Stream.toPull(provider.snapshot.streamChanges.pipe(Stream.filter(predicate))).pipe(
                  Effect.flatMap((pull) =>
                    pull.pipe(
                      Effect.map((snapshots) => snapshots[0]),
                      Effect.forkChild({ startImmediately: true }),
                    ),
                  ),
                  Effect.map(Fiber.join),
                );

              const regrantedPublished = yield* nextPublish(
                (snapshot) => (snapshot.usageLimits?.windows.length ?? 0) > 0,
              );
              yield* Deferred.succeed(initialProbe, initResponse);
              expect((yield* regrantedPublished)?.usageLimits?.windows.length).toBeGreaterThan(0);
            }),
          );
        }).pipe(Effect.provide(Layer.mergeAll(providerHostLayer, lockedFsLayer, mockSpawnerLayer)));

        expect(observedTokens).toEqual(["account-a-source", "account-a-source"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

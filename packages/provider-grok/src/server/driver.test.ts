import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { GrokDriver } from "./driver.ts";
import { resolveLatestProviderVersion } from "@t3tools/provider-core/server/maintenanceResolver";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";

const layerTest = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Disabled Grok must not make an HTTP request")),
    ),
  ),
);

const noSpawner = ChildProcessSpawner.make(() =>
  Effect.die("Disabled Grok must not spawn a process"),
);

/** Answers every spawn with `onSpawn(command, args)` on stdout, like a stub `brew`. */
function stdoutSpawner(onSpawn: (command: string, args: ReadonlyArray<string>) => string) {
  return ChildProcessSpawner.make((command) => {
    const { command: executable, args } = command as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(onSpawn(executable, args))),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

// The `#!/bin/sh` stub below cannot be resolved as an executable on Windows.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

it.layer(layerTest)("GrokDriver", (it) => {
  // Each case puts a stub `brew` at `<prefix>/bin/brew` beside the Grok binary.
  const homebrewCases = [
    {
      name: "upgrades a Homebrew grok-build cask through brew",
      binary: ["Caskroom", "grok-build", "1.2.3,456", "grok"],
      reportedPrefix: "own",
      brewArgs: [["--prefix"]],
      latestVersion: "1.2.4",
      update: (brewPath: string, _binaryPath: string) => ({
        command: "brew upgrade --cask grok-build",
        executable: brewPath,
        args: ["upgrade", "--cask", "grok-build"],
        lockKey: "homebrew",
      }),
    },
    {
      // `grok update` would install a second copy beside the cask.
      name: "stays manual-only for a cask another brew prefix owns",
      binary: ["Caskroom", "grok-build", "1.2.3", "grok"],
      reportedPrefix: "/opt/homebrew",
      brewArgs: [["--prefix"]],
      latestVersion: undefined,
      update: () => null,
    },
    {
      // A formula keg such as `node` holding an npm global is not Grok's owner.
      name: "keeps grok update for an npm global inside a Homebrew node keg",
      binary: [
        "Cellar",
        "node",
        "22",
        "lib",
        "node_modules",
        "@xai-official",
        "grok",
        "bin",
        "grok",
      ],
      reportedPrefix: "own",
      brewArgs: [],
      latestVersion: undefined,
      update: (_brewPath: string, binaryPath: string) => ({
        executable: binaryPath,
        args: ["update"],
        lockKey: "grok",
        // npm 12 otherwise skips the postinstall that installs the new binary.
        env: expect.objectContaining({ npm_config_allow_scripts: "@xai-official/grok" }),
      }),
    },
  ] as const;

  for (const testCase of homebrewCases) {
    it.effect.skipIf(windowsHost)(testCase.name, () => {
      const brewArgs: Array<ReadonlyArray<string>> = [];
      let prefix = "";
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        prefix = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-grok-brew-" }));
        const brewPath = path.join(prefix, "bin", "brew");
        const binaryPath = path.join(prefix, ...testCase.binary);
        for (const executable of [brewPath, binaryPath]) {
          yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
          yield* fs.writeFileString(executable, "#!/bin/sh\n");
          yield* fs.chmod(executable, 0o755);
        }

        const instance = yield* GrokDriver.create({
          instanceId: ProviderInstanceId.make("grok-homebrew"),
          displayName: "Grok test",
          enabled: false,
          environment: [],
          config: { ...GrokDriver.defaultConfig(), binaryPath },
        });
        const capabilities = yield* instance.snapshot.resolveMaintenance();

        const update = testCase.update(brewPath, binaryPath);
        expect(brewArgs).toEqual(testCase.brewArgs);
        expect(capabilities.update).toEqual(update && expect.objectContaining(update));
        if (testCase.latestVersion !== undefined) {
          expect(yield* resolveLatestProviderVersion(capabilities)).toBe(testCase.latestVersion);
          expect(brewArgs).toEqual([...testCase.brewArgs, ["info", "--json=v2", "grok-build"]]);
        }
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          stdoutSpawner((command, args) => {
            expect(command).toBe(`${prefix}/bin/brew`);
            brewArgs.push(args);
            if (args[0] === "--prefix") {
              return `${testCase.reportedPrefix === "own" ? prefix : testCase.reportedPrefix}\n`;
            }
            return JSON.stringify({ casks: [{ version: "1.2.4,789" }] });
          }),
        ),
      );
    });
  }

  // `grok update` installs into `$GROK_HOME/bin`, so an instance GROK_HOME that does not own
  // binaryPath would update a different copy and leave the verified binary outdated.
  // `target` is where `bin/grok` links; null is a copied binary, as the Windows installer leaves.
  const scriptInstallCases = [
    { target: "grok-1.0.77", downloads: false, owner: ".grok" },
    { target: "../downloads/grok-linux-x86_64", downloads: true, owner: ".grok" },
    { target: "../downloads/grok-1.0.88-linux-x86_64", downloads: true, owner: ".grok" },
    { target: null, downloads: true, owner: ".grok" },
    { target: null, downloads: false, owner: ".grok-hub" },
  ] as const;
  for (const { target, downloads, owner } of scriptInstallCases) {
    it.effect.skipIf(windowsHost)(
      `runs grok update with GROK_HOME=${owner} for bin/grok -> ${target ?? "copy"}${downloads ? " beside downloads" : ""}`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-grok-home-" }),
          );
          const scriptHome = path.join(home, ".grok");
          const binaryPath = path.join(scriptHome, "bin", "grok");
          const targetPath = path.resolve(path.dirname(binaryPath), target ?? "grok");
          yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
          if (downloads) {
            yield* fs.makeDirectory(path.join(scriptHome, "downloads"), { recursive: true });
          }
          yield* fs.writeFileString(targetPath, "#!/bin/sh\n");
          yield* fs.chmod(targetPath, 0o755);
          if (target) yield* fs.symlink(target, binaryPath);

          const instance = yield* GrokDriver.create({
            instanceId: ProviderInstanceId.make("grok-separate-home"),
            displayName: "Grok test",
            enabled: false,
            environment: [
              { name: "GROK_HOME", value: path.join(home, ".grok-hub"), sensitive: false },
            ],
            config: { ...GrokDriver.defaultConfig(), binaryPath },
          });
          const { update } = yield* instance.snapshot.resolveMaintenance();

          expect(update).toEqual(
            expect.objectContaining({
              executable: binaryPath,
              args: ["update"],
              env: expect.objectContaining({ GROK_HOME: path.join(home, owner) }),
            }),
          );
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawner)),
    );
  }

  // An `npx t3` server inherits npm_config_user_agent, which Grok ranks above `[cli] installer`.
  it.effect.skipIf(windowsHost)("keeps a script install off the npm updater under npx", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-grok-" }));
      const downloaded = path.join(home, ".grok", "downloads", "grok-linux-x86_64");
      const binaryPath = path.join(home, ".grok", "bin", "grok");
      yield* fs.makeDirectory(path.dirname(downloaded), { recursive: true });
      yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
      yield* fs.writeFileString(downloaded, "#!/bin/sh\n");
      yield* fs.chmod(downloaded, 0o755);
      yield* fs.symlink(downloaded, binaryPath);

      const instance = yield* GrokDriver.create({
        instanceId: ProviderInstanceId.make("grok-script"),
        displayName: "Grok test",
        enabled: false,
        environment: [
          {
            name: "npm_config_user_agent",
            value: "npm/11.6.2 node/v24.11.0 linux x64 workspaces/false",
            sensitive: false,
          },
        ],
        config: { ...GrokDriver.defaultConfig(), binaryPath },
      });
      const updateEnv = (yield* instance.snapshot.resolveMaintenance()).update?.env ?? {};
      // The maintenance runner spawns with extendEnv, layering this over the server's process.env.
      const env: NodeJS.ProcessEnv = {
        npm_config_user_agent: "npm/11.6.2 node/v24.11.0",
        ...updateEnv,
      };
      expect(env.GROK_INSTALLER === "internal" || env.npm_config_user_agent === undefined).toBe(
        true,
      );
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawner)),
  );

  it.effect("stays manual-only when the configured executable does not exist", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-grok-missing-" });
      const instance = yield* GrokDriver.create({
        instanceId: ProviderInstanceId.make("grok-missing"),
        displayName: "Grok test",
        enabled: false,
        environment: [],
        config: { ...GrokDriver.defaultConfig(), binaryPath: path.join(tempDir, "grok") },
      });
      expect((yield* instance.snapshot.resolveMaintenance()).update).toBeNull();
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawner)),
  );

  it.effect(
    "clears Grok auth.email immediately on usageAccess revocation and drops stale in-flight account reads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const grokHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-grok-revoke-" });
        yield* fs.writeFileString(
          path.join(grokHome, "auth.json"),
          JSON.stringify({
            "https://accounts.x.ai/sign-in": {
              key: "test-token",
              auth_mode: "cached_token",
              email: "grok-user@x.ai",
            },
          }),
        );

        let allowed = true;
        let generation = 0;
        let pauseNextBilling = false;
        const secondBillingStarted = yield* Deferred.make<void>();
        const secondBillingRelease = yield* Deferred.make<void>();

        const spawner = ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          const joined = args.join(" ");
          if (joined.includes("--version")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(Stream.make("grok 1.0.60\n")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          if (joined.includes("models")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(2),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(Stream.make("You are logged in.\n- grok-build\n")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          // Fail ACP initialize immediately so status probe returns fast without waiting for timeout.
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(3),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });

        const http = HttpClient.make((request) =>
          Effect.gen(function* () {
            const paused = pauseNextBilling;
            if (paused) {
              pauseNextBilling = false;
              yield* Deferred.succeed(secondBillingStarted, undefined);
              yield* Deferred.await(secondBillingRelease);
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                config: {
                  creditUsagePercent: paused ? 90 : 25,
                  currentPeriod: {
                    type: "USAGE_PERIOD_TYPE_WEEKLY",
                    start: "2026-11-01T00:00:00Z",
                    end: "2026-11-08T00:00:00Z",
                  },
                },
              }),
            );
          }),
        );

        const instance = yield* GrokDriver.create({
          instanceId: ProviderInstanceId.make("grok-revoke-email"),
          displayName: "Grok Revoke",
          enabled: true,
          usageAccess: Effect.sync(() => allowed),
          usageAccessGeneration: Effect.sync(() => generation),
          environment: [
            { name: "GROK_HOME", value: grokHome, sensitive: false },
            { name: "XAI_API_KEY", value: "", sensitive: true },
          ],
          config: { ...GrokDriver.defaultConfig(), binaryPath: "grok" },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HttpClient.HttpClient, http),
        );

        const initial = yield* instance.snapshot.refresh;
        expect(initial.auth.status).toBe("authenticated");
        expect(initial.auth.email).toBe("grok-user@x.ai");
        expect(initial.usageLimits?.windows[0]?.usedPercent).toBe(25);

        // Start a second refresh paused in the billing HTTP call.
        pauseNextBilling = true;
        const inflightRefresh = yield* instance.snapshot.refresh.pipe(Effect.forkChild);
        yield* Deferred.await(secondBillingStarted);

        // Revoke usageAccess while the second refresh is in flight.
        allowed = false;
        generation += 1;
        yield* instance.snapshot.onUsageAccessChanged!(false);
        const immediatelyAfterRevoke = yield* instance.snapshot.getSnapshot;
        expect(immediatelyAfterRevoke.auth.status).toBe("authenticated");
        expect(immediatelyAfterRevoke.auth.email).toBeUndefined();
        expect(immediatelyAfterRevoke.usageLimits?.needsUsageAccess).toBe(true);
        expect(immediatelyAfterRevoke.usageLimits?.windows).toEqual([]);

        // Release the pre-revocation HTTP call: neither email nor stale 90% usage may return.
        yield* Deferred.succeed(secondBillingRelease, undefined);
        const afterStaleFinish = yield* Fiber.join(inflightRefresh);
        expect(afterStaleFinish.auth.status).toBe("authenticated");
        expect(afterStaleFinish.auth.email).toBeUndefined();
        expect(afterStaleFinish.usageLimits?.needsUsageAccess).toBe(true);
        expect(afterStaleFinish.usageLimits?.windows).toEqual([]);
      }),
  );

  it.effect(
    "blocks a hung pre-revocation Grok enrichment from writing back stale auth.email after revoke -> rapid re-grant",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const grokHome = yield* fs.makeTempDirectoryScoped({ prefix: "grok-driver-enrich-" });
        yield* fs.writeFileString(
          path.join(grokHome, "auth.json"),
          JSON.stringify({
            "https://accounts.x.ai/sign-in": {
              key: "test-token",
              auth_mode: "cached_token",
              email: "pre-revoke@x.ai",
            },
          }),
        );

        let allowed = true;
        let generation = 0;
        let pauseNextBilling = false;
        const secondBillingStarted = yield* Deferred.make<void>();
        const secondBillingRelease = yield* Deferred.make<void>();
        const enrichmentStarted = yield* Deferred.make<void>();
        const enrichmentRelease = yield* Deferred.make<void>();
        const enrichmentReturned = yield* Deferred.make<void>();
        let latestVersionCalls = 0;

        const spawner = ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          if (args.includes("--version")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(Stream.make("grok 1.2.3\n")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          if (args.includes("models")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(2),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(Stream.make("You are logged in.\n- grok-build\n")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(3),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });

        const http = HttpClient.make((request) =>
          Effect.gen(function* () {
            const paused = pauseNextBilling;
            if (paused) {
              pauseNextBilling = false;
              yield* Deferred.succeed(secondBillingStarted, undefined);
              yield* Deferred.await(secondBillingRelease);
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                config: {
                  creditUsagePercent: paused ? 15 : 25,
                  currentPeriod: {
                    type: "USAGE_PERIOD_TYPE_WEEKLY",
                    start: "2026-11-01T00:00:00Z",
                    end: "2026-11-08T00:00:00Z",
                  },
                },
              }),
            );
          }),
        );

        const hungLatestVersions: ProviderLatestVersions.ProviderLatestVersions["Service"] = {
          cached: (_key, _lookup) =>
            Effect.gen(function* () {
              latestVersionCalls += 1;
              if (latestVersionCalls === 1) {
                yield* Effect.uninterruptible(
                  Deferred.succeed(enrichmentStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(enrichmentRelease)),
                    Effect.andThen(Deferred.succeed(enrichmentReturned, undefined)),
                  ),
                );
                return "9.9.9";
              }
              return "1.2.4";
            }),
          invalidate: () => Effect.void,
          invalidateAll: Effect.void,
        };

        const instance = yield* GrokDriver.create({
          instanceId: ProviderInstanceId.make("grok-hung-enrichment"),
          displayName: "Grok Hung Enrichment",
          enabled: true,
          usageAccess: Effect.sync(() => allowed),
          usageAccessGeneration: Effect.sync(() => generation),
          environment: [
            { name: "GROK_HOME", value: grokHome, sensitive: false },
            { name: "XAI_API_KEY", value: "", sensitive: true },
          ],
          config: { ...GrokDriver.defaultConfig(), binaryPath: "grok" },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, hungLatestVersions),
        );

        const initial = yield* instance.snapshot.refresh;
        expect(initial.auth.status).toBe("authenticated");
        expect(initial.auth.email).toBe("pre-revoke@x.ai");
        yield* Deferred.await(enrichmentStarted);

        const observedAfterRevoke: Array<string | undefined> = [];
        const collector = yield* instance.snapshot.streamChanges.pipe(
          Stream.runForEach((snap) =>
            Effect.sync(() => {
              observedAfterRevoke.push(snap.auth.email);
            }),
          ),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        // Revoke clears auth.email and invalidates the hung pre-revocation enrichment.
        allowed = false;
        generation += 1;
        yield* instance.snapshot.onUsageAccessChanged!(false);
        expect((yield* instance.snapshot.getSnapshot).auth.email).toBeUndefined();

        // Update auth.json for post-re-grant account, rapidly re-grant, and pause probe #2.
        yield* fs.writeFileString(
          path.join(grokHome, "auth.json"),
          JSON.stringify({
            "https://accounts.x.ai/sign-in": {
              key: "test-token-2",
              auth_mode: "cached_token",
              email: "post-regrant@x.ai",
            },
          }),
        );
        allowed = true;
        generation += 1;
        pauseNextBilling = true;
        const regrantFiber = yield* instance.snapshot.onUsageAccessChanged!(true).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(secondBillingStarted);

        // Hung pre-revocation enrichment resolves FIRST with latestVersion "9.9.9" carrying
        // pre-revoke@x.ai on its captured snapshot -> must have 0 writebacks!
        yield* Deferred.succeed(enrichmentRelease, undefined);
        yield* Deferred.await(enrichmentReturned);
        yield* Effect.yieldNow;
        expect((yield* instance.snapshot.getSnapshot).auth.email).toBeUndefined();
        expect(observedAfterRevoke).not.toContain("pre-revoke@x.ai");

        // Post-re-grant probe finishes with the new account.
        yield* Deferred.succeed(secondBillingRelease, undefined);
        yield* Fiber.join(regrantFiber);
        yield* Fiber.interrupt(collector);
        expect((yield* instance.snapshot.getSnapshot).auth.email).toBe("post-regrant@x.ai");
        expect(observedAfterRevoke).not.toContain("pre-revoke@x.ai");
      }),
  );
});

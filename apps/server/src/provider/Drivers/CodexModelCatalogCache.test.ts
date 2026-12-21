import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import {
  makeCodexSystemConfigPathResolver,
  resolveCodexModelCatalogSnapshot,
  resolveCodexSystemConfigPath,
  shouldIsolateCodexModelCatalog,
} from "./CodexModelCatalogCache.ts";

const models = [
  { slug: "synthetic-sol", max_context_window: 872_000, tool_mode: "code_mode_only" },
];
const newModels = [{ slug: "synthetic-next", max_context_window: 900_000 }];
const oldDate = "2026-12-08T15:00:00Z";
const newDate = "2026-12-08T16:00:00Z";
const accountAIdentity = "05f4507804a7938b7395a2744f9e791e15d888e7d4ab63f06be0204255ac59dc";
const accountBIdentity = "13950926513f38beea47ecf5dd13cb42dca13d9f395a24581a5880a94470076c";
const accountAOlderClientIdentity =
  "692f110107439d36b3d830413ba21bd1ad4daebd7044a32a2f722f923a1e6f2a";
const accountAAlpha17Identity = "c275f48ac92b5808f7d9702c0a1f213a713e03cf2929b44ce08f5d654771d3b5";
const accountBAlpha17Identity = "436cb340eb058f34ee5a3a43bb04f0b046ce987cdac6bca6014007c81d28a639";
const accountAOtherAlphaIdentity =
  "c4b458f1a0902cc78b7e8a359d516c899e1f567d732d76ce7a7b9337f178665b";

const good = { exitCode: 0, stdout: JSON.stringify({ models }), stderr: "" };
const incompatible = {
  exitCode: 1,
  stdout: "",
  stderr: "Error: failed to parse model_catalog_json as JSON: unknown variant fixture",
};
const simulatedFailure = () =>
  PlatformError.badArgument({
    module: "ChildProcessSpawner",
    method: "spawn",
    description: "Fixture failure",
  });

function makeSpawner(
  handle: (call: number) => Effect.Effect<typeof good, PlatformError.PlatformError> = () =>
    Effect.succeed(good),
) {
  const calls: Array<{
    readonly executable: string | undefined;
    readonly args: readonly string[];
    readonly home: string | undefined;
  }> = [];
  return {
    calls,
    layer: Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const standard = command._tag === "StandardCommand" ? command : undefined;
          const home = standard?.options.env?.CODEX_HOME;
          calls.push({
            executable: standard?.command,
            args:
              standard?.args.map((word) =>
                typeof word === "string" ? word : Redacted.value(word),
              ) ?? [],
            home: typeof home === "string" || home === undefined ? home : Redacted.value(home),
          });
          const result = yield* handle(calls.length);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(42_000 + calls.length),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.exitCode)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(new TextEncoder().encode(result.stdout)),
            stderr: Stream.make(new TextEncoder().encode(result.stderr)),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      ),
    ),
  };
}

const makeFixture = Effect.fn("CodexModelCatalogCache.test.makeFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-state-" });
  const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-home-" });
  const cacheDir = path.join(stateDir, "caches", "codex-model-catalog");
  const cachePath = path.join(codexHome, "models_cache.json");
  const authPath = path.join(codexHome, "auth.json");
  const configPath = path.join(codexHome, "config.toml");
  const executableName = platform === "win32" ? "codex.exe" : "codex";
  const binaryPath = path.join(stateDir, executableName);
  const writeBinary = (file: string, contents = "fake-binary") =>
    fs.writeFileString(file, contents, { mode: 0o700 });
  const writeAuth = (account: "a" | "b") =>
    fs.writeFileString(
      authPath,
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          account_id: "test-account-" + account,
          id_token:
            "fixture." +
            Buffer.from(
              JSON.stringify({
                "https://api.openai.com/profile": { email: account + "@example.test" },
                "https://api.openai.com/auth": {
                  chatgpt_account_id: "test-account-" + account,
                  user_id: "test-user-" + account,
                  chatgpt_plan_type: "pro",
                },
              }),
            ).toString("base64url") +
            ".signature",
          access_token: "fixture-access-token",
          refresh_token: "fixture-refresh-token",
        },
      }),
    );
  const writeSource = (
    catalog: ReadonlyArray<unknown> = models,
    fetchedAt = oldDate,
    identity: string | null = accountAIdentity,
    clientVersion = "0.174.0",
  ) =>
    fs.writeFileString(
      cachePath,
      JSON.stringify({
        fetched_at: fetchedAt,
        client_version: clientVersion,
        models: catalog,
        identity,
      }),
    );
  const writeProjectConfig = (directory: string, contents: string) => {
    const dotCodex = path.join(directory, ".codex");
    return fs
      .makeDirectory(dotCodex, { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(path.join(dotCodex, "config.toml"), contents)));
  };

  yield* writeBinary(binaryPath);
  yield* writeAuth("a");

  const resolve = (options?: Partial<Parameters<typeof resolveCodexModelCatalogSnapshot>[0]>) =>
    resolveCodexModelCatalogSnapshot({
      stateDir,
      codexHome,
      binaryPath,
      systemConfigPath: path.join(stateDir, "system-config.toml"),
      setupMode: "existing",
      ...options,
    });
  const checkNoTempFiles = fs
    .readDirectory(cacheDir)
    .pipe(
      Effect.map((names) =>
        expect(
          names.filter(
            (name) =>
              name.startsWith(".candidate-") ||
              name.startsWith(".validate-home-") ||
              name.startsWith(".tmp-") ||
              name.endsWith(".lock"),
          ),
        ).toEqual([]),
      ),
    );

  return {
    fs,
    path,
    platform,
    environment,
    cacheDir,
    cachePath,
    authPath,
    configPath,
    codexHome,
    stateDir,
    binaryPath,
    executableName,
    writeBinary,
    writeSource,
    writeAuth,
    writeProjectConfig,
    resolve,
    checkNoTempFiles,
  };
});

function makeSystemConfigFixture(fixture: Effect.Success<ReturnType<typeof makeFixture>>) {
  const { fs, path, platform, stateDir } = fixture;
  const programData = path.join(stateDir, "program-data");
  const file = path.join(programData, "OpenAI", "Codex", "config.toml");
  const systemPath = platform === "win32" ? file : "/etc/codex/config.toml";
  return {
    programData,
    systemPath,
    fileSystem: {
      ...fs,
      readFileString: (target, encoding) =>
        fs.readFileString(target === systemPath ? file : target, encoding),
    } satisfies FileSystem.FileSystem,
    write: (contents: string) =>
      fs
        .makeDirectory(path.dirname(file), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(file, contents))),
  };
}

describe("Codex catalog route selection", () => {
  const cases = [
    { configToml: '"model_catalog_json" = "/custom/models.json"' },
    { configToml: "'model_provider' = 'azure'" },
    { configToml: 'profile = "x"\n[profiles.x]\nmodel_provider = "azure"' },
    {
      configToml: '[profiles.x]\n"model_catalog_json" = "/custom/models.json"',
      launchArgs: "-p x",
    },
    {
      configToml: '[profiles.x]\nopenai_base_url = "https://proxy.example.test/v1"',
      launchArgs: "--profile x",
    },
    {
      configToml: '[profiles.x]\nchatgpt_base_url = "https://proxy.example.test/backend"',
      launchArgs: "-c profile=x",
    },
    { launchArgs: '-c profile=x -c \'profiles."x"."model_provider"="azure"\'' },
    { launchArgs: '-c \'"model_catalog_json"="/custom/models.json"\'' },
    { launchArgs: "--config=model_catalog_json=/custom/models.json" },
    { launchArgs: "-c openai_base_url=https://proxy.example.test/v1" },
    {
      configToml:
        '[model_providers.openai]\nmodel_catalog_url = "https://proxy.example.test/models"',
    },
    { configToml: '[model_providers."openai"]\n"base_url" = "https://proxy.example.test/v1"' },
    {
      configToml:
        'profile = "x"\n[profiles.x.model_providers."openai"]\n"model_catalog_url" = "https://proxy.example.test/models"',
    },
    { launchArgs: "-c model_providers.openai.model_catalog_url=https://proxy.example.test/models" },
    { launchArgs: '-c \'model_providers."openai"."base_url"="https://proxy.example.test/v1"\'' },
    {
      launchArgs:
        "--config=model_providers.openai.model_catalog_url=https://proxy.example.test/models",
    },
    {
      launchArgs:
        '-c profile=x -c \'profiles."x".model_providers."openai"."model_catalog_url"="https://proxy.example.test/models"\'',
    },
    { launchArgs: "--oss" },
    { launchArgs: "--config-profile alternate" },
    { configToml: '[profiles.x\nmodel_provider = "openai"' },
    { environment: { OPENAI_BASE_URL: "https://proxy.example.test/v1" } },
    { environment: { openai_api_key: "fixture-key" } },
    { setupMode: "managed" as const },
  ];
  it.each(cases)("skips isolation with route overrides %j", (input) => {
    expect(shouldIsolateCodexModelCatalog({ setupMode: "existing", ...input })).toBe(false);
  });

  it("uses the selected profile and applies nested overrides", () => {
    expect(
      shouldIsolateCodexModelCatalog({
        setupMode: "existing",
        configToml:
          '[profiles.x]\nmodel_provider = "azure"\n[profiles.y]\nmodel_provider = "openai"',
        launchArgs: "--profile=y",
      }),
    ).toBe(true);
    expect(
      shouldIsolateCodexModelCatalog({
        setupMode: "existing",
        configToml: 'profile = "x"\n[profiles.x]\nmodel_provider = "azure"',
        launchArgs: "-c profiles.x.model_provider=openai",
      }),
    ).toBe(true);
    expect(shouldIsolateCodexModelCatalog({ setupMode: "existing" })).toBe(true);
  });
});

it.layer(NodeServices.layer)("CodexModelCatalogCache", (it) => {
  it.effect(
    "reuses a validated immutable snapshot at time zero and after a temporary source loss",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const resolve = () => fixture.resolve().pipe(Effect.provide(spawner.layer));

        expect(yield* resolve()).toBeUndefined();
        expect(spawner.calls).toHaveLength(0);
        yield* fixture.writeSource();
        const first = yield* resolve();
        expect(first).toBeDefined();
        expect(first!.catalogPath).toMatch(/[a-f0-9]{16}-[a-f0-9]{16}\.json$/u);
        expect(first!.executablePath).toBe(fixture.binaryPath);
        expect(JSON.parse(yield* fixture.fs.readFileString(first!.catalogPath))).toEqual({
          models,
        });
        expect(spawner.calls[0]?.home).not.toBe(fixture.codexHome);
        expect(spawner.calls[0]?.args).toContain("models");
        expect(yield* resolve()).toEqual(first);

        yield* fixture.fs.writeFileString(fixture.cachePath, "{");
        expect(yield* resolve()).toEqual(first);
        yield* fixture.fs.remove(fixture.cachePath);
        expect(yield* resolve()).toEqual(first);
        expect(spawner.calls).toHaveLength(1);
        yield* fixture.checkNoTempFiles;
      }),
  );

  it.effect(
    "deduplicates content on an updated source and negative-caches deterministic incompatibility",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner((call) => Effect.succeed(call <= 2 ? good : incompatible));
        const resolve = () => fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const first = yield* resolve();
        expect(first).toBeDefined();

        yield* fixture.writeSource(models, newDate);
        expect(yield* resolve()).toEqual(first);
        expect(spawner.calls).toHaveLength(2);

        yield* fixture.writeSource(newModels, "2026-12-08T17:00:00Z");
        expect(yield* resolve()).toEqual(first);
        yield* TestClock.adjust("1 minute");
        expect(yield* resolve()).toEqual(first);
        expect(spawner.calls).toHaveLength(3);
        yield* fixture.checkNoTempFiles;
      }),
  );

  it.effect.each(["snapshot", "pointer"] as const)(
    "preserves the active snapshot when %s rename fails",
    (stage) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const first = yield* resolve;
        const goodPath = first!.catalogPath;
        const goodBytes = yield* fixture.fs.readFileString(goodPath);
        const files = yield* fixture.fs.readDirectory(fixture.cacheDir);
        const metaPath = fixture.path.join(
          fixture.cacheDir,
          files.find((name) => name.endsWith(".meta.json"))!,
        );
        const oldMeta = yield* fixture.fs.readFileString(metaPath);
        const runWithFault = resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            rename: (from, target) => {
              const fail =
                stage === "snapshot"
                  ? fixture.path.basename(from).startsWith(".candidate-") &&
                    target.endsWith(".json")
                  : target === metaPath;
              return fail ? simulatedFailure() : fixture.fs.rename(from, target);
            },
            writeFileString: (target, data, options) => {
              const name = fixture.path.basename(target);
              if (
                !name.startsWith(".") &&
                name.endsWith(".json") &&
                fixture.path.dirname(target) === fixture.cacheDir
              ) {
                return Effect.die("Publishing in place is forbidden");
              }
              return fixture.fs.writeFileString(target, data, options);
            },
          }),
        );

        yield* fixture.writeSource(newModels, newDate);
        expect(yield* runWithFault).toEqual(first);
        expect(yield* fixture.fs.readFileString(goodPath)).toBe(goodBytes);
        expect(yield* fixture.fs.readFileString(metaPath)).toBe(oldMeta);

        yield* fixture.fs.writeFileString(goodPath, "{");
        expect(yield* runWithFault).toBeUndefined();
        yield* fixture.checkNoTempFiles;
      }),
  );

  it.effect(
    "rejects an older in-flight candidate after another resolver publishes the newer source",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const oldStarted = yield* Deferred.make<void>();
        const finishOld = yield* Deferred.make<void>();
        const spawner = makeSpawner((call) =>
          call === 1
            ? Deferred.succeed(oldStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishOld)),
                Effect.as(good),
              )
            : Effect.succeed(good),
        );
        const resolve = () => fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const old = yield* resolve().pipe(Effect.forkChild);
        yield* Deferred.await(oldStarted);
        yield* fixture.writeSource(newModels, newDate);
        const newer = yield* resolve();
        expect(newer).toBeDefined();
        yield* Deferred.succeed(finishOld, undefined);
        expect(yield* Fiber.join(old)).toEqual(newer);
        expect(JSON.parse(yield* fixture.fs.readFileString(newer!.catalogPath))).toEqual({
          models: newModels,
        });
        yield* fixture.writeSource();
        expect(yield* resolve()).toEqual(newer);
        expect(spawner.calls).toHaveLength(2);
        yield* fixture.checkNoTempFiles;
      }),
  );

  it.effect("recovers an abandoned empty lock directory for the same cache key", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      yield* fixture.writeSource();
      const first = yield* resolve;
      expect(first).toBeDefined();
      const metadata = (yield* fixture.fs.readDirectory(fixture.cacheDir)).find((name) =>
        name.endsWith(".meta.json"),
      )!;
      const lockPath = fixture.path.join(
        fixture.cacheDir,
        metadata.replace(/\.meta\.json$/u, ".lock"),
      );
      yield* fixture.fs.makeDirectory(lockPath);
      yield* fixture.writeSource(newModels, newDate);
      const next = yield* resolve;
      expect(next?.catalogPath).toBeDefined();
      expect(next?.catalogPath).not.toBe(first?.catalogPath);
      expect(spawner.calls).toHaveLength(2);
      yield* fixture.checkNoTempFiles;
    }),
  );

  it.effect("resolves each PATH and revalidates a binary replaced at the same path", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner((call) => Effect.succeed(call === 3 ? incompatible : good));
      const secondBinDir = fixture.path.join(fixture.stateDir, "other-bin");
      const secondBin = fixture.path.join(secondBinDir, fixture.executableName);
      yield* fixture.fs.makeDirectory(secondBinDir);
      yield* fixture.writeBinary(secondBin);
      yield* fixture.writeSource();
      const resolve = (binDir: string) =>
        fixture
          .resolve({
            binaryPath: "codex",
            environment: {
              ...Object.fromEntries(
                Object.entries(fixture.environment).filter(([key]) => key.toLowerCase() !== "path"),
              ),
              PATH: binDir,
            },
          })
          .pipe(Effect.provide(spawner.layer));

      const first = yield* resolve(fixture.stateDir);
      const second = yield* resolve(secondBinDir);
      const normalize = (file: string | undefined) =>
        fixture.platform === "win32" ? file?.toLowerCase() : file;
      expect(normalize(first?.executablePath)).toBe(normalize(fixture.binaryPath));
      expect(normalize(second?.executablePath)).toBe(normalize(secondBin));
      expect(first?.catalogPath).not.toBe(second?.catalogPath);

      yield* fixture.writeBinary(secondBin, "larger second binary");
      expect(yield* resolve(secondBinDir)).toBeUndefined();
      expect(yield* resolve(secondBinDir)).toBeUndefined();
      expect(yield* resolve(fixture.stateDir)).toEqual(first);
      expect(yield* resolve(fixture.path.join(fixture.stateDir, "missing"))).toBeUndefined();
      expect(spawner.calls.map(({ executable }) => normalize(executable))).toEqual(
        [fixture.binaryPath, secondBin, secondBin].map(normalize),
      );
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "revalidates the native binary behind a Windows cmd shim",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const dir = fixture.path.join(fixture.stateDir, "shim");
        const shim = fixture.path.join(dir, "codex.cmd");
        yield* fixture.fs.makeDirectory(dir);
        yield* fixture.fs.writeFileString(shim, '@echo off\r\n"%~dp0\\..\\codex.exe" %*\r\n');
        yield* fixture.writeSource();
        const spawner = makeSpawner((call) => Effect.succeed(call === 1 ? good : incompatible));
        const resolve = fixture.resolve({ binaryPath: shim }).pipe(Effect.provide(spawner.layer));
        expect((yield* resolve)?.executablePath).toBe(fixture.binaryPath);
        expect(spawner.calls[0]?.executable).toBe(fixture.binaryPath);
        yield* fixture.writeBinary(fixture.binaryPath, "replaced native payload");
        expect(yield* resolve).toBeUndefined();
        expect(spawner.calls).toHaveLength(2);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "rejects Windows wrappers with misleading comments, extra commands, or the wrong shell syntax",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const { fs, path, stateDir } = fixture;
        const packageRoot = path.join(stateDir, "node_modules", "@openai", "codex");
        yield* fs.makeDirectory(path.join(packageRoot, "bin"), { recursive: true });
        yield* fs.writeFileString(path.join(packageRoot, "bin", "codex.js"), "fixture");
        const arch = (yield* HostProcess.Architecture) === "arm64" ? "aarch64" : "x86_64";
        const vendorBin = path.join(packageRoot, "vendor", arch + "-pc-windows-msvc", "bin");
        yield* fs.makeDirectory(vendorBin, { recursive: true });
        yield* fixture.writeBinary(path.join(vendorBin, "codex.exe"));
        yield* fixture.writeBinary(path.join(stateDir, "other.exe"));
        yield* fixture.writeSource();
        const cases = [
          [
            "codex.cmd",
            'REM "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js"\n"%~dp0\\other.exe" %*\n',
          ],
          [
            "codex.cmd",
            ':: "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js"\n"%~dp0\\other.exe" %*\n',
          ],
          [
            "codex.ps1",
            '# "$basedir/node_modules/@openai/codex/bin/codex.js"\n& "$PSScriptRoot\\other.exe" @args\n',
          ],
          [
            "codex.cmd",
            'node "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\n"%~dp0\\other.exe" %*\n',
          ],
          ["codex.cmd", '& "$PSScriptRoot\\codex.exe" @args\n'],
        ] as const;
        const environment = {
          ...Object.fromEntries(
            Object.entries(fixture.environment).filter(
              ([name]) => name.toLowerCase() !== "pathext",
            ),
          ),
          PATHEXT: ".EXE;.CMD;.PS1",
        };
        for (const [name, contents] of cases) {
          const shim = path.join(stateDir, name);
          yield* fs.writeFileString(shim, contents);
          const snapshot = yield* fixture
            .resolve({ binaryPath: shim, environment })
            .pipe(Effect.provide(spawner.layer));
          expect(snapshot).toBeUndefined();
        }
        expect(spawner.calls).toHaveLength(0);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "skips a native Volta dispatcher whose target is dynamic",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const voltaHome = fixture.path.join(fixture.stateDir, "volta");
        const bin = fixture.path.join(voltaHome, "bin");
        const binaryPath = fixture.path.join(bin, "codex.exe");
        yield* fixture.fs.makeDirectory(bin, { recursive: true });
        yield* fixture.writeBinary(binaryPath);
        yield* fixture.writeSource();
        expect(
          yield* fixture
            .resolve({
              binaryPath,
              environment: { VOLTA_HOME: voltaHome },
            })
            .pipe(Effect.provide(spawner.layer)),
        ).toBeUndefined();
        expect(spawner.calls).toHaveLength(0);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "pins a Windows PowerShell shim to its native executable",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const shim = fixture.path.join(fixture.stateDir, "codex.ps1");
        yield* fixture.fs.writeFileString(shim, '& "$PSScriptRoot\\codex.exe" @args\n');
        yield* fixture.writeSource();
        const spawner = makeSpawner();
        const snapshot = yield* fixture
          .resolve({
            binaryPath: shim,
            environment: {
              ...Object.fromEntries(
                Object.entries(fixture.environment).filter(
                  ([name]) => name.toLowerCase() !== "pathext",
                ),
              ),
              PATHEXT: ".EXE;.PS1",
            },
          })
          .pipe(Effect.provide(spawner.layer));
        expect(snapshot?.executablePath).toBe(fixture.binaryPath);
        expect(spawner.calls.map(({ executable }) => executable)).toEqual([fixture.binaryPath]);
      }),
  );

  it.effect("does not validate with a malformed on-disk config", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      yield* fixture.writeSource();
      yield* fixture.fs.writeFileString(fixture.configPath, "[profiles.broken");
      expect(yield* fixture.resolve().pipe(Effect.provide(spawner.layer))).toBeUndefined();
      expect(spawner.calls).toHaveLength(0);
    }),
  );

  it.effect.each([
    'model_catalog_json = "explicit.json"',
    'model_provider = "custom"',
    'openai_base_url = "https://proxy.example.test/v1"',
    'chatgpt_base_url = "https://proxy.example.test"',
    '[model_providers.openai]\nmodel_catalog_url = "https://proxy.example.test/models"',
    "[bad-toml",
  ])("protects explicit catalog settings in any trusted project with %s", (contents) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const project = fixture.path.join(fixture.stateDir, "trusted-project");
      const cwd = fixture.path.join(fixture.stateDir, "other-thread");
      yield* fixture.fs.makeDirectory(cwd);
      yield* fixture.fs.writeFileString(
        fixture.configPath,
        "[projects." + JSON.stringify(project) + ']\ntrust_level = "trusted"\n',
      );
      yield* fixture.writeProjectConfig(project, contents);
      yield* fixture.writeSource();
      const resolve = fixture.resolve({ cwd }).pipe(Effect.provide(spawner.layer));
      expect(yield* resolve).toBeUndefined();
      expect(yield* resolve).toBeUndefined();
      expect(spawner.calls).toHaveLength(0);
    }),
  );

  it.effect(
    "checks trusted layers along the session path but skips an explicitly untrusted layer",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const project = fixture.path.join(fixture.stateDir, "project");
        const nested = fixture.path.join(project, "nested");
        const cwd = fixture.path.join(nested, "src");
        const projectTrust =
          "[projects." + JSON.stringify(project) + ']\ntrust_level = "trusted"\n';
        yield* fixture.fs.makeDirectory(cwd, { recursive: true });
        yield* fixture.fs.makeDirectory(fixture.path.join(project, ".git"));
        yield* fixture.fs.writeFileString(
          fixture.path.join(project, ".git", "HEAD"),
          "ref: refs/heads/main\n",
        );
        yield* fixture.fs.writeFileString(fixture.configPath, projectTrust);
        yield* fixture.writeProjectConfig(nested, 'model_catalog_json = "custom-models.json"');
        yield* fixture.writeSource();
        const resolve = fixture.resolve({ cwd }).pipe(Effect.provide(spawner.layer));
        expect(yield* resolve).toBeUndefined();
        expect(spawner.calls).toHaveLength(0);

        yield* fixture.fs.writeFileString(
          fixture.configPath,
          projectTrust + "[projects." + JSON.stringify(nested) + ']\ntrust_level = "untrusted"\n',
        );
        const snapshot = yield* resolve;
        expect(snapshot).toBeDefined();
        expect(spawner.calls).toHaveLength(1);
      }),
  );

  it.effect("does not let an undeclared project's config block an isolated snapshot", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const cwd = fixture.path.join(fixture.stateDir, "undeclared");
      yield* fixture.writeProjectConfig(cwd, "[bad-toml");
      yield* fixture.writeSource();
      expect(yield* fixture.resolve({ cwd }).pipe(Effect.provide(spawner.layer))).toBeDefined();
      expect(spawner.calls).toHaveLength(1);
    }),
  );

  it.effect("recognizes trust for a linked worktree through its main checkout registration", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const main = fixture.path.join(fixture.stateDir, "main");
      const gitDir = fixture.path.join(main, ".git", "worktrees", "feature");
      const worktree = fixture.path.join(fixture.stateDir, "worktree");
      const cwd = fixture.path.join(worktree, "src");
      yield* fixture.fs.makeDirectory(gitDir, { recursive: true });
      yield* fixture.fs.makeDirectory(cwd, { recursive: true });
      yield* fixture.fs.writeFileString(
        fixture.path.join(main, ".git", "HEAD"),
        "ref: refs/heads/main\n",
      );
      yield* fixture.fs.writeFileString(
        fixture.path.join(gitDir, "gitdir"),
        fixture.path.join(worktree, ".git") + "\n",
      );
      yield* fixture.fs.writeFileString(fixture.path.join(gitDir, "commondir"), "../..\n");
      yield* fixture.fs.writeFileString(
        fixture.path.join(worktree, ".git"),
        "gitdir: " + gitDir + "\n",
      );
      yield* fixture.fs.writeFileString(
        fixture.configPath,
        "[projects." + JSON.stringify(main) + ']\ntrust_level = "trusted"\n',
      );
      yield* fixture.writeProjectConfig(cwd, 'model_catalog_json = "worktree-models.json"');
      yield* fixture.writeSource();
      expect(yield* fixture.resolve({ cwd }).pipe(Effect.provide(spawner.layer))).toBeUndefined();
      expect(spawner.calls).toHaveLength(0);
      yield* fixture.fs.writeFileString(
        fixture.path.join(gitDir, "gitdir"),
        fixture.path.join(main, ".git") + "\n",
      );
      expect(yield* fixture.resolve({ cwd }).pipe(Effect.provide(spawner.layer))).toBeDefined();
      expect(spawner.calls).toHaveLength(1);
    }),
  );

  it.effect("fails closed when a trusted project directory cannot be read", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const project = fixture.path.join(fixture.stateDir, "trusted");
      const dotCodex = fixture.path.join(project, ".codex");
      yield* fixture.fs.writeFileString(
        fixture.configPath,
        "[projects." + JSON.stringify(project) + ']\ntrust_level = "trusted"\n',
      );
      yield* fixture.writeSource();
      const spawner = makeSpawner();
      const result = yield* fixture.resolve().pipe(
        Effect.provide(spawner.layer),
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stat: (file) =>
            file === dotCodex
              ? PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "stat",
                  pathOrDescriptor: file,
                })
              : fixture.fs.stat(file),
        }),
      );
      expect(result).toBeUndefined();
      expect(spawner.calls).toHaveLength(0);
    }),
  );

  it.effect.each(["explicit catalog", "malformed", "unreadable", "absent"] as const)(
    "checks the host system config when it is %s",
    (state) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const system = makeSystemConfigFixture(fixture);
        const spawner = makeSpawner();
        const folderProbe = makeSpawner(() =>
          Effect.succeed({ ...good, stdout: "path:" + system.programData + "\n" }),
        );
        const systemConfigPath = yield* resolveCodexSystemConfigPath().pipe(
          Effect.provide(folderProbe.layer),
        );
        expect(systemConfigPath).toBe(system.systemPath);
        expect(folderProbe.calls).toHaveLength(fixture.platform === "win32" ? 1 : 0);
        if (fixture.platform === "win32") {
          expect(folderProbe.calls[0]?.args.at(-1)).toContain("SHGetKnownFolderPath");
        }
        if (state === "explicit catalog")
          yield* system.write('model_catalog_json = "system-models.json"');
        if (state === "malformed") yield* system.write("[broken-toml");
        yield* fixture.writeSource();
        let systemReads = 0;
        const result = yield* fixture
          .resolve({
            systemConfigPath,
            environment: {
              ...fixture.environment,
              ProgramData: fixture.path.join(fixture.stateDir, "provider-env"),
            },
          })
          .pipe(
            Effect.provide(spawner.layer),
            Effect.provideService(FileSystem.FileSystem, {
              ...system.fileSystem,
              readFileString: (target, encoding) =>
                Effect.suspend(() => {
                  if (target === system.systemPath) {
                    systemReads++;
                    if (state === "unreadable") {
                      return PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "readFileString",
                        pathOrDescriptor: target,
                      });
                    }
                  }
                  return system.fileSystem.readFileString(target, encoding);
                }),
            }),
          );
        expect(systemReads).toBeGreaterThan(0);
        expect(result === undefined).toBe(state !== "absent");
        expect(spawner.calls).toHaveLength(state === "absent" ? 1 : 0);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "uses the Codex fallback only for a confirmed native ProgramData failure",
    () =>
      Effect.gen(function* () {
        const spawner = makeSpawner(() =>
          Effect.succeed({ ...good, stdout: "native-error:-2147467259\n" }),
        );
        const result = yield* resolveCodexSystemConfigPath().pipe(Effect.provide(spawner.layer));
        expect(result).toBe("C:\\ProgramData\\OpenAI\\Codex\\config.toml");
      }),
  );

  for (const failure of ["nonzero exit", "spawn failure", "timeout", "invalid output"] as const) {
    it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
      "skips isolation on a Windows folder probe " + failure + " and retries on recovery",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeFixture();
          const system = makeSystemConfigFixture(fixture);
          yield* system.write('model_catalog_json = "redirected-system-models.json"');
          yield* fixture.writeSource();
          const entered = yield* Deferred.make<void>();
          let recovered = false;
          const probe = makeSpawner(() => {
            if (recovered) {
              return Effect.succeed({ ...good, stdout: "path:" + system.programData + "\r\n" });
            }
            switch (failure) {
              case "nonzero exit":
                return Effect.succeed({
                  ...good,
                  exitCode: 1,
                  stdout: "native-error:-2147467259\n",
                });
              case "spawn failure":
                return simulatedFailure();
              case "timeout":
                return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
              case "invalid output":
                return Effect.succeed({ ...good, stdout: "path:\\rooted-but-not-absolute\n" });
            }
          });
          const readPath = yield* makeCodexSystemConfigPathResolver();
          const catalog = makeSpawner();
          const resolve = readPath.pipe(
            Effect.provide(probe.layer),
            Effect.flatMap((systemConfigPath) =>
              systemConfigPath === undefined
                ? Effect.undefined
                : fixture.resolve({ systemConfigPath }).pipe(Effect.provide(catalog.layer)),
            ),
            Effect.provideService(FileSystem.FileSystem, system.fileSystem),
          );
          const first = yield* resolve.pipe(Effect.forkChild);
          if (failure === "timeout") {
            yield* Deferred.await(entered);
            yield* TestClock.adjust("5 seconds");
          }
          expect(yield* Fiber.join(first)).toBeUndefined();
          expect(catalog.calls).toHaveLength(0);
          expect(probe.calls).toHaveLength(1);
          recovered = true;
          expect(yield* resolve).toBeUndefined();
          expect(probe.calls).toHaveLength(2);
          expect(catalog.calls).toHaveLength(0);
          yield* system.write("");
          expect(yield* resolve).toBeDefined();
          expect(probe.calls).toHaveLength(2);
          expect(catalog.calls).toHaveLength(1);
        }),
    );
  }

  it.effect("merges system-level project trust into the effective config", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const system = makeSystemConfigFixture(fixture);
      const spawner = makeSpawner();
      const project = fixture.path.join(fixture.stateDir, "system-trusted");
      yield* system.write("[projects." + JSON.stringify(project) + ']\ntrust_level = "trusted"\n');
      yield* fixture.writeProjectConfig(project, 'model_catalog_json = "project-models.json"');
      yield* fixture.writeSource();
      const resolve = fixture
        .resolve({ cwd: project, systemConfigPath: system.systemPath })
        .pipe(
          Effect.provide(spawner.layer),
          Effect.provideService(FileSystem.FileSystem, system.fileSystem),
        );
      expect(yield* resolve).toBeUndefined();
      expect(spawner.calls).toHaveLength(0);
      yield* fixture.fs.writeFileString(
        fixture.configPath,
        "[projects." + JSON.stringify(project) + ']\ntrust_level = "untrusted"\n',
      );
      expect(yield* resolve).toBeDefined();
    }),
  );

  it.effect.each([
    "home config",
    "system config",
    "project config",
    "empty source",
    "empty source then truncated",
    "foreign source",
    "unverifiable source",
    "missing source",
    "truncated source",
  ] as const)("rechecks %s after reading the selected snapshot", (change) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const system = makeSystemConfigFixture(fixture);
      const spawner = makeSpawner();
      const project = fixture.path.join(fixture.stateDir, "trusted");
      if (change === "project config") {
        yield* fixture.fs.writeFileString(
          fixture.configPath,
          "[projects." + JSON.stringify(project) + ']\ntrust_level = "trusted"\n',
        );
      }
      yield* fixture.writeSource();
      const resolve = fixture
        .resolve({ systemConfigPath: system.systemPath })
        .pipe(Effect.provide(spawner.layer));
      const snapshot = yield* resolve.pipe(
        Effect.provideService(FileSystem.FileSystem, system.fileSystem),
      );
      expect(snapshot).toBeDefined();
      const changes = {
        "home config": fixture.fs.writeFileString(
          fixture.configPath,
          'model_catalog_json = "custom-models.json"',
        ),
        "project config": fixture.writeProjectConfig(
          project,
          'model_catalog_json = "custom-models.json"',
        ),
        "system config": system.write('model_catalog_json = "system-models.json"'),
        "empty source": fixture.fs.writeFileString(fixture.cachePath, '{"models":[]}'),
        "empty source then truncated": fixture.fs.writeFileString(
          fixture.cachePath,
          '{"models":[]}',
        ),
        "foreign source": fixture.writeSource(newModels, newDate, accountBIdentity),
        "unverifiable source": fixture.fs.writeFileString(
          fixture.cachePath,
          '{"models":[{"slug":"next"}],"identity":42}',
        ),
        "missing source": fixture.fs.remove(fixture.cachePath),
        "truncated source": fixture.fs.writeFileString(fixture.cachePath, '{"models":['),
      };
      let changed = false;
      const result = yield* resolve.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...system.fileSystem,
          readFileString: (file, encoding) =>
            system.fileSystem.readFileString(file, encoding).pipe(
              Effect.tap(() =>
                file === snapshot?.catalogPath
                  ? changes[change].pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          changed = true;
                        }),
                      ),
                    )
                  : Effect.void,
              ),
            ),
        }),
      );
      expect(changed).toBe(true);
      expect(result).toEqual(
        change === "missing source" || change === "truncated source" ? snapshot : undefined,
      );
      expect(spawner.calls).toHaveLength(1);
      if (
        change === "empty source" ||
        change === "foreign source" ||
        change === "unverifiable source" ||
        change === "empty source then truncated"
      ) {
        if (change === "empty source then truncated") {
          yield* fixture.fs.writeFileString(fixture.cachePath, '{"models":[');
        } else {
          yield* fixture.fs.remove(fixture.cachePath);
        }
        expect(
          yield* resolve.pipe(Effect.provideService(FileSystem.FileSystem, system.fileSystem)),
        ).toBeUndefined();
        expect(spawner.calls).toHaveLength(1);
      }
    }),
  );

  it.effect.each(["snapshot", "config", "source", "metadata", "revocation marker"] as const)(
    "rejects a reader paused on %s after another reader revokes the publication",
    (stage) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.fs.writeFileString(fixture.configPath, 'model = "default"');
        yield* fixture.writeSource();
        const old = yield* resolve;
        expect(old).toBeDefined();
        const reading = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let readSnapshot = false;
        let readFinalSource = false;
        const pause = Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        );
        const paused = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            readFileString: (file, encoding) =>
              fixture.fs.readFileString(file, encoding).pipe(
                Effect.tap(() => {
                  if (file === old?.catalogPath) {
                    readSnapshot = true;
                    return stage === "snapshot" ? pause : Effect.void;
                  }
                  if (readSnapshot && file === fixture.cachePath) readFinalSource = true;
                  return readSnapshot &&
                    ((stage === "config" && file === fixture.configPath) ||
                      (stage === "source" && file === fixture.cachePath) ||
                      (stage === "metadata" && readFinalSource && file.endsWith(".meta.json")))
                    ? pause
                    : Effect.void;
                }),
              ),
            exists: (file) =>
              fixture.fs
                .exists(file)
                .pipe(
                  Effect.tap(() =>
                    stage === "revocation marker" &&
                    readSnapshot &&
                    /-revoked-.*\.flag$/u.test(file)
                      ? pause
                      : Effect.void,
                  ),
                ),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(reading);
        const files = yield* fixture.fs.readDirectory(fixture.cacheDir);
        expect(files.some((name) => name.endsWith(".lock"))).toBe(false);
        yield* fixture.fs.writeFileString(fixture.cachePath, '{"models":[]}');
        expect(yield* resolve).toBeUndefined();
        yield* fixture.fs.remove(fixture.cachePath);
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(paused)).toBeUndefined();
        expect(yield* resolve).toBeUndefined();
        expect(spawner.calls).toHaveLength(1);
      }),
  );

  it.effect(
    "persists revocation even while an external writer holds the pointer lock past its budget",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const old = yield* resolve;
        expect(old).toBeDefined();
        const names = yield* fixture.fs.readDirectory(fixture.cacheDir);
        const metaName = names.find((name) => name.endsWith(".meta.json"))!;
        const metaPath = fixture.path.join(fixture.cacheDir, metaName);
        const metaBefore = yield* fixture.fs.readFileString(metaPath);
        const lockPath = fixture.path.join(
          fixture.cacheDir,
          metaName.replace(/\.meta\.json$/u, ".lock"),
        );
        const owner = fixture.path.join(lockPath, "fixture-external-writer");
        const clock = yield* Clock.Clock;
        let waits = 0;
        const checked = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            readFileString: (file, encoding) =>
              fixture.fs
                .readFileString(file, encoding)
                .pipe(
                  Effect.tap(() =>
                    file === old?.catalogPath
                      ? fixture.fs
                          .makeDirectory(lockPath)
                          .pipe(
                            Effect.andThen(fixture.fs.writeFileString(owner, "")),
                            Effect.andThen(
                              fixture.fs.writeFileString(fixture.cachePath, '{"models":[]}'),
                            ),
                          )
                      : Effect.void,
                  ),
                ),
          }),
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: () =>
              Effect.sync(() => {
                waits++;
              }),
          }),
        );
        expect(waits).toBeGreaterThan(0);
        expect(checked).toBeUndefined();
        expect(yield* fixture.fs.readFileString(metaPath)).toBe(metaBefore);
        const afterRevocation = yield* fixture.fs.readDirectory(fixture.cacheDir);
        expect(afterRevocation.some((name) => /-revoked-.*\.flag$/u.test(name))).toBe(true);
        expect(afterRevocation.some((name) => name.endsWith("-revocation.epoch"))).toBe(false);
        yield* fixture.fs.remove(owner);
        yield* fixture.fs.remove(lockPath, { recursive: true });
        yield* fixture.fs.remove(fixture.cachePath);
        expect(yield* resolve).toBeUndefined();

        yield* fixture.writeSource(models, newDate);
        const fresh = yield* resolve;
        expect(fresh).toEqual(old);
        expect(yield* fixture.fs.readFileString(metaPath)).not.toBe(metaBefore);
        yield* fixture.fs.remove(fixture.cachePath);
        expect(yield* resolve).toEqual(fresh);
        expect(spawner.calls).toHaveLength(2);
      }),
  );

  it.effect.each(["same catalog file", "different catalog file"] as const)(
    "preserves a concurrent fresh publication for the %s after observing revocation",
    (scenario) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const old = yield* resolve;
        expect(old).toBeDefined();
        const observedRevocation = yield* Deferred.make<void>();
        const finishOld = yield* Deferred.make<void>();
        const raced = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            readFileString: (file, encoding) =>
              fixture.fs.readFileString(file, encoding).pipe(
                Effect.tap((text) => {
                  if (file === old?.catalogPath) {
                    return fixture.fs.writeFileString(fixture.cachePath, '{"models":[]}');
                  }
                  if (file === fixture.cachePath && text === '{"models":[]}') {
                    return Deferred.succeed(observedRevocation, undefined).pipe(
                      Effect.andThen(Deferred.await(finishOld)),
                    );
                  }
                  return Effect.void;
                }),
              ),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(observedRevocation);
        yield* fixture.writeSource(scenario === "same catalog file" ? models : newModels, newDate);
        const fresh = yield* resolve;
        expect(fresh).toBeDefined();
        expect(fresh?.catalogPath === old?.catalogPath).toBe(scenario === "same catalog file");
        yield* Deferred.succeed(finishOld, undefined);
        expect(yield* Fiber.join(raced)).toBeUndefined();

        yield* fixture.fs.remove(fixture.cachePath);
        expect(yield* resolve).toEqual(fresh);
        expect(spawner.calls).toHaveLength(2);
      }),
  );

  it.effect.each(["initial source check", "final source check"] as const)(
    "preserves a replacement published before the old revocation obtains the lock at the %s",
    (stage) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const old = yield* resolve;
        expect(old).toBeDefined();
        const [metaName] = (yield* fixture.fs.readDirectory(fixture.cacheDir)).filter((name) =>
          name.endsWith(".meta.json"),
        );
        const fencePath = fixture.path.join(
          fixture.cacheDir,
          metaName!.replace(/\.meta\.json$/u, "-revocation.epoch"),
        );
        const emptySource = fixture.fs.writeFileString(fixture.cachePath, '{"models":[]}');
        if (stage === "initial source check") yield* emptySource;
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let parked = false;
        const outdated = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            readFileString: (file, encoding) =>
              fixture.fs
                .readFileString(file, encoding)
                .pipe(
                  Effect.tap(() =>
                    stage === "final source check" && file === old?.catalogPath
                      ? emptySource
                      : Effect.void,
                  ),
                ),
            rename: (from, to) =>
              Effect.suspend(() => {
                const rename = fixture.fs.rename(from, to);
                if (parked || (to !== fencePath && !to.endsWith(".lock"))) return rename;
                parked = true;
                return Deferred.succeed(paused, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.andThen(rename),
                );
              }),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(paused);
        const fresh = yield* Effect.gen(function* () {
          expect(yield* fixture.fs.exists(fencePath)).toBe(false);
          yield* fixture.writeSource(newModels, newDate);
          const snapshot = yield* resolve;
          expect(snapshot?.catalogPath).toBeDefined();
          expect(snapshot?.catalogPath).not.toBe(old?.catalogPath);
          return snapshot;
        }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)));
        expect(yield* Fiber.join(outdated)).toBeUndefined();

        yield* fixture.fs.remove(fixture.cachePath);
        expect(yield* resolve).toEqual(fresh);
        expect(yield* fixture.fs.exists(fencePath)).toBe(false);
        expect(spawner.calls).toHaveLength(2);
      }),
  );

  it.effect.each(["cold state", "new binary key"] as const)(
    "proves account ownership on the first binding for %s",
    (scenario) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        yield* fixture.writeSource();
        let binaryPath = fixture.binaryPath;
        if (scenario === "new binary key") {
          expect(yield* fixture.resolve().pipe(Effect.provide(spawner.layer))).toBeDefined();
          const otherBin = fixture.path.join(fixture.stateDir, "other");
          yield* fixture.fs.makeDirectory(otherBin);
          binaryPath = fixture.path.join(otherBin, fixture.executableName);
          yield* fixture.writeBinary(binaryPath);
        }
        yield* fixture.writeAuth("b");
        const resolve = fixture.resolve({ binaryPath }).pipe(Effect.provide(spawner.layer));
        expect(yield* resolve).toBeUndefined();
        expect(spawner.calls).toHaveLength(scenario === "new binary key" ? 1 : 0);
        const snapshots = (yield* fixture.fs.readDirectory(fixture.cacheDir)).filter(
          (name) => name.endsWith(".json") && !name.endsWith(".meta.json"),
        );
        expect(snapshots).toHaveLength(scenario === "new binary key" ? 1 : 0);
        yield* fixture.writeSource(newModels, newDate, accountBIdentity);
        expect(yield* resolve).toBeDefined();
      }),
  );

  it.effect("requires a verifiable identity and readable account claims on first use", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      yield* fixture.writeSource(models, oldDate, null);
      expect(yield* resolve).toBeUndefined();
      yield* fixture.writeSource();
      yield* fixture.fs.writeFileString(
        fixture.authPath,
        '{"tokens":{"account_id":"test-account-a","id_token":"invalid"}}',
      );
      expect(yield* resolve).toBeUndefined();
      expect(spawner.calls).toHaveLength(0);
      expect(
        (yield* fixture.fs.readDirectory(fixture.cacheDir)).every(
          (name) => name.endsWith(".meta.json") || name.endsWith("-revocation.epoch"),
        ),
      ).toBe(true);
    }),
  );

  it.effect("proves the published Desktop alpha identity before binding to the older CLI", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const resolve = fixture
        .resolve({ runningBuildVersion: "0.166.0" })
        .pipe(Effect.provide(spawner.layer));
      yield* fixture.writeSource(models, oldDate, accountAAlpha17Identity, "0.174.0");
      const first = yield* resolve;
      expect(first?.executablePath).toBe(fixture.binaryPath);
      expect(spawner.calls).toHaveLength(1);
      expect(yield* resolve).toEqual(first);
      const metadata = (yield* fixture.fs.readDirectory(fixture.cacheDir)).find((name) =>
        name.endsWith(".meta.json"),
      )!;
      expect(
        JSON.parse(yield* fixture.fs.readFileString(fixture.path.join(fixture.cacheDir, metadata)))
          .active.source,
      ).toMatchObject({ clientVersion: "0.174.0", buildVersion: "0.174.0-alpha.17" });
      expect(spawner.calls).toHaveLength(1);
    }),
  );

  it.effect(
    "rejects a published alpha cache from another account and an unrecognized producer",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const resolve = fixture
          .resolve({ runningBuildVersion: "0.166.0" })
          .pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource(models, oldDate, accountBAlpha17Identity, "0.174.0");
        expect(yield* resolve).toBeUndefined();
        yield* fixture.writeSource(models, oldDate, accountAOtherAlphaIdentity, "0.175.0");
        expect(yield* resolve).toBeUndefined();
        expect(spawner.calls).toHaveLength(0);
        expect(
          (yield* fixture.fs.readDirectory(fixture.cacheDir)).every(
            (name) => name.endsWith(".meta.json") || name.endsWith("-revocation.epoch"),
          ),
        ).toBe(true);
      }),
  );

  it.effect("uses the observed running build to prove an otherwise unknown prerelease", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const run = (runningBuildVersion?: string) =>
        fixture.resolve({ runningBuildVersion }).pipe(Effect.provide(spawner.layer));
      yield* fixture.writeSource(models, oldDate, accountAOtherAlphaIdentity, "0.175.0");
      expect(yield* run("0.174.0-alpha.17")).toBeUndefined();
      const first = yield* run("0.175.0-alpha.2");
      expect(first).toBeDefined();
      expect(yield* run()).toEqual(first);
      yield* fixture.fs.remove(fixture.cachePath);
      expect(yield* run()).toEqual(first);
      expect(spawner.calls).toHaveLength(1);
    }),
  );

  it.effect.each(["hot hit", "missing source", "truncated source", "negative cache"] as const)(
    "checks the account again after reading a snapshot for %s",
    (route) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner((call) => Effect.succeed(call === 1 ? good : incompatible));
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const first = yield* resolve;
        expect(first).toBeDefined();
        if (route === "missing source") {
          yield* fixture.fs.remove(fixture.cachePath);
        } else if (route === "truncated source") {
          yield* fixture.fs.writeFileString(fixture.cachePath, "{");
        } else if (route === "negative cache") {
          yield* fixture.writeSource(newModels, newDate);
          expect(yield* resolve).toEqual(first);
        }
        let changed = false;
        const raced = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            readFileString: (file, encoding) =>
              fixture.fs.readFileString(file, encoding).pipe(
                Effect.tap(() =>
                  file === first?.catalogPath
                    ? fixture.writeAuth("b").pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            changed = true;
                          }),
                        ),
                      )
                    : Effect.void,
                ),
              ),
          }),
        );
        expect(changed).toBe(true);
        expect(raced).toBeUndefined();
        expect(spawner.calls).toHaveLength(route === "negative cache" ? 2 : 1);
      }),
  );

  it.effect.each(["config", "source", "metadata", "revocation marker"] as const)(
    "reads the account after the final %s I/O",
    (stage) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.fs.writeFileString(fixture.configPath, 'model = "default"');
        yield* fixture.writeSource();
        const active = yield* resolve;
        expect(active).toBeDefined();
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let readSnapshot = false;
        let readFinalSource = false;
        const pause = Deferred.succeed(paused, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        );
        const pending = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            readFileString: (file, encoding) =>
              fixture.fs.readFileString(file, encoding).pipe(
                Effect.tap(() => {
                  if (file === active?.catalogPath) readSnapshot = true;
                  if (readSnapshot && file === fixture.cachePath) readFinalSource = true;
                  return readSnapshot &&
                    ((stage === "config" && file === fixture.configPath) ||
                      (stage === "source" && file === fixture.cachePath) ||
                      (stage === "metadata" && readFinalSource && file.endsWith(".meta.json")))
                    ? pause
                    : Effect.void;
                }),
              ),
            exists: (file) =>
              fixture.fs
                .exists(file)
                .pipe(
                  Effect.tap(() =>
                    stage === "revocation marker" &&
                    readSnapshot &&
                    /-revoked-.*\.flag$/u.test(file)
                      ? pause
                      : Effect.void,
                  ),
                ),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(paused);
        yield* fixture.writeAuth("b");
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(pending)).toBeUndefined();
        expect(spawner.calls).toHaveLength(1);
      }),
  );

  it.effect.each(["before the pointer lock", "during the pointer rename"] as const)(
    "rejects a cold candidate revoked %s and allows a fresh publication",
    (stage) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const exposed = yield* Deferred.make<void>();
        const finishCommit = yield* Deferred.make<void>();
        const clock = yield* Clock.Clock;
        let catalogInstalled = false;
        let didPause = false;
        let metaPath = "";
        const pending = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            rename: (from, to) =>
              Effect.suspend(() => {
                const rename = fixture.fs.rename(from, to);
                if (fixture.path.basename(from).startsWith(".candidate-")) {
                  return rename.pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        catalogInstalled = true;
                      }),
                    ),
                  );
                }
                const shouldPause =
                  stage === "before the pointer lock"
                    ? catalogInstalled && to.endsWith(".lock")
                    : to.endsWith(".meta.json");
                if (didPause || !shouldPause) return rename;
                didPause = true;
                metaPath = to.endsWith(".lock") ? to.replace(/\.lock$/u, ".meta.json") : to;
                return Deferred.succeed(paused, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.andThen(rename),
                  Effect.andThen(
                    stage === "during the pointer rename"
                      ? Deferred.succeed(exposed, undefined).pipe(
                          Effect.andThen(Deferred.await(finishCommit)),
                        )
                      : Effect.void,
                  ),
                );
              }),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(paused);
        const epoch = yield* Effect.gen(function* () {
          expect(yield* fixture.fs.exists(metaPath)).toBe(false);
          yield* fixture.fs.writeFileString(fixture.cachePath, '{"models":[]}');
          expect(
            yield* resolve.pipe(
              Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.void }),
            ),
          ).toBeUndefined();
          const fencePath = metaPath.replace(/\.meta\.json$/u, "-revocation.epoch");
          let observed: string | undefined;
          if (stage === "before the pointer lock") {
            observed = yield* fixture.fs.readFileString(fencePath);
            expect(observed).toMatch(/^[0-9a-f-]{36}$/u);
            expect(JSON.parse(yield* fixture.fs.readFileString(metaPath))).toMatchObject({
              revocationEpoch: observed,
            });
          } else {
            expect(yield* fixture.fs.exists(fencePath)).toBe(false);
          }
          yield* fixture.fs.remove(fixture.cachePath);
          yield* Deferred.succeed(resume, undefined);
          if (stage === "during the pointer rename") {
            yield* Deferred.await(exposed);
            const visibleMeta = JSON.parse(yield* fixture.fs.readFileString(metaPath));
            expect(visibleMeta.active).toBeUndefined();
            expect(visibleMeta.pending).toMatchObject({
              confirmed: false,
              baselineRevocationEpoch: null,
              baselineRevocationFence: null,
            });
            expect(yield* resolve).toBeUndefined();
          }
          return observed;
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(resume, undefined).pipe(
              Effect.andThen(Deferred.succeed(finishCommit, undefined)),
            ),
          ),
        );
        expect(yield* Fiber.join(pending)).toBeUndefined();
        const revokedMeta = JSON.parse(yield* fixture.fs.readFileString(metaPath));
        expect(revokedMeta.active).toBeUndefined();
        expect(revokedMeta.revocationEpoch).toBeDefined();
        if (epoch !== undefined) expect(revokedMeta.revocationEpoch).toBe(epoch);
        expect(yield* resolve).toBeUndefined();
        expect(spawner.calls).toHaveLength(1);

        yield* fixture.writeSource(newModels, newDate);
        const fresh = yield* resolve;
        expect(fresh).toBeDefined();
        expect(spawner.calls).toHaveLength(2);
      }),
  );

  it.effect("keeps a fresh cold publication after a timed-out revocation", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      let metaPath = "";
      yield* resolve.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          readFileString: (file, encoding) =>
            Effect.suspend(() => {
              if (file.endsWith(".meta.json")) metaPath = file;
              return fixture.fs.readFileString(file, encoding);
            }),
        }),
      );
      expect(metaPath).not.toBe("");
      const lockPath = metaPath.replace(/\.meta\.json$/u, ".lock");
      const fencePath = metaPath.replace(/\.meta\.json$/u, "-revocation.epoch");
      const owner = fixture.path.join(lockPath, "fixture-external-writer");
      yield* fixture.fs.makeDirectory(lockPath);
      yield* fixture.fs.writeFileString(owner, "");
      yield* fixture.fs.writeFileString(fixture.cachePath, '{"models":[]}');
      const clock = yield* Clock.Clock;
      expect(
        yield* resolve.pipe(
          Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.void }),
        ),
      ).toBeUndefined();
      expect(yield* fixture.fs.exists(fencePath)).toBe(false);
      yield* fixture.fs.remove(owner);
      yield* fixture.fs.remove(lockPath, { recursive: true });
      yield* fixture.writeSource(newModels, newDate);
      const fresh = yield* resolve;
      expect(fresh).toBeDefined();
      yield* fixture.fs.remove(fixture.cachePath);
      expect(yield* resolve).toEqual(fresh);
      expect(yield* fixture.fs.exists(fencePath)).toBe(false);
    }),
  );

  it.effect("hides a replacement before its second source check after a timed-out revocation", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      yield* fixture.writeSource();
      expect(yield* resolve).toBeDefined();
      yield* fixture.writeSource(newModels, newDate);
      const writing = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const visible = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      let metaPath = "";
      const publisher = yield* resolve.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          rename: (from, to) =>
            Effect.suspend(() => {
              const rename = fixture.fs.rename(from, to);
              if (metaPath || !to.endsWith(".meta.json")) return rename;
              metaPath = to;
              return Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(rename),
                Effect.andThen(Deferred.succeed(visible, undefined)),
                Effect.andThen(Deferred.await(finish)),
              );
            }),
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(writing);
      yield* Effect.gen(function* () {
        yield* fixture.fs.writeFileString(fixture.cachePath, '{"models":[]}');
        expect(
          yield* resolve.pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              sleep: () => Effect.void,
            }),
          ),
        ).toBeUndefined();
        yield* fixture.fs.remove(fixture.cachePath);
        yield* Deferred.succeed(resume, undefined);
        yield* Deferred.await(visible);
        expect(yield* resolve).toBeUndefined();
        expect(JSON.parse(yield* fixture.fs.readFileString(metaPath)).active).toBeDefined();
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(resume, undefined).pipe(
            Effect.andThen(Deferred.succeed(finish, undefined)),
          ),
        ),
      );
      expect(yield* Fiber.join(publisher)).toBeUndefined();
      expect(JSON.parse(yield* fixture.fs.readFileString(metaPath)).active).toBeUndefined();
      expect(yield* resolve).toBeUndefined();
      expect(spawner.calls).toHaveLength(2);
    }),
  );

  it.effect("rolls back a replacement before the waiting revoker reacquires the lock", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { fs, path, cachePath } = fixture;
      const spawner = makeSpawner();
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      yield* fixture.writeSource();
      expect(yield* resolve).toBeDefined();
      yield* fixture.writeSource(newModels, newDate);
      const writing = yield* Deferred.make<void>();
      const write = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const waiting = yield* Deferred.make<void>();
      const retry = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      let metaPath = "";
      const publisher = yield* resolve.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            Effect.suspend(() => {
              if (metaPath || !to.endsWith(".meta.json")) return fs.rename(from, to);
              metaPath = to;
              return Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(write)),
                Effect.andThen(fs.rename(from, to)),
              );
            }),
          remove: (file, options) =>
            fs
              .remove(file, options)
              .pipe(
                Effect.tap(() =>
                  path.basename(file).startsWith(".candidate-")
                    ? Deferred.succeed(released, undefined).pipe(
                        Effect.andThen(Deferred.await(finish)),
                      )
                    : Effect.void,
                ),
              ),
        }),
        Effect.forkChild,
      );
      yield* Effect.gen(function* () {
        yield* Deferred.await(writing);
        yield* fs.writeFileString(cachePath, '{"models":[]}');
        const revoker = yield* resolve.pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: () =>
              Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(retry))),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(waiting);
        yield* fs.remove(cachePath);
        yield* Deferred.succeed(write, undefined);
        yield* Deferred.await(released);
        expect(JSON.parse(yield* fs.readFileString(metaPath)).active).toBeUndefined();
        yield* Deferred.succeed(retry, undefined);
        expect(yield* Fiber.join(revoker)).toBeUndefined();
        expect(JSON.parse(yield* fs.readFileString(metaPath)).active).toBeUndefined();
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(write, undefined).pipe(
            Effect.andThen(Deferred.succeed(retry, undefined)),
            Effect.andThen(Deferred.succeed(finish, undefined)),
          ),
        ),
      );
      expect(yield* Fiber.join(publisher)).toBeUndefined();
      expect(yield* resolve).toBeUndefined();
      expect(spawner.calls).toHaveLength(2);
    }),
  );

  it.effect.each(["restored source", "temporarily missing source"] as const)(
    "checks %s when a new publisher replaces a lock blocking a cold revocation",
    (state) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const { fs, path, cachePath } = fixture;
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        let metaPath = "";
        yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (file, encoding) =>
              Effect.suspend(() => {
                if (file.endsWith(".meta.json")) metaPath = file;
                return fs.readFileString(file, encoding);
              }),
          }),
        );
        const lockPath = metaPath.replace(/\.meta\.json$/u, ".lock");
        const owner = path.join(lockPath, "fixture-external-writer");
        yield* fs.makeDirectory(lockPath);
        yield* fs.writeFileString(owner, "");
        yield* fs.writeFileString(cachePath, '{"models":[]}');
        const waiting = yield* Deferred.make<void>();
        const retry = yield* Deferred.make<void>();
        const writing = yield* Deferred.make<void>();
        const write = yield* Deferred.make<void>();
        const clock = yield* Clock.Clock;
        let attempts = 0;
        const revoker = yield* resolve.pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: () =>
              Effect.suspend(() =>
                ++attempts === 1
                  ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(retry)))
                  : Effect.void,
              ),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(waiting);
        yield* fs.remove(owner);
        yield* fs.remove(lockPath, { recursive: true });
        yield* fixture.writeSource(newModels, newDate);
        const publisher = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              to === metaPath
                ? Deferred.succeed(writing, undefined).pipe(
                    Effect.andThen(Deferred.await(write)),
                    Effect.andThen(fs.rename(from, to)),
                  )
                : fs.rename(from, to),
          }),
          Effect.forkChild,
        );
        yield* Effect.gen(function* () {
          yield* Deferred.await(writing);
          if (state === "temporarily missing source") yield* fs.remove(cachePath);
          yield* Deferred.succeed(retry, undefined);
          expect(yield* Fiber.join(revoker)).toBeUndefined();
          expect(attempts).toBeGreaterThan(1);
          expect(yield* fs.exists(metaPath.replace(/\.meta\.json$/u, "-revocation.epoch"))).toBe(
            false,
          );
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(retry, undefined).pipe(
              Effect.andThen(Deferred.succeed(write, undefined)),
            ),
          ),
        );
        const replacement = yield* Fiber.join(publisher);
        if (state === "restored source") {
          expect(replacement).toBeDefined();
          yield* fs.remove(cachePath);
        } else {
          expect(replacement).toBeUndefined();
          expect(JSON.parse(yield* fs.readFileString(metaPath)).active).toBeUndefined();
        }
        expect(yield* resolve).toEqual(replacement);
        expect(spawner.calls).toHaveLength(1);
      }),
  );

  it.effect.each(["empty source", "missing source"] as const)(
    "rejects a cold candidate that waited for the lock and found %s",
    (state) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const { fs, path, cachePath } = fixture;
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const beforeLock = yield* Deferred.make<void>();
        const tryLock = yield* Deferred.make<void>();
        const publisherWaiting = yield* Deferred.make<void>();
        const retryPublisher = yield* Deferred.make<void>();
        const revokerWaiting = yield* Deferred.make<void>();
        const retryRevoker = yield* Deferred.make<void>();
        const clock = yield* Clock.Clock;
        let catalogInstalled = false;
        let lockPath = "";
        const publisher = yield* resolve.pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: () =>
              Deferred.succeed(publisherWaiting, undefined).pipe(
                Effect.andThen(Deferred.await(retryPublisher)),
              ),
          }),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              fs.rename(from, to).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (path.basename(from).startsWith(".candidate-")) catalogInstalled = true;
                  }),
                ),
              ),
            readDirectory: (directory, options) =>
              Effect.suspend(() => {
                if (!catalogInstalled || lockPath || !directory.endsWith(".lock"))
                  return fs.readDirectory(directory, options);
                lockPath = directory;
                return Deferred.succeed(beforeLock, undefined).pipe(
                  Effect.andThen(Deferred.await(tryLock)),
                  Effect.andThen(fs.readDirectory(directory, options)),
                );
              }),
          }),
          Effect.forkChild,
        );
        yield* Effect.gen(function* () {
          yield* Deferred.await(beforeLock);
          const owner = path.join(lockPath, "fixture-external-writer");
          yield* fs.makeDirectory(lockPath);
          yield* fs.writeFileString(owner, "");
          yield* Deferred.succeed(tryLock, undefined);
          yield* Deferred.await(publisherWaiting);
          yield* fs.writeFileString(cachePath, '{"models":[]}');
          const revoker = yield* resolve.pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              sleep: () =>
                Deferred.succeed(revokerWaiting, undefined).pipe(
                  Effect.andThen(Deferred.await(retryRevoker)),
                ),
            }),
            Effect.forkChild,
          );
          yield* Deferred.await(revokerWaiting);
          if (state === "missing source") yield* fs.remove(cachePath);
          yield* fs.remove(owner);
          yield* fs.remove(lockPath, { recursive: true });
          yield* Deferred.succeed(retryPublisher, undefined);
          expect(yield* Fiber.join(publisher)).toBeUndefined();
          const metaPath = lockPath.replace(/\.lock$/u, ".meta.json");
          if (state === "missing source") {
            expect(yield* fs.exists(metaPath)).toBe(false);
          } else {
            expect(JSON.parse(yield* fs.readFileString(metaPath)).active).toBeUndefined();
          }
          yield* Deferred.succeed(retryRevoker, undefined);
          expect(yield* Fiber.join(revoker)).toBeUndefined();
          if (state === "empty source") yield* fs.remove(cachePath);
          expect(yield* resolve).toBeUndefined();
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(tryLock, undefined).pipe(
              Effect.andThen(Deferred.succeed(retryPublisher, undefined)),
              Effect.andThen(Deferred.succeed(retryRevoker, undefined)),
            ),
          ),
        );
        expect(spawner.calls).toHaveLength(1);
      }),
  );

  it.effect("preserves a restored-source publication that the cold revoker did not observe", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { fs, cachePath } = fixture;
      const spawner = makeSpawner();
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      yield* fs.writeFileString(cachePath, '{"models":[]}');
      const beforeLock = yield* Deferred.make<void>();
      const tryLock = yield* Deferred.make<void>();
      const revokerWaiting = yield* Deferred.make<void>();
      const retry = yield* Deferred.make<void>();
      const writing = yield* Deferred.make<void>();
      const write = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      let parked = false;
      const revoker = yield* resolve.pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: () =>
            Deferred.succeed(revokerWaiting, undefined).pipe(Effect.andThen(Deferred.await(retry))),
        }),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: (directory, options) =>
            Effect.suspend(() => {
              if (parked || !directory.endsWith(".lock"))
                return fs.readDirectory(directory, options);
              parked = true;
              return Deferred.succeed(beforeLock, undefined).pipe(
                Effect.andThen(Deferred.await(tryLock)),
                Effect.andThen(fs.readDirectory(directory, options)),
              );
            }),
        }),
        Effect.forkChild,
      );
      yield* Effect.gen(function* () {
        yield* Deferred.await(beforeLock);
        yield* fixture.writeSource(newModels, newDate);
        const publisher = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              to.endsWith(".meta.json")
                ? Deferred.succeed(writing, undefined).pipe(
                    Effect.andThen(Deferred.await(write)),
                    Effect.andThen(fs.rename(from, to)),
                  )
                : fs.rename(from, to),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(writing);
        yield* Deferred.succeed(tryLock, undefined);
        yield* Deferred.await(revokerWaiting);
        yield* Deferred.succeed(write, undefined);
        const fresh = yield* Fiber.join(publisher);
        expect(fresh).toBeDefined();
        yield* fs.remove(cachePath);
        yield* Deferred.succeed(retry, undefined);
        expect(yield* Fiber.join(revoker)).toBeUndefined();
        expect(yield* resolve).toEqual(fresh);
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(tryLock, undefined).pipe(
            Effect.andThen(Deferred.succeed(write, undefined)),
            Effect.andThen(Deferred.succeed(retry, undefined)),
          ),
        ),
      );
      expect(spawner.calls).toHaveLength(1);
    }),
  );

  it.effect.each(["restored", "missing after restoration"] as const)(
    "keeps a publication created between the revoked source and metadata reads with source %s",
    (state) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const { fs, path, cacheDir, cachePath } = fixture;
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fs.writeFileString(cachePath, '{"models":[]}');
        const sourceRead = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const revoker = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (file, encoding) =>
              fs
                .readFileString(file, encoding)
                .pipe(
                  Effect.tap((text) =>
                    file === cachePath && text === '{"models":[]}'
                      ? Deferred.succeed(sourceRead, undefined).pipe(
                          Effect.andThen(Deferred.await(resume)),
                        )
                      : Effect.void,
                  ),
                ),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(sourceRead);
        yield* fixture.writeSource(newModels, newDate);
        const fresh = yield* resolve;
        expect(fresh).toBeDefined();
        const names = yield* fs.readDirectory(cacheDir);
        const metaPath = path.join(
          cacheDir,
          names.find((name) => name.endsWith(".meta.json"))!,
        );
        const before = yield* fs.readFileString(metaPath);
        if (state === "missing after restoration") yield* fs.remove(cachePath);
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(revoker)).toBeUndefined();
        if (state === "restored") yield* fs.remove(cachePath);
        expect(yield* resolve).toEqual(fresh);
        expect(yield* fs.readFileString(metaPath)).toBe(before);
        expect((yield* fs.readDirectory(cacheDir)).some((name) => name.includes("-revoked-"))).toBe(
          false,
        );
      }),
  );

  it.effect.each(["explicitly confirmed", "legacy without a confirmation field"] as const)(
    "serves a publication with %s metadata despite an orphan lock",
    (state) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const { fs, path, cacheDir, cachePath } = fixture;
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const accepted = yield* resolve;
        expect(accepted).toBeDefined();
        const names = yield* fs.readDirectory(cacheDir);
        const metaPath = path.join(
          cacheDir,
          names.find((name) => name.endsWith(".meta.json"))!,
        );
        const metadata = JSON.parse(yield* fs.readFileString(metaPath));
        expect(metadata.active.confirmed).toBe(true);
        if (state === "explicitly confirmed") metadata.active.confirmed = true;
        else delete metadata.active.confirmed;
        yield* fs.writeFileString(metaPath, JSON.stringify(metadata));
        const lockPath = metaPath.replace(/\.meta\.json$/u, ".lock");
        yield* fs.makeDirectory(lockPath);
        yield* fs.writeFileString(
          path.join(lockPath, "2147483647-00000000-0000-4000-8000-000000000001"),
          "",
        );
        yield* fs.remove(cachePath);
        expect(yield* resolve).toEqual(accepted);
        expect(spawner.calls).toHaveLength(1);
      }),
  );

  it.effect.each(["pending field", "legacy active field"] as const)(
    "ignores an unconfirmed publication in the %s after orphan lock recovery",
    (state) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const { fs, path, cacheDir, cachePath } = fixture;
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        expect(yield* resolve).toBeDefined();
        const names = yield* fs.readDirectory(cacheDir);
        const metaPath = path.join(
          cacheDir,
          names.find((name) => name.endsWith(".meta.json"))!,
        );
        const metadata = JSON.parse(yield* fs.readFileString(metaPath));
        metadata.active.confirmed = false;
        if (state === "pending field") {
          metadata.pending = metadata.active;
          delete metadata.active;
        }
        yield* fs.writeFileString(metaPath, JSON.stringify(metadata));
        const lockPath = metaPath.replace(/\.meta\.json$/u, ".lock");
        yield* fs.makeDirectory(lockPath);
        yield* fs.writeFileString(
          path.join(lockPath, "2147483647-00000000-0000-4000-8000-000000000001"),
          "",
        );
        yield* fixture.writeSource(newModels, newDate);
        expect(
          yield* resolve.pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                fs
                  .rename(from, to)
                  .pipe(
                    Effect.tap(() =>
                      path.basename(from).startsWith(".candidate-")
                        ? fs.remove(cachePath)
                        : Effect.void,
                    ),
                  ),
            }),
          ),
        ).toBeUndefined();
        expect(yield* fs.exists(lockPath)).toBe(false);
        expect(JSON.parse(yield* fs.readFileString(metaPath))).toEqual(metadata);
        expect(yield* resolve).toBeUndefined();
        expect(spawner.calls).toHaveLength(2);
      }),
  );

  it.effect.each(["account A", "no account"] as const)(
    "preserves a newly signed-in account's publication after a stale read of %s",
    (initialAccount) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const { fs, path, cachePath, cacheDir, authPath } = fixture;
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        if (initialAccount === "no account") yield* fs.remove(authPath);
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let metadataReads = 0;
        const stale = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (file, options) =>
              Effect.suspend(() => {
                const read = fs.readFileString(file, options);
                if (!file.endsWith(".meta.json") || ++metadataReads !== 2) return read;
                return Deferred.succeed(paused, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.andThen(read),
                );
              }),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(paused);
        const fresh = yield* Effect.gen(function* () {
          yield* fixture.writeAuth("b");
          yield* fixture.writeSource(newModels, newDate, accountBIdentity);
          const snapshot = yield* resolve;
          expect(snapshot).toBeDefined();
          const names = yield* fs.readDirectory(cacheDir);
          const metaPath = path.join(
            cacheDir,
            names.find((name) => name.endsWith(".meta.json"))!,
          );
          const metadata = yield* fs.readFileString(metaPath);
          return { snapshot, metaPath, metadata };
        }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)));
        expect(yield* Fiber.join(stale)).toBeUndefined();
        yield* fs.remove(cachePath);
        expect(yield* resolve).toEqual(fresh.snapshot);
        expect(yield* fs.readFileString(fresh.metaPath)).toBe(fresh.metadata);
        expect((yield* fs.readDirectory(cacheDir)).some((name) => name.includes("-revoked-"))).toBe(
          false,
        );
        expect(spawner.calls).toHaveLength(1);
      }),
  );

  it.effect.each(["reacquires the lock", "times out on the lock"] as const)(
    "revokes the pending publication before its confirmation rename when the revoker %s",
    (mode) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const { fs, cachePath } = fixture;
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const writing = yield* Deferred.make<void>();
        const finishWrite = yield* Deferred.make<void>();
        const waiting = yield* Deferred.make<void>();
        const retry = yield* Deferred.make<void>();
        const clock = yield* Clock.Clock;
        let metaPath = "";
        let metadataWrites = 0;
        const publisher = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              Effect.suspend(() => {
                const rename = fs.rename(from, to);
                if (!to.endsWith(".meta.json") || ++metadataWrites !== 2) return rename;
                metaPath = to;
                return Deferred.succeed(writing, undefined).pipe(
                  Effect.andThen(Deferred.await(finishWrite)),
                  Effect.andThen(rename),
                );
              }),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(writing);
        yield* Effect.gen(function* () {
          const pending = JSON.parse(yield* fs.readFileString(metaPath)).pending;
          expect(pending.confirmed).toBe(false);
          yield* fs.writeFileString(cachePath, '{"models":[]}');
          const revoker = yield* resolve.pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              sleep: () =>
                mode === "times out on the lock"
                  ? Effect.void
                  : Deferred.succeed(waiting, undefined).pipe(
                      Effect.andThen(Deferred.await(retry)),
                    ),
            }),
            Effect.forkChild,
          );
          if (mode === "reacquires the lock") yield* Deferred.await(waiting);
          else expect(yield* Fiber.join(revoker)).toBeUndefined();
          yield* fs.remove(cachePath);
          yield* Deferred.succeed(finishWrite, undefined);
          expect(yield* Fiber.join(publisher)).toBeUndefined();
          expect(JSON.parse(yield* fs.readFileString(metaPath)).active).toBeUndefined();
          yield* Deferred.succeed(retry, undefined);
          expect(yield* Fiber.join(revoker)).toBeUndefined();
          expect(
            yield* fs.exists(
              metaPath.replace(/\.meta\.json$/u, "-revoked-" + pending.publicationId + ".flag"),
            ),
          ).toBe(true);
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(finishWrite, undefined).pipe(
              Effect.andThen(Deferred.succeed(retry, undefined)),
            ),
          ),
        );
        expect(yield* resolve).toBeUndefined();
        expect(spawner.calls).toHaveLength(1);
      }),
  );

  it.effect.each(["interruption", "source disappearance"] as const)(
    "preserves the last confirmed snapshot after %s during a staged refresh",
    (failure) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const { fs, path, cacheDir, cachePath } = fixture;
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const first = yield* resolve;
        expect(first).toBeDefined();
        const name = (yield* fs.readDirectory(cacheDir)).find((file) =>
          file.endsWith(".meta.json"),
        )!;
        const metaPath = path.join(cacheDir, name);
        const original = JSON.parse(yield* fs.readFileString(metaPath));
        yield* fixture.writeSource(newModels, newDate);
        const staged = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let wrotePending = false;
        const refresh = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              fs.rename(from, to).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (to === metaPath) wrotePending = true;
                  }),
                ),
              ),
            readFileString: (file, options) =>
              Effect.suspend(() => {
                const read = fs.readFileString(file, options);
                if (!wrotePending || !file.endsWith("-revocation.epoch")) return read;
                return Deferred.succeed(staged, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.andThen(read),
                );
              }),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(staged);
        const inFlight = JSON.parse(yield* fs.readFileString(metaPath));
        const candidate = inFlight.pending;
        expect(inFlight.active).toEqual(original.active);
        expect(candidate.confirmed).toBe(false);
        expect(candidate.publicationId).not.toBe(original.active.publicationId);
        yield* fs.remove(cachePath);
        expect(yield* resolve).toEqual(first);
        if (failure === "interruption") {
          yield* Fiber.interrupt(refresh);
        } else {
          yield* Deferred.succeed(resume, undefined);
          expect(yield* Fiber.join(refresh)).toBeUndefined();
        }
        const rolledBack = JSON.parse(yield* fs.readFileString(metaPath));
        expect(rolledBack.pending).toBeUndefined();
        expect(rolledBack.active).toEqual(original.active);
        expect(yield* resolve).toEqual(first);
        expect(
          yield* fs.exists(
            metaPath.replace(/\.meta\.json$/u, "-revoked-" + candidate.publicationId + ".flag"),
          ),
        ).toBe(true);
        expect(spawner.calls).toHaveLength(2);
      }),
  );

  it.effect("marks a newly observed pending publication after a revoked source disappears", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { fs, cachePath } = fixture;
      const spawner = makeSpawner();
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      yield* fixture.writeSource();
      const readingSource = yield* Deferred.make<void>();
      const readRevokedSource = yield* Deferred.make<void>();
      const confirming = yield* Deferred.make<void>();
      const finishConfirmation = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      let metadataReads = 0;
      const revoker = yield* resolve.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, options) =>
            Effect.suspend(() => {
              const read = fs.readFileString(file, options);
              if (file === cachePath && metadataReads === 1) {
                return Deferred.succeed(readingSource, undefined).pipe(
                  Effect.andThen(Deferred.await(readRevokedSource)),
                  Effect.andThen(read),
                );
              }
              if (file.endsWith(".meta.json") && ++metadataReads === 2) {
                return read.pipe(Effect.tap(() => fs.remove(cachePath)));
              }
              return read;
            }),
        }),
        Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.void }),
        Effect.forkChild,
      );
      yield* Deferred.await(readingSource);
      let metadataWrites = 0;
      let metaPath = "";
      const publisher = yield* resolve.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            Effect.suspend(() => {
              const rename = fs.rename(from, to);
              if (!to.endsWith(".meta.json") || ++metadataWrites !== 2) return rename;
              metaPath = to;
              return Deferred.succeed(confirming, undefined).pipe(
                Effect.andThen(Deferred.await(finishConfirmation)),
                Effect.andThen(rename),
              );
            }),
        }),
        Effect.forkChild,
      );
      yield* Effect.gen(function* () {
        yield* Deferred.await(confirming);
        const inFlight = JSON.parse(yield* fs.readFileString(metaPath));
        const candidate = inFlight.pending;
        expect(inFlight.active).toBeUndefined();
        expect(candidate.confirmed).toBe(false);
        yield* fs.writeFileString(cachePath, '{"models":[]}');
        yield* Deferred.succeed(readRevokedSource, undefined);
        expect(yield* Fiber.join(revoker)).toBeUndefined();
        expect(yield* fs.exists(cachePath)).toBe(false);
        expect(
          yield* fs.exists(
            metaPath.replace(/\.meta\.json$/u, "-revoked-" + candidate.publicationId + ".flag"),
          ),
        ).toBe(true);
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(readRevokedSource, undefined).pipe(
            Effect.andThen(Deferred.succeed(finishConfirmation, undefined)),
          ),
        ),
      );
      expect(yield* Fiber.join(publisher)).toBeUndefined();
      expect(yield* resolve).toBeUndefined();
      expect(spawner.calls).toHaveLength(1);
    }),
  );

  it.effect("revokes a publication observed pending before the source was revoked", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { fs, cachePath } = fixture;
      const spawner = makeSpawner();
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      yield* fixture.writeSource();
      const staged = yield* Deferred.make<void>();
      const beginConfirmation = yield* Deferred.make<void>();
      const confirming = yield* Deferred.make<void>();
      const finishConfirmation = yield* Deferred.make<void>();
      let metaPath = "";
      let metadataWrites = 0;
      const publisher = yield* resolve.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            Effect.suspend(() => {
              const rename = fs.rename(from, to);
              if (!to.endsWith(".meta.json")) return rename;
              if (++metadataWrites === 1) {
                metaPath = to;
                return rename.pipe(
                  Effect.andThen(Deferred.succeed(staged, undefined)),
                  Effect.andThen(Deferred.await(beginConfirmation)),
                );
              }
              if (metadataWrites !== 2) return rename;
              return Deferred.succeed(confirming, undefined).pipe(
                Effect.andThen(Deferred.await(finishConfirmation)),
                Effect.andThen(rename),
              );
            }),
        }),
        Effect.forkChild,
      );
      yield* Effect.gen(function* () {
        yield* Deferred.await(staged);
        const inFlight = JSON.parse(yield* fs.readFileString(metaPath));
        const publicationId = inFlight.pending.publicationId;
        expect(inFlight.active).toBeUndefined();
        let metadataReads = 0;
        expect(
          yield* resolve.pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readFileString: (file, options) =>
                Effect.suspend(() => {
                  const read = fs.readFileString(file, options);
                  if (file === cachePath && metadataReads === 1) {
                    return Deferred.succeed(beginConfirmation, undefined).pipe(
                      Effect.andThen(Deferred.await(confirming)),
                      Effect.andThen(fs.writeFileString(cachePath, '{"models":[]}')),
                      Effect.andThen(read),
                    );
                  }
                  if (file === metaPath && ++metadataReads === 2) {
                    return fs.remove(cachePath).pipe(
                      Effect.andThen(Deferred.succeed(finishConfirmation, undefined)),
                      Effect.andThen(Fiber.join(publisher)),
                      Effect.andThen(read),
                      Effect.tap((text) =>
                        Effect.sync(() => {
                          const promoted = JSON.parse(text);
                          expect(promoted.active).toMatchObject({ publicationId, confirmed: true });
                          expect(promoted.pending).toBeUndefined();
                        }),
                      ),
                    );
                  }
                  return read;
                }),
            }),
          ),
        ).toBeUndefined();
        expect(
          yield* fs.exists(
            metaPath.replace(/\.meta\.json$/u, "-revoked-" + publicationId + ".flag"),
          ),
        ).toBe(true);
        const revoked = JSON.parse(yield* fs.readFileString(metaPath));
        expect(revoked.active).toBeUndefined();
        expect(revoked.revocationEpoch).toBeDefined();
        expect(yield* resolve).toBeUndefined();
        expect(spawner.calls).toHaveLength(1);
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(beginConfirmation, undefined).pipe(
            Effect.andThen(Deferred.succeed(finishConfirmation, undefined)),
          ),
        ),
      );
    }),
  );

  it.effect.each(["promoted pending", "unobserved replacement"] as const)(
    "revokes the pending publication observed during the final source check with a %s",
    (active) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const { fs, path, cacheDir, cachePath } = fixture;
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const first = yield* resolve;
        expect(first).toBeDefined();
        const name = (yield* fs.readDirectory(cacheDir)).find((file) =>
          file.endsWith(".meta.json"),
        )!;
        const metaPath = path.join(cacheDir, name);
        const original = JSON.parse(yield* fs.readFileString(metaPath));
        const selected = yield* Deferred.make<void>();
        const checkSource = yield* Deferred.make<void>();
        const observed = yield* Deferred.make<string>();
        const finishReader = yield* Deferred.make<void>();
        const confirming = yield* Deferred.make<void>();
        const finishConfirmation = yield* Deferred.make<void>();
        let readRevokedSource = false;
        const reader = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (file, options) =>
              fs.readFileString(file, options).pipe(
                Effect.tap((text) => {
                  if (file === first?.catalogPath) {
                    return Deferred.succeed(selected, undefined).pipe(
                      Effect.andThen(Deferred.await(checkSource)),
                    );
                  }
                  if (file === cachePath && text === '{"models":[]}') readRevokedSource = true;
                  if (file === metaPath && readRevokedSource) {
                    readRevokedSource = false;
                    return Deferred.succeed(observed, text).pipe(
                      Effect.andThen(Deferred.await(finishReader)),
                    );
                  }
                  return Effect.void;
                }),
              ),
          }),
          Effect.forkChild,
        );
        yield* Effect.gen(function* () {
          yield* Deferred.await(selected);
          yield* fixture.writeSource(newModels, newDate);
          let metadataWrites = 0;
          const publisher = yield* resolve.pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.suspend(() => {
                  const rename = fs.rename(from, to);
                  if (to !== metaPath || ++metadataWrites !== 2) return rename;
                  return Deferred.succeed(confirming, undefined).pipe(
                    Effect.andThen(Deferred.await(finishConfirmation)),
                    Effect.andThen(rename),
                  );
                }),
            }),
            Effect.forkChild,
          );
          yield* Deferred.await(confirming);
          yield* fs.writeFileString(cachePath, '{"models":[]}');
          yield* Deferred.succeed(checkSource, undefined);
          const sampled = JSON.parse(yield* Deferred.await(observed));
          expect(sampled.active).toEqual(original.active);
          expect(sampled.pending.confirmed).toBe(false);
          const pendingId = sampled.pending.publicationId;
          yield* fs.remove(cachePath);
          yield* Deferred.succeed(finishConfirmation, undefined);
          expect(yield* Fiber.join(publisher)).toBeDefined();
          expect(JSON.parse(yield* fs.readFileString(metaPath)).active.publicationId).toBe(
            pendingId,
          );
          const replacement =
            active === "unobserved replacement"
              ? yield* Effect.gen(function* () {
                  yield* fixture.writeSource(models, "2026-12-08T17:00:00Z");
                  const snapshot = yield* resolve;
                  expect(snapshot).toBeDefined();
                  const metadata = yield* fs.readFileString(metaPath);
                  expect(JSON.parse(metadata).active.publicationId).not.toBe(pendingId);
                  yield* fs.remove(cachePath);
                  return { snapshot, metadata };
                })
              : undefined;
          yield* Deferred.succeed(finishReader, undefined);
          expect(yield* Fiber.join(reader)).toBeUndefined();

          for (const publicationId of [original.active.publicationId, pendingId]) {
            expect(
              yield* fs.exists(
                path.join(
                  cacheDir,
                  name.replace(/\.meta\.json$/u, "-revoked-" + publicationId + ".flag"),
                ),
              ),
            ).toBe(true);
          }
          if (replacement) {
            expect(yield* fs.readFileString(metaPath)).toBe(replacement.metadata);
            expect(yield* resolve).toEqual(replacement.snapshot);
            expect(spawner.calls).toHaveLength(3);
          } else {
            const revoked = JSON.parse(yield* fs.readFileString(metaPath));
            expect(revoked.active).toBeUndefined();
            expect(revoked.pending).toBeUndefined();
            expect(revoked.revocationEpoch).toBeDefined();
            expect(yield* resolve).toBeUndefined();
            expect(spawner.calls).toHaveLength(2);
          }
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(checkSource, undefined).pipe(
              Effect.andThen(Deferred.succeed(finishConfirmation, undefined)),
              Effect.andThen(Deferred.succeed(finishReader, undefined)),
            ),
          ),
        );
      }),
  );

  it.effect.each([
    ["final return", "promoted pending"],
    ["candidate publication", "promoted pending"],
    ["candidate publication", "new replacement"],
  ] as const)(
    "handles %s source revocation when the next metadata read finds a %s",
    ([stage, outcome]) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const { fs, path, cachePath } = fixture;
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        const existing = stage === "final return" ? yield* resolve : undefined;
        const readCatalog = yield* Deferred.make<void>();
        const checkSource = yield* Deferred.make<void>();
        const readRevocation = yield* Deferred.make<void>();
        const readMetadata = yield* Deferred.make<void>();
        const confirming = yield* Deferred.make<void>();
        const finishConfirmation = yield* Deferred.make<void>();
        const pause = (ready: Deferred.Deferred<void>, resume: Deferred.Deferred<void>) =>
          Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(resume)));
        let catalogPath = existing?.catalogPath;
        const revoker = yield* resolve.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              fs.rename(from, to).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (path.basename(from).startsWith(".candidate-")) catalogPath = to;
                  }),
                ),
              ),
            readFileString: (file, options) =>
              fs.readFileString(file, options).pipe(
                Effect.tap((text) => {
                  if (file === catalogPath) return pause(readCatalog, checkSource);
                  if (file === cachePath && text === '{"models":[]}') {
                    return pause(readRevocation, readMetadata);
                  }
                  return Effect.void;
                }),
              ),
          }),
          Effect.forkChild,
        );
        yield* Effect.gen(function* () {
          yield* Deferred.await(readCatalog);
          yield* fixture.writeSource(newModels, newDate);
          let metadataWrites = 0;
          let metaPath = "";
          const publisher = yield* resolve.pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.suspend(() => {
                  const rename = fs.rename(from, to);
                  if (!to.endsWith(".meta.json") || ++metadataWrites !== 2) return rename;
                  metaPath = to;
                  return pause(confirming, finishConfirmation).pipe(Effect.andThen(rename));
                }),
            }),
            Effect.forkChild,
          );
          yield* Deferred.await(confirming);
          const staged = JSON.parse(yield* fs.readFileString(metaPath));
          expect(staged.pending.confirmed).toBe(false);
          const pendingId = staged.pending.publicationId;
          yield* fs.writeFileString(cachePath, '{"models":[]}');
          yield* Deferred.succeed(checkSource, undefined);
          yield* Deferred.await(readRevocation);
          yield* fs.remove(cachePath);
          yield* Deferred.succeed(finishConfirmation, undefined);
          expect(yield* Fiber.join(publisher)).toBeDefined();
          expect(JSON.parse(yield* fs.readFileString(metaPath)).active.publicationId).toBe(
            pendingId,
          );

          const replacement =
            outcome === "new replacement"
              ? yield* Effect.gen(function* () {
                  yield* fixture.writeSource(models, "2026-12-08T17:00:00Z");
                  const snapshot = yield* resolve;
                  expect(snapshot).toBeDefined();
                  const metadata = yield* fs.readFileString(metaPath);
                  expect(JSON.parse(metadata).active.publicationId).not.toBe(pendingId);
                  yield* fs.remove(cachePath);
                  return { snapshot, metadata };
                })
              : undefined;
          yield* Deferred.succeed(readMetadata, undefined);
          expect(yield* Fiber.join(revoker)).toBeUndefined();
          if (replacement) {
            expect(yield* fs.readFileString(metaPath)).toBe(replacement.metadata);
            expect(yield* resolve).toEqual(replacement.snapshot);
          } else {
            const marker = metaPath.replace(/\.meta\.json$/u, "-revoked-" + pendingId + ".flag");
            expect(yield* fs.exists(marker)).toBe(true);
            const revoked = JSON.parse(yield* fs.readFileString(metaPath));
            expect(revoked.active).toBeUndefined();
            expect(revoked.pending).toBeUndefined();
            expect(revoked.revocationEpoch).toBeDefined();
            expect(yield* resolve).toBeUndefined();
          }
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(checkSource, undefined).pipe(
              Effect.andThen(Deferred.succeed(finishConfirmation, undefined)),
              Effect.andThen(Deferred.succeed(readMetadata, undefined)),
            ),
          ),
        );
      }),
  );

  it.effect("checks the account after successful pointer publication and candidate cleanup", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      yield* fixture.writeSource();
      let changed = false;
      const result = yield* fixture.resolve().pipe(
        Effect.provide(spawner.layer),
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          remove: (file, options) =>
            fixture.fs.remove(file, options).pipe(
              Effect.tap(() =>
                fixture.path.basename(file).startsWith(".candidate-")
                  ? fixture.writeAuth("b").pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          changed = true;
                        }),
                      ),
                    )
                  : Effect.void,
              ),
            ),
        }),
      );
      expect(changed).toBe(true);
      expect(result).toBeUndefined();
      expect(spawner.calls).toHaveLength(1);
      expect(
        (yield* fixture.fs.readDirectory(fixture.cacheDir)).some((name) =>
          name.endsWith(".meta.json"),
        ),
      ).toBe(true);
      yield* fixture.checkNoTempFiles;
    }),
  );

  it.effect("accepts the same account's native identity across source client versions", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      yield* fixture.writeSource(models, oldDate, accountAOlderClientIdentity, "0.166.0");
      const first = yield* resolve;
      expect(first).toBeDefined();
      yield* fixture.writeSource(newModels, newDate);
      const second = yield* resolve;
      expect(second).toBeDefined();
      expect(second?.catalogPath).not.toBe(first?.catalogPath);
      expect(spawner.calls).toHaveLength(2);
    }),
  );

  it.effect("revokes an old account pointer and waits for a cache from the new account", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const spawner = makeSpawner();
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      yield* fixture.writeSource();
      const first = yield* resolve;
      expect(first).toBeDefined();

      yield* fixture.writeAuth("b");
      expect(yield* resolve).toBeUndefined();
      yield* fixture.writeSource(newModels, newDate);
      expect(yield* resolve).toBeUndefined();
      expect(spawner.calls).toHaveLength(1);

      yield* fixture.writeSource(newModels, newDate, accountBIdentity);
      expect(yield* resolve).toBeDefined();
      expect(spawner.calls).toHaveLength(2);
      yield* fixture.fs.remove(fixture.authPath);
      expect(yield* resolve).toBeUndefined();
      yield* fixture.fs.remove(fixture.cachePath);
      expect(yield* resolve).toBeUndefined();
      const metadataFiles = (yield* fixture.fs.readDirectory(fixture.cacheDir)).filter((name) =>
        name.endsWith(".meta.json"),
      );
      const metadata = yield* fixture.fs.readFileString(
        fixture.path.join(fixture.cacheDir, metadataFiles[0]!),
      );
      expect(metadata).not.toContain("test-account-");
      expect(metadata).not.toContain(accountBIdentity);
      expect(metadata).not.toContain("activeSnapshotFile");
    }),
  );

  it.effect.each(["empty models", "different identity"] as const)(
    "invalidates active data on %s, including subsequent source absence",
    (disposition) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const spawner = makeSpawner();
        const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
        yield* fixture.writeSource();
        expect(yield* resolve).toBeDefined();
        if (disposition === "empty models") yield* fixture.writeSource([], newDate);
        else yield* fixture.writeSource(newModels, newDate, "unknown-identity");
        expect(yield* resolve).toBeUndefined();
        yield* fixture.fs.remove(fixture.cachePath);
        expect(yield* resolve).toBeUndefined();
        expect(spawner.calls).toHaveLength(1);
      }),
  );

  it.effect.each([
    "spawn failure",
    "timeout",
    "interrupted spawn",
    "ordinary nonzero exit",
    "empty output",
  ] as const)("retries %s after the bounded backoff", (failure) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      yield* fixture.writeSource();
      const entered = yield* Deferred.make<void>();
      const firstResult = {
        "spawn failure": simulatedFailure(),
        timeout: Effect.never,
        "interrupted spawn": Effect.interrupt,
        "ordinary nonzero exit": Effect.succeed({
          exitCode: 1,
          stdout: "",
          stderr: "Error: unknown variant in unrelated environment configuration",
        }),
        "empty output": Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      }[failure];
      const spawner = makeSpawner((call) =>
        call !== 1
          ? Effect.succeed(good)
          : Deferred.succeed(entered, undefined).pipe(Effect.andThen(firstResult)),
      );
      const resolve = fixture.resolve().pipe(Effect.provide(spawner.layer));
      const first = yield* resolve.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      if (failure === "timeout") yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(first)).toBeUndefined();
      expect(yield* resolve).toBeUndefined();
      expect(spawner.calls).toHaveLength(1);
      yield* TestClock.adjust("30 seconds");
      expect(yield* resolve).toBeDefined();
      expect(spawner.calls).toHaveLength(2);
      yield* fixture.checkNoTempFiles;
    }),
  );

  it.effect("cleans validation resources when its fiber is interrupted", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      yield* fixture.writeSource();
      const entered = yield* Deferred.make<void>();
      const spawner = makeSpawner(() =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const fiber = yield* fixture.resolve().pipe(Effect.provide(spawner.layer), Effect.forkChild);
      yield* Deferred.await(entered);
      const inFlight = yield* fixture.fs.readDirectory(fixture.cacheDir);
      expect(inFlight.some((file) => file.startsWith(".candidate-"))).toBe(true);
      expect(inFlight.some((file) => file.startsWith(".validate-home-"))).toBe(true);
      yield* Fiber.interrupt(fiber);
      yield* fixture.checkNoTempFiles;
    }),
  );

  it.effect.each(["unchanged source", "missing source"] as const)(
    "rolls back the temporary pointer and releases the lock on interruption with %s",
    (state) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        yield* fixture.writeSource();
        const entered = yield* Deferred.make<void>();
        const finishRename = yield* Deferred.make<void>();
        const spawner = makeSpawner();
        const fiber = yield* fixture.resolve().pipe(
          Effect.provide(spawner.layer),
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            rename: (from, to) =>
              to.endsWith(".meta.json")
                ? Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(finishRename)),
                    Effect.andThen(fixture.fs.rename(from, to)),
                  )
                : fixture.fs.rename(from, to),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(entered);
        const interrupted = yield* Fiber.interrupt(fiber).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        if (state === "missing source") yield* fixture.fs.remove(fixture.cachePath);
        yield* Deferred.succeed(finishRename, undefined);
        yield* Fiber.join(interrupted);
        yield* fixture.checkNoTempFiles;
        const files = yield* fixture.fs.readDirectory(fixture.cacheDir);
        const metaPath = fixture.path.join(
          fixture.cacheDir,
          files.find((name) => name.endsWith(".meta.json"))!,
        );
        expect(JSON.parse(yield* fixture.fs.readFileString(metaPath)).active).toBeUndefined();
        if (state === "unchanged source") yield* fixture.fs.remove(fixture.cachePath);
        expect(yield* fixture.resolve().pipe(Effect.provide(spawner.layer))).toBeUndefined();
        yield* fixture.writeSource(newModels, newDate);
        expect(yield* fixture.resolve().pipe(Effect.provide(spawner.layer))).toBeDefined();
      }),
  );
});

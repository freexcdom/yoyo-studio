import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3/userdata");
      assert.equal(production.baseDir, "/Users/alice/.t3");
    }),
  );

  it.effect(
    "exposes Yoyo Studio branding and independent appUserModelId while keeping ~/.t3 data paths",
    () =>
      Effect.gen(function* () {
        const production = yield* makeEnvironment({ platform: "win32", appVersion: "0.1.11" });
        const nightly = yield* makeEnvironment({
          platform: "win32",
          appVersion: "0.1.12-nightly.20261129.1",
        });
        const development = yield* makeEnvironment(
          { platform: "win32", appVersion: "0.1.11" },
          { VITE_DEV_SERVER_URL: "http://localhost:5173" },
        );

        assert.deepStrictEqual(production.branding, {
          baseName: "Yoyo Studio",
          stageLabel: "Beta",
          displayName: "Yoyo Studio",
        });
        assert.equal(production.appUserModelId, "com.yoyostudio.desktop");
        assert.equal(production.stateDir, "/Users/alice/.t3/userdata");

        assert.equal(nightly.branding.displayName, "Yoyo Studio (Nightly)");
        assert.equal(development.branding.displayName, "Yoyo Studio (Dev)");
        assert.equal(development.appUserModelId, "com.yoyostudio.desktop.dev");
      }),
  );
});

import { expect, it } from "@effect/vitest";
import { DeviceId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ServerSettings from "../serverSettings.ts";
import { releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import * as DeviceService from "./DeviceService.ts";

it.effect.each([
  { action: "add another host", keepsListing: true, kind: "topology" },
  { action: "repeat a ready status", keepsListing: true, kind: "status" },
  { action: "inspect an unchanged host", keepsListing: true, kind: "inspect" },
  { action: "report a failure", keepsListing: false, kind: "failure" },
] as const)(
  "preserves in-flight discovery only across unchanged host state when we $action",
  ({ keepsListing, kind }) =>
    Effect.gen(function* () {
      const listingStarted = yield* Deferred.make<void>();
      const finishListing = yield* Deferred.make<void>();
      const device = {
        id: DeviceId.make("ios-device"),
        platform: "ios" as const,
        name: "iPhone",
        version: "26.0",
        booted: true,
        physical: false,
      };
      const unsupported = () => Effect.die("Fixture only supports listing");
      const ready: DeviceHost.DeviceHostAgentReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        agentDevice: null,
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run: unsupported,
        devices: {
          list: Effect.gen(function* () {
            yield* Deferred.succeed(listingStarted, undefined);
            yield* Deferred.await(finishListing);
            return { devices: [device], detail: undefined };
          }),
          boot: unsupported,
          attach: unsupported,
          shutdown: unsupported,
          screenshot: unsupported,
        },
      };
      const makeHost = (id: string): DeviceHost.DeviceHost["Service"] => ({
        id,
        label: id,
        summary: Effect.sync(() => ({
          id,
          label: id,
          kind: "ssh" as const,
          hubInstalled: true,
          agentDeviceInstalled: true,
          platforms: [{ platform: "ios" as const, available: true }],
        })),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.succeed(ready),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      });
      const original = makeHost("a");
      const hosts = new Map([[original.id, original]]);
      const service = yield* DeviceService.makeWithHosts(hosts);
      const published = yield* service.subscribe;
      const retry = yield* service.retryHost(original.id).pipe(Effect.forkChild);
      yield* Deferred.await(listingStarted);
      if (kind === "topology") {
        yield* service.withLifecycleLock(
          Effect.gen(function* () {
            hosts.set("b", makeHost("b"));
            yield* service.refreshHosts;
          }),
        );
      } else if (kind === "inspect") {
        yield* service.inspect;
      } else {
        yield* service.setHostStatus(
          original.id,
          kind === "status"
            ? { status: "ready" }
            : { status: "failed", detail: "Hub disconnected" },
          original,
        );
      }
      yield* Deferred.succeed(finishListing, undefined);
      const returned = yield* Fiber.join(retry);
      const expected = keepsListing ? [{ ...device, hostId: original.id }] : [];
      expect(returned.devices).toEqual(expected);
      expect((yield* service.state).devices).toEqual(expected);
      const advertised = (yield* PubSub.takeAll(published)).some(({ devices }) =>
        devices.some(({ id, hostId }) => id === device.id && hostId === original.id),
      );
      expect(advertised).toBe(keepsListing);
    }).pipe(
      Effect.provide(
        Layer.merge(
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
          NodeCrypto.layer,
        ),
      ),
    ),
);

it.effect("keeps hosts independent when serials collide and another host fails", () =>
  Effect.gen(function* () {
    const http = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(
            request.url.endsWith("/rpc")
              ? { result: { ok: true } }
              : {
                  simulators: [],
                  emulators: [
                    {
                      id: "emulator-5554",
                      name: "Pixel",
                      version: "36",
                      platform: "android",
                      booted: true,
                      physical: false,
                    },
                  ],
                },
          ),
        ),
      ),
    );
    const host = (id: string, failed = false): DeviceHost.DeviceHost["Service"] => {
      const run = (command: string) =>
        Effect.succeed({
          stdout: command === "emulator" ? "" : " V....D libx264",
          stderr: "",
          code: 0,
        });
      const ready: DeviceHost.DeviceHostAgentReady = {
        nodePath: process.execPath,
        hub: { origin: `http://${id}` },
        devices: makeDeviceHubOperations({
          hostId: id,
          origin: `http://${id}`,
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        agentDevice: { baseUrl: `http://${id}`, token: "test", entryPath: "/agent-device" },
        releaseAgentSession: releaseAgentDeviceSession(http, {
          baseUrl: `http://${id}`,
          token: "test",
        }),
        run,
        helpers: { serveSimAxSettings: null, serveSimCli: null },
      };
      return {
        id,
        label: id,
        summary: Effect.succeed({
          id,
          label: id,
          kind: id === "b" ? "ssh" : "local",
          hubInstalled: true,
          agentDeviceInstalled: true,
          platforms: id === "b" ? [] : [{ platform: "android", available: true }],
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () =>
          failed
            ? Effect.fail(
                new DeviceHost.DeviceHostError({
                  hostId: id,
                  step: "connect",
                  cause: new Error("offline"),
                }),
              )
            : Effect.succeed(ready),
        ensureAgentReady: () => Effect.succeed(ready),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
    };
    const hosts = new Map(["a", "b", "offline"].map((id) => [id, host(id, id === "offline")]));
    const writeStarted = yield* Deferred.make<void>();
    const finishWrite = yield* Deferred.make<void>();
    const order: string[] = [];
    const service = yield* DeviceService.makeWithHosts(hosts, undefined, () =>
      Effect.gen(function* () {
        order.push("write started");
        yield* Deferred.succeed(writeStarted, undefined);
        yield* Deferred.await(finishWrite);
        order.push("write finished");
        return "/host-config.json";
      }),
    ).pipe(Effect.provide(NodeCrypto.layer));
    expect(yield* service.agentReadinessIfSupported("b")).not.toBeNull();
    const listed = yield* service.list;
    expect(listed.devices.map((device) => device.hostId).sort()).toEqual(["a", "b"]);
    expect(listed.hostStatuses.offline?.status).toBe("failed");
    const threadId = ThreadId.make("thread");
    for (const hostId of ["a", "b"])
      yield* service.open({ threadId, hostId, deviceId: "emulator-5554", platform: "android" });
    yield* service.close({ threadId, hostId: "a", deviceId: "emulator-5554" });
    const state = yield* service.state;
    expect(state.devices).toHaveLength(2);
    expect(state.sessions.map((session) => session.hostId)).toEqual(["b"]);
    expect(state.hostStatuses.a?.status).toBe("ready");
    expect(state.hostStatuses.offline?.status).toBe("failed");
    const targeting = yield* service
      .agentTarget({ threadId, hostId: "b", deviceId: "emulator-5554" })
      .pipe(Effect.forkChild);
    yield* Deferred.await(writeStarted);
    const replacing = yield* service
      .withLifecycleLock(
        Effect.gen(function* () {
          order.push("replace");
          hosts.set("b", host("b"));
          yield* service.refreshHosts;
        }),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.succeed(finishWrite, undefined);
    yield* Fiber.join(targeting);
    yield* Fiber.join(replacing);
    expect(order).toEqual(["write started", "write finished", "replace"]);
    const replaced = yield* service.state;
    expect(replaced.sessions).toEqual([]);
    expect(replaced.devices.map((device) => device.hostId)).toEqual(["a"]);
    expect(replaced.hostStatuses.b).toBeUndefined();
    yield* service.open({ threadId, hostId: "b", deviceId: "emulator-5554", platform: "android" });
    hosts.delete("b");
    yield* service.refreshHosts;
    yield* service.setHostStatus("b", { status: "ready" });
    expect((yield* service.state).hostStatuses.b).toBeUndefined();
    expect((yield* service.state).sessions).toEqual([]);
    yield* service.agentReadinessIfSupported("a");
    expect((yield* service.state).hostStatuses.a?.status).toBe("ready");
    yield* service.configure({ enabled: false });
    expect((yield* service.state).hostStatuses).toEqual({});
  }).pipe(
    Effect.provide(
      ServerSettings.layerTest({
        enableDeviceSupport: true,
        enableAgentDeviceAccess: true,
      }),
    ),
  ),
);

import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, McpServerName } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";

const settingsWith = (url: string, authorization: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpGatewayEnabled: true,
  mcpServers: {
    [McpServerName.make("notes")]: {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: authorization, sensitive: true }],
      },
    },
  },
});

const routed = {
  name: McpServerName.make("notes"),
  transport: {
    type: "http" as const,
    url: "https://notes.example/mcp",
    headers: [{ name: "Authorization", value: "Bearer abc123", sensitive: true }],
  },
};

it.effect("allows a route whose config is the configured one with its references expanded", () =>
  Effect.gen(function* () {
    const thread = { projectId: null };
    // Sessions route the expanded config; settings keep the references.
    assert.isTrue(
      yield* gatewayStillAllows(settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"), thread, routed),
    );
    assert.isTrue(
      yield* gatewayStillAllows(
        settingsWith("https://notes.example/mcp", "Bearer abc123"),
        thread,
        routed,
      ),
    );
    // A changed literal ends the route, as before.
    assert.isFalse(
      yield* gatewayStillAllows(
        settingsWith("https://notes.example/mcp", "Bearer other"),
        thread,
        routed,
      ),
    );
    assert.isFalse(
      yield* gatewayStillAllows(settingsWith("${NOTES_URL}", "Token ${TOKEN}"), thread, routed),
    );
    // A drifted environment variable value also ends the route immediately.
    assert.isFalse(
      yield* gatewayStillAllows(
        settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"),
        thread,
        routed,
      ).pipe(
        Effect.provideService(HostProcess.Environment, {
          NOTES_URL: "https://other.example/mcp",
          TOKEN: "abc123",
        }),
      ),
    );
  }).pipe(
    Effect.provideService(HostProcess.Environment, {
      NOTES_URL: "https://notes.example/mcp",
      TOKEN: "abc123",
    }),
  ),
);

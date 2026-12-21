import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { acpMcpContext } from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      "compact",
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
        { name: "T3_ACP_MCP_TOOL_EXPOSURE", value: "" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
    expect(context.httpServers.find((server) => server.name === "t3-code")).toMatchObject({
      headers: expect.arrayContaining([{ name: "t3-tool-exposure", value: "compact" }]),
    });
    expect(context.servers.find((server) => server.name === "t3-code")).toMatchObject({
      env: expect.arrayContaining([{ name: "T3_ACP_MCP_TOOL_EXPOSURE", value: "compact" }]),
    });
    expect(context.toolExposure).toBe("compact");
    expect(context.processEnvironment?.T3_ACP_MCP_TOOL_EXPOSURE).toBe("compact");
  });
});

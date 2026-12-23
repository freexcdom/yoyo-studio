import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  type AgentMcpServer,
  type ManagedPolicySummary,
  type McpGatewayServer,
  type McpServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyMcpServerGroup,
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  gatewayOffImpact,
  groupMcpServers,
  isAgentMcpServerInT3,
  mcpServerNote,
  mcpServerStartup,
  sortAgentMcpServers,
} from "./toolsSettings.logic";

const gatewayServer = (overrides: Partial<McpGatewayServer> & { name: string }): McpGatewayServer =>
  ({
    summary: `https://${overrides.name}.example/mcp`,
    signIn: "no-sign-in",
    ...overrides,
  }) as McpGatewayServer;

describe("toolsSettings.logic", () => {
  it("groups servers into signed-in, needs-sign-in, and other while treating labs-off transparently", () => {
    const servers: ReadonlyArray<McpGatewayServer> = [
      gatewayServer({ name: "z-off", signIn: "signed-out", unavailable: "turned-off" }),
      gatewayServer({ name: "linear", signIn: "signed-in", unavailable: "labs-off" }),
      gatewayServer({ name: "notion", signIn: "signed-out", unavailable: "labs-off" }),
      gatewayServer({ name: "local", signIn: "no-sign-in", unavailable: "runs-locally" }),
    ];

    expect(classifyMcpServerGroup(servers[0]!)).toBe("other");
    expect(classifyMcpServerGroup(servers[1]!)).toBe("signed-in");
    expect(classifyMcpServerGroup(servers[2]!)).toBe("needs-sign-in");

    const grouped = groupMcpServers(servers);
    expect(grouped.showGroupHeaders).toBe(true);
    expect(grouped.groups.map((group) => [group.group, group.servers.map((s) => s.name)])).toEqual([
      ["signed-in", ["linear"]],
      ["needs-sign-in", ["notion"]],
      ["other", ["local", "z-off"]],
    ]);
  });

  it("reports gatewayOffImpact accurately when Labs gateway is disabled", () => {
    const signedIn = gatewayServer({ name: "a", signIn: "signed-in", unavailable: "labs-off" });
    const signedOut = gatewayServer({ name: "b", signIn: "signed-out", unavailable: "labs-off" });
    expect(gatewayOffImpact(true, [signedIn, signedOut])).toBeNull();
    expect(gatewayOffImpact(false, [signedIn])).toBe("use");
    expect(gatewayOffImpact(false, [signedOut])).toBe("sign-in");
    expect(gatewayOffImpact(false, [signedIn, signedOut])).toBe("sign-in-and-use");
  });

  it("derives row status notes for headers, unreachable, and signed-in warnings", () => {
    const withHeaders: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://api.example/mcp",
        headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
      },
    };
    expect(
      mcpServerNote(gatewayServer({ name: "api", signIn: "no-sign-in" }), withHeaders),
    ).toEqual({ kind: "headers", tone: "ready" });
    expect(
      mcpServerNote(gatewayServer({ name: "down", signIn: "unreachable" }), undefined),
    ).toEqual({ kind: "unreachable", tone: "error" });
    expect(
      mcpServerNote(
        gatewayServer({ name: "off", signIn: "signed-in", unavailable: "turned-off" }),
        undefined,
      ),
    ).toEqual({ kind: "signed-in-turned-off", tone: "warning" });
  });

  it("detects already-added agent servers (including -2 renamed imports) and formats sources", () => {
    const agentServer: AgentMcpServer = {
      name: "Linear App",
      transport: {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        headers: [{ name: "Authorization", value: "", sensitive: true }],
      },
      valuesToEnter: ["Authorization"],
      dropped: [],
      sources: [
        {
          agent: "Cursor",
          driver: ProviderDriverKind.make("cursor"),
          file: "~/.cursor/mcp.json",
          project: "~/work/app",
        },
        {
          agent: "Claude",
          driver: ProviderDriverKind.make("claudeAgent"),
          file: "~/.claude.json",
        },
      ],
    };
    const sseServer: AgentMcpServer = {
      name: "legacy-sse",
      unsupported: "sse",
      valuesToEnter: [],
      dropped: [],
      sources: [
        {
          agent: "Codex",
          driver: ProviderDriverKind.make("codex"),
          file: "~/.codex/config.toml",
        },
      ],
    };
    const configs: Record<string, McpServerConfig> = {
      "linear-app-2": {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
        },
      },
    };
    expect(isAgentMcpServerInT3(agentServer, configs)).toBe(true);
    expect(isAgentMcpServerInT3(sseServer, configs)).toBe(false);
    expect(sortAgentMcpServers([sseServer, agentServer], configs).map((s) => s.name)).toEqual([
      "Linear App",
      "legacy-sse",
    ]);
    expect(formatAgentSourcesCompact(agentServer.sources)).toBe("Cursor · app, Claude");
    expect(formatAgentSourcesDetail(agentServer.sources)).toBe(
      "Cursor · ~/work/app (~/.cursor/mcp.json)\nClaude (~/.claude.json)",
    );
  });

  it("exposes eager startup toggle only for stdio servers when the MCP gateway is enabled", () => {
    const stdioConfig: McpServerConfig = {
      enabled: true,
      transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
    };
    const httpConfig: McpServerConfig = {
      enabled: true,
      transport: { type: "http", url: "https://api.example/mcp", headers: [] },
    };
    const claudeGlobalAgent: AgentMcpServer = {
      name: "files",
      transport: stdioConfig.transport,
      valuesToEnter: [],
      dropped: [],
      sources: [
        {
          agent: "Claude",
          driver: ProviderDriverKind.make("claudeAgent"),
          file: "~/.claude.json",
        },
      ],
    };
    const claudeProjectAgent: AgentMcpServer = {
      ...claudeGlobalAgent,
      sources: [
        {
          agent: "Claude",
          driver: ProviderDriverKind.make("claudeAgent"),
          file: "~/.claude.json",
          project: "~/work/app",
        },
      ],
    };
    const offSettings = { ...DEFAULT_SERVER_SETTINGS, mcpGatewayEnabled: false };
    const onSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpGatewayEnabled: true,
      eagerMcpServers: ["files"],
    };
    const lockedPolicy: ManagedPolicySummary = {
      organization: "Acme",
      lockedSettings: ["eagerMcpServers"],
    };

    expect(mcpServerStartup(offSettings, undefined, "files", stdioConfig)).toBeNull();
    expect(mcpServerStartup(onSettings, undefined, "api", httpConfig)).toBeNull();
    expect(mcpServerStartup(onSettings, undefined, "files", stdioConfig)).toEqual({
      value: true,
      disabled: false,
    });
    expect(mcpServerStartup(onSettings, undefined, "other", stdioConfig)).toEqual({
      value: false,
      disabled: false,
    });
    expect(mcpServerStartup(onSettings, lockedPolicy, "files", stdioConfig)).toEqual({
      value: true,
      disabled: true,
    });
    expect(mcpServerStartup(onSettings, undefined, "files", claudeGlobalAgent)).toEqual({
      value: true,
      disabled: false,
    });
    expect(mcpServerStartup(onSettings, undefined, "files", claudeProjectAgent)).toBeNull();
  });
});

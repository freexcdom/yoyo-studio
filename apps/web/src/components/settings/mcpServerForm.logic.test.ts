import type { McpServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { configOf, draftOf, draftProblem } from "./mcpServerForm.logic";

const saved: McpServerConfig = {
  enabled: false,
  transport: {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
    oauth: { clientId: "t3" },
  },
};

describe("MCP server form", () => {
  it("keeps a saved secret, moves it on a rename, and keeps what the form doesn't edit", () => {
    const draft = draftOf("tracker", saved.transport);
    expect(configOf(draft, saved)).toEqual(saved);

    const renamed = {
      ...draft,
      variables: draft.variables.map((variable) => ({ ...variable, name: "X-Api-Key" })),
    };
    expect(configOf(renamed, saved).transport).toMatchObject({
      headers: [
        {
          name: "X-Api-Key",
          valueRedacted: true,
          storedAs: { server: "tracker", variable: "Authorization" },
        },
      ],
    });
  });

  it("keeps arguments exactly unless they're edited", () => {
    const args = ["--label", "", "two\nlines"];
    const draft = draftOf("notes", { type: "stdio", command: "notes-mcp", args, env: [] });
    expect(configOf(draft).transport).toMatchObject({ args });
    expect(configOf({ ...draft, args: "--label\nnew" }).transport).toMatchObject({
      args: ["--label", "new"],
    });
  });

  it("saves a registered OAuth client, keeping its saved secret", () => {
    const withClient: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        headers: [],
        oauth: {
          clientId: "1234.apps.googleusercontent.com",
          clientSecret: { value: "", sensitive: true, valueRedacted: true },
        },
      },
    };
    expect(configOf(draftOf("gmail", withClient.transport), withClient)).toEqual(withClient);
    const cleared = draftOf("gmail", withClient.transport);
    expect(
      configOf({ ...cleared, oauth: { ...cleared.oauth, manual: false } }).transport,
    ).not.toHaveProperty("oauth");
  });

  it("asks for a value an import left behind", () => {
    const draft = draftOf("tracker", {
      type: "http",
      url: "https://tracker.example/mcp",
      headers: [{ name: "Authorization", value: "", sensitive: true }],
    });
    expect(draftProblem(draft, new Set())).toMatchObject({ field: "variable", reason: "value" });
  });

  it("preserves an unchanged redacted URL on edit while rejecting redacted URLs on import", () => {
    const redactedEdit = draftOf(
      "legacy",
      { type: "http", url: "[REDACTED]", headers: [] },
      { preserveSavedUrl: true },
    );
    expect(draftProblem(redactedEdit, new Set())).toBeUndefined();
    expect(configOf(redactedEdit).transport).toMatchObject({ url: "[REDACTED]" });

    const redactedQueryEdit = draftOf(
      "legacy",
      { type: "http", url: "https://legacy.example/mcp?api_key=[REDACTED]&team=core", headers: [] },
      { preserveSavedUrl: true },
    );
    expect(draftProblem(redactedQueryEdit, new Set())).toBeUndefined();
    expect(configOf(redactedQueryEdit).transport).toMatchObject({
      url: "https://legacy.example/mcp?api_key=[REDACTED]&team=core",
    });

    const redactedImport = draftOf("legacy", { type: "http", url: "[REDACTED]", headers: [] });
    expect(draftProblem(redactedImport, new Set())).toEqual({ field: "url", reason: "invalid" });
  });
});

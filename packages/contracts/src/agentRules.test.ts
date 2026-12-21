import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AGENT_RULE_MAX_BYTES,
  AgentRuleError,
  AgentRuleTarget,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthSettingsWriteScope,
  ListAgentRulesInput,
  ProjectId,
  SyncGlobalAgentRulesInput,
  WS_METHODS,
  WriteAgentRuleInput,
  clientRpcRequiredScopes,
  isAllowedGlobalAgentRule,
} from "./index.ts";

const decodeTarget = Schema.decodeUnknownSync(AgentRuleTarget);
const decodeListInput = Schema.decodeUnknownSync(ListAgentRulesInput);
const decodeWriteInput = Schema.decodeUnknownSync(WriteAgentRuleInput);
const decodeSyncInput = Schema.decodeUnknownSync(SyncGlobalAgentRulesInput);

describe("agentRules contracts", () => {
  it("validates structured global and project rule targets and rejects arbitrary paths", () => {
    expect(
      decodeTarget({
        scope: "global",
        provider: "codex",
        file: "AGENTS.md",
      }),
    ).toEqual({
      scope: "global",
      provider: "codex",
      file: "AGENTS.md",
    });

    expect(
      decodeTarget({
        scope: "project",
        projectId: "proj-1",
        file: "CLAUDE.md",
      }),
    ).toEqual({
      scope: "project",
      projectId: ProjectId.make("proj-1"),
      file: "CLAUDE.md",
    });

    expect(() =>
      decodeTarget({
        scope: "global",
        provider: "codex",
        file: "../.ssh/id_rsa",
      }),
    ).toThrow();

    expect(() =>
      decodeTarget({
        scope: "project",
        projectId: "proj-1",
        file: "/etc/passwd",
      }),
    ).toThrow();

    expect(() =>
      decodeTarget({
        scope: "global",
        provider: "unknown",
        file: "AGENTS.md",
      }),
    ).toThrow();
  });

  it("enforces the provider-to-file allowlist helper", () => {
    expect(isAllowedGlobalAgentRule("codex", "AGENTS.md")).toBe(true);
    expect(isAllowedGlobalAgentRule("codex", "CLAUDE.md")).toBe(false);
    expect(isAllowedGlobalAgentRule("codex", "GEMINI.md")).toBe(false);

    expect(isAllowedGlobalAgentRule("antigravity", "AGENTS.md")).toBe(true);
    expect(isAllowedGlobalAgentRule("antigravity", "GEMINI.md")).toBe(true);
    expect(isAllowedGlobalAgentRule("antigravity", "CLAUDE.md")).toBe(false);

    expect(isAllowedGlobalAgentRule("claudeAgent", "CLAUDE.md")).toBe(true);
    expect(isAllowedGlobalAgentRule("claudeAgent", "AGENTS.md")).toBe(false);
    expect(isAllowedGlobalAgentRule("claudeAgent", "GEMINI.md")).toBe(false);
  });

  it("decodes list, write, and sync inputs cleanly", () => {
    expect(decodeListInput({})).toEqual({});
    expect(decodeListInput({ includeArchived: true })).toEqual({
      includeArchived: true,
    });

    expect(
      decodeWriteInput({
        target: { scope: "global", provider: "antigravity", file: "GEMINI.md" },
        content: "# Rules\n",
        expectedContentHash: null,
      }),
    ).toMatchObject({
      target: { scope: "global", provider: "antigravity", file: "GEMINI.md" },
      content: "# Rules\n",
      expectedContentHash: null,
    });

    expect(
      decodeSyncInput({
        sourceProvider: "codex",
        sourceFile: "AGENTS.md",
        targets: [
          { provider: "antigravity", file: "AGENTS.md" },
          { provider: "claudeAgent", file: "CLAUDE.md" },
        ],
      }),
    ).toMatchObject({
      sourceProvider: "codex",
      sourceFile: "AGENTS.md",
    });

    const tooLarge = new AgentRuleError({
      code: "file-too-large",
      sizeBytes: AGENT_RULE_MAX_BYTES + 1,
      maxBytes: AGENT_RULE_MAX_BYTES,
    });
    expect(tooLarge.message).toContain(String(AGENT_RULE_MAX_BYTES));

    const partialSync = new AgentRuleError({
      code: "io-failed",
      targetLabel: "claudeAgent/CLAUDE.md",
      syncedTargets: [{ scope: "global", provider: "antigravity", file: "AGENTS.md" }],
      failedTargets: [{ scope: "global", provider: "claudeAgent", file: "CLAUDE.md" }],
    });
    expect(partialSync.message).toContain("Synced: antigravity/AGENTS.md.");
    expect(partialSync.message).toContain("Failed: claudeAgent/CLAUDE.md.");
  });

  it("declares strict client/server permission scopes for all four agent rules RPCs", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.serverListAgentRules, {})).toEqual([
      AuthFilesystemReadScope,
    ]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverReadAgentRule, {
        target: { scope: "global", provider: "codex", file: "AGENTS.md" },
      }),
    ).toEqual([AuthFilesystemReadScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverWriteAgentRule, {
        target: { scope: "project", projectId: ProjectId.make("proj-1"), file: "AGENTS.md" },
        content: "hello",
      }),
    ).toEqual([AuthFilesystemWriteScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverWriteAgentRule, {
        target: { scope: "global", provider: "codex", file: "AGENTS.md" },
        content: "hello",
      }),
    ).toEqual([AuthFilesystemWriteScope, AuthSettingsWriteScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverSyncGlobalAgentRules, {
        sourceProvider: "codex",
        sourceFile: "AGENTS.md",
        targets: [{ provider: "claudeAgent", file: "CLAUDE.md" }],
      }),
    ).toEqual([AuthSettingsWriteScope, AuthFilesystemWriteScope]);
  });
});

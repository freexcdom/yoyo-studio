import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AGENT_SKILL_MAX_BYTES,
  AgentSkillError,
  AgentSkillTarget,
  DeleteAgentSkillInput,
  ListAgentSkillsInput,
  ReadAgentSkillInput,
  WriteAgentSkillInput,
  estimateAgentSkillCatalogTokens,
  isValidAgentSkillSlug,
} from "./agentSkills.ts";
import { ProjectId } from "./baseSchemas.ts";
import { CLIENT_GUARDED_RPC_SCOPES, clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { AuthFilesystemReadScope, AuthSettingsWriteScope } from "./auth.ts";
import { WS_METHODS } from "./rpc.ts";

const decodeTarget = Schema.decodeUnknownSync(AgentSkillTarget);
const decodeListInput = Schema.decodeUnknownSync(ListAgentSkillsInput);
const decodeReadInput = Schema.decodeUnknownSync(ReadAgentSkillInput);
const decodeWriteInput = Schema.decodeUnknownSync(WriteAgentSkillInput);
const decodeDeleteInput = Schema.decodeUnknownSync(DeleteAgentSkillInput);

describe("agentSkills contracts", () => {
  it("validates skill slugs strictly against traversal and invalid characters", () => {
    expect(isValidAgentSkillSlug("a")).toBe(true);
    expect(isValidAgentSkillSlug("code-review")).toBe(true);
    expect(isValidAgentSkillSlug("pelican_writer_v2")).toBe(true);
    expect(isValidAgentSkillSlug("a".repeat(64))).toBe(true);

    for (const bad of [
      "",
      " ",
      "..",
      "../escape",
      "foo/bar",
      "foo\\bar",
      "UpperCase",
      "-leading-dash",
      "_leading_underscore",
      "has space",
      "bad\u0000null",
      "a".repeat(65),
    ]) {
      expect(isValidAgentSkillSlug(bad)).toBe(false);
    }
  });

  it("estimates catalog tokens for ASCII and CJK descriptions", () => {
    const empty = estimateAgentSkillCatalogTokens("", "");
    const ascii = estimateAgentSkillCatalogTokens(
      "code-review",
      "Review pull requests for correctness, performance, and security regressions.",
    );
    const cjk = estimateAgentSkillCatalogTokens(
      "pelican-writer",
      "为公众号撰写结构清晰、无废话的深度实测长文与避坑复盘。",
    );

    expect(empty).toBe(0);
    expect(ascii).toBeGreaterThan(10);
    expect(cjk).toBeGreaterThan(10);
  });

  it("decodes global, project, and builtin targets and rejects unsafe slugs", () => {
    expect(
      decodeTarget({
        scope: "global",
        location: "antigravity",
        skillSlug: "human-writing",
      }),
    ).toEqual({
      scope: "global",
      location: "antigravity",
      skillSlug: "human-writing",
    });

    expect(
      decodeTarget({
        scope: "project",
        projectId: ProjectId.make("proj-1"),
        location: "agents",
        skillSlug: "test-t3-app",
      }),
    ).toEqual({
      scope: "project",
      projectId: ProjectId.make("proj-1"),
      location: "agents",
      skillSlug: "test-t3-app",
    });

    expect(
      decodeTarget({
        scope: "builtin",
        location: "antigravity",
        skillSlug: "run-workflow",
      }),
    ).toEqual({
      scope: "builtin",
      location: "antigravity",
      skillSlug: "run-workflow",
    });

    expect(() =>
      decodeTarget({
        scope: "global",
        location: "antigravity",
        skillSlug: "   ",
      }),
    ).toThrow();

    expect(() =>
      decodeTarget({
        scope: "project",
        projectId: ProjectId.make("proj-1"),
        location: "codex",
        skillSlug: "valid-slug",
      }),
    ).toThrow();
  });

  it("decodes RPC input payloads and exposes AgentSkillError message", () => {
    expect(decodeListInput({})).toEqual({});
    expect(
      decodeReadInput({
        target: { scope: "global", location: "codex", skillSlug: "review-helper" },
      }),
    ).toMatchObject({
      target: { scope: "global", location: "codex", skillSlug: "review-helper" },
    });
    expect(
      decodeWriteInput({
        target: { scope: "global", location: "claudeAgent", skillSlug: "my-skill" },
        content: "# My Skill\n",
        expectedHash: null,
        createIfMissing: true,
      }),
    ).toMatchObject({
      content: "# My Skill\n",
      expectedHash: null,
      createIfMissing: true,
    });
    expect(
      decodeDeleteInput({
        target: {
          scope: "project",
          projectId: ProjectId.make("proj-1"),
          location: "claudeAgent",
          skillSlug: "my-skill",
        },
        expectedHash: "abc123",
      }),
    ).toMatchObject({
      expectedHash: "abc123",
    });

    const err = new AgentSkillError({
      code: "conflict",
      targetLabel: "global:antigravity:my-skill",
    });
    expect(err.code).toBe("conflict");
    expect(err.message).toBe(
      "Skill 'global:antigravity:my-skill' changed on disk. Reload before saving or deleting.",
    );
    expect(AGENT_SKILL_MAX_BYTES).toBe(256 * 1024);
  });

  it("registers filesystem:read for list/read and settings:write for write/delete RPCs", () => {
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.agentSkillsList]).toBe(AuthFilesystemReadScope);
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.agentSkillsRead]).toBe(AuthFilesystemReadScope);
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.agentSkillsWrite]).toBe(AuthSettingsWriteScope);
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.agentSkillsDelete]).toBe(AuthSettingsWriteScope);
    expect(clientRpcRequiredScopes(WS_METHODS.agentSkillsWrite, undefined)).toEqual([
      AuthSettingsWriteScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.agentSkillsDelete, undefined)).toEqual([
      AuthSettingsWriteScope,
    ]);
  });
});

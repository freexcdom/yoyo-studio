import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CLIENT_GUARDED_RPC_SCOPES,
  clientRpcRequiredScopes,
  DeleteRoleProfileInput,
  DeleteRoleProfileResult,
  DistillRoleMemoryInput,
  DistillRoleMemoryResult,
  estimateRoleProfileTokens,
  ExecutionEnvironmentCapabilities,
  ReadRoleProfileInput,
  ReadRoleProfileResult,
  ROLE_PROFILE_INJECT_MAX_CHARS,
  ROLE_PROFILE_MAX_BYTES,
  RoleProfileDocument,
  RoleProfileError,
  RoleProfileKind,
  ThreadId,
  WriteRoleProfileInput,
  WriteRoleProfileResult,
  WS_METHODS,
} from "./index.ts";

const decodeKind = Schema.decodeSync(RoleProfileKind);
const decodeUnknownKind = Schema.decodeUnknownSync(RoleProfileKind);
const decodeDocument = Schema.decodeSync(RoleProfileDocument);
const decodeReadInput = Schema.decodeSync(ReadRoleProfileInput);
const decodeReadResult = Schema.decodeSync(ReadRoleProfileResult);
const decodeWriteInput = Schema.decodeSync(WriteRoleProfileInput);
const decodeWriteResult = Schema.decodeSync(WriteRoleProfileResult);
const decodeDeleteInput = Schema.decodeSync(DeleteRoleProfileInput);
const decodeDeleteResult = Schema.decodeSync(DeleteRoleProfileResult);
const decodeDistillInput = Schema.decodeSync(DistillRoleMemoryInput);
const decodeDistillResult = Schema.decodeSync(DistillRoleMemoryResult);
const decodeCapabilities = Schema.decodeSync(ExecutionEnvironmentCapabilities);

describe("roleProfile contracts", () => {
  it("exposes expected size and injection constants and CJK-aware token estimation", () => {
    expect(ROLE_PROFILE_MAX_BYTES).toBe(64 * 1024);
    expect(ROLE_PROFILE_INJECT_MAX_CHARS).toBe(4_000);
    expect(estimateRoleProfileTokens("")).toBe(0);
    expect(estimateRoleProfileTokens("   \n\t  ")).toBe(0);
    expect(estimateRoleProfileTokens("Role: Release Engineer")).toBeGreaterThan(0);
    expect(estimateRoleProfileTokens("长期记忆：严禁跳过回归测试")).toBeGreaterThan(
      estimateRoleProfileTokens("Short note"),
    );
  });

  it("decodes RoleProfileKind, RoleProfileDocument, and RPC payloads/results", () => {
    const threadId = ThreadId.make("thread-role-1");
    expect(decodeKind("soul")).toBe("soul");
    expect(decodeKind("memory")).toBe("memory");
    expect(() => decodeUnknownKind("other")).toThrow();

    const emptyDoc = decodeDocument({
      kind: "soul",
      exists: false,
      content: "",
      contentHash: null,
      sizeBytes: 0,
      updatedAt: null,
      estimatedTokens: 0,
    });
    expect(emptyDoc.exists).toBe(false);

    const populatedDoc = decodeDocument({
      kind: "memory",
      exists: true,
      content: "# MEMORY\n- Keep zero migrations",
      contentHash: "a".repeat(64),
      sizeBytes: 31,
      updatedAt: "2026-12-15T06:00:00.000Z",
      estimatedTokens: 8,
    });
    expect(populatedDoc.exists).toBe(true);

    expect(decodeReadInput({ threadId })).toEqual({ threadId });
    expect(
      decodeReadResult({
        threadId,
        writable: true,
        soul: emptyDoc,
        memory: populatedDoc,
        autoDistillEnabled: false,
      }),
    ).toMatchObject({
      threadId,
      writable: true,
      autoDistillEnabled: false,
    });

    expect(
      decodeWriteInput({
        threadId,
        kind: "soul",
        content: "# SOUL",
        expectedHash: null,
      }),
    ).toMatchObject({ kind: "soul", expectedHash: null });

    expect(
      decodeWriteResult({
        threadId,
        document: populatedDoc,
      }),
    ).toMatchObject({ threadId });

    expect(
      decodeDeleteInput({
        threadId,
        kind: "memory",
        expectedHash: "a".repeat(64),
      }),
    ).toMatchObject({ kind: "memory" });

    expect(
      decodeDeleteResult({
        threadId,
        kind: "memory",
        deleted: true,
      }),
    ).toEqual({ threadId, kind: "memory", deleted: true });

    expect(decodeDistillInput({ threadId })).toEqual({ threadId });
    expect(
      decodeDistillResult({
        threadId,
        document: populatedDoc,
        distilledRunCount: 3,
        appended: true,
      }),
    ).toMatchObject({ distilledRunCount: 3, appended: true });
    expect(
      decodeDistillResult({
        threadId,
        document: populatedDoc,
        distilledRunCount: 0,
        appended: false,
        skippedReason: "up_to_date",
      }),
    ).toMatchObject({ distilledRunCount: 0, appended: false, skippedReason: "up_to_date" });
    expect(
      decodeDistillResult({
        threadId,
        document: populatedDoc,
        distilledRunCount: 0,
        appended: false,
        skippedReason: "capacity_full",
      }),
    ).toMatchObject({ distilledRunCount: 0, appended: false, skippedReason: "capacity_full" });
  });

  it("formats RoleProfileError messages across all error codes", () => {
    expect(new RoleProfileError({ code: "conflict", kind: "soul" }).message).toContain("SOUL.md");
    expect(new RoleProfileError({ code: "read_only", kind: "memory" }).message).toContain(
      "MEMORY.md",
    );
    expect(
      new RoleProfileError({ code: "too_large", kind: "soul", sizeBytes: 70_000, maxBytes: 65_536 })
        .message,
    ).toContain("70000");
    expect(new RoleProfileError({ code: "path_escape", kind: "memory" }).message).toContain(
      "MEMORY.md",
    );
    expect(new RoleProfileError({ code: "not_found" }).message).toContain("not found");
    expect(new RoleProfileError({ code: "io_error", kind: "soul" }).message).toContain("SOUL.md");
  });

  it("declares RPC scopes and ExecutionEnvironmentCapabilities.roleProfiles", () => {
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.roleProfileRead]).toBe(AuthOrchestrationReadScope);
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.roleProfileWrite]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.roleProfileDelete]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.roleProfileDistill]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(clientRpcRequiredScopes(WS_METHODS.roleProfileRead, undefined)).toEqual([
      AuthOrchestrationReadScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.roleProfileDistill, undefined)).toEqual([
      AuthOrchestrationOperateScope,
    ]);

    const capabilities = decodeCapabilities({
      roleProfiles: true,
    });
    expect(capabilities.roleProfiles).toBe(true);
    const legacy = decodeCapabilities({});
    expect(legacy.roleProfiles).toBeUndefined();
  });
});

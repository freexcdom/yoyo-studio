import {
  EnvironmentId,
  ROLE_PROFILE_MAX_BYTES,
  RoleProfileError,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildRoleProfileTemplate,
  exceedsRoleProfileInjectLimit,
  exceedsRoleProfileMaxBytes,
  formatRoleProfileSize,
  parseRoleProfileError,
  roleProfileDocKey,
  roleProfileFileName,
  roleProfileThreadKey,
  utf8RoleProfileByteLength,
} from "./roleProfileLogic";

describe("roleProfileLogic", () => {
  it("builds stable composite keys per environment, thread, and document kind", () => {
    const env = EnvironmentId.make("env-1");
    const thread = ThreadId.make("thread-1");
    expect(roleProfileThreadKey(env, thread)).toBe("env-1::thread-1");
    expect(roleProfileDocKey(env, thread, "soul")).toBe("env-1::thread-1::soul");
    expect(roleProfileDocKey(env, thread, "memory")).toBe("env-1::thread-1::memory");
    expect(roleProfileFileName("soul")).toBe("SOUL.md");
    expect(roleProfileFileName("memory")).toBe("MEMORY.md");
  });

  it("measures UTF-8 byte limits, formats byte/KiB units, and checks fresh-session injection truncation limits", () => {
    expect(utf8RoleProfileByteLength("中文")).toBe(6);
    expect(formatRoleProfileSize(0)).toBe("0 B");
    expect(formatRoleProfileSize(24)).toBe("24 B");
    expect(formatRoleProfileSize(1_024)).toBe("1 KiB");
    expect(formatRoleProfileSize(1_536)).toBe("1.5 KiB");
    expect(formatRoleProfileSize(ROLE_PROFILE_MAX_BYTES)).toBe("64 KiB");
    expect(formatRoleProfileSize(ROLE_PROFILE_MAX_BYTES + 1)).toBe("64.1 KiB");
    expect(exceedsRoleProfileMaxBytes("a".repeat(ROLE_PROFILE_MAX_BYTES))).toBe(false);
    expect(exceedsRoleProfileMaxBytes("a".repeat(ROLE_PROFILE_MAX_BYTES + 1))).toBe(true);
    expect(exceedsRoleProfileInjectLimit("a".repeat(4_000))).toBe(false);
    expect(exceedsRoleProfileInjectLimit("a".repeat(4_001))).toBe(true);
  });

  it("generates starter templates and parses RoleProfileError codes", () => {
    expect(buildRoleProfileTemplate("soul", "Release Captain")).toContain(
      "# SOUL: Release Captain",
    );
    expect(buildRoleProfileTemplate("memory")).toContain("# MEMORY: Standing Role");

    const parsedConflict = parseRoleProfileError(
      new RoleProfileError({ code: "conflict", kind: "soul" }),
    );
    expect(parsedConflict.code).toBe("conflict");
    expect(parsedConflict.message).toContain("SOUL.md");

    const parsedUnknown = parseRoleProfileError(new Error("Network down"));
    expect(parsedUnknown).toEqual({ code: "unknown", message: "Network down" });
  });
});

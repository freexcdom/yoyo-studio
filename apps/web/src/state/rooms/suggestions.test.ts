import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isRoomMemberAlias } from "./mentions";
import {
  deriveRoomMemberAlias,
  deriveRoomPresetSuggestions,
  isSelectableRoomCandidateThread,
  pickRecommendedHostKey,
} from "./suggestions";
import type { RoomCandidateThread, RoomMember } from "./types";

const ENV_ID = EnvironmentId.make("desktop");

function candidate(
  id: string,
  title: string,
  projectTitle: string,
  overrides: Partial<RoomCandidateThread> = {},
): RoomCandidateThread {
  return {
    key: `desktop:${id}`,
    ref: { environmentId: ENV_ID, threadId: ThreadId.make(id) },
    threadId: ThreadId.make(id),
    environmentId: ENV_ID,
    title,
    projectTitle,
    status: "idle",
    archived: false,
    updatedAt: "2026-11-24T00:00:00.000Z",
    ...overrides,
  };
}

describe("rooms suggestions & alias derivation", () => {
  it("strips leading tags, parenthetical notes, and punctuation so derived aliases are always valid", () => {
    const taken = new Set<string>();
    const a1 = deriveRoomMemberAlias("【Acme】AI语音模块（自托管）", taken);
    expect(a1).toBe("AI语音模块");
    expect(isRoomMemberAlias(a1)).toBe(true);
    taken.add(a1.toLowerCase());

    const a2 = deriveRoomMemberAlias("【Acme】AI语音模块 (备用)", taken);
    expect(a2).toBe("AI语音模块2");
    expect(isRoomMemberAlias(a2)).toBe(true);

    const a3 = deriveRoomMemberAlias("[Ops] All", taken);
    expect(isRoomMemberAlias(a3)).toBe(true);
    expect(a3.toLowerCase()).not.toBe("all");

    const a4 = deriveRoomMemberAlias("（纯括号标题）", taken);
    expect(a4).toBe("纯括号标题");
    expect(isRoomMemberAlias(a4)).toBe(true);

    const a5 = deriveRoomMemberAlias("!!! / ???", taken);
    expect(a5).toBe("成员");
    expect(isRoomMemberAlias(a5)).toBe(true);
  });

  it("recommends prefix and project presets from active threads, deduplicating identical sets", () => {
    const threads = [
      candidate("1", "【Acme】项目经理", "Workspace Alpha", {
        updatedAt: "2026-11-24T02:00:00.000Z",
      }),
      candidate("2", "【Acme】AI语音模块（自托管）", "Workspace Alpha", {
        updatedAt: "2026-11-24T01:00:00.000Z",
      }),
      candidate("3", "【Acme】历史归档", "Workspace Alpha", {
        archived: true,
      }),
      candidate("4", "Demo OA 系统开发", "Demo OA 系统"),
      candidate("5", "Demo OA 接口联调", "Demo OA 系统"),
      candidate("6", "单聊测试", "独立项目"),
    ];

    const presets = deriveRoomPresetSuggestions(threads);
    expect(presets.map((p) => [p.kind, p.label, p.candidates.length, p.suggestedRoomName])).toEqual(
      [
        ["prefix", "Acme", 2, "Acme群"],
        ["project", "Demo OA 系统", 2, "Demo OA 系统群"],
      ],
    );
  });

  it("keeps both prefix and project presets when a project also has non-prefixed threads", () => {
    const threads = [
      candidate("1", "【Acme】项目经理", "Workspace Alpha"),
      candidate("2", "【Acme】运维专家", "Workspace Alpha"),
      candidate("3", "官网改版", "Workspace Alpha"),
    ];

    const presets = deriveRoomPresetSuggestions(threads);
    expect(presets.map((p) => [p.kind, p.label, p.candidates.length])).toEqual([
      ["project", "Workspace Alpha", 3],
      ["prefix", "Acme", 2],
    ]);
  });

  it("prefers host/lead roles when auto-picking a default host", () => {
    const members: RoomMember[] = [
      {
        key: "a",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make("a") },
        alias: "运维专家",
        fallbackTitle: "【Acme】运维专家",
        accent: "blue",
        joinedAt: "2026-11-24T00:00:00.000Z",
      },
      {
        key: "b",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make("b") },
        alias: "总控开发",
        fallbackTitle: "【Acme】总控与核心功能开发",
        accent: "emerald",
        joinedAt: "2026-11-24T00:00:00.000Z",
      },
    ];
    expect(pickRecommendedHostKey(members)).toBe("b");
  });

  it("excludes subagents, delegated tasks, workflow steps, deleted, archived, and settled threads from room candidates", () => {
    const baseThread = {
      lineage: {
        rootThreadId: ThreadId.make("root-1"),
        parentThreadId: null,
        relationshipToParent: null,
      },
      delegatedFrom: null,
      workflowRun: null,
      deletedAt: null,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
    } as const;

    // Active top-level thread & user-forked thread & explicitly unsettled thread are selectable.
    expect(isSelectableRoomCandidateThread(baseThread)).toBe(true);
    expect(
      isSelectableRoomCandidateThread({
        ...baseThread,
        lineage: {
          rootThreadId: ThreadId.make("root-1"),
          parentThreadId: ThreadId.make("root-1"),
          relationshipToParent: "fork",
        },
      }),
    ).toBe(true);
    expect(
      isSelectableRoomCandidateThread({
        ...baseThread,
        settledOverride: "active",
        settledAt: null,
      }),
    ).toBe(true);

    // Subagent / delegated / workflow / deleted / archived / settled threads are excluded.
    expect(
      isSelectableRoomCandidateThread({
        ...baseThread,
        lineage: {
          rootThreadId: ThreadId.make("root-1"),
          parentThreadId: ThreadId.make("root-1"),
          relationshipToParent: "subagent",
        },
      }),
    ).toBe(false);
    expect(
      isSelectableRoomCandidateThread({
        ...baseThread,
        delegatedFrom: {
          environmentId: ENV_ID,
          threadId: ThreadId.make("parent-1"),
          title: "Parent",
        },
      }),
    ).toBe(false);
    expect(
      isSelectableRoomCandidateThread({
        ...baseThread,
        workflowRun: {
          environmentId: ENV_ID,
          runId: RunId.make("run-1"),
          workflow: "review",
          step: "check",
        },
      }),
    ).toBe(false);
    expect(
      isSelectableRoomCandidateThread({
        ...baseThread,
        deletedAt: "2026-11-24T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      isSelectableRoomCandidateThread({
        ...baseThread,
        archivedAt: "2026-11-24T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      isSelectableRoomCandidateThread({
        ...baseThread,
        settledOverride: "settled",
        settledAt: "2026-11-24T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      isSelectableRoomCandidateThread({
        ...baseThread,
        settledOverride: null,
        settledAt: "2026-11-24T00:00:00.000Z",
      }),
    ).toBe(false);
  });
});

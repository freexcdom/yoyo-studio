import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { RoomMemberLiveInfo } from "~/state/rooms/types";
import { sortDeskMembers } from "./RoomActiveDesks";

const ENV = EnvironmentId.make("env-1");

function makeInfo(
  key: string,
  alias: string,
  phase: RoomMemberLiveInfo["phase"],
): RoomMemberLiveInfo {
  return {
    member: {
      key,
      ref: { environmentId: ENV, threadId: ThreadId.make(`t-${key}`) },
      alias,
      fallbackTitle: alias,
      accent: "blue",
      joinedAt: "2026-01-01T00:00:00.000Z",
    },
    title: alias,
    projectTitle: "Proj",
    phase,
    canOperate: true,
  };
}

describe("sortDeskMembers", () => {
  it("pins pending approval, input/waiting, running, and default owner ahead of idle members", () => {
    const sorted = sortDeskMembers(
      [
        makeInfo("idle-a", "前端", "idle"),
        makeInfo("owner", "项目经理", "idle"),
        makeInfo("run", "总控", "running"),
        makeInfo("approve", "运维", "approval"),
        makeInfo("input", "测试", "input"),
      ],
      "owner",
    );

    expect(sorted.map((item) => item.member.key)).toEqual([
      "approve",
      "input",
      "run",
      "owner",
      "idle-a",
    ]);
  });
});

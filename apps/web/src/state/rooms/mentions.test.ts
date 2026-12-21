import { describe, expect, it } from "vite-plus/test";

import {
  buildRoomPromptForMember,
  parseRoomMentions,
  suggestMemberAlias,
  truncateText,
} from "./mentions";
import type { RoomAssistantMessage, RoomUserMessage } from "./types";

const members = [
  { key: "product", alias: "产品" },
  { key: "owner", alias: "总控" },
  { key: "calling", alias: "AI语音_2-组" },
];

describe("parseRoomMentions", () => {
  it("routes only to the default owner when the message has no @", () => {
    expect(parseRoomMentions("讨论需求", members, "owner")).toEqual({
      targetMemberKeys: ["owner"],
      unknownAliases: [],
      broadcastAll: false,
      routedToDefaultOwner: true,
    });
  });

  it("routes empty text (e.g. image-only send) to the default owner", () => {
    expect(parseRoomMentions("", members, "owner")).toEqual({
      targetMemberKeys: ["owner"],
      unknownAliases: [],
      broadcastAll: false,
      routedToDefaultOwner: true,
    });
  });

  it("falls back to a sole member when no valid owner is set", () => {
    expect(parseRoomMentions("讨论需求", members.slice(0, 1), null)).toMatchObject({
      targetMemberKeys: ["product"],
      routedToDefaultOwner: false,
    });
    expect(parseRoomMentions("讨论需求", members, "missing").targetMemberKeys).toEqual([]);
  });

  it("deduplicates mentions in appearance order, ignoring alias case", () => {
    expect(
      parseRoomMentions("@总控 @AI语音_2-组 @产品 @ai语音_2-组 @总控", members, "owner"),
    ).toMatchObject({
      targetMemberKeys: ["owner", "calling", "product"],
      unknownAliases: [],
      broadcastAll: false,
      routedToDefaultOwner: false,
    });
  });

  it.each(["@所有人", "@all", "@ALL"])("broadcasts %s to all members", (text) => {
    expect(parseRoomMentions(text, members, "owner")).toMatchObject({
      targetMemberKeys: ["product", "owner", "calling"],
      broadcastAll: true,
      routedToDefaultOwner: false,
    });
  });

  it("reports unknown aliases even in a message with a broadcast", () => {
    expect(parseRoomMentions("@测试 @TEST @test", members, "owner")).toMatchObject({
      targetMemberKeys: [],
      unknownAliases: ["测试", "TEST"],
      routedToDefaultOwner: false,
    });
    expect(parseRoomMentions("@all @缺席", members, "owner").unknownAliases).toEqual(["缺席"]);
  });

  it("falls back to default owner for email addresses and still finds nearby real mentions", () => {
    expect(parseRoomMentions("foo+tag@bar.com", members, "owner")).toEqual({
      targetMemberKeys: ["owner"],
      unknownAliases: [],
      broadcastAll: false,
      routedToDefaultOwner: true,
    });
    expect(parseRoomMentions("联系 foo@bar.com，@产品 看一下", members, "owner")).toMatchObject({
      targetMemberKeys: ["product"],
      unknownAliases: [],
    });
  });
});

describe("truncateText", () => {
  it("does not split UTF-16 emoji surrogate pairs", () => {
    const truncated = truncateText("ab🚀cd", 4);
    expect(truncated).toBe("ab…");
  });
});

describe("buildRoomPromptForMember", () => {
  it("bounds the historical summaries and skips streaming replies", () => {
    const user: RoomUserMessage = {
      id: "request",
      kind: "user",
      text: "旧消息",
      createdAt: "2026-01-01T00:00:00.000Z",
      targetMemberKeys: [],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
    };
    const assistant = {
      id: "reply",
      kind: "assistant",
      memberKey: "product",
      alias: "产品",
      ref: { environmentId: "desktop", threadId: "product" } as RoomAssistantMessage["ref"],
      runId: "run",
      sourceItemId: "item",
      fromStandaloneThread: false,
      createdAt: user.createdAt,
      text: "需求已确认".repeat(100),
      streaming: false,
    } satisfies RoomAssistantMessage;

    const prompt = buildRoomPromptForMember({
      room: { name: "交付群" },
      member: { alias: "总控" },
      userText: "请逐条回复\n保留原文",
      recentMessages: [
        user,
        assistant,
        { ...assistant, id: "stream", text: "未完成", streaming: true },
      ],
      maxContextChars: 25,
    });
    const summary = prompt.split("\n")[2]!;
    expect(summary).toHaveLength(25);
    expect(summary).toMatch(/^@产品：需求已确认.*…$/u);
    expect(prompt).toContain("「交付群」");
    expect(prompt).toContain("@总控");
    expect(prompt).toContain("请逐条回复\n保留原文");
    expect(prompt).not.toContain("旧消息");
    expect(prompt).not.toContain("未完成");
  });

  it("injects replyStyleMode guidance for plain and boss modes while leaving standard unchanged", () => {
    const base = buildRoomPromptForMember({
      room: { name: "研发群" },
      member: { alias: "大拿" },
      userText: "检查构建状态",
      recentMessages: [],
      replyStyleMode: "standard",
    });
    expect(base).not.toContain("回复风格要求");

    const plain = buildRoomPromptForMember({
      room: { name: "研发群" },
      member: { alias: "大拿" },
      userText: "检查构建状态",
      recentMessages: [],
      replyStyleMode: "plain",
    });
    expect(plain).toContain("说人话");

    const boss = buildRoomPromptForMember({
      room: { name: "研发群" },
      member: { alias: "大拿" },
      userText: "检查构建状态",
      recentMessages: [],
      replyStyleMode: "boss",
    });
    expect(boss).toContain("老板摘要版");
  });

  it("includes quoted reply context and attachment summary even for attachment-only messages", () => {
    const previousAttachmentMessage: RoomUserMessage = {
      id: "img-msg",
      kind: "user",
      text: "",
      attachments: [
        {
          id: "att-1",
          type: "image",
          name: "mockup.png",
          mimeType: "image/png",
          sizeBytes: 2048,
          uploads: [],
        },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      targetMemberKeys: ["product"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
    };

    const prompt = buildRoomPromptForMember({
      room: { name: "设计评审群" },
      member: { alias: "总控" },
      userText: "",
      attachments: [
        { type: "image", name: "screen.png" },
        { type: "file", name: "spec.pdf" },
      ],
      replyTo: {
        messageId: "reply-1",
        kind: "assistant",
        alias: "产品",
        excerpt: "建议把按钮移到右上角",
      },
      recentMessages: [previousAttachmentMessage],
    });

    expect(prompt).toContain("[附件: mockup.png]");
    expect(prompt).toContain("用户引用了 @产品的消息");
    expect(prompt).toContain("建议把按钮移到右上角");
    expect(prompt).toContain("本轮附带文件：screen.png、spec.pdf");
    expect(prompt).toContain("请查看本轮附带的图片/文件并结合上下文回复。");
  });
});

describe("suggestMemberAlias", () => {
  it("strips title prefixes and picks the first unused variant", () => {
    expect(suggestMemberAlias("【Acme】产品专家", [])).toBe("产品专家");
    expect(suggestMemberAlias("[团队] AI 语音", ["ai语音", "AI语音-2"])).toBe("AI语音-3");
    expect(suggestMemberAlias("【团队】all", ["成员"])).toBe("成员-2");
    expect([...suggestMemberAlias("产品专家".repeat(20), [])]).toHaveLength(16);
  });
});

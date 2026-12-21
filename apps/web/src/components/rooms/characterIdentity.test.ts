import { describe, expect, it } from "vite-plus/test";
import {
  assignUniqueCharacterVisuals,
  CHARACTER_BY_ID,
  CHARACTER_IDENTITIES,
  isCharacterId,
  isSafeCustomAvatarDataUrl,
  resolveCharacterIdentity,
} from "./characterIdentity";

describe("characterIdentity", () => {
  it("exports all 16 Zootopia character identities with unique ids and assets", () => {
    expect(CHARACTER_IDENTITIES).toHaveLength(16);
    expect(new Set(CHARACTER_IDENTITIES.map((entry) => entry.id)).size).toBe(16);
    for (const entry of CHARACTER_IDENTITIES) {
      expect(CHARACTER_BY_ID[entry.id]).toBe(entry);
      expect(isCharacterId(entry.id)).toBe(true);
      expect(entry.imageUrl).toBeTruthy();
      expect(entry.name.length).toBeGreaterThan(0);
    }
    expect(isCharacterId("not-a-species")).toBe(false);
  });

  it("always assigns boss-pelican to room leaders regardless of alias or title", () => {
    expect(
      resolveCharacterIdentity({
        memberKey: "env:thread-qa",
        alias: "审核官",
        title: "代码审核官 QA Review",
        isRoomLeader: true,
      }).id,
    ).toBe("boss-pelican");

    expect(
      resolveCharacterIdentity({
        memberKey: "env:thread-design",
        alias: "UI设计神",
        title: "Design Lead",
        isRoomLeader: true,
      }).id,
    ).toBe("boss-pelican");
  });

  it("matches leadership keywords to boss-pelican even outside room leader flag", () => {
    const leaderSamples = [
      "项目经理",
      "总控",
      "项目统筹",
      "指挥官",
      "产品主管",
      "技术负责人",
      "老板",
      "队长",
      "Senior PM",
      "Tech Lead",
      "Boss",
    ];
    for (const title of leaderSamples) {
      expect(resolveCharacterIdentity({ memberKey: `env:${title}`, title }).id, title).toBe(
        "boss-pelican",
      );
    }
  });

  it("matches all 15 non-leader role keywords accurately", () => {
    expect(resolveCharacterIdentity({ memberKey: "k1", title: "代码审核官" }).id).toBe("qa-owl");
    expect(resolveCharacterIdentity({ memberKey: "k2", alias: "QA" }).id).toBe("qa-owl");
    expect(resolveCharacterIdentity({ memberKey: "k3", title: "T3-1号UI设计神" }).id).toBe(
      "design-cat",
    );
    expect(resolveCharacterIdentity({ memberKey: "k4", alias: "产品" }).id).toBe("design-cat");
    expect(
      resolveCharacterIdentity({ memberKey: "k5", title: "【Yoyo Studio】核心全栈开发" }).id,
    ).toBe("dev-raccoon");
    expect(resolveCharacterIdentity({ memberKey: "k5b", title: "技术大拿" }).id).toBe(
      "dev-raccoon",
    );
    expect(resolveCharacterIdentity({ memberKey: "k6", title: "Core Engineer" }).id).toBe(
      "dev-raccoon",
    );
    expect(resolveCharacterIdentity({ memberKey: "k7", title: "商业顾问 · 战略分析" }).id).toBe(
      "biz-fox",
    );
    expect(resolveCharacterIdentity({ memberKey: "k8", title: "竞品情报员 Research" }).id).toBe(
      "intel-collie",
    );
    expect(resolveCharacterIdentity({ memberKey: "k9", title: "DevOps 发布运维" }).id).toBe(
      "ops-shiba",
    );
    expect(resolveCharacterIdentity({ memberKey: "k10", title: "问答百科 FAQ Guide" }).id).toBe(
      "guru-capybara",
    );
    expect(resolveCharacterIdentity({ memberKey: "k11", title: "系统架构师 Architect" }).id).toBe(
      "panda-arch",
    );
    expect(resolveCharacterIdentity({ memberKey: "k12", title: "增长黑客 Marketing" }).id).toBe(
      "corgi-growth",
    );
    expect(
      resolveCharacterIdentity({ memberKey: "k13", title: "原画插画师 Illustration" }).id,
    ).toBe("redpanda-art");
    expect(
      resolveCharacterIdentity({ memberKey: "k14", title: "安全专家 Security Pentest" }).id,
    ).toBe("penguin-sec");
    expect(resolveCharacterIdentity({ memberKey: "k15", title: "文档助手 Docs" }).id).toBe(
      "koala-docs",
    );
    expect(resolveCharacterIdentity({ memberKey: "k16", title: "数据科学 SQL BI" }).id).toBe(
      "alpaca-data",
    );
    expect(resolveCharacterIdentity({ memberKey: "k17", title: "极速原型 Hackathon" }).id).toBe(
      "rabbit-fast",
    );
    expect(resolveCharacterIdentity({ memberKey: "k18", title: "云原生 Kubernetes SRE" }).id).toBe(
      "snowleopard-ops",
    );
  });

  it("prefers explicit alias over title when both are provided", () => {
    expect(
      resolveCharacterIdentity({
        memberKey: "env:1",
        alias: "审核官",
        title: "前端开发任务",
      }).id,
    ).toBe("qa-owl");
  });

  it("deterministically hashes unmatched threads across all 15 non-boss teammates and never falls back to boss-pelican", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 240; i += 1) {
      const key = `env-1:ordinary-thread-${i}`;
      const resolved = resolveCharacterIdentity({
        memberKey: key,
        title: `随便聊聊话题 ${i}`,
      });
      expect(resolved.id).not.toBe("boss-pelican");
      expect(resolveCharacterIdentity({ memberKey: key, title: `随便聊聊话题 ${i}` }).id).toBe(
        resolved.id,
      );
      seen.add(resolved.id);
    }
    expect(seen.size).toBe(15);
  });

  it("deduplicates up to 15 non-leader teammates with zero collisions and applies overflow variants for 16th+", () => {
    const members = [
      { memberKey: "leader", title: "项目经理", isRoomLeader: true, accent: "blue" as const },
      ...Array.from({ length: 17 }, (_, index) => ({
        memberKey: `member-${index + 1}`,
        title: `普通成员 ${index + 1}`,
        isRoomLeader: false,
        accent: "blue" as const,
      })),
    ];

    const visuals = assignUniqueCharacterVisuals(members);
    expect(visuals.get("leader")?.characterId).toBe("boss-pelican");
    expect(visuals.get("leader")?.mirrorX).toBe(false);

    const firstFifteenSpecies = new Set<string>();
    for (let i = 1; i <= 15; i += 1) {
      const visual = visuals.get(`member-${i}`);
      expect(visual).toBeDefined();
      expect(visual!.characterId).not.toBe("boss-pelican");
      expect(visual!.mirrorX).toBe(false);
      expect(visual!.hueRotateDeg).toBe(0);
      firstFifteenSpecies.add(visual!.characterId);
    }
    expect(firstFifteenSpecies.size).toBe(15);

    const sixteenth = visuals.get("member-16")!;
    const seventeenth = visuals.get("member-17")!;
    expect(sixteenth.characterId).not.toBe("boss-pelican");
    expect(sixteenth.mirrorX).toBe(true);
    expect(sixteenth.hueRotateDeg).not.toBe(0);
    expect(sixteenth.accent).not.toBe("blue");
    expect(seventeenth.mirrorX).toBe(true);
    expect(seventeenth.hueRotateDeg).not.toBe(0);
  });

  it("respects manual overrides first and prevents other teammates from colliding with locked species", () => {
    const members = [
      { memberKey: "m-1", title: "普通对话 A", isRoomLeader: false },
      { memberKey: "m-2", title: "审核官 QA", isRoomLeader: false },
    ];
    const visuals = assignUniqueCharacterVisuals(members, {
      "m-1": { characterId: "qa-owl", accent: "amber" },
    });
    expect(visuals.get("m-1")?.characterId).toBe("qa-owl");
    expect(visuals.get("m-1")?.accent).toBe("amber");
    expect(visuals.get("m-1")?.isCustomOverride).toBe(true);
    // m-2 wanted qa-owl via keyword, so deduplication shifts it cleanly to another free species.
    expect(visuals.get("m-2")?.characterId).not.toBe("qa-owl");
    expect(visuals.get("m-2")?.characterId).not.toBe("boss-pelican");
  });

  it("blocks non-leader members from manually claiming boss-pelican while preserving their accent override", () => {
    const members = [
      { memberKey: "leader", title: "项目经理", isRoomLeader: true, accent: "blue" as const },
      { memberKey: "member", title: "前端同学", isRoomLeader: false, accent: "blue" as const },
    ];
    const visuals = assignUniqueCharacterVisuals(members, {
      member: { characterId: "boss-pelican", accent: "rose" },
    });
    expect(visuals.get("leader")?.characterId).toBe("boss-pelican");
    expect(visuals.get("member")?.characterId).not.toBe("boss-pelican");
    expect(visuals.get("member")?.accent).toBe("rose");
  });

  it("strictly validates custom avatar data URLs and blocks SVG and external URLs", () => {
    const validPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    expect(isSafeCustomAvatarDataUrl(validPng)).toBe(true);
    expect(isSafeCustomAvatarDataUrl("data:image/webp;base64,UklGRh4AAABXRUJQVlA4")).toBe(true);
    expect(isSafeCustomAvatarDataUrl("data:image/jpeg;base64,/9j/4AAQSkZJRg==")).toBe(true);
    expect(
      isSafeCustomAvatarDataUrl("data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+"),
    ).toBe(false);
    expect(isSafeCustomAvatarDataUrl("https://evil.example/avatar.png")).toBe(false);
    expect(isSafeCustomAvatarDataUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeCustomAvatarDataUrl(`data:image/png;base64,${"A".repeat(400_000)}`)).toBe(false);
  });
});

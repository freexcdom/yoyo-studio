import { describe, expect, it } from "vite-plus/test";

import {
  buildThoughtTranslationCacheKey,
  clearThoughtTranslationCache,
  getCachedThoughtTranslation,
  isPredominantlyChinese,
  runWithThoughtTranslationSlot,
  setCachedThoughtTranslation,
  splitReasoningSegments,
} from "./thoughtTranslation.logic";

describe("thoughtTranslation.logic", () => {
  it("skips already-Chinese reasoning and code-only blocks", () => {
    expect(isPredominantlyChinese("我先检查一下路由配置和状态同步逻辑。")).toBe(true);
    expect(isPredominantlyChinese("```ts\nconst foo = 'bar';\n```")).toBe(true);
    expect(isPredominantlyChinese("file:///D:/repo/apps/web/src/index.ts#L10-L20")).toBe(true);
    expect(
      isPredominantlyChinese(
        "Let's inspect `MarkdownCodeBlock.tsx` and verify sticky header bounds.",
      ),
    ).toBe(false);
    expect(
      isPredominantlyChinese("我们检查 `MarkdownCodeBlock.tsx` 中的 sticky header 样式。"),
    ).toBe(true);
  });

  it("splits paragraphs on blank lines while keeping fenced code blocks intact", () => {
    const input = [
      "First paragraph explaining the issue.",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "Second paragraph after the code block.",
    ].join("\n");

    const segments = splitReasoningSegments(input);
    expect(segments).toEqual([
      "First paragraph explaining the issue.",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
      "Second paragraph after the code block.",
    ]);
  });

  it("caches translations by endpoint, model, and source segment hash", () => {
    clearThoughtTranslationCache();
    const keyA = buildThoughtTranslationCacheKey(
      "http://localhost:11434/v1",
      "qwen2.5:3b",
      "Hello world",
    );
    const keyB = buildThoughtTranslationCacheKey(
      "http://localhost:11434/v1",
      "gpt-4o-mini",
      "Hello world",
    );
    expect(keyA).not.toBe(keyB);
    setCachedThoughtTranslation(keyA, "你好世界");
    expect(getCachedThoughtTranslation(keyA)).toBe("你好世界");
    expect(getCachedThoughtTranslation(keyB)).toBeNull();
  });

  it("enforces client concurrency limit", async () => {
    let active = 0;
    let peak = 0;
    let enteredCount = 0;
    let notifyThreeEntered: () => void = () => {};
    const threeEntered = new Promise<void>((resolve) => {
      notifyThreeEntered = resolve;
    });
    let releaseAll: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });

    const tasks = Array.from({ length: 6 }, () =>
      runWithThoughtTranslationSlot(async () => {
        active += 1;
        enteredCount += 1;
        peak = Math.max(peak, active);
        if (enteredCount === 3) {
          notifyThreeEntered();
        }
        await gate;
        active -= 1;
      }, 3),
    );

    await threeEntered;
    expect(peak).toBe(3);

    releaseAll();
    await Promise.all(tasks);
    expect(peak).toBe(3);
  });
});

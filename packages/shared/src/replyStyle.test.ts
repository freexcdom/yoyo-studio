import { describe, expect, it } from "vite-plus/test";
import {
  applyReplyStyleInstruction,
  buildReplyStylePromptInstruction,
  buildRoomReplyStyleGuidance,
  extractReplyStyleMode,
  REPLY_STYLE_MODES,
  stripReplyStyleInstruction,
} from "./replyStyle.ts";

describe("replyStyle", () => {
  it("keeps standard mode, empty text, and slash commands completely unchanged", () => {
    expect(REPLY_STYLE_MODES).toEqual(["standard", "plain", "boss"]);
    expect(buildReplyStylePromptInstruction("standard")).toBeNull();
    expect(buildRoomReplyStyleGuidance("standard")).toBeNull();
    expect(applyReplyStyleInstruction("Fix login timeout", "standard")).toBe("Fix login timeout");
    expect(applyReplyStyleInstruction("   ", "plain")).toBe("   ");
    expect(applyReplyStyleInstruction("/compact", "boss")).toBe("/compact");
    expect(applyReplyStyleInstruction("/side check tests", "plain")).toBe("/side check tests");
    expect(applyReplyStyleInstruction("/goal ship wave 9", "boss")).toBe("/goal ship wave 9");
  });

  it("wraps and cleanly strips plain and boss envelopes without altering user text", () => {
    const userPrompt = "帮我查一下登录接口为什么慢\n顺便看下日志";
    for (const mode of ["plain", "boss"] as const) {
      const wrapped = applyReplyStyleInstruction(userPrompt, mode);
      expect(wrapped).toContain(`<t3_reply_style mode="${mode}">`);
      expect(wrapped).toContain(buildReplyStylePromptInstruction(mode)!);
      expect(extractReplyStyleMode(wrapped)).toBe(mode);
      expect(stripReplyStyleInstruction(wrapped)).toBe(userPrompt);
    }
  });

  it("preserves user-authored literal <t3_reply_style> tags and pasted canonical envelopes across all modes", () => {
    const trailingLiteral = [
      "Review this example envelope:",
      "",
      '<t3_reply_style mode="plain">',
      "custom example",
      "</t3_reply_style>",
    ].join("\n");
    expect(applyReplyStyleInstruction(trailingLiteral, "standard")).toBe(trailingLiteral);
    expect(stripReplyStyleInstruction(trailingLiteral)).toBe(trailingLiteral);
    expect(extractReplyStyleMode(trailingLiteral)).toBeNull();

    const wrappedTrailingLiteral = applyReplyStyleInstruction(trailingLiteral, "plain");
    expect(extractReplyStyleMode(wrappedTrailingLiteral)).toBe("plain");
    expect(stripReplyStyleInstruction(wrappedTrailingLiteral)).toBe(trailingLiteral);

    const embeddedLiteral = [
      "Please inspect this tag example:",
      "",
      '<t3_reply_style mode="plain">',
      "example snippet",
      "</t3_reply_style>",
      "",
      "and tell me why the parser rejected it.",
    ].join("\n");
    for (const mode of ["plain", "boss"] as const) {
      const wrapped = applyReplyStyleInstruction(embeddedLiteral, mode);
      expect(extractReplyStyleMode(wrapped)).toBe(mode);
      expect(stripReplyStyleInstruction(wrapped)).toBe(embeddedLiteral);
    }

    // A user literally pasting the exact canonical `plain` envelope round-trips losslessly
    // in standard, plain, AND boss modes without losing their pasted envelope before sending
    // or on display.
    const literalCanonical = applyReplyStyleInstruction("hello", "plain");
    const sentStandard = applyReplyStyleInstruction(literalCanonical, "standard");
    expect(extractReplyStyleMode(sentStandard)).toBeNull();
    expect(stripReplyStyleInstruction(sentStandard)).toBe(literalCanonical);

    for (const mode of ["plain", "boss"] as const) {
      const sentActive = applyReplyStyleInstruction(literalCanonical, mode);
      expect(sentActive.startsWith(`${literalCanonical}\n\n<t3_reply_style mode="${mode}">`)).toBe(
        true,
      );
      expect(extractReplyStyleMode(sentActive)).toBe(mode);
      expect(stripReplyStyleInstruction(sentActive)).toBe(literalCanonical);
    }

    // Guard stuffing also round-trips when the user's text already ends with a literal guard.
    const literalWithGuard = `${literalCanonical}\u2060`;
    expect(
      stripReplyStyleInstruction(applyReplyStyleInstruction(literalWithGuard, "standard")),
    ).toBe(literalWithGuard);
  });

  it("does not strip literal tag mentions in the middle of user prose", () => {
    const prose =
      'We discussed <t3_reply_style mode="plain">\nfoo\n</t3_reply_style> earlier today.';
    expect(extractReplyStyleMode(prose)).toBeNull();
    expect(stripReplyStyleInstruction(prose)).toBe(prose);
  });

  it("returns room guidance copy for plain and boss modes", () => {
    expect(buildRoomReplyStyleGuidance("plain")).toContain("说人话");
    expect(buildRoomReplyStyleGuidance("boss")).toContain("老板摘要版");
  });
});

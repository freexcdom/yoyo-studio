import { describe, expect, it, vi } from "vite-plus/test";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { applyReplyStyleInstruction } from "@t3tools/shared/replyStyle";
import { formatOutgoingPrompt } from "../components/ChatView.logic";
import { recallableComposerPrompt } from "../components/chat/composerPromptHistory";
import { ProviderDriverKind } from "@t3tools/contracts";

const mockPersistPatch = vi.fn(async (_patch: unknown) => undefined);
let mockReplyStyle = DEFAULT_CLIENT_SETTINGS.replyStyleMode;

vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => ({ ...DEFAULT_CLIENT_SETTINGS, replyStyleMode: mockReplyStyle }),
  persistClientSettingsPatch: (patch: { readonly replyStyleMode?: typeof mockReplyStyle }) => {
    if (patch.replyStyleMode) mockReplyStyle = patch.replyStyleMode;
    return mockPersistPatch(patch);
  },
  useClientSettings: (selector: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    selector({ ...DEFAULT_CLIENT_SETTINGS, replyStyleMode: mockReplyStyle }),
}));

import {
  getReplyStyleMode,
  getReplyStyleOption,
  listReplyStyleOptions,
  setReplyStyleMode,
  useReplyStyleMode,
} from "./replyStyle";

describe("web replyStyle state and single-thread prompt wiring", () => {
  it("reads, persists, and describes all three reply style modes", async () => {
    mockReplyStyle = "standard";
    expect(getReplyStyleMode()).toBe("standard");
    expect(useReplyStyleMode()).toBe("standard");

    await setReplyStyleMode("boss");
    expect(mockPersistPatch).toHaveBeenCalledWith({ replyStyleMode: "boss" });
    expect(getReplyStyleMode()).toBe("boss");
    expect(useReplyStyleMode()).toBe("boss");

    const options = listReplyStyleOptions();
    expect(options.map((item) => item.mode)).toEqual(["standard", "plain", "boss"]);
    expect(getReplyStyleOption("plain").shortLabel).toBe("Plain");
    expect(getReplyStyleOption("boss").label).toBe("Boss summary");
  });

  it("injects reply style in formatOutgoingPrompt across providers while keeping slash commands and recall clean", () => {
    const codexWrapped = formatOutgoingPrompt({
      provider: ProviderDriverKind.make("codex"),
      model: "gpt-6.2-sol",
      models: [],
      effort: null,
      text: "Check why tests fail",
      replyStyleMode: "plain",
    });
    expect(codexWrapped).toContain('<t3_reply_style mode="plain">');
    expect(recallableComposerPrompt(codexWrapped)).toBe("Check why tests fail");

    const slashUntouched = formatOutgoingPrompt({
      provider: ProviderDriverKind.make("claudeAgent"),
      model: "claude-opus-5-5",
      models: [],
      effort: null,
      text: "/compact",
      replyStyleMode: "boss",
    });
    expect(slashUntouched).toBe("/compact");

    const standardUntouched = formatOutgoingPrompt({
      provider: ProviderDriverKind.make("antigravity"),
      model: "gemini-4-neon",
      models: [],
      effort: null,
      text: "Hello",
      replyStyleMode: "standard",
    });
    expect(standardUntouched).toBe("Hello");

    const directWrapped = applyReplyStyleInstruction("Summarize changes", "boss");
    expect(recallableComposerPrompt(directWrapped)).toBe("Summarize changes");
  });
});

import type { ReplyStyleMode } from "@t3tools/contracts/settings";
import { REPLY_STYLE_MODES } from "@t3tools/shared/replyStyle";
import { msg } from "gt-react";
import {
  getClientSettings,
  persistClientSettingsPatch,
  useClientSettings,
} from "../hooks/useSettings";
import { m, type MessageResolver } from "../i18n/messages";

export interface ReplyStyleOptionDescriptor {
  readonly mode: ReplyStyleMode;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}

export function getReplyStyleMode(): ReplyStyleMode {
  return getClientSettings().replyStyleMode;
}

export function useReplyStyleMode(): ReplyStyleMode {
  return useClientSettings((settings) => settings.replyStyleMode);
}

export function setReplyStyleMode(mode: ReplyStyleMode): Promise<void> {
  return persistClientSettingsPatch({ replyStyleMode: mode });
}

export function getReplyStyleOption(
  mode: ReplyStyleMode,
  resolve: MessageResolver = m,
): ReplyStyleOptionDescriptor {
  switch (mode) {
    case "standard":
      return {
        mode,
        label: resolve(msg("Standard")),
        shortLabel: resolve(msg("Standard")),
        description: resolve(msg("Default full detail with standard formatting.")),
      };
    case "plain":
      return {
        mode,
        label: resolve(msg("Plain & concise")),
        shortLabel: resolve(msg("Plain")),
        description: resolve(
          msg("Lead with plain-language conclusions, minimize jargon, and save tokens."),
        ),
      };
    case "boss":
      return {
        mode,
        label: resolve(msg("Boss summary")),
        shortLabel: resolve(msg("Boss")),
        description: resolve(
          msg("1-3 sentence conclusion, key risks, and clear options; details stay in files."),
        ),
      };
  }
}

export function listReplyStyleOptions(
  resolve: MessageResolver = m,
): readonly ReplyStyleOptionDescriptor[] {
  return REPLY_STYLE_MODES.map((mode) => getReplyStyleOption(mode, resolve));
}

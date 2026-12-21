import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { DEFAULT_CLIENT_SETTINGS, type ReplyStyleMode } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, MessageSquareTextIcon } from "lucide-react";

import { SettingResetButton, SettingsRow } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Menu, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import {
  getReplyStyleOption,
  listReplyStyleOptions,
  setReplyStyleMode,
  useReplyStyleMode,
} from "~/lib/replyStyle";
import { cn } from "~/lib/utils";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";

function isReplyStyleMode(value: unknown): value is ReplyStyleMode {
  return value === "standard" || value === "plain" || value === "boss";
}

export function ReplyStyleToolbarPicker({
  variant = "composer",
  size = "sm",
  hidden = false,
  disabled = false,
}: {
  readonly variant?: "composer" | "room";
  readonly size?: "sm" | "xs";
  readonly hidden?: boolean;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const mode = useReplyStyleMode();
  const options = listReplyStyleOptions(messages);
  const current = getReplyStyleOption(mode, messages);
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(hidden);
  const isNonStandard = mode !== "standard";

  const tooltipText = gt("Reply style: {label}. {description}", {
    label: current.label,
    description: current.description,
  });

  const triggerElement =
    variant === "composer" ? (
      <ComposerControl
        size={size}
        disabled={disabled}
        data-testid="composer-reply-style-trigger"
        data-reply-style={mode}
        aria-label={gt("Reply style: {label}", { label: current.label })}
        className={cn(isNonStandard && "text-primary")}
      />
    ) : (
      <button
        type="button"
        disabled={disabled}
        data-testid="room-composer-reply-style-trigger"
        data-reply-style={mode}
        aria-label={gt("Reply style: {label}", { label: current.label })}
        className={cn(
          "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 text-3xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50",
          isNonStandard
            ? "border-primary/40 bg-primary/12 text-primary"
            : "border-border/70 bg-muted/35 text-muted-foreground hover:text-foreground",
        )}
      />
    );

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger render={<MenuTrigger render={triggerElement} />}>
          {variant === "composer" ? (
            <>
              <ComposerControlIcon
                icon={MessageSquareTextIcon}
                size={size}
                {...(isNonStandard ? { className: "text-primary" } : {})}
              />
              <span data-composer-control-label>{current.shortLabel}</span>
            </>
          ) : (
            <>
              <MessageSquareTextIcon aria-hidden className="size-3 shrink-0" />
              <span>{current.shortLabel}</span>
            </>
          )}
        </TooltipTrigger>
        <TooltipPopup side="top">{tooltipText}</TooltipPopup>
      </Tooltip>

      <MenuPopup
        side="top"
        align="start"
        {...(variant === "composer" ? composerFloatingLayerProps : {})}
      >
        <div data-testid="reply-style-menu" className="flex w-68 flex-col gap-1 p-1">
          <div className="px-2 py-1 text-2xs font-medium text-muted-foreground">
            <T>Reply style</T>
          </div>
          <MenuPrimitive.RadioGroup
            aria-label={gt("Reply style")}
            value={mode}
            onValueChange={(value) => {
              if (isReplyStyleMode(value) && value !== mode) {
                void setReplyStyleMode(value);
              }
            }}
            className="flex flex-col gap-0.5"
          >
            {options.map((option) => {
              const selected = option.mode === mode;
              return (
                <MenuPrimitive.RadioItem
                  key={option.mode}
                  value={option.mode}
                  data-testid={`reply-style-option-${option.mode}`}
                  closeOnClick
                  className={cn(
                    "flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors data-highlighted:bg-accent",
                    selected && "bg-accent/70",
                  )}
                >
                  <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
                    {selected ? <CheckIcon aria-hidden className="size-3.5 text-primary" /> : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-medium text-foreground">
                      {option.label}
                    </span>
                    <span className="block text-2xs leading-snug text-muted-foreground">
                      {option.description}
                    </span>
                  </span>
                </MenuPrimitive.RadioItem>
              );
            })}
          </MenuPrimitive.RadioGroup>
        </div>
      </MenuPopup>
    </Menu>
  );
}

export function ReplyStyleSettingsRow() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const mode = useReplyStyleMode();
  const options = listReplyStyleOptions(messages);
  const current = getReplyStyleOption(mode, messages);

  return (
    <SettingsRow
      {...setting("reply-style")}
      description={current.description}
      resetAction={
        mode !== DEFAULT_CLIENT_SETTINGS.replyStyleMode ? (
          <SettingResetButton
            ariaLabel={gt("Reset reply style to default")}
            onClick={() => void setReplyStyleMode(DEFAULT_CLIENT_SETTINGS.replyStyleMode)}
          />
        ) : null
      }
      control={
        <Select
          value={mode}
          onValueChange={(value) => {
            if (isReplyStyleMode(value)) {
              void setReplyStyleMode(value);
            }
          }}
        >
          <SelectTrigger
            size="sm"
            data-testid="settings-reply-style-trigger"
            className="w-full sm:w-52"
            aria-label={gt("Reply style")}
          >
            <SelectValue>{current.label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {options.map((option) => (
              <SelectItem
                key={option.mode}
                value={option.mode}
                data-testid={`settings-reply-style-option-${option.mode}`}
              >
                <span className="flex flex-col gap-0.5 py-0.5">
                  <span className="font-medium text-foreground">{option.label}</span>
                  <span className="text-2xs text-muted-foreground">{option.description}</span>
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

import { useGT } from "gt-react";
import { CheckIcon, ImageUpIcon, RotateCcwIcon } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { cn } from "~/lib/utils";
import {
  clearThreadCharacterOverride,
  processCustomAvatarFile,
  setThreadCharacterOverride,
  useThreadCharacterOverrides,
  type CustomAvatarUploadErrorCode,
} from "~/state/rooms/characterOverrides";
import type { RoomMemberAccent } from "~/state/rooms/types";
import { ROOM_MEMBER_ACCENTS } from "./accentStyles";
import {
  canUseBossPelican,
  CHARACTER_IDENTITIES,
  resolveCharacterIdentity,
  type CharacterId,
  type CharacterVisualOverride,
  type ResolvedCharacterVisual,
} from "./characterIdentity";
import { PELICAN_ACCENT_PALETTES } from "./pelicanGenes";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";

export interface CharacterAvatarPickerTarget {
  readonly threadKey: string;
  readonly title: string;
  readonly alias?: string | null | undefined;
  readonly isRoomLeader?: boolean | undefined;
  readonly defaultAccent?: RoomMemberAccent | undefined;
  readonly currentVisual?: ResolvedCharacterVisual | undefined;
}

export interface CharacterAvatarPickerDialogProps {
  readonly target: CharacterAvatarPickerTarget | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSaved?: ((override: CharacterVisualOverride | null) => void) | undefined;
}

function CharacterAvatarPickerForm({
  target,
  onClose,
  onSaved,
}: {
  readonly target: CharacterAvatarPickerTarget;
  readonly onClose: () => void;
  readonly onSaved?: ((override: CharacterVisualOverride | null) => void) | undefined;
}) {
  const gt = useGT();
  const overrides = useThreadCharacterOverrides();
  const existing = overrides[target.threadKey];
  const autoIdentity = resolveCharacterIdentity({
    memberKey: target.threadKey,
    alias: target.alias,
    title: target.title,
    isRoomLeader: target.isRoomLeader,
  });
  const allowBossPelican = canUseBossPelican({
    memberKey: target.threadKey,
    alias: target.alias,
    title: target.title,
    isRoomLeader: target.isRoomLeader,
  });

  const rawInitialCharacterId =
    existing?.characterId ?? target.currentVisual?.characterId ?? autoIdentity.id;
  const initialCharacterId =
    rawInitialCharacterId === "boss-pelican" && !allowBossPelican
      ? autoIdentity.id
      : rawInitialCharacterId;
  const initialAccent =
    existing?.accent ?? target.currentVisual?.accent ?? target.defaultAccent ?? autoIdentity.accent;

  const [selectedCharacterId, setSelectedCharacterId] = useState<CharacterId>(initialCharacterId);
  const [selectedAccent, setSelectedAccent] = useState<RoomMemberAccent>(initialAccent);
  const [customAvatarDataUrl, setCustomAvatarDataUrl] = useState<string | undefined>(
    existing?.customAvatarDataUrl ?? target.currentVisual?.customAvatarDataUrl,
  );
  const [uploading, setUploading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const hasSavedOverride = existing !== undefined;
  const displayName = target.alias ? `@${target.alias} · ${target.title}` : target.title;

  const formatUploadError = (code: CustomAvatarUploadErrorCode): string => {
    switch (code) {
      case "svg_not_allowed":
        return gt("SVG images are blocked for security. Please choose a PNG, JPEG, or WebP image.");
      case "unsupported_format":
        return gt("Only PNG, JPEG, WebP, or GIF raster images are supported.");
      case "file_too_large":
        return gt("Image file must be smaller than 10 MB.");
      case "decode_failed":
        return gt("Could not decode the selected image.");
      case "canvas_unavailable":
        return gt("Image processing is unavailable in this browser.");
      case "processed_too_large":
        return gt("Processed avatar image is too large to save.");
    }
  };

  const handleFileChange = async (file: File | undefined) => {
    if (!file) return;
    setErrorMessage(null);
    setUploading(true);
    try {
      const processed = await processCustomAvatarFile(file);
      if (processed.ok) {
        setCustomAvatarDataUrl(processed.dataUrl);
      } else {
        setErrorMessage(formatUploadError(processed.code));
      }
    } catch {
      setErrorMessage(gt("Could not process the selected image."));
    } finally {
      setUploading(false);
    }
  };

  const handleResetAuto = () => {
    const result = clearThreadCharacterOverride(target.threadKey);
    if (!result.ok) {
      setErrorMessage(gt("Could not save avatar because local storage is full."));
      return;
    }
    onSaved?.(null);
    onClose();
  };

  const handleSave = () => {
    const safeCharacterId =
      selectedCharacterId === "boss-pelican" && !allowBossPelican
        ? autoIdentity.id
        : selectedCharacterId;
    const nextOverride: CharacterVisualOverride = {
      characterId: safeCharacterId,
      accent: selectedAccent,
      ...(customAvatarDataUrl ? { customAvatarDataUrl } : {}),
    };
    const result = setThreadCharacterOverride(target.threadKey, nextOverride);
    if (!result.ok) {
      setErrorMessage(gt("Could not save avatar because local storage is full."));
      return;
    }
    onSaved?.(nextOverride);
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt("Choose character avatar")}</DialogTitle>
        <DialogDescription>
          {gt("Synced across the sidebar, group chat, and 2.5D virtual office.")}
        </DialogDescription>
      </DialogHeader>

      <DialogPanel>
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-3">
              <RoomPelicanAvatar
                memberKey={target.threadKey}
                characterId={selectedCharacterId}
                accent={selectedAccent}
                customAvatarDataUrl={customAvatarDataUrl}
                size="lg"
              />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">{displayName}</p>
                <p className="text-2xs text-muted-foreground">
                  {customAvatarDataUrl
                    ? gt("Custom uploaded photo")
                    : hasSavedOverride
                      ? gt("Manual character selection")
                      : gt("Auto-assigned character")}
                </p>
              </div>
            </div>
            {hasSavedOverride || customAvatarDataUrl ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="avatar-picker-reset"
                onClick={handleResetAuto}
              >
                <RotateCcwIcon className="size-3" />
                <span>{gt("Restore auto-assign")}</span>
              </Button>
            ) : null}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-foreground">{gt("Built-in 2.5D characters")}</span>
              <span className="text-2xs text-muted-foreground">
                {gt("{count} species", { count: CHARACTER_IDENTITIES.length })}
              </span>
            </div>
            <div className="grid grid-cols-4 gap-2">
              {CHARACTER_IDENTITIES.map((character) => {
                const lockedLeaderOnly = character.id === "boss-pelican" && !allowBossPelican;
                const selected = !customAvatarDataUrl && selectedCharacterId === character.id;
                return (
                  <button
                    key={character.id}
                    type="button"
                    disabled={lockedLeaderOnly}
                    aria-pressed={selected}
                    data-testid={`avatar-picker-species-${character.id}`}
                    onClick={() => {
                      if (lockedLeaderOnly) return;
                      setErrorMessage(null);
                      setCustomAvatarDataUrl(undefined);
                      setSelectedCharacterId(character.id);
                    }}
                    className={cn(
                      "flex flex-col items-center gap-1 rounded-xl border p-2 text-center transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                      lockedLeaderOnly
                        ? "cursor-not-allowed border-border/40 bg-muted/20 text-muted-foreground/60 opacity-50"
                        : selected
                          ? "cursor-pointer border-primary bg-primary/10 text-foreground"
                          : "cursor-pointer border-border/65 bg-card/50 text-muted-foreground hover:border-border hover:bg-muted/40 hover:text-foreground",
                    )}
                  >
                    <RoomPelicanAvatar
                      memberKey={target.threadKey}
                      characterId={character.id}
                      accent={selected ? selectedAccent : character.accent}
                      size="md"
                    />
                    <span className="w-full truncate text-3xs font-medium">
                      {lockedLeaderOnly ? gt("Leader only") : character.name}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <span className="block text-xs font-medium text-foreground">{gt("Accent ring")}</span>
            <div className="flex flex-wrap items-center gap-2">
              {ROOM_MEMBER_ACCENTS.map((accent) => {
                const selected = selectedAccent === accent;
                const palette = PELICAN_ACCENT_PALETTES[accent];
                return (
                  <button
                    key={accent}
                    type="button"
                    aria-label={gt("Accent color: {accent}", { accent })}
                    aria-pressed={selected}
                    data-testid={`avatar-picker-accent-${accent}`}
                    onClick={() => setSelectedAccent(accent)}
                    className={cn(
                      "inline-flex size-7 cursor-pointer items-center justify-center rounded-full border-2 transition-transform focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                      selected
                        ? "scale-110 border-foreground"
                        : "border-transparent hover:scale-105",
                    )}
                    style={{ backgroundColor: palette.ring }}
                  >
                    {selected ? <CheckIcon className="size-3.5 text-background" /> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-border/80 bg-muted/15 px-3 py-2.5">
            <div className="min-w-0">
              <p className="text-xs font-medium text-foreground">{gt("Upload custom photo")}</p>
              <p className="text-2xs text-muted-foreground">
                {gt("Center-cropped to 128×128 PNG/WebP locally. SVG is blocked.")}
              </p>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              data-testid="avatar-picker-file-input"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                void handleFileChange(file);
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={uploading}
              data-testid="avatar-picker-upload-button"
              onClick={() => fileInputRef.current?.click()}
            >
              <ImageUpIcon className="size-3.5" />
              <span>{uploading ? gt("Processing…") : gt("Choose image")}</span>
            </Button>
          </div>

          {errorMessage ? (
            <p
              data-testid="avatar-picker-error"
              className="text-xs font-medium text-destructive"
              role="alert"
            >
              {errorMessage}
            </p>
          ) : null}
        </div>
      </DialogPanel>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {gt("Cancel")}
        </Button>
        <Button type="button" data-testid="avatar-picker-save" onClick={handleSave}>
          {gt("Save avatar")}
        </Button>
      </DialogFooter>
    </>
  );
}

export function CharacterAvatarPickerDialog({
  target,
  open,
  onOpenChange,
  onSaved,
}: CharacterAvatarPickerDialogProps) {
  return (
    <Dialog open={open && target !== null} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg" data-testid="character-avatar-picker-dialog">
        {target ? (
          <CharacterAvatarPickerForm
            key={target.threadKey}
            target={target}
            onClose={() => onOpenChange(false)}
            onSaved={onSaved}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

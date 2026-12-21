import { useGT } from "gt-react";
import {
  CheckIcon,
  CrownIcon,
  FolderIcon,
  ImageIcon,
  PlusIcon,
  SearchIcon,
  TagIcon,
  XIcon,
} from "lucide-react";
import { useId, useState, type RefObject } from "react";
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
import { Input } from "~/components/ui/input";
import { cn } from "~/lib/utils";
import { useThreadCharacterOverrides } from "~/state/rooms/characterOverrides";
import { isRoomMemberAlias } from "~/state/rooms/mentions";
import {
  deriveRoomMemberAlias,
  deriveRoomPresetSuggestions,
  pickRecommendedHostKey,
  type RoomPresetSuggestion,
} from "~/state/rooms/suggestions";
import type {
  ChatRoom,
  RoomCandidateThread,
  RoomDraftInput,
  RoomMember,
  RoomMemberAccent,
} from "~/state/rooms/types";
import { ROOM_MEMBER_ACCENTS, pickMemberAccent } from "./accentStyles";
import {
  CharacterAvatarPickerDialog,
  type CharacterAvatarPickerTarget,
} from "./CharacterAvatarPickerDialog";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";
import { RoomEditorRoutePreview } from "./RoomRoutePreview";
import {
  resolveAllRoomVisuals,
  resolveRoomMemberVisuals,
  type SidebarThreadCharacterInput,
} from "./threadCharacterSync";
import type { ActivePelicanCue } from "./useRoomPelicanCues";

export interface RoomEditorDialogProps {
  readonly activePelicanCue: ActivePelicanCue | null;
  readonly onPelicanCueEnd: (nonce: number) => void;
  readonly triggerAccentCycle: (memberKey: string) => void;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly returnFocusRef: RefObject<HTMLButtonElement | null>;
  readonly fallbackReturnFocusRef?: RefObject<HTMLButtonElement | null>;
  readonly editingRoom: ChatRoom | null;
  readonly autoWorkflowEnabled?: boolean | undefined;
  readonly allRooms?: readonly ChatRoom[] | undefined;
  readonly syncThreads?: readonly SidebarThreadCharacterInput[] | undefined;
  readonly candidateThreads: readonly RoomCandidateThread[];
  readonly allCandidateThreads?: readonly RoomCandidateThread[] | undefined;
  readonly titleByKey?: ReadonlyMap<string, string> | undefined;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (q: string) => void;
  readonly onSave: (
    input: RoomDraftInput,
    editingRoomId?: string,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
}

function nowTimestamp(): string {
  return new Date().toISOString();
}

function appendCandidatesAsMembers(
  existing: readonly RoomMember[],
  toAdd: readonly RoomCandidateThread[],
): RoomMember[] {
  const selectedKeys = new Set(existing.map((member) => member.key));
  const takenAliases = new Set(existing.map((member) => member.alias.trim().toLowerCase()));
  const next = [...existing];
  const joinedAt = nowTimestamp();

  for (const candidate of toAdd) {
    if (selectedKeys.has(candidate.key)) continue;
    const alias = deriveRoomMemberAlias(candidate.title, takenAliases);
    takenAliases.add(alias.toLowerCase());
    selectedKeys.add(candidate.key);
    next.push({
      key: candidate.key,
      ref: candidate.ref,
      alias,
      fallbackTitle: candidate.title,
      fallbackProjectTitle: candidate.projectTitle,
      accent: pickMemberAccent(next.length),
      joinedAt,
    });
  }
  return next;
}

export function RoomEditorDialog({
  activePelicanCue,
  onPelicanCueEnd,
  triggerAccentCycle,
  open,
  onOpenChange,
  returnFocusRef,
  fallbackReturnFocusRef,
  editingRoom,
  autoWorkflowEnabled = true,
  allRooms,
  syncThreads,
  candidateThreads,
  allCandidateThreads,
  titleByKey,
  searchQuery,
  onSearchQueryChange,
  onSave,
}: RoomEditorDialogProps) {
  const gt = useGT();
  const nameId = useId();
  const descriptionId = useId();
  const [name, setName] = useState(() => editingRoom?.name ?? "");
  const [description, setDescription] = useState(() => editingRoom?.description ?? "");
  const [members, setMembers] = useState<RoomMember[]>(() =>
    editingRoom ? [...editingRoom.members] : [],
  );
  const [defaultOwnerKey, setDefaultOwnerKey] = useState<string | null>(
    () => editingRoom?.defaultOwnerKey ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [avatarPickerTarget, setAvatarPickerTarget] = useState<CharacterAvatarPickerTarget | null>(
    null,
  );
  const characterOverrides = useThreadCharacterOverrides();
  const liveTitleByKey = new Map<string, string>(titleByKey);
  for (const candidate of allCandidateThreads ?? candidateThreads) {
    if (candidate.title && !liveTitleByKey.has(candidate.key)) {
      liveTitleByKey.set(candidate.key, candidate.title);
    }
  }
  const visualByMemberKey = (() => {
    if (allRooms && syncThreads) {
      const draftRoomId = editingRoom?.id ?? "__draft__";
      const draftRoom: ChatRoom = editingRoom
        ? { ...editingRoom, members, defaultOwnerKey }
        : {
            id: draftRoomId,
            name,
            description,
            members,
            defaultOwnerKey,
            createdAt: "",
            updatedAt: "",
          };
      const roomsForPreview = editingRoom
        ? allRooms.map((room) => (room.id === editingRoom.id ? draftRoom : room))
        : [...allRooms, draftRoom];
      return (
        resolveAllRoomVisuals({
          rooms: roomsForPreview,
          threads: syncThreads,
          overrides: characterOverrides,
        }).byRoomId.get(draftRoomId) ??
        resolveRoomMemberVisuals(members, defaultOwnerKey, characterOverrides, liveTitleByKey)
      );
    }
    return resolveRoomMemberVisuals(members, defaultOwnerKey, characterOverrides, liveTitleByKey);
  })();

  const selectedKeys = new Set(members.map((m) => m.key));
  const presets = deriveRoomPresetSuggestions(allCandidateThreads ?? candidateThreads);
  const selectableVisible = candidateThreads.filter(
    (candidate) => !candidate.archived && !selectedKeys.has(candidate.key),
  );

  const aliasCounts = new Map<string, number>();
  for (const member of members) {
    const norm = member.alias.trim().toLowerCase();
    if (norm) aliasCounts.set(norm, (aliasCounts.get(norm) ?? 0) + 1);
  }

  const toggleCandidate = (candidate: RoomCandidateThread) => {
    setError(null);
    if (selectedKeys.has(candidate.key)) {
      const next = members.filter((m) => m.key !== candidate.key);
      setMembers(next);
      if (defaultOwnerKey === candidate.key) {
        setDefaultOwnerKey(next[0]?.key ?? null);
      }
      return;
    }

    const next = appendCandidatesAsMembers(members, [candidate]);
    setMembers(next);
    if (!defaultOwnerKey) {
      setDefaultOwnerKey(next.at(-1)?.key ?? null);
    }
  };

  const applyPreset = (preset: RoomPresetSuggestion) => {
    setError(null);
    const allAlreadySelected = preset.candidates.every((candidate) =>
      selectedKeys.has(candidate.key),
    );
    if (allAlreadySelected) {
      const removeKeys = new Set(preset.candidates.map((candidate) => candidate.key));
      const next = members.filter((member) => !removeKeys.has(member.key));
      setMembers(next);
      if (defaultOwnerKey && removeKeys.has(defaultOwnerKey)) {
        setDefaultOwnerKey(pickRecommendedHostKey(next));
      }
      return;
    }

    const next = appendCandidatesAsMembers(members, preset.candidates);
    setMembers(next);
    if (!name.trim()) {
      setName(preset.suggestedRoomName);
    }
    if (!defaultOwnerKey) {
      setDefaultOwnerKey(pickRecommendedHostKey(next));
    }
  };

  const addAllVisible = () => {
    if (selectableVisible.length === 0) return;
    setError(null);
    const next = appendCandidatesAsMembers(members, selectableVisible);
    setMembers(next);
    if (!defaultOwnerKey) {
      setDefaultOwnerKey(pickRecommendedHostKey(next));
    }
  };

  const clearMembers = () => {
    setError(null);
    setMembers([]);
    setDefaultOwnerKey(null);
  };

  const updateMemberAlias = (key: string, nextAlias: string) => {
    setError(null);
    setMembers((prev) =>
      prev.map((m) => (m.key === key ? { ...m, alias: nextAlias.replace(/[\s@]+/g, "") } : m)),
    );
  };

  const cycleMemberAccent = (key: string) => {
    setMembers((prev) =>
      prev.map((m) => {
        if (m.key !== key) return m;
        const idx = ROOM_MEMBER_ACCENTS.indexOf(m.accent);
        const nextAccent: RoomMemberAccent =
          ROOM_MEMBER_ACCENTS[(idx + 1) % ROOM_MEMBER_ACCENTS.length] ?? "blue";
        return { ...m, accent: nextAccent };
      }),
    );
  };

  const handleSubmit = async () => {
    if (saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(gt("Please enter a group name."));
      return;
    }
    if (members.length === 0) {
      setError(gt("Select at least one thread as a group member."));
      return;
    }
    const seen = new Set<string>();
    for (const m of members) {
      const trimmedAlias = m.alias.trim();
      const norm = trimmedAlias.toLowerCase();
      if (!norm) {
        setError(gt("Every member needs a non-empty @alias."));
        return;
      }
      if (norm === "所有人" || norm === "all") {
        setError(gt("Alias cannot be reserved word @所有人 or @all."));
        return;
      }
      if (!isRoomMemberAlias(trimmedAlias)) {
        setError(
          gt(
            "Invalid @alias @{alias}: only letters, numbers, _ and - are allowed (no brackets or punctuation).",
            { alias: trimmedAlias },
          ),
        );
        return;
      }
      if (seen.has(norm)) {
        setError(`${gt("Duplicate @alias")}: @${trimmedAlias}`);
        return;
      }
      seen.add(norm);
    }

    const resolvedOwner =
      defaultOwnerKey && members.some((m) => m.key === defaultOwnerKey)
        ? defaultOwnerKey
        : (members[0]?.key ?? null);

    setSaving(true);
    const res = await onSave(
      {
        name: trimmedName,
        description: description.trim(),
        members,
        defaultOwnerKey: resolvedOwner,
        ...(editingRoom?.workflow ? { workflow: editingRoom.workflow } : {}),
      },
      editingRoom?.id,
    ).finally(() => setSaving(false));
    if (res.ok) {
      onOpenChange(false);
    } else {
      setError(res.error);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        className="max-w-2xl"
        finalFocus={() => {
          const target = returnFocusRef.current;
          if (target?.isConnected && target.getClientRects().length > 0) return target;
          const fallback = fallbackReturnFocusRef?.current;
          if (fallback?.isConnected && fallback.getClientRects().length > 0) return fallback;
          return true;
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {editingRoom ? gt("Edit group chat") : gt("Create AI group chat")}
          </DialogTitle>
          <DialogDescription>
            {gt(
              "Pull existing threads into one room, customize each role's @alias, and star a default host.",
            )}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor={nameId} className="text-xs font-medium text-foreground">
                  {gt("Group name")}
                </label>
                <Input
                  id={nameId}
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setError(null);
                  }}
                  placeholder={gt("e.g. Core Dev Squad")}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor={descriptionId} className="text-xs font-medium text-foreground">
                  {gt("Description (optional)")}
                </label>
                <Input
                  id={descriptionId}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={gt("e.g. 产品、开发、测试、运维协同")}
                />
              </div>
            </div>

            {presets.length > 0 ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground">
                    {gt("Quick-add by project or tag")}
                  </span>
                  <span className="text-2xs text-muted-foreground">
                    {gt("Click once to pull all active threads")}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {presets.map((preset) => {
                    const allSelected = preset.candidates.every((candidate) =>
                      selectedKeys.has(candidate.key),
                    );
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applyPreset(preset)}
                        aria-pressed={allSelected}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors",
                          allSelected
                            ? "border-primary/45 bg-primary/12 text-primary"
                            : "border-border bg-muted/35 text-foreground hover:border-primary/35 hover:bg-muted/70",
                        )}
                      >
                        {allSelected ? (
                          <CheckIcon className="size-3 shrink-0" />
                        ) : preset.kind === "prefix" ? (
                          <TagIcon className="size-3 shrink-0 text-primary" />
                        ) : (
                          <FolderIcon className="size-3 shrink-0 text-muted-foreground" />
                        )}
                        <span className="max-w-36 truncate font-medium">{preset.label}</span>
                        <span className="rounded-full bg-background/80 px-1.5 py-0.25 font-mono text-3xs text-muted-foreground tabular-nums">
                          {preset.candidates.length}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-foreground">
                    {gt("Selected members")} ({members.length})
                  </span>
                  {members.length > 1 ? (
                    <button
                      type="button"
                      onClick={clearMembers}
                      className="text-2xs text-muted-foreground transition-colors hover:text-destructive"
                    >
                      {gt("Clear")}
                    </button>
                  ) : null}
                </div>
                <span className="text-muted-foreground">
                  {gt("Click crown to set default host; click avatar to change color")}
                </span>
              </div>

              {members.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
                  {gt("Pick threads from the list below to add them to this group.")}
                </div>
              ) : (
                <div className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
                  {members.map((m) => {
                    const isOwner = m.key === defaultOwnerKey;
                    const liveTitle = liveTitleByKey.get(m.key) ?? m.fallbackTitle;
                    const visual = visualByMemberKey.get(m.key);
                    const cue = activePelicanCue?.memberKey === m.key ? activePelicanCue : null;
                    const trimmedAlias = m.alias.trim();
                    const isInvalid =
                      trimmedAlias.length === 0 ||
                      !isRoomMemberAlias(trimmedAlias) ||
                      (aliasCounts.get(trimmedAlias.toLowerCase()) ?? 0) > 1;
                    return (
                      <div
                        key={m.key}
                        className={cn(
                          "flex items-center gap-2 rounded-lg border px-2.5 py-1.5",
                          isInvalid
                            ? "border-destructive/60 bg-destructive/5"
                            : "border-border/65 bg-muted/20",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            cycleMemberAccent(m.key);
                            triggerAccentCycle(m.key);
                          }}
                          aria-label={gt("Switch badge color")}
                          aria-description={m.fallbackTitle}
                          className="pelican-interactive inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <RoomPelicanAvatar
                            memberKey={m.key}
                            accent={visual?.accent ?? m.accent}
                            alias={m.alias}
                            title={liveTitle}
                            isRoomLeader={isOwner}
                            characterId={visual?.characterId}
                            mirrorX={visual?.mirrorX}
                            hueRotateDeg={visual?.hueRotateDeg}
                            customAvatarDataUrl={visual?.customAvatarDataUrl}
                            stage="overscan"
                            compactSlot
                            {...(cue
                              ? {
                                  cue: cue.cue,
                                  cueNonce: cue.nonce,
                                  onCueEnd: () => onPelicanCueEnd(cue.nonce),
                                }
                              : {})}
                          />
                        </button>

                        <button
                          type="button"
                          data-testid={`room-editor-change-avatar-${m.key}`}
                          aria-label={gt("Change avatar")}
                          aria-description={liveTitle}
                          onClick={() =>
                            setAvatarPickerTarget({
                              threadKey: m.key,
                              title: liveTitle,
                              alias: m.alias,
                              isRoomLeader: isOwner,
                              defaultAccent: m.accent,
                              currentVisual: visual,
                            })
                          }
                          className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <ImageIcon className="size-3" />
                        </button>

                        <div className="flex min-w-0 items-center gap-1">
                          <span className="text-xs text-muted-foreground">@</span>
                          <input
                            type="text"
                            value={m.alias}
                            aria-label={gt("Member alias")}
                            aria-description={m.fallbackTitle}
                            aria-invalid={isInvalid}
                            onChange={(e) => updateMemberAlias(m.key, e.target.value)}
                            className={cn(
                              "w-full max-w-28 min-w-0 rounded border bg-background px-1.5 py-0.5 text-xs font-medium focus:outline-none",
                              isInvalid
                                ? "border-destructive text-destructive focus:border-destructive"
                                : "border-border text-foreground focus:border-primary",
                            )}
                          />
                        </div>

                        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                          {m.fallbackProjectTitle ? `${m.fallbackProjectTitle} · ` : ""}
                          {m.fallbackTitle}
                        </span>

                        <button
                          type="button"
                          onClick={() => setDefaultOwnerKey(m.key)}
                          aria-label={gt("Set as default host")}
                          aria-pressed={isOwner}
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium transition-colors",
                            isOwner
                              ? "bg-warning-surface text-warning"
                              : "text-muted-foreground hover:bg-muted",
                          )}
                        >
                          <CrownIcon className="size-3" />
                          <span>{isOwner ? gt("Host") : gt("Set host")}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            setMembers((prev) => {
                              const next = prev.filter((item) => item.key !== m.key);
                              if (defaultOwnerKey === m.key) {
                                setDefaultOwnerKey(next[0]?.key ?? null);
                              }
                              return next;
                            })
                          }
                          aria-label={gt("Remove member")}
                          className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                        >
                          <XIcon className="size-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <RoomEditorRoutePreview
                members={members}
                defaultOwnerKey={defaultOwnerKey}
                workflow={editingRoom?.workflow}
                autoWorkflowEnabled={autoWorkflowEnabled}
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 focus-within:border-primary/50">
                  <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <input
                    type="text"
                    value={searchQuery}
                    aria-label={gt("Search threads across all projects...")}
                    onChange={(e) => onSearchQueryChange(e.target.value)}
                    placeholder={gt("Search threads across all projects...")}
                    className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                  />
                </div>
                {selectableVisible.length > 0 ? (
                  <Button size="xs" variant="outline" onClick={addAllVisible}>
                    <PlusIcon className="size-3" />
                    <span>{gt("Add all ({count})", { count: selectableVisible.length })}</span>
                  </Button>
                ) : null}
              </div>

              <div className="max-h-52 space-y-1 overflow-y-auto rounded-lg border border-border p-1.5">
                {candidateThreads.length === 0 ? (
                  <div className="py-6 text-center text-xs text-muted-foreground">
                    {gt("No matching threads found.")}
                  </div>
                ) : (
                  candidateThreads.map((cand) => {
                    const picked = selectedKeys.has(cand.key);
                    return (
                      <button
                        key={cand.key}
                        type="button"
                        aria-pressed={picked}
                        onClick={() => toggleCandidate(cand)}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                          picked
                            ? "bg-primary/10 text-foreground"
                            : "text-foreground/90 hover:bg-muted/70",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-flex size-4 shrink-0 items-center justify-center rounded border",
                            picked
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-border bg-background",
                          )}
                        >
                          {picked ? <CheckIcon className="size-3" /> : null}
                        </span>
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                          {cand.projectTitle}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-medium">{cand.title}</span>
                        {cand.archived ? (
                          <span className="text-3xs text-muted-foreground">{gt("Archived")}</span>
                        ) : null}
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {error ? <p className="text-xs font-medium text-destructive">{error}</p> : null}
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {gt("Cancel")}
          </Button>
          <Button disabled={saving} onClick={handleSubmit}>
            {editingRoom ? gt("Save changes") : gt("Create group")}
          </Button>
        </DialogFooter>
      </DialogPopup>

      <CharacterAvatarPickerDialog
        target={avatarPickerTarget}
        open={avatarPickerTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setAvatarPickerTarget(null);
        }}
        onSaved={(override) => {
          if (override?.accent && avatarPickerTarget) {
            const targetKey = avatarPickerTarget.threadKey;
            const nextAccent = override.accent;
            setMembers((prev) =>
              prev.map((entry) =>
                entry.key === targetKey ? { ...entry, accent: nextAccent } : entry,
              ),
            );
          }
        }}
      />
    </Dialog>
  );
}

import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowRightCircleIcon,
  Code2Icon,
  CompassIcon,
  CrownIcon,
  LightbulbIcon,
  MegaphoneIcon,
  PenToolIcon,
  PlusIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  Trash2Icon,
  TrophyIcon,
  UserPlusIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState, type ComponentType } from "react";

import { cn } from "~/lib/utils";
import {
  buildPresetSquadBlueprint,
  getAllowedSquadEfforts,
  normalizeSquadEffort,
  pickPreferredAbundantModel,
  resolveRoleModelAvailability,
  suggestSquadBlueprintFromPrompt,
  type AvailableProviderModelEntry,
  type SquadBlueprintDraft,
  type SquadBlueprintPresetId,
  type SquadBudgetTier,
  type SquadModelSpec,
  type SquadRoleDraft,
  type WorkflowEscalationPolicy,
} from "~/state/rooms/squadBlueprints";
import { pickMemberAccent } from "./accentStyles";
import type { CharacterId } from "./characterIdentity";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";

export interface DepartmentSquadWizardDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly projectName: string;
  readonly availableProviders: readonly AvailableProviderModelEntry[];
  readonly submitting?: boolean;
  readonly onSwitchToEmptyDepartment?: ((initialName: string) => void) | undefined;
  readonly onSwitchToSpecialistLibrary?: (() => void) | undefined;
  readonly onSubmit: (payload: {
    draft: SquadBlueprintDraft;
    silentOnboarding: boolean;
  }) => void | Promise<void>;
}

const PRESET_OPTIONS: readonly {
  readonly id: SquadBlueprintPresetId;
  readonly icon: ComponentType<{ className?: string }>;
}[] = [
  { id: "engineering", icon: Code2Icon },
  { id: "operations", icon: MegaphoneIcon },
  { id: "content", icon: PenToolIcon },
  { id: "product", icon: CompassIcon },
];

const EXTRA_ROLE_CHARACTERS: readonly CharacterId[] = [
  "dev-raccoon",
  "ops-shiba",
  "guru-capybara",
  "penguin-sec",
  "rabbit-fast",
  "snowleopard-ops",
];

interface FlattenedModelOption {
  readonly key: string;
  readonly providerInstanceId: string;
  readonly driverKind: string;
  readonly modelId: string;
  readonly label: string;
}

function toSquadDriverKind(driverKind: string): SquadModelSpec["driverKind"] {
  if (driverKind === "codex" || driverKind === "antigravity" || driverKind === "claudeAgent") {
    return driverKind;
  }
  return "codex";
}

function flattenAvailableModels(
  providers: readonly AvailableProviderModelEntry[],
): readonly FlattenedModelOption[] {
  const options: FlattenedModelOption[] = [];
  for (const provider of providers) {
    if (!provider.enabled) continue;
    for (const model of provider.models) {
      options.push({
        key: `${provider.providerInstanceId}::${model.id}`,
        providerInstanceId: provider.providerInstanceId,
        driverKind: provider.driverKind,
        modelId: model.id,
        label: model.label,
      });
    }
  }
  return options;
}

export function DepartmentSquadWizardDialog({
  open,
  onOpenChange,
  projectName,
  availableProviders,
  submitting = false,
  onSwitchToEmptyDepartment,
  onSwitchToSpecialistLibrary,
  onSubmit,
}: DepartmentSquadWizardDialogProps) {
  const gt = useGT();
  const messages = useMessages();
  const [draft, setDraft] = useState<SquadBlueprintDraft>(() =>
    buildPresetSquadBlueprint("engineering", "economy", "hybrid", messages),
  );
  const [promptInput, setPromptInput] = useState("");
  const [silentOnboarding, setSilentOnboarding] = useState(true);
  const [customRoleSeq, setCustomRoleSeq] = useState(1);

  const availableModels = flattenAvailableModels(availableProviders);
  const roleAvailability = draft.roles.map((role) => ({
    role,
    availability: resolveRoleModelAvailability(role.model, availableProviders),
  }));
  const hasUnavailableModel = roleAvailability.some(
    ({ availability }) => availability.status === "unavailable",
  );
  const canSubmit = !submitting && !hasUnavailableModel && draft.departmentName.trim().length > 0;
  const roleAliasById = new Map(draft.roles.map((role) => [role.id, role.alias]));

  const presetLabel = (presetId: SquadBlueprintPresetId): string => {
    switch (presetId) {
      case "engineering":
        return gt("Engineering");
      case "operations":
        return gt("Operations");
      case "content":
        return gt("Content");
      case "product":
        return gt("Product");
    }
  };

  const handleSelectPreset = (presetId: SquadBlueprintPresetId) => {
    setDraft(
      buildPresetSquadBlueprint(presetId, draft.budgetTier, draft.escalationPolicy, messages),
    );
  };

  const handleSelectTier = (tier: SquadBudgetTier) => {
    const next = buildPresetSquadBlueprint(draft.presetId, tier, draft.escalationPolicy, messages);
    setDraft(next);
  };

  const handleSelectEscalation = (policy: WorkflowEscalationPolicy) => {
    setDraft((prev) => ({ ...prev, escalationPolicy: policy }));
  };

  const handleAutoSuggest = () => {
    const trimmed = promptInput.trim();
    if (!trimmed) return;
    setDraft(
      suggestSquadBlueprintFromPrompt(trimmed, draft.budgetTier, draft.escalationPolicy, messages),
    );
  };

  const handleUpdateRole = (roleId: string, updater: (role: SquadRoleDraft) => SquadRoleDraft) => {
    setDraft((prev) => ({
      ...prev,
      roles: prev.roles.map((role) => (role.id === roleId ? updater(role) : role)),
    }));
  };

  const handleRemoveRole = (roleId: string) => {
    setDraft((prev) => {
      if (prev.roles.length <= 2) return prev;
      const remaining = prev.roles.filter((role) => role.id !== roleId);
      const fallbackRoleId = remaining[0]?.id;
      return {
        ...prev,
        roles: remaining,
        nodes: prev.nodes.map((node) => ({
          ...node,
          roleIds: node.roleIds.filter((id) => id !== roleId),
          ...(node.rejectTargetRoleId === roleId && fallbackRoleId !== undefined
            ? { rejectTargetRoleId: fallbackRoleId }
            : {}),
        })),
      };
    });
  };

  const handleAddRole = () => {
    const seq = customRoleSeq;
    setCustomRoleSeq((prev) => prev + 1);
    const firstModel = pickPreferredAbundantModel(
      availableModels.map((option) => ({ ...option, id: option.modelId })),
      { allowHighCost: true },
    );
    const firstDriverKind = firstModel ? toSquadDriverKind(firstModel.driverKind) : "codex";
    const defaultModel: SquadModelSpec = firstModel
      ? {
          driverKind: firstDriverKind,
          model: firstModel.modelId,
          displayName: firstModel.label,
          effort: "high",
          ...(firstDriverKind === "codex" ? { serviceTier: "default" } : {}),
        }
      : {
          driverKind: "codex",
          model: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol (high)",
          effort: "high",
          serviceTier: "default",
        };
    const nextRole: SquadRoleDraft = {
      id: `custom-role-${seq}`,
      alias: gt("Member {index}", { index: draft.roles.length + 1 }),
      title: gt("Specialist"),
      charter: gt("Support the department workflow and hand off crisp verified deliverables."),
      accent: pickMemberAccent(draft.roles.length),
      characterId: EXTRA_ROLE_CHARACTERS[(seq - 1) % EXTRA_ROLE_CHARACTERS.length] ?? "dev-raccoon",
      isLeader: false,
      model: defaultModel,
    };
    setDraft((prev) => ({ ...prev, roles: [...prev.roles, nextRole] }));
  };

  const handleToggleNodeEnabled = (nodeId: string, enabled: boolean) => {
    setDraft((prev) => ({
      ...prev,
      nodes: prev.nodes.map((node) => (node.id === nodeId ? { ...node, enabled } : node)),
    }));
  };

  const handleSubmit = () => {
    if (!canSubmit) return;
    void onSubmit({
      draft: {
        ...draft,
        departmentName: draft.departmentName.trim(),
      },
      silentOnboarding,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            <T>
              Launch department & workflow in <Var>{projectName}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Pick a preset or describe your goal, tune model tiers, and preview the automated
              pipeline before launching.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex flex-col gap-4">
            {/* Top controls: presets, auto-suggest, cost tier, escalation policy */}
            <div className="flex flex-col gap-3 rounded-xl border border-border/65 bg-muted/25 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {PRESET_OPTIONS.map((preset) => {
                    const PresetIcon = preset.icon;
                    const active = draft.presetId === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        data-wizard-preset={preset.id}
                        aria-pressed={active}
                        onClick={() => handleSelectPreset(preset.id)}
                        className={cn(
                          "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          active
                            ? "border-primary/50 bg-primary/12 text-primary"
                            : "border-border/70 bg-background/70 text-muted-foreground hover:border-border hover:text-foreground",
                        )}
                      >
                        <PresetIcon aria-hidden className="size-3.5 shrink-0" />
                        <span>{presetLabel(preset.id)}</span>
                      </button>
                    );
                  })}
                </div>
                {onSwitchToSpecialistLibrary ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="wizard-switch-specialist-library"
                    disabled={submitting}
                    onClick={onSwitchToSpecialistLibrary}
                  >
                    <UserPlusIcon aria-hidden className="size-3.5" />
                    <T>Hire 1 specialist from template instead</T>
                  </Button>
                ) : null}
              </div>

              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <Input
                    size="compact"
                    data-testid="wizard-suggest-input"
                    aria-label={gt("Describe your department goal")}
                    placeholder={gt(
                      "Describe your goal in one line (e.g. launch marketing campaign, write articles)...",
                    )}
                    value={promptInput}
                    onChange={(event) => setPromptInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleAutoSuggest();
                      }
                    }}
                  />
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="wizard-auto-suggest"
                  disabled={promptInput.trim().length === 0}
                  onClick={handleAutoSuggest}
                >
                  <LightbulbIcon aria-hidden className="size-3.5" />
                  <T>Auto-suggest</T>
                </Button>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <span className="text-2xs font-medium text-muted-foreground">
                    <T>Cost & performance tier</T>
                  </span>
                  <div
                    role="group"
                    aria-label={gt("Cost & performance tier")}
                    className="grid grid-cols-3 gap-1 rounded-lg border border-border/65 bg-background/60 p-0.5"
                  >
                    {(
                      [
                        { id: "economy", label: gt("Economy (Recommended)") },
                        { id: "balanced", label: gt("Balanced") },
                        { id: "flagship", label: gt("Flagship") },
                      ] as const
                    ).map((item) => {
                      const active = draft.budgetTier === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-wizard-tier={item.id}
                          aria-pressed={active}
                          onClick={() => handleSelectTier(item.id)}
                          className={cn(
                            "cursor-pointer truncate rounded-md px-2 py-1 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            active
                              ? "bg-primary/14 text-primary"
                              : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                          )}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-2xs font-medium text-muted-foreground">
                    <T>Escalation policy</T>
                  </span>
                  <div
                    role="group"
                    aria-label={gt("Escalation policy")}
                    className="grid grid-cols-3 gap-1 rounded-lg border border-border/65 bg-background/60 p-0.5"
                  >
                    {(
                      [
                        { id: "hybrid", label: gt("Smart Hybrid") },
                        { id: "notify_only", label: gt("Notify Only") },
                        { id: "auto", label: gt("Full Auto") },
                      ] as const
                    ).map((item) => {
                      const active = draft.escalationPolicy === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-wizard-escalation={item.id}
                          aria-pressed={active}
                          onClick={() => handleSelectEscalation(item.id)}
                          className={cn(
                            "cursor-pointer truncate rounded-md px-2 py-1 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            active
                              ? "bg-primary/14 text-primary"
                              : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                          )}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>

            {/* Main 2-column body: Left roles & models | Right workflow pipeline preview */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
              <div className="flex flex-col gap-3 lg:col-span-7">
                <div className="flex flex-col gap-1">
                  <label
                    htmlFor="wizard-department-name-input"
                    className="text-xs font-medium text-foreground"
                  >
                    <T>Department name</T>
                  </label>
                  <Input
                    id="wizard-department-name-input"
                    size="compact"
                    data-testid="wizard-department-name"
                    value={draft.departmentName}
                    onChange={(event) =>
                      setDraft((prev) => ({ ...prev, departmentName: event.target.value }))
                    }
                    placeholder={gt("e.g. Engineering, Growth Ops...")}
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    <T>
                      Squad roles (<Var>{draft.roles.length}</Var>)
                    </T>
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    data-testid="wizard-add-role"
                    onClick={handleAddRole}
                  >
                    <PlusIcon aria-hidden className="size-3" />
                    <T>Add role</T>
                  </Button>
                </div>

                <div className="flex flex-col gap-2">
                  {roleAvailability.map(({ role, availability }) => {
                    const matchedOption = availableModels.find(
                      (option) =>
                        option.modelId === (availability.matchedModelId ?? role.model.model) &&
                        (availability.matchedInstanceId === null ||
                          option.providerInstanceId === availability.matchedInstanceId),
                    );
                    const selectValue = matchedOption
                      ? matchedOption.key
                      : `current::${role.model.model}`;

                    return (
                      <div
                        key={role.id}
                        data-wizard-role-card={role.id}
                        className="flex flex-col gap-2 rounded-xl border border-border/65 bg-background/60 p-2.5"
                      >
                        <div className="flex items-center gap-2.5">
                          <RoomPelicanAvatar
                            memberKey={role.id}
                            characterId={role.characterId}
                            accent={role.accent}
                            alias={role.alias}
                            title={role.title}
                            isRoomLeader={role.isLeader}
                            size="sm"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <div className="max-w-36 min-w-0 flex-1">
                                <Input
                                  size="compact"
                                  data-wizard-role-alias={role.id}
                                  aria-label={gt("Alias for {title}", { title: role.title })}
                                  value={role.alias}
                                  onChange={(event) =>
                                    handleUpdateRole(role.id, (prev) => ({
                                      ...prev,
                                      alias: event.target.value,
                                    }))
                                  }
                                />
                              </div>
                              {role.isLeader ? (
                                <span
                                  data-wizard-role-leader={role.id}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning/14 px-2 py-0.5 text-3xs font-medium text-warning"
                                >
                                  <CrownIcon aria-hidden className="size-2.5" />
                                  <T>Leader</T>
                                </span>
                              ) : null}
                            </div>
                            <p className="mt-0.5 truncate text-2xs text-muted-foreground">
                              {role.title}
                            </p>
                          </div>

                          <Button
                            size="icon-xs"
                            variant="ghost"
                            data-wizard-remove-role={role.id}
                            disabled={draft.roles.length <= 2}
                            aria-label={gt("Remove {alias}", { alias: role.alias })}
                            onClick={() => handleRemoveRole(role.id)}
                          >
                            <Trash2Icon aria-hidden />
                          </Button>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <select
                            data-wizard-role-model={role.id}
                            aria-label={gt("Model for {alias}", { alias: role.alias })}
                            value={selectValue}
                            onChange={(event) => {
                              const picked = availableModels.find(
                                (option) => option.key === event.target.value,
                              );
                              if (!picked) return;
                              const nextDriverKind = toSquadDriverKind(picked.driverKind);
                              handleUpdateRole(role.id, (prev) => ({
                                ...prev,
                                model: {
                                  driverKind: nextDriverKind,
                                  model: picked.modelId,
                                  displayName: picked.label,
                                  effort: normalizeSquadEffort(nextDriverKind, prev.model.effort),
                                  ...(nextDriverKind === "codex"
                                    ? { serviceTier: prev.model.serviceTier ?? "default" }
                                    : {}),
                                },
                              }));
                            }}
                            className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            {!matchedOption ? (
                              <option value={`current::${role.model.model}`}>
                                {role.model.displayName}
                              </option>
                            ) : null}
                            {availableModels.map((option) => (
                              <option key={option.key} value={option.key}>
                                {option.label}
                              </option>
                            ))}
                          </select>

                          <select
                            data-wizard-role-effort={role.id}
                            aria-label={`${gt("Reasoning effort")}: ${role.alias}`}
                            value={normalizeSquadEffort(role.model.driverKind, role.model.effort)}
                            onChange={(event) => {
                              const nextEffort = normalizeSquadEffort(
                                role.model.driverKind,
                                event.target.value,
                              );
                              handleUpdateRole(role.id, (prev) => ({
                                ...prev,
                                model: {
                                  ...prev.model,
                                  effort: nextEffort,
                                },
                              }));
                            }}
                            className="h-7 shrink-0 rounded-md border border-input bg-background px-2 text-2xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            {getAllowedSquadEfforts(role.model.driverKind).map((level) => (
                              <option key={level} value={level}>
                                {level}
                              </option>
                            ))}
                          </select>
                        </div>

                        {availability.status === "fallback" ? (
                          <div
                            data-wizard-model-status="fallback"
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-2xs text-warning"
                          >
                            <span className="inline-flex min-w-0 items-center gap-1.5">
                              <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0" />
                              <span className="truncate">
                                <T>Model unavailable; fallback available</T>
                              </span>
                            </span>
                            {availability.fallbackModelId && availability.fallbackDisplayName ? (
                              <Button
                                size="xs"
                                variant="outline"
                                data-wizard-apply-fallback={role.id}
                                onClick={() => {
                                  const fallbackProvider = availableProviders.find(
                                    (provider) =>
                                      provider.providerInstanceId ===
                                      availability.fallbackInstanceId,
                                  );
                                  const fallbackId = availability.fallbackModelId;
                                  const fallbackName = availability.fallbackDisplayName;
                                  if (!fallbackId || !fallbackName) return;
                                  const nextDriverKind = toSquadDriverKind(
                                    fallbackProvider?.driverKind ?? role.model.driverKind,
                                  );
                                  handleUpdateRole(role.id, (prev) => ({
                                    ...prev,
                                    model: {
                                      driverKind: nextDriverKind,
                                      model: fallbackId,
                                      displayName: fallbackName,
                                      effort: normalizeSquadEffort(
                                        nextDriverKind,
                                        prev.model.effort,
                                      ),
                                      ...(nextDriverKind === "codex"
                                        ? { serviceTier: prev.model.serviceTier ?? "default" }
                                        : {}),
                                    },
                                  }));
                                }}
                              >
                                <T>
                                  Use <Var>{availability.fallbackDisplayName}</Var>
                                </T>
                              </Button>
                            ) : null}
                          </div>
                        ) : null}

                        {availability.status === "unavailable" ? (
                          <div
                            data-wizard-model-status="unavailable"
                            className="flex items-center gap-1.5 rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
                          >
                            <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0" />
                            <span>
                              <T>No enabled provider model available</T>
                            </span>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Right column: visual auto-workflow pipeline preview */}
              <div className="flex flex-col gap-2.5 lg:col-span-5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    <T>Automated workflow pipeline</T>
                  </span>
                  <span className="text-3xs text-muted-foreground">
                    <T>
                      <Var>{draft.nodes.filter((node) => node.enabled).length}</Var> active steps
                    </T>
                  </span>
                </div>

                <div
                  data-testid="wizard-workflow-preview"
                  className="flex flex-col gap-1.5 rounded-xl border border-border/65 bg-muted/20 p-3"
                >
                  {draft.nodes.map((node, index) => {
                    const isRace = node.kind === "race";
                    const isHandoff = node.kind === "handoff";
                    const isReview = node.kind === "review";
                    const isHumanGate = node.kind === "human_gate";
                    const roleNames = node.roleIds
                      .map((id) => roleAliasById.get(id))
                      .filter((value): value is string => value !== undefined && value.length > 0);

                    return (
                      <div key={node.id} className="flex flex-col items-stretch">
                        <div
                          data-wizard-node-card={node.id}
                          data-node-kind={node.kind}
                          data-node-enabled={node.enabled ? "true" : "false"}
                          className={cn(
                            "flex flex-col gap-1.5 rounded-lg border px-2.5 py-2 transition-opacity",
                            !node.enabled && "opacity-55",
                            isRace && "border-warning/35 bg-warning/8",
                            isHandoff && "border-info/35 bg-info/8",
                            isReview && "border-warning/35 bg-warning/8",
                            isHumanGate && "border-success/35 bg-success/8",
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                              {isRace ? (
                                <TrophyIcon
                                  aria-hidden
                                  className="size-3.5 shrink-0 text-warning"
                                />
                              ) : isHandoff ? (
                                <ArrowRightCircleIcon
                                  aria-hidden
                                  className="size-3.5 shrink-0 text-info"
                                />
                              ) : isReview ? (
                                <RotateCcwIcon
                                  aria-hidden
                                  className="size-3.5 shrink-0 text-warning"
                                />
                              ) : (
                                <ShieldCheckIcon
                                  aria-hidden
                                  className="size-3.5 shrink-0 text-success"
                                />
                              )}
                              <span className="truncate">{node.label}</span>
                            </span>

                            {isRace ? (
                              <Switch
                                size="sm"
                                data-wizard-toggle-race={node.id}
                                aria-label={gt("Toggle {step}", { step: node.label })}
                                checked={node.enabled}
                                onCheckedChange={(checked) =>
                                  handleToggleNodeEnabled(node.id, checked)
                                }
                              />
                            ) : null}
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 text-3xs text-muted-foreground">
                            {roleNames.map((name) => (
                              <span
                                key={name}
                                className="rounded-full bg-background/80 px-1.5 py-0.5 font-medium text-foreground/85"
                              >
                                @{name}
                              </span>
                            ))}
                            {isReview ? (
                              <span className="rounded-full bg-warning/14 px-1.5 py-0.5 font-medium text-warning">
                                {gt("max {rounds} rounds", { rounds: node.maxRejectRounds ?? 3 })}
                              </span>
                            ) : null}
                            {isHumanGate ? (
                              <span className="rounded-full bg-success/14 px-1.5 py-0.5 font-medium text-success">
                                <T>Human Gate</T>
                              </span>
                            ) : null}
                          </div>

                          {isRace && node.raceModels && node.raceModels.length > 0 ? (
                            <p className="text-3xs text-muted-foreground">
                              {node.raceModels.map((model) => model.displayName).join(" vs ")}
                            </p>
                          ) : null}
                        </div>

                        {index < draft.nodes.length - 1 ? (
                          <div
                            aria-hidden
                            className="flex justify-center py-0.5 text-muted-foreground/60"
                          >
                            <ArrowDownIcon className="size-3" />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </DialogPanel>

        <DialogFooter className="items-center sm:justify-between">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              data-testid="wizard-silent-onboarding"
              checked={silentOnboarding}
              onCheckedChange={(checked) => setSilentOnboarding(checked === true)}
            />
            <span>
              <T>Silent onboarding (save tokens)</T>
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-2">
            {onSwitchToEmptyDepartment ? (
              <Button
                type="button"
                variant="outline"
                data-testid="wizard-switch-empty-department"
                disabled={submitting}
                onClick={() => onSwitchToEmptyDepartment(draft.departmentName.trim())}
              >
                <T>Create empty department only</T>
              </Button>
            ) : null}
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              <T>Cancel</T>
            </Button>
            <Button
              variant="default"
              data-testid="wizard-submit"
              disabled={!canSubmit}
              onClick={handleSubmit}
            >
              <T>Launch Department & Workflow</T>
            </Button>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

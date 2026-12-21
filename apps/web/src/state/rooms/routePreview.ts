import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";
import { parseRoomMentions } from "./mentions";
import { MAX_RELAY_HOPS, parseRoomRelayChain } from "./relay";
import { SQUAD_RACE_PRESETS, type WorkflowNodeKind } from "./squadBlueprints";
import { isActiveWorkflowStatus } from "./storage";
import type { MentionParseResult, RoomMember, RoomRacePresetId } from "./types";
import type { RoomWorkflowDefinition, RoomWorkflowRunState } from "./workflowEngine";

const EMAIL_ADDRESS = /[\p{L}\p{N}\p{M}._%+-]+@[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)+/gu;
const MENTION = /@([\p{L}\p{N}\p{M}_-]+)/u;

export function hasExplicitRoomMention(text: string): boolean {
  if (!text.includes("@")) return false;
  return MENTION.test(text.replace(EMAIL_ADDRESS, " "));
}

export interface RoomWorkflowPreviewStep {
  readonly id: string;
  readonly kind: WorkflowNodeKind;
  readonly label: string;
  readonly memberKeys: readonly string[];
  readonly aliases: readonly string[];
}

export interface RoomRelayPreviewStep {
  readonly memberKey: string;
  readonly alias: string;
}

export type RoomRouteBlockedReason =
  | "no_members"
  | "race_needs_two_members"
  | "unknown_mention"
  | "relay_too_long"
  | "relay_duplicate_adjacent"
  | "no_target_member";

export interface RoomRoutePreviewInput {
  readonly text: string;
  readonly members: readonly Pick<RoomMember, "key" | "alias">[];
  readonly defaultOwnerKey: string | null;
  readonly workflow?: RoomWorkflowDefinition | undefined;
  /** Legacy fallback when only a workflow flag/name is supplied without the full definition. */
  readonly hasWorkflow?: boolean | undefined;
  readonly workflowName?: string | undefined;
  readonly autoWorkflowEnabled?: boolean | undefined;
  readonly racePreset?: RoomRacePresetId | null | undefined;
  readonly parsedMentions?: MentionParseResult | undefined;
  readonly activeWorkflowRun?:
    | Pick<RoomWorkflowRunState, "workflowName" | "status">
    | null
    | undefined;
}

export type RoomMessageRoutePreview =
  | {
      readonly kind: "race";
      readonly canSend: true;
      readonly racePreset: RoomRacePresetId;
      readonly targetMemberKeys: readonly string[];
      readonly targetAliases: readonly string[];
      readonly raceModels: readonly string[];
      readonly hasActiveWorkflowRun: boolean;
    }
  | {
      readonly kind: "workflow";
      readonly canSend: true;
      readonly workflowName: string;
      readonly entryNodeKind: WorkflowNodeKind | null;
      readonly entryNodeLabel: string | null;
      readonly targetMemberKeys: readonly string[];
      readonly targetAliases: readonly string[];
      readonly entryRaceModels: readonly string[];
      readonly workflowSteps: readonly RoomWorkflowPreviewStep[];
      readonly hasActiveWorkflowRun: boolean;
      readonly hasExplicitMentionsInDraft: boolean;
    }
  | {
      readonly kind: "relay";
      readonly canSend: true;
      readonly steps: readonly RoomRelayPreviewStep[];
      readonly targetMemberKeys: readonly string[];
      readonly targetAliases: readonly string[];
    }
  | {
      readonly kind: "broadcast";
      readonly canSend: true;
      readonly targetMemberKeys: readonly string[];
      readonly targetAliases: readonly string[];
    }
  | {
      readonly kind: "mention";
      readonly canSend: true;
      readonly targetMemberKeys: readonly string[];
      readonly targetAliases: readonly string[];
    }
  | {
      readonly kind: "default_owner";
      readonly canSend: true;
      readonly targetMemberKeys: readonly string[];
      readonly targetAliases: readonly string[];
    }
  | {
      readonly kind: "sole_member";
      readonly canSend: true;
      readonly targetMemberKeys: readonly string[];
      readonly targetAliases: readonly string[];
    }
  | {
      readonly kind: "blocked";
      readonly canSend: false;
      readonly reason: RoomRouteBlockedReason;
      readonly unknownAliases: readonly string[];
      readonly maxRelayHops?: number;
      readonly targetMemberKeys: readonly [];
      readonly targetAliases: readonly [];
    };

function resolveAliases(
  keys: readonly string[],
  memberByKey: ReadonlyMap<string, Pick<RoomMember, "key" | "alias">>,
): readonly string[] {
  return keys
    .map((key) => memberByKey.get(key)?.alias)
    .filter((alias): alias is string => Boolean(alias));
}

function resolveWorkflowEntryTargets(
  nodeMemberKeys: readonly string[],
  members: readonly Pick<RoomMember, "key" | "alias">[],
  memberByKey: ReadonlyMap<string, Pick<RoomMember, "key" | "alias">>,
  defaultOwnerKey: string | null,
): readonly string[] {
  const valid = nodeMemberKeys.filter((key) => memberByKey.has(key));
  if (valid.length > 0) return valid;
  if (defaultOwnerKey && memberByKey.has(defaultOwnerKey)) return [defaultOwnerKey];
  return members[0] ? [members[0].key] : [];
}

/**
 * Deterministic single-source-of-truth route preview matching `useRoomsController.sendRoomMessage`
 * and `RoomComposer.handleSubmit`.
 */
export function resolveRoomMessageRoutePreview(
  input: RoomRoutePreviewInput,
): RoomMessageRoutePreview {
  const {
    text,
    members,
    defaultOwnerKey,
    workflow,
    hasWorkflow: hasWorkflowProp = false,
    workflowName: workflowNameProp,
    autoWorkflowEnabled = false,
    racePreset = null,
    parsedMentions,
    activeWorkflowRun,
  } = input;

  const memberByKey = new Map(members.map((member) => [member.key, member]));
  const relay = parseRoomRelayChain(text, members);
  const mentions = parsedMentions ?? parseRoomMentions(text, members, defaultOwnerKey);
  const hasWorkflow =
    (workflow !== undefined && workflow.nodes.length > 0) || hasWorkflowProp === true;
  const hasActiveWorkflowRun =
    activeWorkflowRun != null && isActiveWorkflowStatus(activeWorkflowRun.status);

  // 1. Race mode takes highest precedence when selected.
  if (racePreset !== null) {
    if (members.length < 2) {
      return {
        kind: "blocked",
        canSend: false,
        reason: "race_needs_two_members",
        unknownAliases: [],
        targetMemberKeys: [],
        targetAliases: [],
      };
    }
    const routedKeys = relay
      ? [...new Set(relay.steps.map((step) => step.memberKey))]
      : mentions.targetMemberKeys;
    const validRoutedKeys = routedKeys.filter((key) => memberByKey.has(key));
    const targetMemberKeys =
      racePreset === "standard" || racePreset === "flagship"
        ? validRoutedKeys.length >= 2
          ? validRoutedKeys.slice(0, 2)
          : members.slice(0, 2).map((member) => member.key)
        : validRoutedKeys.length >= 2
          ? validRoutedKeys
          : members.map((member) => member.key);
    const raceModels =
      racePreset === "standard" || racePreset === "flagship"
        ? SQUAD_RACE_PRESETS[racePreset].models.map((spec) => spec.displayName)
        : [];
    return {
      kind: "race",
      canSend: true,
      racePreset,
      targetMemberKeys,
      targetAliases: resolveAliases(targetMemberKeys, memberByKey),
      raceModels,
      hasActiveWorkflowRun,
    };
  }

  // 2. Empty room cannot send anything.
  if (members.length === 0) {
    return {
      kind: "blocked",
      canSend: false,
      reason: "no_members",
      unknownAliases: [],
      targetMemberKeys: [],
      targetAliases: [],
    };
  }

  // 3. Explicit relay syntax (`@a → @b`) always bypasses auto-workflow (valid or invalid).
  if (relay !== null) {
    if (relay.unknownAliases.length > 0) {
      return {
        kind: "blocked",
        canSend: false,
        reason: "unknown_mention",
        unknownAliases: relay.unknownAliases,
        targetMemberKeys: [],
        targetAliases: [],
      };
    }
    if (relay.tooLong) {
      return {
        kind: "blocked",
        canSend: false,
        reason: "relay_too_long",
        unknownAliases: [],
        maxRelayHops: MAX_RELAY_HOPS,
        targetMemberKeys: [],
        targetAliases: [],
      };
    }
    if (relay.hasDuplicateAdjacent) {
      return {
        kind: "blocked",
        canSend: false,
        reason: "relay_duplicate_adjacent",
        unknownAliases: [],
        targetMemberKeys: [],
        targetAliases: [],
      };
    }
    const steps = relay.steps.map((step) => ({
      memberKey: step.memberKey,
      alias: step.alias,
    }));
    return {
      kind: "relay",
      canSend: true,
      steps,
      targetMemberKeys: steps.map((step) => step.memberKey),
      targetAliases: steps.map((step) => step.alias),
    };
  }

  // 4. Auto-Workflow starts when enabled and no race or relay is active.
  if (hasWorkflow && autoWorkflowEnabled) {
    const firstNode = workflow?.nodes[0];
    const targetMemberKeys = firstNode
      ? resolveWorkflowEntryTargets(firstNode.memberKeys, members, memberByKey, defaultOwnerKey)
      : resolveWorkflowEntryTargets([], members, memberByKey, defaultOwnerKey);
    const targetAliases = resolveAliases(targetMemberKeys, memberByKey);
    const workflowSteps: RoomWorkflowPreviewStep[] = (workflow?.nodes ?? []).map((node, index) => {
      const nodeKeys =
        index === 0 ? targetMemberKeys : node.memberKeys.filter((key) => memberByKey.has(key));
      return {
        id: node.id,
        kind: node.kind,
        label: node.label,
        memberKeys: nodeKeys,
        aliases: resolveAliases(nodeKeys, memberByKey),
      };
    });
    const entryRaceModels =
      firstNode?.kind === "race" && firstNode.raceModels
        ? firstNode.raceModels.map((spec) => spec.displayName)
        : [];
    return {
      kind: "workflow",
      canSend: true,
      workflowName: workflow?.name ?? workflowNameProp ?? "",
      entryNodeKind: firstNode?.kind ?? null,
      entryNodeLabel: firstNode?.label ?? null,
      targetMemberKeys,
      targetAliases,
      entryRaceModels,
      workflowSteps,
      hasActiveWorkflowRun,
      hasExplicitMentionsInDraft: hasExplicitRoomMention(text),
    };
  }

  // 5. Standard mention / broadcast / default owner / sole member routing.
  if (mentions.unknownAliases.length > 0) {
    return {
      kind: "blocked",
      canSend: false,
      reason: "unknown_mention",
      unknownAliases: mentions.unknownAliases,
      targetMemberKeys: [],
      targetAliases: [],
    };
  }

  const validTargetKeys = mentions.targetMemberKeys.filter((key) => memberByKey.has(key));
  const targetAliases = resolveAliases(validTargetKeys, memberByKey);
  if (validTargetKeys.length === 0 || targetAliases.length === 0) {
    return {
      kind: "blocked",
      canSend: false,
      reason: "no_target_member",
      unknownAliases: [],
      targetMemberKeys: [],
      targetAliases: [],
    };
  }

  if (mentions.broadcastAll) {
    return {
      kind: "broadcast",
      canSend: true,
      targetMemberKeys: validTargetKeys,
      targetAliases,
    };
  }

  const explicitMention = hasExplicitRoomMention(text);
  if (!explicitMention) {
    if (mentions.routedToDefaultOwner) {
      return {
        kind: "default_owner",
        canSend: true,
        targetMemberKeys: validTargetKeys,
        targetAliases,
      };
    }
    if (members.length === 1 && validTargetKeys.length === 1) {
      return {
        kind: "sole_member",
        canSend: true,
        targetMemberKeys: validTargetKeys,
        targetAliases,
      };
    }
  }

  return {
    kind: "mention",
    canSend: true,
    targetMemberKeys: validTargetKeys,
    targetAliases,
  };
}

export function formatRoomWorkflowNodeKindLabel(
  kind: WorkflowNodeKind,
  resolve: MessageResolver = m,
): string {
  switch (kind) {
    case "race":
      return resolve(msg("Race", { $context: "workflow step kind in route preview" }));
    case "handoff":
      return resolve(msg("Handoff", { $context: "workflow step kind in route preview" }));
    case "review":
      return resolve(msg("Review", { $context: "workflow step kind in route preview" }));
    case "human_gate":
      return resolve(
        msg("Sign-off", { $context: "workflow human approval gate in route preview" }),
      );
  }
}

export function formatRoomRouteBlockedReason(
  preview: Extract<RoomMessageRoutePreview, { kind: "blocked" }>,
  resolve: MessageResolver = m,
): string {
  switch (preview.reason) {
    case "no_members":
      return resolve(msg("Add members or set a default host to send messages"));
    case "race_needs_two_members":
      return resolve(msg("Add at least two members to start a parallel race."));
    case "unknown_mention":
      return resolve(
        msg("Unknown member: {aliases}", {
          aliases: preview.unknownAliases.map((alias) => `@${alias}`).join(", "),
        }),
      );
    case "relay_too_long":
      return resolve(
        msg("Relay supports up to {max} steps.", { max: preview.maxRelayHops ?? MAX_RELAY_HOPS }),
      );
    case "relay_duplicate_adjacent":
      return resolve(msg("Adjacent relay steps must use different members."));
    case "no_target_member":
      return resolve(msg("Mention at least one member or set a default host first."));
  }
}

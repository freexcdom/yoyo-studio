import type { AgentRuleTarget, EnvironmentId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { agentRuleTargetKey } from "./agentRulesLogic";

export type AgentRuleInspectorMode = "preview" | "edit";

export interface AgentRuleDraftEntry {
  readonly draftContent: string;
  readonly baseContentHash: string | null;
  readonly editorMode: AgentRuleInspectorMode;
}

const listeners = new Set<() => void>();
let draftsSnapshot: ReadonlyMap<string, AgentRuleDraftEntry> = new Map();
const lastSelectedTargets = new Map<EnvironmentId, AgentRuleTarget>();

function notifyListeners() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ReadonlyMap<string, AgentRuleDraftEntry> {
  return draftsSnapshot;
}

export function agentRuleDraftKey(environmentId: EnvironmentId, target: AgentRuleTarget): string {
  return `${environmentId}\0${agentRuleTargetKey(target)}`;
}

export function getAgentRuleDraft(
  environmentId: EnvironmentId,
  target: AgentRuleTarget,
): AgentRuleDraftEntry | undefined {
  return draftsSnapshot.get(agentRuleDraftKey(environmentId, target));
}

export function setAgentRuleDraft(
  environmentId: EnvironmentId,
  target: AgentRuleTarget,
  entry: AgentRuleDraftEntry,
): void {
  const key = agentRuleDraftKey(environmentId, target);
  const existing = draftsSnapshot.get(key);
  if (
    existing !== undefined &&
    existing.draftContent === entry.draftContent &&
    existing.baseContentHash === entry.baseContentHash &&
    existing.editorMode === entry.editorMode
  ) {
    return;
  }
  const next = new Map(draftsSnapshot);
  next.set(key, entry);
  draftsSnapshot = next;
  notifyListeners();
}

export function deleteAgentRuleDraft(environmentId: EnvironmentId, target: AgentRuleTarget): void {
  const key = agentRuleDraftKey(environmentId, target);
  if (!draftsSnapshot.has(key)) return;
  const next = new Map(draftsSnapshot);
  next.delete(key);
  draftsSnapshot = next;
  notifyListeners();
}

export function reconcileAgentRuleDraftAfterSave(
  environmentId: EnvironmentId,
  target: AgentRuleTarget,
  submittedContent: string,
  savedContentHash: string,
): void {
  const key = agentRuleDraftKey(environmentId, target);
  const latest = draftsSnapshot.get(key);
  if (latest === undefined) return;
  if (latest.draftContent === submittedContent) {
    deleteAgentRuleDraft(environmentId, target);
    return;
  }
  setAgentRuleDraft(environmentId, target, {
    ...latest,
    baseContentHash: savedContentHash,
  });
}

export function getLastSelectedAgentRuleTarget(
  environmentId: EnvironmentId,
): AgentRuleTarget | null {
  return lastSelectedTargets.get(environmentId) ?? null;
}

export function setLastSelectedAgentRuleTarget(
  environmentId: EnvironmentId,
  target: AgentRuleTarget,
): void {
  lastSelectedTargets.set(environmentId, target);
}

export function useAgentRuleDrafts(): ReadonlyMap<string, AgentRuleDraftEntry> {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function clearAgentRuleDrafts(): void {
  lastSelectedTargets.clear();
  if (draftsSnapshot.size === 0) return;
  draftsSnapshot = new Map();
  notifyListeners();
}

import type {
  EnvironmentId,
  ProjectId,
  WorkflowGraphDocument,
  WorkflowGraphEdge,
  WorkflowGraphEscalationPolicy,
  WorkflowGraphNode,
  WorkflowGraphScope,
} from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";

export interface ScopedWorkflowGraphTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly scope: WorkflowGraphScope;
  readonly departmentId: string | null;
}

export interface ScopedWorkflowGraphEntry {
  readonly writable: boolean;
  readonly document: WorkflowGraphDocument | null;
}

export interface ScopedWorkflowGraphTransport {
  readonly getGraph: (target: ScopedWorkflowGraphTarget) => Promise<{
    readonly ok: boolean;
    readonly writable?: boolean;
    readonly exists?: boolean;
    readonly document?: WorkflowGraphDocument;
  }>;
  readonly saveGraph: (
    target: ScopedWorkflowGraphTarget,
    input: {
      readonly name: string | null;
      readonly nodes: readonly WorkflowGraphNode[];
      readonly edges: readonly WorkflowGraphEdge[];
      readonly escalationPolicy: WorkflowGraphEscalationPolicy;
      readonly expectedHash: string | null;
    },
  ) => Promise<WorkflowGraphDocument | null>;
  readonly rollbackGraph: (
    target: ScopedWorkflowGraphTarget,
    targetVersion: number,
    expectedHash: string | null,
  ) => Promise<WorkflowGraphDocument | null>;
}

function buildWorkflowGraphScopeKey(target: ScopedWorkflowGraphTarget | null): string | null {
  if (target === null) return null;
  return `${target.environmentId}:${target.projectId}:${target.scope}:${target.departmentId ?? "root"}`;
}

/**
 * Isolates workflow graph reads, saves, and rollbacks per scopeKey with monotonic request
 * generations so slow responses from a previous project/department scope can never overwrite
 * or re-enter loading on the currently active scope.
 */
export function useScopedWorkflowGraphController(input: {
  readonly target: ScopedWorkflowGraphTarget | null;
  readonly transport: ScopedWorkflowGraphTransport;
}) {
  const scopeKey = buildWorkflowGraphScopeKey(input.target);
  const [entriesByScope, setEntriesByScope] = useState<
    Readonly<Record<string, ScopedWorkflowGraphEntry>>
  >({});

  const seqCounterRef = useRef(0);
  const latestReadSeqByScopeRef = useRef<Record<string, number>>({});
  const minValidReadSeqByScopeRef = useRef<Record<string, number>>({});
  const transportRef = useRef(input.transport);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest transport callbacks reachable inside async effect and mutation handlers without re-triggering fetches
  useEffect(() => {
    transportRef.current = input.transport;
  }, [input.transport]);

  const targetEnvId = input.target?.environmentId ?? null;
  const targetProjectId = input.target?.projectId ?? null;
  const targetScope = input.target?.scope ?? null;
  const targetDepartmentId = input.target?.departmentId ?? null;

  async function refreshScope(
    requestTarget: ScopedWorkflowGraphTarget,
    capturedScopeKey: string,
    preserveExistingOnError: boolean,
  ): Promise<void> {
    const requestSeq = seqCounterRef.current + 1;
    seqCounterRef.current = requestSeq;
    latestReadSeqByScopeRef.current[capturedScopeKey] = requestSeq;

    const result = await transportRef.current.getGraph(requestTarget);
    if (latestReadSeqByScopeRef.current[capturedScopeKey] !== requestSeq) {
      return;
    }
    const isPreMutationRead =
      requestSeq <= (minValidReadSeqByScopeRef.current[capturedScopeKey] ?? 0);
    setEntriesByScope((previous) => {
      const existing = previous[capturedScopeKey];
      const nextDoc = result.ok && result.exists && result.document ? result.document : null;
      if (isPreMutationRead) {
        if (!result.ok || nextDoc === null) {
          return previous;
        }
        if (existing?.document != null && nextDoc.version <= existing.document.version) {
          return previous;
        }
      } else if (
        result.ok &&
        existing?.document != null &&
        nextDoc !== null &&
        nextDoc.version < existing.document.version
      ) {
        return previous;
      }
      if (!result.ok && preserveExistingOnError && existing !== undefined) {
        return previous;
      }
      return {
        ...previous,
        [capturedScopeKey]: result.ok
          ? {
              writable: result.writable ?? true,
              document: nextDoc,
            }
          : {
              writable: false,
              document: null,
            },
      };
    });
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads authoritative server workflow graph when opened or when switching project/department scope
  useEffect(() => {
    if (
      scopeKey === null ||
      targetEnvId === null ||
      targetProjectId === null ||
      targetScope === null
    ) {
      return;
    }
    const requestTarget: ScopedWorkflowGraphTarget = {
      environmentId: targetEnvId,
      projectId: targetProjectId,
      scope: targetScope,
      departmentId: targetDepartmentId,
    };
    const requestSeq = seqCounterRef.current + 1;
    seqCounterRef.current = requestSeq;
    latestReadSeqByScopeRef.current[scopeKey] = requestSeq;
    let cancelled = false;

    void transportRef.current.getGraph(requestTarget).then((result) => {
      if (cancelled || latestReadSeqByScopeRef.current[scopeKey] !== requestSeq) {
        return;
      }
      const isPreMutationRead = requestSeq <= (minValidReadSeqByScopeRef.current[scopeKey] ?? 0);
      setEntriesByScope((previous) => {
        const existing = previous[scopeKey];
        const nextDoc = result.ok && result.exists && result.document ? result.document : null;
        if (isPreMutationRead) {
          if (!result.ok || nextDoc === null) {
            return previous;
          }
          if (existing?.document != null && nextDoc.version <= existing.document.version) {
            return previous;
          }
        } else if (
          result.ok &&
          existing?.document != null &&
          nextDoc !== null &&
          nextDoc.version < existing.document.version
        ) {
          return previous;
        }
        return {
          ...previous,
          [scopeKey]: result.ok
            ? {
                writable: result.writable ?? true,
                document: nextDoc,
              }
            : {
                writable: false,
                document: null,
              },
        };
      });
    });

    return () => {
      cancelled = true;
    };
  }, [scopeKey, targetDepartmentId, targetEnvId, targetProjectId, targetScope]);

  function applyMutationResult(capturedScopeKey: string, nextDocument: WorkflowGraphDocument) {
    // Advance read waterline so pre-mutation GETs can only supersede this write if they carry a strictly newer version.
    const nextWaterline = seqCounterRef.current + 1;
    seqCounterRef.current = nextWaterline;
    minValidReadSeqByScopeRef.current[capturedScopeKey] = nextWaterline;

    setEntriesByScope((previous) => {
      const existing = previous[capturedScopeKey];
      const existingVersion = existing?.document?.version ?? -1;
      if (nextDocument.version < existingVersion) {
        return previous;
      }
      return {
        ...previous,
        [capturedScopeKey]: {
          writable: true,
          document: nextDocument,
        },
      };
    });
  }

  async function save(payload: {
    readonly name: string | null;
    readonly nodes: readonly WorkflowGraphNode[];
    readonly edges: readonly WorkflowGraphEdge[];
    readonly escalationPolicy: WorkflowGraphEscalationPolicy;
    readonly expectedHash: string | null;
  }): Promise<WorkflowGraphDocument | null> {
    if (input.target === null || scopeKey === null) return null;
    const capturedTarget = input.target;
    const capturedScopeKey = scopeKey;

    const saved = await transportRef.current.saveGraph(capturedTarget, payload);
    if (saved) {
      applyMutationResult(capturedScopeKey, saved);
      return saved;
    }
    // Reload authoritative version after a rejected save (e.g. CAS conflict) so drift recovery can trigger.
    await refreshScope(capturedTarget, capturedScopeKey, true);
    return null;
  }

  async function rollback(
    targetVersion: number,
    expectedHash: string | null,
  ): Promise<WorkflowGraphDocument | null> {
    if (input.target === null || scopeKey === null) return null;
    const capturedTarget = input.target;
    const capturedScopeKey = scopeKey;

    const restored = await transportRef.current.rollbackGraph(
      capturedTarget,
      targetVersion,
      expectedHash,
    );
    if (restored) {
      applyMutationResult(capturedScopeKey, restored);
      return restored;
    }
    await refreshScope(capturedTarget, capturedScopeKey, true);
    return null;
  }

  const currentEntry = scopeKey !== null ? entriesByScope[scopeKey] : undefined;

  return {
    scopeKey,
    document: currentEntry?.document ?? null,
    writable: currentEntry?.writable ?? true,
    loading: scopeKey !== null && currentEntry === undefined,
    save,
    rollback,
  };
}

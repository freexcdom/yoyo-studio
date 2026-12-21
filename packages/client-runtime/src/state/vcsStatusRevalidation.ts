// @effect-diagnostics globalTimers:off - The wake debounce runs in an atom subscription, outside an Effect runtime.
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { type AtomCommand, type AtomCommandResult, runAtomCommand } from "./runtime.ts";

export interface VcsStatusRevalidationTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

/**
 * One atom per checkout, so controls showing it share one cadence. Refreshes on
 * `subscribeWake` (debounced) and whenever `connected`, if given, is true on
 * mount or turns true. Listening ends with the last subscriber.
 */
export function createVcsStatusRevalidationAtomFamily<R>(input: {
  readonly refreshStatus: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly cwd: string; readonly passive?: boolean };
    },
    R,
    unknown
  >;
  readonly connected?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly subscribeWake?: (wake: () => void) => () => void;
  readonly wakeDebounceMs?: number;
  readonly wakeFallback?: {
    readonly shouldRefresh: (
      registry: AtomRegistry.AtomRegistry,
      target: VcsStatusRevalidationTarget,
    ) => boolean;
    readonly intervalMs: number;
  };
  readonly onRefreshed?: (result: AtomCommandResult<R, unknown>) => void;
}) {
  const pending = new Set<() => Promise<void>>();
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let runningFallback = false;
  const scheduleFallback = () => {
    if (fallbackTimer !== undefined || runningFallback || pending.size === 0) return;
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined;
      const next = pending.values().next().value;
      if (next === undefined) return;
      runningFallback = true;
      const complete = () => {
        pending.delete(next);
        runningFallback = false;
        scheduleFallback();
      };
      void next().then(complete, complete);
    }, input.wakeFallback?.intervalMs ?? 0);
  };

  const family = Atom.family((target: VcsStatusRevalidationTarget) => {
    const { environmentId, cwd } = target;
    const key = `${environmentId}:${cwd}`;

    const refresh = async (registry: AtomRegistry.AtomRegistry, passive = false) => {
      const result = await runAtomCommand(
        registry,
        input.refreshStatus,
        { environmentId, input: { cwd, ...(passive ? { passive: true } : {}) } },
        { reportFailure: false },
      );
      input.onRefreshed?.(result);
    };

    const wakeAtom = Atom.make((get) => {
      const subscribeWake = input.subscribeWake;
      if (subscribeWake === undefined) return;
      const registry = get.registry;
      const fallback = input.wakeFallback;
      const refreshFallback = async () => {
        if (fallback?.shouldRefresh(registry, target)) await refresh(registry, true);
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unsubscribe = subscribeWake(() => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          if (fallback === undefined) {
            void refresh(registry, true);
          } else if (fallback.shouldRefresh(registry, target)) {
            pending.add(refreshFallback);
            scheduleFallback();
          }
        }, input.wakeDebounceMs ?? 0);
      });
      get.addFinalizer(() => {
        if (timer !== undefined) clearTimeout(timer);
        pending.delete(refreshFallback);
        if (pending.size === 0 && fallbackTimer !== undefined) {
          clearTimeout(fallbackTimer);
          fallbackTimer = undefined;
        }
        unsubscribe();
      });
    }).pipe(Atom.withLabel(`vcs-status-revalidation:wake:${key}`));

    return Atom.make((get) => {
      get(wakeAtom);
      const connected = input.connected;
      // Rebuilds only when the connection flag flips, so each reconnect refreshes once.
      if (connected !== undefined && get(connected(environmentId))) {
        void refresh(get.registry);
      }
    }).pipe(Atom.withLabel(`vcs-status-revalidation:${key}`));
  });
  const idle = Atom.make<void>(undefined).pipe(Atom.withLabel("vcs-status-revalidation:idle"));
  return (target: VcsStatusRevalidationTarget | null): Atom.Atom<void> =>
    target === null ? idle : family({ environmentId: target.environmentId, cwd: target.cwd });
}

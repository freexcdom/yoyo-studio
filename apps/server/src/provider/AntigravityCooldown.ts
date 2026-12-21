import type { AntigravityRateLimitCooldown, ProviderInstanceId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

/** Fallback TTL when an upstream 429 error carries no explicit reset timestamp or delay. */
const ANTIGRAVITY_FALLBACK_COOLDOWN_TTL_MS = 15 * 60 * 1000;

function isAntigravityCooldownActive(
  cooldown: AntigravityRateLimitCooldown,
  nowMs: number,
): boolean {
  if (cooldown.resetAt !== null) {
    const resetMs = Date.parse(cooldown.resetAt);
    if (Number.isFinite(resetMs)) {
      return resetMs > nowMs;
    }
  }
  const observedMs = Date.parse(cooldown.observedAt);
  if (!Number.isFinite(observedMs)) return false;
  return nowMs - observedMs < ANTIGRAVITY_FALLBACK_COOLDOWN_TTL_MS;
}

export interface AntigravityCooldownStoreShape {
  readonly record: (cooldown: AntigravityRateLimitCooldown) => Effect.Effect<void>;
  readonly clearForInstance: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
  readonly current: (
    instanceId?: ProviderInstanceId,
  ) => Effect.Effect<AntigravityRateLimitCooldown | null>;
}

export class AntigravityCooldownStore extends Context.Service<
  AntigravityCooldownStore,
  AntigravityCooldownStoreShape
>()("t3/provider/AntigravityCooldown/AntigravityCooldownStore") {}

const make = Effect.gen(function* () {
  const byInstanceRef = yield* Ref.make<ReadonlyMap<string, AntigravityRateLimitCooldown>>(
    new Map(),
  );

  const record: AntigravityCooldownStoreShape["record"] = Effect.fn(
    "AntigravityCooldownStore.record",
  )(function* (cooldown) {
    const key = cooldown.instanceId ?? "__default__";
    yield* Ref.update(byInstanceRef, (previous) => {
      const next = new Map(previous);
      next.set(key, cooldown);
      return next;
    });
  });

  const clearForInstance: AntigravityCooldownStoreShape["clearForInstance"] = Effect.fn(
    "AntigravityCooldownStore.clearForInstance",
  )(function* (instanceId) {
    yield* Ref.update(byInstanceRef, (previous) => {
      if (!previous.has(instanceId)) return previous;
      const next = new Map(previous);
      next.delete(instanceId);
      return next;
    });
  });

  const current: AntigravityCooldownStoreShape["current"] = Effect.fn(
    "AntigravityCooldownStore.current",
  )(function* (instanceId) {
    const nowMs = yield* Clock.currentTimeMillis;
    const entries = yield* Ref.get(byInstanceRef);
    const active: AntigravityRateLimitCooldown[] = [];
    let expiredFound = false;
    for (const [key, entry] of entries) {
      if (!isAntigravityCooldownActive(entry, nowMs)) {
        expiredFound = true;
        continue;
      }
      if (instanceId === undefined || key === instanceId) {
        active.push(entry);
      }
    }
    if (expiredFound) {
      yield* Ref.update(byInstanceRef, (previous) => {
        const next = new Map<string, AntigravityRateLimitCooldown>();
        for (const [key, entry] of previous) {
          if (isAntigravityCooldownActive(entry, nowMs)) {
            next.set(key, entry);
          }
        }
        return next;
      });
    }
    if (active.length === 0) return null;
    active.sort((left, right) => {
      const leftReset = left.resetAt ? Date.parse(left.resetAt) : 0;
      const rightReset = right.resetAt ? Date.parse(right.resetAt) : 0;
      return (
        rightReset - leftReset ||
        (Date.parse(right.observedAt) || 0) - (Date.parse(left.observedAt) || 0)
      );
    });
    return active[0] ?? null;
  });

  return AntigravityCooldownStore.of({ record, clearForInstance, current });
});

export const layer = Layer.effect(AntigravityCooldownStore, make);

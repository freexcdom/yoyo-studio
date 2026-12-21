import { describe, expect, it } from "vite-plus/test";
import { derivePelicanGenes, PELICAN_CUE_META } from "./pelicanGenes";

describe("room pelican identity", () => {
  it("keeps traits stable across room mounts", () => {
    const member = 'desktop:产品/"thread';
    const genes = derivePelicanGenes(member);
    expect(derivePelicanGenes(member)).toEqual(genes);
    expect(derivePelicanGenes("desktop:总控")).not.toEqual(genes);
  });

  it("keeps offline and idle static and reserves P0 for requests, failures and winners", () => {
    expect(PELICAN_CUE_META.idle.durationMs).toBe(0);
    expect(PELICAN_CUE_META.offline.durationMs).toBe(0);
    expect(
      Object.keys(PELICAN_CUE_META).filter(
        (cue) => PELICAN_CUE_META[cue as keyof typeof PELICAN_CUE_META].priority === 0,
      ),
    ).toEqual(["winner", "approval", "input", "error"]);
    expect(PELICAN_CUE_META.approval.holdsPose).toBe(true);
    expect(PELICAN_CUE_META.input.holdsPose).toBe(true);
    expect(PELICAN_CUE_META.error.holdsPose).toBe(true);
  });
});

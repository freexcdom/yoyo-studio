import { EnvironmentId, type VcsBranchStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../test/render";
import { vcsBranchRevalidation, vcsStatusRevalidation } from "./vcs";

const rpc = vi.hoisted(() => ({
  readStatus: vi.fn(),
  readBranch: vi.fn(),
  branches: new Map<string, Atom.Writable<AsyncResult.AsyncResult<VcsBranchStatus, never>>>(),
}));

vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("@t3tools/client-runtime/state/vcs", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/vcs")>()),
  createVcsActionManager: () => ({}),
  createVcsEnvironmentAtoms: () => ({
    branch: ({ input }: { input: { cwd: string } }) => rpc.branches.get(input.cwd)!,
    refreshBranch: { label: "branch", run: rpc.readBranch },
    refreshStatus: { label: "status", run: rpc.readStatus },
  }),
}));

it("refreshes the active checkout on window return and paces unwatched sidebar checkouts", async () => {
  using _timers = fakeTimers();
  using cleanup = new DisposableStack();
  const registry = AtomRegistry.make();
  cleanup.defer(() => registry.dispose());
  const environmentId = EnvironmentId.make("local");
  const watched = Array.from({ length: 14 }, (_, index) => `/project-${index}`);
  const smb = "\\\\fileserver\\share\\repo";
  const wsl = "\\\\wsl.localhost\\Ubuntu\\repo";
  rpc.readBranch.mockReset().mockReturnValue(Effect.void);
  rpc.readStatus.mockReset().mockReturnValue(Effect.void);
  cleanup.defer(() => rpc.branches.clear());
  for (const cwd of [...watched, smb, wsl]) {
    const watching = watched.includes(cwd);
    const branch = Atom.make<AsyncResult.AsyncResult<VcsBranchStatus, never>>(
      AsyncResult.success({ refName: "main", ...(watching ? { headWatchActive: true } : {}) }),
    );
    rpc.branches.set(cwd, branch);
    cleanup.defer(registry.mount(branch));
    cleanup.defer(registry.mount(vcsBranchRevalidation({ environmentId, cwd })));
  }
  const active = { environmentId, cwd: watched[0]! };
  cleanup.defer(registry.mount(vcsStatusRevalidation(active)));
  cleanup.defer(registry.mount(vcsStatusRevalidation({ ...active })));

  window.dispatchEvent(new FocusEvent("focus"));
  await vi.advanceTimersByTimeAsync(250);
  expect(rpc.readStatus).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: { cwd: active.cwd, passive: true },
  });
  expect(rpc.readBranch).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(150);
  expect(rpc.readBranch).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: { cwd: smb, passive: true },
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(rpc.readBranch).toHaveBeenCalledTimes(2);
  expect(rpc.readBranch).toHaveBeenLastCalledWith(expect.anything(), {
    environmentId,
    input: { cwd: wsl, passive: true },
  });

  const lostWatch = watched[1]!;
  registry.set(rpc.branches.get(lostWatch)!, AsyncResult.success({ refName: "changed" }));
  window.dispatchEvent(new FocusEvent("focus"));
  await vi.advanceTimersByTimeAsync(700);
  expect(rpc.readBranch).toHaveBeenCalledTimes(5);
  expect(rpc.readBranch).toHaveBeenCalledWith(expect.anything(), {
    environmentId,
    input: { cwd: lostWatch, passive: true },
  });
});

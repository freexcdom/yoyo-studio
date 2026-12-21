import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";

export const workspaceOrgSyncEnvironmentIdAtom = Atom.make((get) => {
  const primary = get(primaryEnvironmentIdAtom);
  if (primary !== null) return primary;
  return get(environmentSummaries.connectedEnvironmentIdsAtom)[0] ?? null;
}).pipe(Atom.withLabel("web-workspace-org-sync-environment-id"));

interface Startup {
  pending?: Promise<boolean>;
  stop?: () => void;
}

let startup: Startup | null = null;

export function armWorkspaceOrgSync(): () => void {
  if (startup !== null) return () => {};
  const armed: Startup = {};
  startup = armed;
  return () => {
    if (startup !== armed) return;
    startup = null;
    armed.stop?.();
  };
}

export function startWorkspaceOrgSyncLazily(): Promise<boolean> | undefined {
  const armed = startup;
  if (armed === null) return undefined;
  return (armed.pending ??= import("./workspaceOrgSync")
    .then(({ startWorkspaceOrgSync }) => {
      if (startup !== armed) return false;
      armed.stop = startWorkspaceOrgSync();
      return true;
    })
    .catch((error: unknown) => {
      if (startup === armed) {
        delete armed.pending;
        console.error("Could not start workspace synchronization", error);
      }
      return false;
    }));
}

export interface WorkspaceOrgWriteAvailability {
  readonly canWrite?: () => boolean;
  readonly waitUntilWritable?: () => Promise<boolean>;
}

export function canWriteWorkspaceOrg(writer: WorkspaceOrgWriteAvailability | null): boolean {
  return writer === null ? startup === null : (writer.canWrite?.() ?? true);
}

export function readManagedWorkspaceOrgEnvironment() {
  return startup === null ? undefined : appAtomRegistry.get(workspaceOrgSyncEnvironmentIdAtom);
}

/** A null writer is local-only. Undefined means the managed workspace could not be written. */
export async function writableWorkspaceOrgWriter<Writer extends WorkspaceOrgWriteAvailability>(
  readWriter: () => Writer | null,
): Promise<Writer | null | undefined> {
  const armed = startup;
  const environmentId = armed && appAtomRegistry.get(workspaceOrgSyncEnvironmentIdAtom);
  if (armed && environmentId === null) return undefined;

  const environmentChanged = Promise.withResolvers<false>();
  let leftEnvironment = false;
  const unsubscribe =
    armed &&
    appAtomRegistry.subscribe(
      workspaceOrgSyncEnvironmentIdAtom,
      (nextEnvironmentId) => {
        if (nextEnvironmentId === environmentId) return;
        leftEnvironment = true;
        environmentChanged.resolve(false);
      },
      { immediate: true },
    );
  try {
    if (armed && !(await Promise.race([startWorkspaceOrgSyncLazily(), environmentChanged.promise])))
      return undefined;
    if (leftEnvironment || startup !== armed) return undefined;
    const writer = readWriter();
    if (writer === null) return armed === null ? null : undefined;
    if (
      writer.waitUntilWritable &&
      !(await Promise.race([writer.waitUntilWritable(), environmentChanged.promise]))
    )
      return undefined;
    if (leftEnvironment || startup !== armed || readWriter() !== writer) return undefined;
    return writer;
  } finally {
    unsubscribe?.();
  }
}

export function withWorkspaceOrgWriter<Writer extends WorkspaceOrgWriteAvailability, Result>(
  readWriter: () => Writer | null,
  write: (writer: Writer | null | undefined) => Result | Promise<Result>,
): Promise<Result> {
  // Local-only operations keep their synchronous storage boundaries across tabs.
  if (startup === null && readWriter() === null) return Promise.resolve(write(null));
  return writableWorkspaceOrgWriter(readWriter).then(write);
}

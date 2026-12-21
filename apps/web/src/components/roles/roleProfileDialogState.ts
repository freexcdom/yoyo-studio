import type { RoleProfileKind, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";

export interface RoleProfileDialogRequest {
  readonly threadRef: ScopedThreadRef;
  readonly threadTitle?: string | undefined;
  readonly initialKind?: RoleProfileKind | undefined;
}

/**
 * Which thread currently has the persistent SOUL.md / MEMORY.md role profile dialog open.
 * Mounted once at the root so ChatHeader, thread menus, CommandPalette, and the Department
 * Workflow Board can all open it without leaving focus behind when their triggers close.
 */
export const roleProfileDialogAtom = Atom.make<RoleProfileDialogRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("role-profile:dialog"),
);

export function openRoleProfileDialog(request: RoleProfileDialogRequest): void {
  appAtomRegistry.set(roleProfileDialogAtom, request);
}

export function closeRoleProfileDialog(): void {
  appAtomRegistry.set(roleProfileDialogAtom, null);
}

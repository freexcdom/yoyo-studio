import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";

export interface SpecialistTemplateDialogRequest {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly projectKey?: string | undefined;
  readonly departmentId?: string | null | undefined;
  readonly initialTemplateId?: string | undefined;
}

/**
 * Controls the single-role specialist template library dialog mounted once at the root
 * so Sidebar, DepartmentSquadWizardDialog, and CommandPalette can open it seamlessly.
 */
export const specialistTemplateDialogAtom = Atom.make<SpecialistTemplateDialogRequest | null>(
  null,
).pipe(Atom.keepAlive, Atom.withLabel("specialist-templates:dialog"));

export function openSpecialistTemplateDialog(request: SpecialistTemplateDialogRequest = {}): void {
  appAtomRegistry.set(specialistTemplateDialogAtom, request);
}

export function closeSpecialistTemplateDialog(): void {
  appAtomRegistry.set(specialistTemplateDialogAtom, null);
}

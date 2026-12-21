import { useGT } from "gt-react";
import { ArchiveIcon } from "lucide-react";

import { Button } from "./ui/button";

/**
 * One-click archive button for a project row in a picker or menu. Shown on the
 * highlighted row (and on coarse pointers) alongside pin/settings, kept out of
 * the tab order like the pin button.
 */
export function ProjectArchiveButton(props: {
  readonly name: string;
  readonly onArchive: () => void;
}) {
  const gt = useGT();
  const label = gt("Archive {name}", { name: props.name });
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      tabIndex={-1}
      aria-hidden="true"
      title={label}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        props.onArchive();
      }}
    >
      <ArchiveIcon className="size-3.5" />
    </Button>
  );
}

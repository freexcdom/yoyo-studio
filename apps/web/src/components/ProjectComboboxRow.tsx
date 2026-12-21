import type { ReactNode } from "react";

/** Row actions show only on the highlighted row; the pin keeps the far-right column. */
export function ProjectRowActions(props: {
  readonly archive?: ReactNode;
  readonly settings?: ReactNode;
  readonly pin?: ReactNode;
}) {
  return (
    <span className="ml-auto flex shrink-0 items-center pointer-coarse:gap-1">
      {props.archive || props.settings ? (
        <span className="flex items-center pointer-fine:hidden pointer-fine:in-data-highlighted:flex pointer-coarse:gap-1">
          {props.archive}
          {props.settings}
        </span>
      ) : null}
      {props.pin ?? <span className="size-7 sm:size-6" />}
    </span>
  );
}

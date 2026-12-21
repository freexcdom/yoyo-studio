import { T, useGT, useMessages } from "gt-react";
import { Code2Icon, InboxIcon, MessagesSquareIcon, PlusIcon, SquarePenIcon } from "lucide-react";
import { memo } from "react";

import { CHARACTER_ACCENT_HEX } from "~/components/rooms/characterIdentity";
import { cn } from "~/lib/utils";
import type { ProjectDepartment } from "~/state/departments/storage";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  SIDEBAR_DEPARTMENT_ICONS,
  SIDEBAR_DEPARTMENT_STATUS_DOT_CLASS_NAME,
  SIDEBAR_DEPARTMENT_STATUS_DOT_LABEL,
  type SidebarDepartmentStatusDot,
} from "./SidebarDepartmentHeader";
import {
  departmentFilterForId,
  SIDEBAR_DEPARTMENT_FILTER_ALL,
  SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED,
  type SidebarDepartmentFilter,
  type SidebarDepartmentFilterModel,
} from "./sidebarDepartmentFilter.logic";

export interface SidebarDepartmentFilterBarProps {
  readonly model: SidebarDepartmentFilterModel;
  readonly onSelectFilter: (target: SidebarDepartmentFilter) => void;
  readonly onOpenDepartmentRoom: (roomId: string) => void;
  readonly onNewThreadInDepartment: (departmentId: string) => void;
  readonly onNewEmptyDepartment?: (() => void) | undefined;
  readonly onDepartmentContextMenu?: (
    department: ProjectDepartment,
    position: { x: number; y: number },
  ) => void;
}

const CHIP_BASE_CLASS =
  "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 text-xs outline-none transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function FilterStatusDot(props: { readonly statusDot: SidebarDepartmentStatusDot }) {
  const m = useMessages();
  if (!props.statusDot) return null;
  return (
    <span
      data-testid="department-filter-status-dot"
      data-status={props.statusDot}
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        SIDEBAR_DEPARTMENT_STATUS_DOT_CLASS_NAME[props.statusDot],
      )}
    >
      <span className="sr-only">{m(SIDEBAR_DEPARTMENT_STATUS_DOT_LABEL[props.statusDot])}</span>
    </span>
  );
}

export const SidebarDepartmentFilterBar = memo(function SidebarDepartmentFilterBar({
  model,
  onSelectFilter,
  onOpenDepartmentRoom,
  onNewThreadInDepartment,
  onNewEmptyDepartment,
  onDepartmentContextMenu,
}: SidebarDepartmentFilterBarProps) {
  const gt = useGT();

  if (!model.visible) {
    return null;
  }

  const { activeFilter, activeDepartmentChip } = model;
  const isAllActive = activeFilter.kind === "all";
  const isUnassignedActive = activeFilter.kind === "unassigned";

  return (
    <div
      data-testid="sidebar-department-filter-bar"
      data-project-key={model.projectKey ?? undefined}
      className="flex flex-col gap-1.5 px-1 pt-1.5 pb-0.5"
    >
      <div
        role="toolbar"
        aria-label={gt("Filter threads by department")}
        className="flex items-center gap-1 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <button
          type="button"
          data-testid="sidebar-department-chip-all"
          aria-pressed={isAllActive}
          onClick={() => onSelectFilter(SIDEBAR_DEPARTMENT_FILTER_ALL)}
          className={cn(
            CHIP_BASE_CLASS,
            isAllActive
              ? "border-sidebar-border bg-sidebar-row-selected font-medium text-sidebar-foreground"
              : "border-transparent bg-sidebar-control-surface/65 text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
          )}
        >
          <span className="whitespace-nowrap">
            <T context="sidebar department filter">All</T>
          </span>
          {!isAllActive ? <FilterStatusDot statusDot={model.allStatusDot} /> : null}
          <span className="tabular-nums opacity-75">{model.allCount}</span>
        </button>

        {model.departments.map((chip) => {
          const isActive =
            activeFilter.kind === "department" && activeFilter.departmentId === chip.department.id;
          const Icon = SIDEBAR_DEPARTMENT_ICONS[chip.department.icon] ?? Code2Icon;
          const accentHex = CHARACTER_ACCENT_HEX[chip.department.color];

          return (
            <button
              key={chip.department.id}
              type="button"
              data-testid="sidebar-department-chip"
              data-department-id={chip.department.id}
              aria-pressed={isActive}
              onClick={() => onSelectFilter(departmentFilterForId(chip.department.id))}
              onContextMenu={(event) => {
                if (!onDepartmentContextMenu) return;
                event.preventDefault();
                onDepartmentContextMenu(chip.department, {
                  x: event.clientX,
                  y: event.clientY,
                });
              }}
              style={isActive ? { borderColor: accentHex } : undefined}
              className={cn(
                CHIP_BASE_CLASS,
                isActive
                  ? "bg-sidebar-row-selected font-medium text-sidebar-foreground"
                  : "border-transparent bg-sidebar-control-surface/65 text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              )}
            >
              <span
                aria-hidden="true"
                className="inline-flex size-3.5 shrink-0 items-center justify-center"
                style={{ color: accentHex }}
              >
                <Icon className="size-3" />
              </span>
              <span className="max-w-28 truncate">{chip.department.name}</span>
              <FilterStatusDot statusDot={chip.statusDot} />
              <span className="tabular-nums opacity-75">{chip.threadCount}</span>
            </button>
          );
        })}

        {model.unassignedCount > 0 ? (
          <button
            type="button"
            data-testid="sidebar-department-chip-unassigned"
            aria-pressed={isUnassignedActive}
            onClick={() => onSelectFilter(SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED)}
            className={cn(
              CHIP_BASE_CLASS,
              isUnassignedActive
                ? "border-sidebar-border bg-sidebar-row-selected font-medium text-sidebar-foreground"
                : "border-transparent bg-sidebar-control-surface/65 text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            )}
          >
            <InboxIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
            <span className="whitespace-nowrap">
              <T context="sidebar department filter">Unassigned</T>
            </span>
            <FilterStatusDot statusDot={model.unassignedStatusDot} />
            <span className="tabular-nums opacity-75">{model.unassignedCount}</span>
          </button>
        ) : null}

        {onNewEmptyDepartment ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-testid="sidebar-department-new-empty"
                  aria-label={gt("New empty department")}
                  onClick={onNewEmptyDepartment}
                  className={cn(
                    CHIP_BASE_CLASS,
                    "size-6 justify-center border-transparent bg-sidebar-control-surface/65 px-0 text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                  )}
                />
              }
            >
              <PlusIcon aria-hidden="true" className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>New empty department</T>
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>

      {activeDepartmentChip ? (
        <div
          data-testid="sidebar-department-quick-actions"
          data-department-id={activeDepartmentChip.department.id}
          className="flex items-center gap-1 rounded-md border border-border/60 bg-muted/30 px-1.5 py-1"
        >
          {activeDepartmentChip.validRoomId !== null ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="sidebar-department-open-room"
              onClick={() => onOpenDepartmentRoom(activeDepartmentChip.validRoomId!)}
            >
              <MessagesSquareIcon aria-hidden="true" />
              <span className="max-w-36 truncate">
                {gt("Open {department} room", {
                  department: activeDepartmentChip.department.name,
                })}
              </span>
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="sidebar-department-new-thread"
            onClick={() => onNewThreadInDepartment(activeDepartmentChip.department.id)}
          >
            <SquarePenIcon aria-hidden="true" />
            <span>
              <T context="sidebar department quick action">New thread</T>
            </span>
          </Button>
        </div>
      ) : null}
    </div>
  );
});

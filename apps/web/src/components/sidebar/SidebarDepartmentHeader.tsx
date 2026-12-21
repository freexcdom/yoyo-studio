import {
  BotIcon,
  ChevronDownIcon,
  Code2Icon,
  CompassIcon,
  GitBranchIcon,
  MegaphoneIcon,
  MessagesSquareIcon,
  PenToolIcon,
  ShieldCheckIcon,
  SquarePenIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, type ComponentType } from "react";

import { cn } from "~/lib/utils";
import { CHARACTER_ACCENT_HEX } from "~/components/rooms/characterIdentity";
import type { DepartmentIconId, ProjectDepartment } from "~/state/departments/storage";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export type SidebarDepartmentStatusDot = "attention" | "failed" | "unread" | "working" | null;

export interface SidebarDepartmentHeaderProps {
  readonly department: ProjectDepartment;
  readonly threadCount: number;
  readonly statusDot?: SidebarDepartmentStatusDot;
  readonly onToggle: (departmentId: string) => void;
  readonly onOpenRoom?: (roomId: string) => void;
  readonly onOpenWorkflowBoard?: (department: ProjectDepartment) => void;
  readonly onNewThread?: (departmentId: string) => void;
  readonly onContextMenu?: (
    department: ProjectDepartment,
    position: { x: number; y: number },
  ) => void;
}

export const SIDEBAR_DEPARTMENT_ICONS: Readonly<
  Record<DepartmentIconId, ComponentType<{ className?: string }>>
> = {
  code: Code2Icon,
  megaphone: MegaphoneIcon,
  pen: PenToolIcon,
  compass: CompassIcon,
  bot: BotIcon,
  shield: ShieldCheckIcon,
};

export const SIDEBAR_DEPARTMENT_STATUS_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

export const SIDEBAR_DEPARTMENT_STATUS_DOT_LABEL = {
  attention: msg(", needs you", { $context: "department folder status, read after its name" }),
  failed: msg(", failed", { $context: "department folder status, read after its name" }),
  unread: msg(", done", { $context: "department folder status, read after its name" }),
  working: msg(", working", { $context: "department folder status, read after its name" }),
} as const;

export const SidebarDepartmentHeader = memo(function SidebarDepartmentHeader({
  department,
  threadCount,
  statusDot = null,
  onToggle,
  onOpenRoom,
  onOpenWorkflowBoard,
  onNewThread,
  onContextMenu,
}: SidebarDepartmentHeaderProps) {
  const gt = useGT();
  const m = useMessages();
  const Icon = SIDEBAR_DEPARTMENT_ICONS[department.icon] ?? Code2Icon;
  const accentHex = CHARACTER_ACCENT_HEX[department.color];
  const rowId = `department:${department.id}`;
  const roomId = department.roomId?.trim() || null;
  const hasQuickActions =
    (roomId !== null && onOpenRoom !== undefined) ||
    onOpenWorkflowBoard !== undefined ||
    onNewThread !== undefined;

  return (
    <li
      data-testid="sidebar-department-header"
      data-department-id={department.id}
      className="group/department-folder relative mt-0.5 list-none"
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        data-testid="sidebar-department-toggle"
        aria-expanded={!department.collapsed}
        onClick={() => onToggle(department.id)}
        onContextMenu={(event) => {
          if (!onContextMenu) return;
          event.preventDefault();
          onContextMenu(department, { x: event.clientX, y: event.clientY });
        }}
        className="flex h-7 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) pl-6 pr-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span
          aria-hidden
          className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm"
          style={{ color: accentHex }}
        >
          <Icon className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-sidebar-foreground/85">
          {department.name}
        </span>
        {department.collapsed && statusDot ? (
          <span
            data-testid="department-status-dot"
            data-status={statusDot}
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              SIDEBAR_DEPARTMENT_STATUS_DOT_CLASS_NAME[statusDot],
            )}
          >
            <span className="sr-only">{m(SIDEBAR_DEPARTMENT_STATUS_DOT_LABEL[statusDot])}</span>
          </span>
        ) : null}
        {threadCount > 0 ? (
          <span
            data-testid="department-thread-count"
            className={cn(
              "shrink-0 text-2xs tabular-nums text-sidebar-muted-foreground",
              hasQuickActions &&
                "group-hover/department-folder:invisible group-has-[[data-sidebar-action-for]:focus]/department-folder:invisible pointer-coarse:invisible",
            )}
          >
            {threadCount}
          </span>
        ) : null}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            department.collapsed && "-rotate-90",
          )}
        />
      </button>

      {hasQuickActions ? (
        <span className="absolute inset-y-0 right-6 flex items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover/department-folder:opacity-100 pointer-coarse:opacity-100">
          {onOpenWorkflowBoard !== undefined ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    data-testid="dept-workflow-board"
                    data-sidebar-action-for={rowId}
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt("View {department} workflow board", {
                      department: department.name,
                    })}
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenWorkflowBoard(department);
                    }}
                  />
                }
              >
                <GitBranchIcon aria-hidden />
              </TooltipTrigger>
              <TooltipPopup>
                <T>
                  View <Var>{department.name}</Var> workflow board
                </T>
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {roomId !== null && onOpenRoom !== undefined ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    data-testid="dept-open-room"
                    data-sidebar-action-for={rowId}
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt("Open {department} room", { department: department.name })}
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenRoom(roomId);
                    }}
                  />
                }
              >
                <MessagesSquareIcon aria-hidden />
              </TooltipTrigger>
              <TooltipPopup>
                <T>
                  Open <Var>{department.name}</Var> room
                </T>
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {onNewThread !== undefined ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    data-testid="dept-new-thread"
                    data-sidebar-action-for={rowId}
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt("New thread in {department}", { department: department.name })}
                    onClick={(event) => {
                      event.stopPropagation();
                      onNewThread(department.id);
                    }}
                  />
                }
              >
                <SquarePenIcon aria-hidden />
              </TooltipTrigger>
              <TooltipPopup>
                <T>
                  New thread in <Var>{department.name}</Var>
                </T>
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </span>
      ) : null}
    </li>
  );
});

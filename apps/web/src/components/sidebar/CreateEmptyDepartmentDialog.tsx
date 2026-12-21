import { T, useGT, Var } from "gt-react";
import { CheckIcon, FolderPlusIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { CHARACTER_ACCENT_HEX } from "~/components/rooms/characterIdentity";
import { cn } from "~/lib/utils";
import {
  createProjectDepartment,
  type DepartmentColorId,
  type DepartmentIconId,
  type ProjectDepartment,
} from "~/state/departments/storage";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SIDEBAR_DEPARTMENT_ICONS } from "./SidebarDepartmentHeader";

export interface CreateEmptyDepartmentDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly projectKey: string;
  readonly projectName: string;
  readonly initialName?: string | undefined;
  readonly onCreated?: ((department: ProjectDepartment) => void) | undefined;
}

const DEPARTMENT_ICON_ORDER: readonly DepartmentIconId[] = [
  "code",
  "megaphone",
  "pen",
  "compass",
  "bot",
  "shield",
];

const DEPARTMENT_COLOR_ORDER: readonly DepartmentColorId[] = [
  "blue",
  "emerald",
  "violet",
  "amber",
  "rose",
  "cyan",
];

export function CreateEmptyDepartmentDialog({
  open,
  onOpenChange,
  projectKey,
  projectName,
  initialName = "",
  onCreated,
}: CreateEmptyDepartmentDialogProps) {
  const gt = useGT();
  const [name, setName] = useState(initialName);
  const [icon, setIcon] = useState<DepartmentIconId>("code");
  const [color, setColor] = useState<DepartmentColorId>("blue");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setName(initialName);
      setIcon("code");
      setColor("blue");
      setError(null);
    }
  }

  const trimmedName = name.trim();
  const canSubmit = trimmedName.length > 0 && !saving;
  const SelectedIcon = SIDEBAR_DEPARTMENT_ICONS[icon];
  const accentHex = CHARACTER_ACCENT_HEX[color];

  const iconLabel = (iconId: DepartmentIconId): string => {
    switch (iconId) {
      case "code":
        return gt("Code");
      case "megaphone":
        return gt("Megaphone");
      case "pen":
        return gt("Pen");
      case "compass":
        return gt("Compass");
      case "bot":
        return gt("Bot");
      case "shield":
        return gt("Shield");
    }
  };

  const colorLabel = (colorId: DepartmentColorId): string => {
    switch (colorId) {
      case "blue":
        return gt("Blue");
      case "emerald":
        return gt("Emerald");
      case "violet":
        return gt("Violet");
      case "amber":
        return gt("Amber");
      case "rose":
        return gt("Rose");
      case "cyan":
        return gt("Cyan");
    }
  };

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSubmit) return;
    setSaving(true);
    const result = await createProjectDepartment({
      projectKey,
      name: trimmedName,
      icon,
      color,
      roomId: null,
      threadKeys: [],
    }).finally(() => setSaving(false));
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    onCreated?.(result.department);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-col">
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <FolderPlusIcon className="size-4.5 shrink-0 text-muted-foreground" aria-hidden />
                <span>
                  <T>
                    New empty department in <Var>{projectName}</Var>
                  </T>
                </span>
              </span>
            </DialogTitle>
            <DialogDescription>
              <T>
                Creates an empty department group (0 members) with no new threads or group chat. You
                can move existing threads into it or click + anytime.
              </T>
            </DialogDescription>
          </DialogHeader>

          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="empty-department-name-input"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Department name</T>
                </label>
                <Input
                  id="empty-department-name-input"
                  data-testid="empty-department-name-input"
                  autoFocus
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                    if (error !== null) setError(null);
                  }}
                  placeholder={gt("e.g. Engineering, Growth, Research...")}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Icon</T>
                </span>
                <div
                  role="group"
                  aria-label={gt("Department icon")}
                  className="grid grid-cols-6 gap-1.5"
                >
                  {DEPARTMENT_ICON_ORDER.map((iconId) => {
                    const OptionIcon = SIDEBAR_DEPARTMENT_ICONS[iconId];
                    const selected = icon === iconId;
                    return (
                      <button
                        key={iconId}
                        type="button"
                        data-empty-dept-icon={iconId}
                        aria-label={iconLabel(iconId)}
                        aria-pressed={selected}
                        onClick={() => setIcon(iconId)}
                        style={
                          selected
                            ? {
                                borderColor: accentHex,
                                color: accentHex,
                              }
                            : undefined
                        }
                        className={cn(
                          "inline-flex h-9 cursor-pointer items-center justify-center rounded-lg border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          selected
                            ? "bg-muted/60 shadow-xs"
                            : "border-border/70 bg-background/60 text-muted-foreground hover:border-border hover:text-foreground",
                        )}
                      >
                        <OptionIcon className="size-4" />
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Accent color</T>
                </span>
                <div
                  role="group"
                  aria-label={gt("Department color")}
                  className="grid grid-cols-6 gap-1.5"
                >
                  {DEPARTMENT_COLOR_ORDER.map((colorId) => {
                    const swatchHex = CHARACTER_ACCENT_HEX[colorId];
                    const selected = color === colorId;
                    return (
                      <button
                        key={colorId}
                        type="button"
                        data-empty-dept-color={colorId}
                        aria-label={colorLabel(colorId)}
                        aria-pressed={selected}
                        onClick={() => setColor(colorId)}
                        className={cn(
                          "inline-flex h-9 cursor-pointer items-center justify-center rounded-lg border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          selected
                            ? "border-foreground/50 bg-muted/60"
                            : "border-border/70 bg-background/60 hover:border-border",
                        )}
                      >
                        <span
                          aria-hidden
                          className="inline-flex size-4 items-center justify-center rounded-full"
                          style={{ backgroundColor: swatchHex }}
                        >
                          {selected ? <CheckIcon className="size-2.5 text-white" /> : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/25 px-3 py-2">
                <span
                  aria-hidden
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm bg-background/80"
                  style={{ color: accentHex }}
                >
                  <SelectedIcon className="size-3.5" />
                </span>
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                  {trimmedName || gt("Untitled department")}
                </span>
                <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                  {gt("0 threads")}
                </span>
              </div>

              {error ? (
                <p
                  role="alert"
                  data-testid="empty-department-error"
                  className="text-xs text-destructive"
                >
                  {error}
                </p>
              ) : null}
            </div>
          </DialogPanel>

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              variant="default"
              data-testid="empty-department-submit"
              disabled={!canSubmit}
            >
              <T>Create empty department</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

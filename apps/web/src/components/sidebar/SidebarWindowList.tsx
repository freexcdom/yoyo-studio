import { useState, useSyncExternalStore, type ComponentProps, type ReactElement } from "react";
import { observeResize } from "~/lib/observeResize";

export interface SidebarWindowThread {
  readonly kind: "thread";
  readonly key: string;
  readonly parent?: string | undefined;
  readonly variant: "card" | "slim" | "folder" | "folder-multiline";
  readonly render: () => ReactElement;
}

export type SidebarWindowEntry = SidebarWindowThread | ReactElement;

function isThread(entry: SidebarWindowEntry): entry is SidebarWindowThread {
  return "kind" in entry;
}

const INITIAL_WINDOW_ROWS = 20;
const WINDOW_THRESHOLD = 60;
const EMPTY_WINDOW = {
  scope: null as string | null,
  visible: new Set<string>(),
  heights: new Map<string, number>(),
};

function rowKey(row: HTMLElement) {
  return row.dataset.sidebarVirtualRow ?? row.dataset.threadItem;
}

function createSidebarWindow() {
  let snapshot = EMPTY_WINDOW;
  const listeners = new Set<() => void>();
  const publish = (next: typeof snapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => snapshot,
    attach(list: HTMLUListElement, onWindowCommit: () => void) {
      const viewport = list.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      if (!viewport) return undefined;
      const sizes = new Map(snapshot.heights);
      let children: HTMLElement[] = [];
      let childrenChanged = true;
      let frame: number | null = null;
      let anchor: { row: HTMLElement; top: number; scrollTop: number } | null = null;
      const refreshWindow = () => {
        frame = null;
        if (!list.hasAttribute("data-sidebar-windowed") || viewport.clientHeight === 0) return;
        const scope = list.dataset.sidebarWindowScope ?? null;
        const sameScope = snapshot.scope === scope;
        if (childrenChanged) {
          children = Array.from(list.children).filter(
            (child): child is HTMLElement =>
              child instanceof HTMLElement && !child.hasAttribute("data-sidebar-motion-clone"),
          );
          childrenChanged = false;
          if (
            sameScope &&
            anchor?.row.parentElement === list &&
            viewport.scrollTop === anchor.scrollTop
          ) {
            viewport.scrollTop += anchor.row.offsetTop - anchor.top;
          }
          anchor = null;
          onWindowCommit();
        }
        const top = viewport.getBoundingClientRect().top - list.getBoundingClientRect().top;
        const margin = 250;
        const start = top - margin;
        const end = top + viewport.clientHeight + margin;
        // Offsets are in list flow, so sorting transforms never affect window membership.
        let low = 0;
        let high = children.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          const child = children[middle]!;
          if (child.offsetTop + child.offsetHeight < start) low = middle + 1;
          else high = middle;
        }
        const visible = new Set<string>();
        let heightsChanged = false;
        let firstVisible: HTMLElement | undefined;
        for (let index = low; index < children.length; index++) {
          const row = children[index]!;
          const rowTop = row.offsetTop;
          if (rowTop > end) break;
          const key = rowKey(row);
          if (!key) continue;
          visible.add(key);
          const variant = row.dataset.sidebarRowVariant;
          if (variant !== undefined) {
            const height = row.offsetHeight;
            if (!firstVisible && rowTop >= top) firstVisible = row;
            const sizeKey = `${variant}:${key}`;
            if (height > 0 && sizes.get(sizeKey) !== height) {
              sizes.set(sizeKey, height);
              heightsChanged = true;
            }
          }
        }
        const before = snapshot.visible;
        const membershipChanged =
          before.size !== visible.size || [...visible].some((key) => !before.has(key));
        if (!sameScope || heightsChanged || membershipChanged) {
          if (
            sameScope &&
            membershipChanged &&
            firstVisible &&
            !list.hasAttribute("data-sidebar-window-dragging")
          ) {
            anchor = {
              row: firstVisible,
              top: firstVisible.offsetTop,
              scrollTop: viewport.scrollTop,
            };
          }
          publish({ scope, visible, heights: heightsChanged ? new Map(sizes) : snapshot.heights });
        }
      };
      const schedule = () => {
        if (frame === null && list.hasAttribute("data-sidebar-windowed")) {
          frame = requestAnimationFrame(refreshWindow);
        }
      };
      const mutations = new MutationObserver(() => {
        childrenChanged = true;
        schedule();
      });
      mutations.observe(list, {
        childList: true,
        attributes: true,
        attributeFilter: ["data-sidebar-windowed", "data-sidebar-window-scope"],
      });
      const stopResizing = observeResize([list, viewport], schedule);
      viewport.addEventListener("scroll", schedule, { passive: true });
      schedule();
      return () => {
        if (frame !== null) cancelAnimationFrame(frame);
        mutations.disconnect();
        stopResizing();
        viewport.removeEventListener("scroll", schedule);
      };
    },
  };
}

function defaultHeight(variant: SidebarWindowThread["variant"]) {
  switch (variant) {
    case "card":
      return 82;
    case "folder-multiline":
      return 54;
    default:
      return 36;
  }
}

export function SidebarWindowList({
  entries,
  scope,
  retainedKeys,
  attach,
  onWindowCommit,
  ...props
}: Omit<ComponentProps<"ul">, "ref" | "children"> & {
  entries: readonly SidebarWindowEntry[];
  scope: string;
  retainedKeys: ReadonlySet<string | null | undefined>;
  attach: (node: HTMLUListElement) => () => void;
  onWindowCommit: () => void;
}) {
  const [windowModel] = useState(createSidebarWindow);
  const viewport = useSyncExternalStore(windowModel.subscribe, windowModel.snapshot);
  const [focusedThread, setFocusedThread] = useState<string | null>(null);
  const enabled = entries.filter(isThread).length > WINDOW_THRESHOLD;
  const setListRef = (list: HTMLUListElement | null) => {
    if (!list) return;
    const detach = attach(list);
    const stopObserving = windowModel.attach(list, onWindowCommit);
    return () => {
      stopObserving?.();
      detach();
    };
  };
  const initialKeys =
    viewport.scope === scope
      ? null
      : new Set(
          entries
            .filter(isThread)
            .slice(0, INITIAL_WINDOW_ROWS)
            .map(({ key }) => key),
        );
  return (
    <ul
      {...props}
      ref={setListRef}
      data-sidebar-windowed={enabled ? "" : undefined}
      data-sidebar-window-scope={scope}
      onFocusCapture={(event) => {
        const thread = event.target.closest<HTMLElement>("[data-thread-item]");
        setFocusedThread(thread?.dataset.threadItem ?? null);
      }}
    >
      {entries.map((entry) => {
        if (!isThread(entry)) return entry;
        if (
          !enabled ||
          retainedKeys.has(entry.key) ||
          focusedThread === entry.key ||
          (initialKeys ?? viewport.visible).has(entry.key)
        ) {
          return entry.render();
        }
        return (
          <li
            key={entry.key}
            aria-hidden="true"
            data-sidebar-virtual-row={entry.key}
            data-sidebar-parent={entry.parent}
            className="pointer-events-none shrink-0 list-none"
            style={{
              height:
                viewport.heights.get(`${entry.variant}:${entry.key}`) ??
                defaultHeight(entry.variant),
            }}
          />
        );
      })}
    </ul>
  );
}

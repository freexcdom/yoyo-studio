const ROW = "[data-sidebar-row]";
const VIRTUAL_ROW = "[data-sidebar-virtual-row]";
const rowId = (row: HTMLElement) => row.dataset.sidebarRow ?? row.dataset.sidebarVirtualRow;
const NAVIGATION_KEYS = new Set(["ArrowDown", "ArrowUp", "Home", "End", "ArrowRight", "ArrowLeft"]);

interface PendingFocus {
  readonly id: string;
  action?: { readonly down: KeyboardEvent; up?: KeyboardEvent };
}

/** Ref callback for a sidebar list; installs its keyboard navigation and returns its cleanup. */
export function attachSidebarTree(element: HTMLElement | null) {
  return element ? installSidebarTree(element) : undefined;
}

/**
 * Arrow keys move focus between rows without opening them, as in VS Code's list commands.
 * Rows stay ordinary buttons in the Tab order so screen readers can browse the list.
 */
export function installSidebarTree(root: HTMLElement) {
  let focusedId: string | undefined;
  let focusedParent: string | undefined;
  let focusedIndex = -1;
  let ownsFocus = false;
  let contextMenu: { readonly row: HTMLElement; readonly key: string } | undefined;
  let pendingFocus: PendingFocus | undefined;

  const isVisibleRow = (row: HTMLElement) => {
    const hidden = (row.matches(VIRTUAL_ROW) ? row.parentElement : row)?.closest(
      '[hidden], [inert], [aria-hidden="true"]',
    );
    // A dialog can temporarily make the whole workspace inert. Keep rows navigable
    // for its return while still excluding exiting row clones.
    return (!hidden || !root.contains(hidden)) && !row.matches(":disabled");
  };
  const visibleRows = () =>
    Array.from(root.querySelectorAll<HTMLElement>(`${ROW}, ${VIRTUAL_ROW}`)).filter(isVisibleRow);

  const ownerRow = (element: HTMLElement) => {
    const row = element.closest<HTMLElement>(ROW);
    if (row) return row;
    const linked = element.dataset.sidebarActionFor;
    return linked
      ? root.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(linked)}"]`)
      : null;
  };

  const focusRow = (row: HTMLElement) => {
    const id = row.dataset.sidebarVirtualRow;
    pendingFocus = id === undefined ? undefined : { id };
    // Revealing before focusing also materializes content-visibility:auto descendants.
    row.scrollIntoView({ block: "nearest" });
    if (pendingFocus === undefined) row.focus({ preventScroll: true });
  };

  // A row that moves shelves remounts and drops focus to the body; follow it.
  const restoreFocus = () => {
    if (!ownsFocus || focusedId === undefined) return;
    const rows = pendingFocus ? visibleRows() : undefined;
    if (pendingFocus) {
      const { id, action } = pendingFocus;
      const revealed = rows?.find((row) => rowId(row) === id);
      if (revealed?.matches(VIRTUAL_ROW)) return;
      pendingFocus = undefined;
      if (revealed) {
        revealed.focus({ preventScroll: true });
        if (action && document.activeElement === revealed) {
          revealed.dispatchEvent(action.down);
          if (action.up) revealed.dispatchEvent(action.up);
        }
        return;
      }
    }
    const active = document.activeElement;
    const lost =
      active === document.body ||
      (active instanceof HTMLElement &&
        root.contains(active) &&
        active.matches(ROW) &&
        !isVisibleRow(active));
    if (!lost) return;
    const candidates = rows ?? visibleRows();
    const target =
      candidates.find((row) => row.dataset.sidebarRow === focusedId) ??
      candidates.find((row) => row.dataset.sidebarRow === focusedParent) ??
      candidates.slice(Math.max(focusedIndex, 0)).find((row) => row.matches(ROW)) ??
      candidates.findLast((row) => row.matches(ROW));
    // A settled row moves to the bottom shelf; scrolling after it fights the route reveal.
    target?.focus({ preventScroll: true });
  };

  // Clicking non-focusable content, including empty list space, drops focus to the body
  // without a focusin event. A click on the focused row fires no focusin either.
  const onPointerDown = (event: PointerEvent) => {
    pendingFocus = undefined;
    contextMenu = undefined;
    const focusable =
      event.target instanceof Element
        ? event.target.closest(`${ROW}, button, a[href], input, [tabindex]`)
        : null;
    ownsFocus = focusable !== null && root.contains(focusable);
  };
  const onFocus = (event: FocusEvent) => {
    pendingFocus = undefined;
    contextMenu = undefined;
    ownsFocus = root.contains(event.target as Node);
    if (!ownsFocus || !(event.target instanceof HTMLElement)) return;
    const row = ownerRow(event.target);
    if (!row) return;
    focusedId = row.dataset.sidebarRow;
    focusedParent = row.dataset.sidebarParent;
    focusedIndex = visibleRows().indexOf(row);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const row = event.target;
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !(row instanceof HTMLElement) ||
      !row.matches(ROW)
    )
      return;
    const opensMenu = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    if (
      pendingFocus &&
      (opensMenu || event.key === "Enter" || event.key === " " || event.key === "F2")
    ) {
      event.preventDefault();
      event.stopPropagation();
      // A virtual row has logical focus before it has a DOM target for the action.
      pendingFocus.action = { down: new KeyboardEvent("keydown", event) };
      restoreFocus();
      return;
    }
    if (opensMenu) {
      event.preventDefault();
      event.stopPropagation();
      contextMenu = { row, key: event.key };
      return;
    }
    if (event.shiftKey || !NAVIGATION_KEYS.has(event.key)) return;
    const rows = visibleRows();
    contextMenu = undefined;
    const pendingIndex = pendingFocus
      ? rows.findIndex((candidate) => rowId(candidate) === pendingFocus?.id)
      : -1;
    if (pendingIndex === -1) pendingFocus = undefined;
    else if (pendingFocus) delete pendingFocus.action;
    const index = pendingIndex === -1 ? rows.indexOf(row) : pendingIndex;
    if (index < 0) return;
    const current = rows[index]!;
    let target: HTMLElement | undefined;
    switch (event.key) {
      case "ArrowDown":
        target = rows[Math.min(index + 1, rows.length - 1)];
        break;
      case "ArrowUp":
        target = rows[Math.max(index - 1, 0)];
        break;
      case "Home":
        target = rows[0];
        break;
      case "End":
        target = rows.at(-1);
        break;
      case "ArrowRight":
        if (current.getAttribute("aria-expanded") === "false") current.click();
        else target = rows.find((candidate) => candidate.dataset.sidebarParent === rowId(current));
        break;
      case "ArrowLeft":
        if (current.getAttribute("aria-expanded") === "true") current.click();
        else target = rows.find((candidate) => rowId(candidate) === current.dataset.sidebarParent);
        break;
    }
    event.preventDefault();
    event.stopPropagation();
    if (target) focusRow(target);
  };
  const onKeyUp = (event: KeyboardEvent) => {
    const action = pendingFocus?.action;
    if (action?.down.key === event.key) {
      event.preventDefault();
      event.stopPropagation();
      action.up = new KeyboardEvent("keyup", event);
      restoreFocus();
      return;
    }
    if (contextMenu?.key !== event.key) return;
    const { row } = contextMenu;
    contextMenu = undefined;
    event.preventDefault();
    event.stopPropagation();
    if (document.activeElement !== row || !row.isConnected) return;
    const rect = row.getBoundingClientRect();
    // Like VS Code's list, suppress keydown and open on release. Reuse the row's
    // selection-aware handler, including its Electron native menu route.
    row.dispatchEvent(
      // A PointerEvent, as Chromium sends, keeps button -1 (a MouseEvent clamps it to 0),
      // which contextMenuSourceOf reads as a keyboard-opened menu.
      new PointerEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: -1,
        clientX: rect.left,
        clientY: rect.bottom,
      }),
    );
  };
  const observer = new MutationObserver(restoreFocus);
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden", "inert", "aria-hidden"],
  });
  document.addEventListener("focusin", onFocus);
  document.addEventListener("pointerdown", onPointerDown, true);
  root.addEventListener("keydown", onKeyDown, true);
  root.addEventListener("keyup", onKeyUp, true);
  return () => {
    observer.disconnect();
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("pointerdown", onPointerDown, true);
    root.removeEventListener("keydown", onKeyDown, true);
    root.removeEventListener("keyup", onKeyUp, true);
  };
}

import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { installSidebarTree } from "./sidebarTree";

function setup() {
  const root = document.createElement("div");
  document.body.append(root);
  let dispose: (() => void) | undefined;
  const row = (id: string, parent?: string) => {
    const element = document.createElement("button");
    element.dataset.sidebarRow = id;
    if (parent) element.dataset.sidebarParent = parent;
    element.textContent = id;
    root.append(element);
    return element;
  };
  return {
    root,
    row,
    install: () => {
      dispose = installSidebarTree(root);
    },
    [Symbol.dispose]() {
      dispose?.();
      root.remove();
    },
  };
}

function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function release(target: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  target.dispatchEvent(
    new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true, ...init }),
  );
}

function virtualRow(root: HTMLElement, id: string) {
  const row = document.createElement("div");
  row.dataset.sidebarVirtualRow = id;
  row.setAttribute("aria-hidden", "true");
  root.append(row);
  return row;
}

describe("sidebar keyboard navigation", () => {
  it("moves focus without activating rows, clamps at the ends, and keeps every row in the Tab order", () => {
    using tree = setup();
    const first = tree.row("first");
    const second = tree.row("second");
    const last = tree.row("last");
    const activate = vi.fn();
    tree.root.addEventListener("click", activate);
    tree.install();
    first.focus();
    press(first, "ArrowDown");
    expect(document.activeElement).toBe(second);
    press(second, "End");
    expect(document.activeElement).toBe(last);
    press(last, "ArrowDown");
    expect(document.activeElement).toBe(last);
    press(last, "Home");
    expect(document.activeElement).toBe(first);
    expect(activate).not.toHaveBeenCalled();
    expect([first.tabIndex, second.tabIndex, last.tabIndex]).toEqual([0, 0, 0]);
  });

  it("expands a group before entering its first child and returns to the parent", () => {
    using tree = setup();
    const group = tree.row("project");
    group.setAttribute("aria-expanded", "false");
    group.addEventListener("click", () => {
      const expanded = group.getAttribute("aria-expanded") === "true";
      group.setAttribute("aria-expanded", String(!expanded));
      if (expanded) tree.root.querySelector('[data-sidebar-row="thread"]')?.remove();
      else tree.row("thread", "project");
    });
    tree.install();
    group.focus();
    press(group, "ArrowRight");
    expect(group.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(group);
    press(group, "ArrowRight");
    const child = document.activeElement as HTMLElement;
    expect(child.dataset.sidebarRow).toBe("thread");
    press(child, "ArrowLeft");
    expect(document.activeElement).toBe(group);
    press(group, "ArrowLeft");
    expect(group.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens the row menu on Shift+F10 release without moving focus", () => {
    using tree = setup();
    tree.row("first");
    const selected = tree.row("selected");
    const contextMenu = vi.fn((event: MouseEvent) => event.preventDefault());
    selected.addEventListener("contextmenu", contextMenu);
    tree.install();
    selected.focus();
    expect(press(selected, "F10", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(contextMenu).not.toHaveBeenCalled();
    selected.dispatchEvent(
      new KeyboardEvent("keyup", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(contextMenu).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(selected);
  });

  it.each([
    ["Enter", false, false],
    [" ", false, false],
    ["F2", false, false],
    ["ContextMenu", false, true],
    ["F10", true, true],
  ] as const)(
    "runs %s on the logical row after fast navigation over a 330-row window",
    async (key, shiftKey, menu) => {
      using tree = setup();
      const first = tree.row("thread-0");
      for (let i = 1; i < 12; i++) tree.row(`thread-${i}`);
      const placeholders = Array.from({ length: 318 }, (_, i) =>
        virtualRow(tree.root, `thread-${i + 12}`),
      );
      const acted = vi.fn();
      const action = (event: Event) => {
        if (menu || (event as KeyboardEvent).key === key)
          acted((event.target as HTMLElement).dataset.sidebarRow);
      };
      tree.root.addEventListener(menu ? "contextmenu" : "keydown", action);
      tree.install();

      first.focus();
      for (let i = 0; i < 30; i++) press(document.activeElement as HTMLElement, "ArrowDown");
      const retained = document.activeElement as HTMLElement;
      expect(retained.dataset.sidebarRow).toBe("thread-11");
      press(retained, key, { shiftKey });
      release(retained, key, { shiftKey });
      expect(acted).not.toHaveBeenCalled();

      const revealed = tree.row("thread-30");
      placeholders[18]!.replaceWith(revealed);
      await vi.waitFor(() => expect(acted).toHaveBeenCalledExactlyOnceWith("thread-30"));
      expect(document.activeElement).toBe(revealed);
    },
  );

  it.each([false, true])(
    "keeps navigation working when the pending row disappears (observer ran: %s)",
    async (observeRemoval) => {
      using tree = setup();
      const first = tree.row("thread-0");
      const missing = virtualRow(tree.root, "thread-329");
      const shelf = tree.row("shelf:settled");
      const acted = vi.fn();
      shelf.addEventListener("keydown", (event) => {
        if (event.key === "Enter") acted();
      });
      tree.install();
      shelf.focus();
      press(shelf, "ArrowUp");
      press(shelf, "Enter");
      missing.remove();
      if (observeRemoval) await Promise.resolve();
      press(shelf, "Home");
      expect(acted).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(first);
    },
  );

  it("cancels a queued context menu when a navigation key selects a different row", async () => {
    using tree = setup();
    const first = tree.row("first");
    const oldTarget = virtualRow(tree.root, "old");
    const newTarget = virtualRow(tree.root, "new");
    const menu = vi.fn();
    tree.root.addEventListener("contextmenu", menu);
    tree.install();
    first.focus();
    press(first, "ArrowDown");
    press(first, "F10", { shiftKey: true });
    press(first, "ArrowDown");
    release(first, "F10", { shiftKey: true });
    oldTarget.replaceWith(tree.row("old"));
    const revealed = tree.row("new");
    newTarget.replaceWith(revealed);
    await vi.waitFor(() => expect(document.activeElement).toBe(revealed));
    expect(menu).not.toHaveBeenCalled();
  });

  it("waits for key release when the pending context menu row mounts during the press", async () => {
    using tree = setup();
    const first = tree.row("first");
    const placeholder = virtualRow(tree.root, "pending");
    const menu = vi.fn();
    tree.install();
    first.focus();
    press(first, "ArrowDown");
    press(first, "ContextMenu");

    const revealed = tree.row("pending");
    revealed.addEventListener("contextmenu", menu);
    placeholder.replaceWith(revealed);
    await vi.waitFor(() => expect(document.activeElement).toBe(revealed));
    expect(menu).not.toHaveBeenCalled();
    release(revealed, "ContextMenu");
    expect(menu).toHaveBeenCalledOnce();
  });

  it("leaves every row's buttons in the Tab order", () => {
    using tree = setup();
    const first = tree.row("first");
    const second = tree.row("second");
    const action = (owner: string) => {
      const button = document.createElement("button");
      button.textContent = `Archive ${owner}`;
      button.dataset.sidebarActionFor = owner;
      tree.root.append(button);
      return button;
    };
    const firstAction = action("first");
    const secondAction = action("second");
    tree.install();
    first.focus();
    expect([firstAction.tabIndex, secondAction.tabIndex]).toEqual([0, 0]);
    press(first, "ArrowDown");
    expect(document.activeElement).toBe(second);
    expect([firstAction.tabIndex, secondAction.tabIndex]).toEqual([0, 0]);
  });

  it("keeps a rendered row under a collapsed group reachable", () => {
    using tree = setup();
    const shelf = tree.row("shelf:settled");
    shelf.setAttribute("aria-expanded", "false");
    // A collapsed shelf still renders the open thread.
    const open = tree.row("thread", "shelf:settled");
    tree.install();
    shelf.focus();
    press(shelf, "ArrowDown");
    expect(document.activeElement).toBe(open);
  });

  it("skips disabled rows and leaves controls outside rows in the Tab order", () => {
    using tree = setup();
    const first = tree.row("first");
    const loading = tree.row("settled:more");
    loading.disabled = true;
    const undo = document.createElement("button");
    undo.textContent = "Undo";
    tree.root.append(undo);
    tree.install();
    first.focus();
    press(first, "ArrowDown");
    expect(document.activeElement).toBe(first);
    expect(undo.tabIndex).toBe(0);
  });

  it("keeps the scroll position when focus follows a row that moved away", async () => {
    using tree = setup();
    Object.assign(tree.root.style, { height: "100px", overflow: "auto" });
    const settled = tree.row("settled");
    const settle = document.createElement("button");
    settle.textContent = "Settle";
    settled.after(settle);
    settle.dataset.sidebarActionFor = "settled";
    for (let index = 0; index < 20; index++) tree.row(`row-${index}`).style.display = "block";
    tree.install();
    settle.focus();
    // Settling moves the row to the shelf at the bottom and removes the focused button.
    settle.remove();
    settled.remove();
    const moved = tree.row("settled");
    await vi.waitFor(() => expect(document.activeElement).toBe(moved));
    expect(tree.root.scrollTop).toBe(0);
  });

  it("does not pull focus back after a click outside the rows", async () => {
    using tree = setup();
    const first = tree.row("first");
    tree.install();
    const text = document.createElement("p");
    text.textContent = "Chat text";
    document.body.append(text);
    using _text = { [Symbol.dispose]: () => text.remove() };
    const spacer = document.createElement("div");
    spacer.textContent = "Empty list space";
    tree.root.append(spacer);
    for (const target of [text, spacer]) {
      first.focus();
      await userEvent.click(target);
      expect(document.activeElement).toBe(document.body);
      // A status change re-renders the list while the user works elsewhere.
      tree.row(`second-${target.tagName}`);
      // The list's mutation observer callback is queued ahead of this continuation.
      await Promise.resolve();
      expect(document.activeElement).toBe(document.body);
    }
  });
});

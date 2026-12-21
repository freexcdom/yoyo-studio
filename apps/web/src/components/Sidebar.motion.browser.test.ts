import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import { createSidebarListMotion } from "./Sidebar.motion";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";

describe("sidebar list motion", () => {
  it("skips measuring and cloning rows when a scope switch disables motion", async () => {
    await using screen = await render(null);
    const list = document.createElement("ul");
    list.style.position = "relative";
    screen.container.append(list);
    list.replaceChildren(...Array.from({ length: 40 }, () => document.createElement("li")));
    const motion = createSidebarListMotion(list);
    const guard = createSidebarShiftGuard(list);
    using _controllers = {
      [Symbol.dispose]: () => {
        motion.dispose();
        guard.dispose();
      },
    };
    motion.update(true);
    using offsetTop = vi.spyOn(HTMLElement.prototype, "offsetTop", "get");
    using offsetHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get");
    using clone = vi.spyOn(Node.prototype, "cloneNode");
    list.replaceChildren(document.createElement("li"));
    guard.suspend();
    motion.update(false);
    expect(offsetTop).not.toHaveBeenCalled();
    expect(offsetHeight).not.toHaveBeenCalled();
    expect(clone).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "slides rows above a bottom removal after a scope switch: %s",
    async (switchScope) => {
      await using screen = await render(null);
      const viewport = document.createElement("div");
      viewport.dataset.slot = "scroll-area-viewport";
      viewport.style.cssText = "height: 200px; overflow-y: auto; overflow-anchor: none";
      const list = document.createElement("ul");
      list.style.cssText = "position: relative; margin: 0; padding: 0; list-style: none";
      const replaceRows = () => {
        const next = Array.from({ length: 10 }, () => {
          const row = document.createElement("li");
          row.style.height = "64px";
          return row;
        });
        list.replaceChildren(...next);
        return next;
      };
      let rows = replaceRows();
      viewport.append(list);
      screen.container.append(viewport);
      const motion = createSidebarListMotion(list);
      using _motion = { [Symbol.dispose]: () => motion.dispose() };
      motion.update(true);
      if (switchScope) {
        rows = replaceRows();
        using offsetTop = vi.spyOn(HTMLElement.prototype, "offsetTop", "get");
        using clone = vi.spyOn(Node.prototype, "cloneNode");
        motion.update(false);
        expect(offsetTop).not.toHaveBeenCalled();
        expect(clone).not.toHaveBeenCalled();
      }
      viewport.scrollTop = viewport.scrollHeight;
      viewport.dispatchEvent(new Event("scroll"));
      const above = rows[7]!;
      const before = above.getBoundingClientRect().top;

      rows[8]!.remove();
      motion.update(true);
      for (const animation of above.getAnimations()) animation.pause();

      expect(above.getBoundingClientRect().top).toBe(before);
    },
  );
});

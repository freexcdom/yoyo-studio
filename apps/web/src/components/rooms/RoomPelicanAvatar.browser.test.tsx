import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";

it("sizes and lazy-loads small sidebar portraits while preserving full room variants", async () => {
  await using screen = await render(
    <>
      <RoomPelicanAvatar memberKey="one" size="xs" sidebarThumbnail hueRotateDeg={120} mirrorX />
      <RoomPelicanAvatar memberKey="one" size="md" sidebarThumbnail hueRotateDeg={120} />
      <RoomPelicanAvatar memberKey="one" size="lg" stage="overscan" hueRotateDeg={120} mirrorX />
    </>,
  );
  const [small, card, room] = screen.container.querySelectorAll<HTMLImageElement>("img");
  expect(small!.getAttribute("loading")).toBe("lazy");
  expect([small!.width, small!.height, card!.width, card!.height]).toEqual([18, 18, 28, 28]);
  expect(getComputedStyle(small!).filter).toBe("none");
  expect(small!.style.transform).toBe("scaleX(-1)");
  expect(getComputedStyle(room!).filter).toBe("hue-rotate(120deg)");
  expect(room!.src).toBe(small!.src);
  expect(getComputedStyle(small!.parentElement!, "::after").boxShadow).not.toBe("none");
});

import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated, persistClientSettingsPatch } from "../../hooks/useSettings";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";

const setWordWrap = (wordWrap: boolean) =>
  act(() => persistClientSettingsPatch({ wordWrap }, async () => {}));

it("follows a changed word wrap default while mounted", async () => {
  await ensureClientSettingsHydrated();
  await setWordWrap(false);
  await using screen = await render(
    <MarkdownCodeBlock
      code="a long line"
      language="text"
      fenceTitle={null}
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>a long line</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false }, // The code block reads no route state.
  );
  const block = () => screen.container.querySelector(".chat-markdown-codeblock");
  expect(block()?.getAttribute("data-wrap")).toBe("false");

  await setWordWrap(true);
  await expect.element(screen.getByRole("button", { name: "Disable line wrap" })).toBeVisible();
  expect(block()?.getAttribute("data-wrap")).toBe("true");
});

it("copies a fenced command without the fence's closing newline", async () => {
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <MarkdownCodeBlock
      code={"sudo pacman -S patchelf\n"}
      language="bash"
      fenceTitle={null}
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>sudo pacman -S patchelf</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false }, // The code block reads no route state.
  );
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Copy code" }).click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("sudo pacman -S patchelf"));
});

function makeCodeLines(count: number): string {
  return `${Array.from({ length: count }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n")}\n`;
}

it("renders sticky header without overflow-hidden and hides collapse button for short or streaming blocks", async () => {
  await ensureClientSettingsHydrated();
  const shortCode = makeCodeLines(47);
  const longCode = makeCodeLines(52);

  await using shortScreen = await render(
    <MarkdownCodeBlock
      code={shortCode}
      language="ts"
      fenceTitle="short.ts"
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>{shortCode}</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false },
  );
  const frame = shortScreen.container.querySelector(".chat-markdown-codeblock");
  const header = shortScreen.container.querySelector(".chat-markdown-codeblock-header");
  expect(frame?.className).toContain("overflow-x-clip");
  expect(frame?.className).not.toContain("overflow-hidden");
  expect(header?.className).toContain("sticky");
  expect(header?.className).toContain("bg-code");
  await expect
    .element(shortScreen.getByRole("button", { name: /Collapse code block/ }))
    .not.toBeInTheDocument();

  await using streamingScreen = await render(
    <MarkdownCodeBlock
      code={longCode}
      language="ts"
      fenceTitle="streaming.ts"
      theme="light"
      isStreaming={true}
    >
      <pre>
        <code>{longCode}</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false },
  );
  await expect
    .element(streamingScreen.getByRole("button", { name: /Collapse code block/ }))
    .not.toBeInTheDocument();
});

it("collapses and expands long code blocks and compensates scroll position when collapsed from scrolled-in state", async () => {
  await ensureClientSettingsHydrated();
  const longCode = makeCodeLines(60);

  await using screen = await render(
    <div
      className="messages-timeline-scroll"
      style={{ height: "260px", overflowY: "auto", position: "relative" }}
    >
      <div style={{ height: "200px" }}>Above block</div>
      <MarkdownCodeBlock
        code={longCode}
        language="ts"
        fenceTitle="long.ts"
        theme="dark"
        isStreaming={false}
      >
        <pre>
          <code>{longCode}</code>
        </pre>
      </MarkdownCodeBlock>
      <div style={{ height: "400px" }}>Below block</div>
    </div>,
    { router: false },
  );

  const scroller = screen.container.querySelector(".messages-timeline-scroll") as HTMLElement;
  const block = () => screen.container.querySelector(".chat-markdown-codeblock");
  expect(block()?.getAttribute("data-collapsed")).toBe("false");

  // Scroll deep into the long code block so its top is above the scroll viewport.
  scroller.scrollTop = 480;
  expect(scroller.scrollTop).toBeGreaterThan(200);

  const collapseBtn = screen.getByRole("button", { name: "Collapse code block (60 lines)" });
  await expect.element(collapseBtn).toBeVisible();
  await collapseBtn.click();

  expect(block()?.getAttribute("data-collapsed")).toBe("true");
  await expect.element(screen.getByTestId("code-block-collapsed-preview")).toBeVisible();
  // Scroll position should be compensated upward so the collapsed block header lands in view.
  expect(scroller.scrollTop).toBeLessThan(260);

  const expandFooterBtn = screen.getByRole("button", { name: "Expand 60 lines" });
  await expect.element(expandFooterBtn).toBeVisible();
  await expandFooterBtn.click();
  expect(block()?.getAttribute("data-collapsed")).toBe("false");
});

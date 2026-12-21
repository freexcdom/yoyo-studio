import "~/index.css";
import { secondTick } from "@t3tools/client-runtime/clock";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { useNowSecond, useVisibleSecond } from "../hooks/useNowSecond";
import { tickTextContent } from "./tickTextContent";
import { observeVisibleAnimation } from "./visibleAnimation";
import { visibleSecondTick } from "./visibleSecondTick";

describe("visible status animations", () => {
  it("pauses a pulse outside the viewport and while the page is hidden", async () => {
    await using screen = await render(
      <div className="h-16 overflow-auto" data-testid="viewport">
        <span
          className="block size-3 animate-status-pulse"
          ref={observeVisibleAnimation}
          data-testid="pulse"
        />
        <div className="h-96" />
      </div>,
    );
    const viewport = screen.getByTestId("viewport").element();
    const pulse = screen.getByTestId("pulse").element();
    const animationState = () => getComputedStyle(pulse).animationPlayState;
    await vi.waitFor(() => expect(animationState()).toBe("running"));
    await act(() => viewport.scrollTo(0, 200));
    await vi.waitFor(() => expect(animationState()).toBe("paused"));
    await act(() => viewport.scrollTo(0, 0));
    await vi.waitFor(() => expect(animationState()).toBe("running"));

    using _hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(animationState()).toBe("paused");
  });

  it("freezes the seconds display while hidden and catches up on visibility change", async () => {
    function ClockLabel() {
      return <output data-testid="react-seconds">{useNowSecond() / 1_000}s</output>;
    }
    using _timers = fakeTimers({ now: 12_000 });
    using subscribed = vi.spyOn(visibleSecondTick, "subscribe");
    await using screen = await render(
      <>
        <ClockLabel />
        <output
          data-testid="dom-seconds"
          ref={tickTextContent((now) => `${Math.floor(now / 1_000)}s`, true)}
        />
      </>,
    );
    const label = screen.getByTestId("react-seconds").element();
    const domLabel = screen.getByTestId("dom-seconds").element();
    const checkBoth = (value: string) => {
      expect(label.textContent).toBe(value);
      expect(domLabel.textContent).toBe(value);
    };
    await vi.waitFor(() => expect(subscribed).toHaveBeenCalledTimes(2));
    checkBoth("12s");
    using hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(3_000);
    });
    checkBoth("12s");
    await act(() => {
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    checkBoth("15s");
  });

  it.each([true, false])(
    "waits for a replacement node to enter the viewport (detached first: %s)",
    async (detachFirst) => {
      function Countdown({ node }: { readonly node: "old" | "new" | null }) {
        const [now, observe] = useVisibleSecond(node !== null);
        const remaining = 12 - Math.floor((now - 12_000) / 1_000);
        return (
          <div className="h-16 overflow-auto" data-testid="countdown-viewport">
            {node === "new" ? <div className="h-96" /> : null}
            {node ? (
              <output key={node} data-testid={`countdown-${node}`} ref={observe}>
                {remaining}s
              </output>
            ) : null}
          </div>
        );
      }

      using _timers = fakeTimers({ now: 12_000 });
      const subscribe = secondTick.subscribe;
      const released = vi.fn();
      using subscribed = vi.spyOn(secondTick, "subscribe").mockImplementation((listener) => {
        const stop = subscribe(listener);
        return () => {
          stop();
          released();
        };
      });
      await using screen = await render(<Countdown node="old" />);
      await vi.waitFor(() => expect(subscribed).toHaveBeenCalledOnce());

      if (detachFirst) {
        await screen.rerender(<Countdown node={null} />);
        expect(released).toHaveBeenCalledOnce();
      }
      await screen.rerender(<Countdown node="new" />);
      const viewport = screen.getByTestId("countdown-viewport").element();
      const replacement = screen.getByTestId("countdown-new").element();
      const intersection = vi.fn();
      const probe = new IntersectionObserver(([entry]) => intersection(entry?.isIntersecting));
      using _probe = { [Symbol.dispose]: () => probe.disconnect() };
      probe.observe(replacement);
      await vi.waitFor(() => expect(intersection).toHaveBeenLastCalledWith(false));
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(replacement.textContent?.trim()).toBe("12s");
      expect(released).toHaveBeenCalledOnce();
      expect(subscribed).toHaveBeenCalledOnce();

      await act(() => viewport.scrollTo(0, viewport.scrollHeight));
      await expect.element(screen.getByTestId("countdown-new")).toHaveTextContent("9s");
      expect(subscribed).toHaveBeenCalledTimes(2);
    },
  );
});

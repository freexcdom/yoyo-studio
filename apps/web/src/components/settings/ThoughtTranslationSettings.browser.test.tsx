import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated, persistClientSettingsPatch } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { ThoughtTranslationSettings } from "./ThoughtTranslationSettings";

const ENV_ID = EnvironmentId.make("env-thought-settings-test");

it("renders password-masked API key and displays connection test latency and errors", async () => {
  await ensureClientSettingsHydrated();
  await act(() =>
    persistClientSettingsPatch(
      {
        thoughtTranslationEnabled: false,
        thoughtTranslationMode: "bilingual",
        thoughtTranslationEndpoint: "http://localhost:11434/v1",
        thoughtTranslationModel: "qwen2.5:3b",
        thoughtTranslationApiKey: "sk-secret-key",
      },
      async () => {},
    ),
  );

  using permSpy = vi
    .spyOn(serverEnvironment.testThoughtTranslation, "permissionAtom")
    .mockImplementation(() => Atom.make(true));

  let callIndex = 0;
  using testSpy = vi
    .spyOn(serverEnvironment.testThoughtTranslation, "run")
    .mockImplementation(() => {
      callIndex += 1;
      if (callIndex === 1) {
        return Effect.succeed({ _tag: "Connected" as const, latencyMs: 42 });
      }
      return Effect.succeed({
        _tag: "Failed" as const,
        reason: "blocked_endpoint" as const,
        detail: "Metadata endpoints are blocked.",
      });
    });

  await using screen = await render(<ThoughtTranslationSettings environmentId={ENV_ID} />, {
    router: false,
  });

  const apiKeyInput = screen.container.querySelector(
    "#thought-translation-api-key",
  ) as HTMLInputElement;
  expect(apiKeyInput.type).toBe("password");

  const testBtn = screen.getByRole("button", { name: "Test connection" });
  await expect.element(testBtn).toBeEnabled();
  await testBtn.click();
  await expect
    .element(screen.getByTestId("thought-translation-test-result"))
    .toHaveTextContent("Connected · 42 ms");

  await testBtn.click();
  await expect
    .element(screen.getByTestId("thought-translation-test-result"))
    .toHaveTextContent("Metadata endpoints are blocked.");

  expect(permSpy).toHaveBeenCalled();
  expect(testSpy).toHaveBeenCalledTimes(2);
});

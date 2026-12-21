import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  type EnvironmentId,
  type ThoughtTranslationMode,
  type ThoughtTranslationTestResult,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

const THOUGHT_TRANSLATION_MODE_LABELS = {
  bilingual: msg("Bilingual"),
  immersion: msg("Immersion (Chinese)"),
} as const satisfies Record<ThoughtTranslationMode, string>;

const THOUGHT_TRANSLATION_MODE_OPTIONS = Object.entries(THOUGHT_TRANSLATION_MODE_LABELS) as Array<
  readonly [ThoughtTranslationMode, string]
>;

type ConnectionTestState =
  | { readonly kind: "idle" }
  | { readonly kind: "testing" }
  | { readonly kind: "done"; readonly result: ThoughtTranslationTestResult }
  | { readonly kind: "error"; readonly detail: string };

export function ThoughtTranslationSettings({
  environmentId: environmentIdOverride,
}: {
  readonly environmentId?: EnvironmentId | null;
} = {}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const thoughtTranslationEnabled = useClientSettings((s) => s.thoughtTranslationEnabled);
  const thoughtTranslationMode = useClientSettings((s) => s.thoughtTranslationMode);
  const thoughtTranslationEndpoint = useClientSettings((s) => s.thoughtTranslationEndpoint);
  const thoughtTranslationModel = useClientSettings((s) => s.thoughtTranslationModel);
  const thoughtTranslationApiKey = useClientSettings((s) => s.thoughtTranslationApiKey);
  const scope = useOptionalSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId =
    environmentIdOverride ?? scope?.environment?.environmentId ?? primaryEnvironmentId;

  const canTest = useAtomValue(
    serverEnvironment.testThoughtTranslation.permissionAtom(environmentId ?? null),
  );
  const testThoughtTranslation = useAtomCommand(serverEnvironment.testThoughtTranslation);

  const [testState, setTestState] = useState<ConnectionTestState>({ kind: "idle" });

  const endpoint = thoughtTranslationEndpoint.trim();
  const model = thoughtTranslationModel.trim();
  const apiKey = thoughtTranslationApiKey;

  const modeLabel = m(THOUGHT_TRANSLATION_MODE_LABELS[thoughtTranslationMode]);
  const hasEndpointAndModel = endpoint.length > 0 && model.length > 0;
  const canRunTest =
    Boolean(environmentId) && canTest && hasEndpointAndModel && testState.kind !== "testing";

  const handleTestConnection = async () => {
    if (!environmentId || !hasEndpointAndModel) return;
    setTestState({ kind: "testing" });
    const response = await testThoughtTranslation({
      environmentId,
      input: {
        endpoint,
        model,
        ...(apiKey.trim().length > 0 ? { apiKey: apiKey.trim() } : {}),
      },
    });
    if (response._tag === "Success") {
      setTestState({ kind: "done", result: response.value });
      return;
    }
    setTestState({
      kind: "error",
      detail: gt("Connection test failed. Check that the server is reachable."),
    });
  };

  return (
    <SettingsSection title={gt("Thought translation")} id="thought-translation-section">
      <SettingsRow
        {...searchableSetting("thought-translation")}
        description={gt(
          "Translate English reasoning traces into Chinese in real time using an OpenAI-compatible API. Off sends zero requests.",
        )}
        resetAction={
          thoughtTranslationEnabled !== DEFAULT_CLIENT_SETTINGS.thoughtTranslationEnabled ? (
            <SettingResetButton
              ariaLabel={gt("Reset thought translation to default")}
              onClick={() =>
                void updateClientSettings({
                  thoughtTranslationEnabled: DEFAULT_CLIENT_SETTINGS.thoughtTranslationEnabled,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            id="thought-translation-enabled"
            checked={thoughtTranslationEnabled}
            onCheckedChange={(checked) =>
              void updateClientSettings({ thoughtTranslationEnabled: Boolean(checked) })
            }
            aria-label={gt("Enable real-time Chinese thought translation")}
          />
        }
      />

      <SettingsRow
        title={gt("Display mode")}
        description={gt(
          "Show Chinese below the original English reasoning or replace it in immersion mode.",
        )}
        resetAction={
          thoughtTranslationMode !== DEFAULT_CLIENT_SETTINGS.thoughtTranslationMode ? (
            <SettingResetButton
              ariaLabel={gt("Reset thought translation display mode to default")}
              onClick={() =>
                void updateClientSettings({
                  thoughtTranslationMode: DEFAULT_CLIENT_SETTINGS.thoughtTranslationMode,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={thoughtTranslationMode}
            onValueChange={(value) => {
              if (value === "bilingual" || value === "immersion") {
                void updateClientSettings({ thoughtTranslationMode: value });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-48"
              aria-label={gt("Thought translation display mode")}
            >
              <SelectValue>{modeLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {THOUGHT_TRANSLATION_MODE_OPTIONS.map(([value, label]) => (
                <SelectItem hideIndicator key={value} value={value}>
                  {m(label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        title={gt("API endpoint")}
        description={gt(
          "OpenAI-compatible base URL (for example http://localhost:11434/v1 for Ollama).",
        )}
        control={
          <Input
            id="thought-translation-endpoint"
            type="url"
            size="sm"
            className="w-full sm:w-72"
            placeholder="http://localhost:11434/v1"
            value={thoughtTranslationEndpoint}
            onChange={(event) => {
              setTestState({ kind: "idle" });
              void updateClientSettings({ thoughtTranslationEndpoint: event.target.value });
            }}
            aria-label={gt("Thought translation API endpoint")}
          />
        }
      />

      <SettingsRow
        title={gt("Model")}
        description={gt(
          "Model identifier used for reasoning translation (for example qwen2.5:3b).",
        )}
        control={
          <Input
            id="thought-translation-model"
            type="text"
            size="sm"
            className="w-full sm:w-72"
            placeholder="qwen2.5:3b"
            value={thoughtTranslationModel}
            onChange={(event) => {
              setTestState({ kind: "idle" });
              void updateClientSettings({ thoughtTranslationModel: event.target.value });
            }}
            aria-label={gt("Thought translation model")}
          />
        }
      />

      <SettingsRow
        title={gt("API key")}
        description={gt("Optional for local endpoints such as Ollama or LM Studio.")}
        control={
          <Input
            id="thought-translation-api-key"
            type="password"
            autoComplete="off"
            size="sm"
            className="w-full sm:w-72"
            placeholder={gt("Optional for local servers")}
            value={thoughtTranslationApiKey}
            onChange={(event) => {
              setTestState({ kind: "idle" });
              void updateClientSettings({ thoughtTranslationApiKey: event.target.value });
            }}
            aria-label={gt("Thought translation API key")}
          />
        }
      />

      <SettingsRow
        title={gt("Connection check")}
        description={gt("Send a lightweight ping through your T3 Code server to verify settings.")}
        control={
          <div className="flex flex-wrap items-center justify-end gap-2.5">
            {testState.kind === "testing" ? (
              <span className="inline-flex items-center gap-1.5 text-muted-foreground text-xs">
                <ConnectionStatusDot dotClassName="bg-warning" />
                {gt("Testing…")}
              </span>
            ) : testState.kind === "done" && testState.result._tag === "Connected" ? (
              <span
                className="inline-flex items-center gap-1.5 text-xs text-foreground"
                data-testid="thought-translation-test-result"
              >
                <ConnectionStatusDot dotClassName="bg-success" />
                {gt("Connected · {ms} ms", { ms: Math.round(testState.result.latencyMs) })}
              </span>
            ) : testState.kind === "done" && testState.result._tag === "Failed" ? (
              <span
                className="inline-flex items-center gap-1.5 text-xs text-destructive"
                data-testid="thought-translation-test-result"
              >
                <ConnectionStatusDot dotClassName="bg-destructive" />
                {testState.result.detail}
              </span>
            ) : testState.kind === "error" ? (
              <span
                className="inline-flex items-center gap-1.5 text-xs text-destructive"
                data-testid="thought-translation-test-result"
              >
                <ConnectionStatusDot dotClassName="bg-destructive" />
                {testState.detail}
              </span>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canRunTest}
              onClick={() => {
                void handleTestConnection();
              }}
            >
              {gt("Test connection")}
            </Button>
          </div>
        }
      />
    </SettingsSection>
  );
}

import { describe, expect, it } from "vite-plus/test";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { SecretStorePastedInput, secretRequestPageUrl } from "./secretRequest.ts";
import { ThreadId } from "./baseSchemas.ts";

const decodePastedSecret = Schema.decodeSync(SecretStorePastedInput);
const encodePastedSecret = Schema.encodeSync(SecretStorePastedInput);

describe("secretRequestPageUrl", () => {
  it("opens only http and https pages", () => {
    expect(secretRequestPageUrl("https://accounts.google.com/o/oauth2/auth?x=1")?.host).toBe(
      "accounts.google.com",
    );
    expect(secretRequestPageUrl("javascript:alert(1)")).toBeNull();
    expect(secretRequestPageUrl("https://?state=x")).toBeNull();
    expect(secretRequestPageUrl("not a url")).toBeNull();
  });
});

it("keeps pasted credentials redacted in decoded RPC values", () => {
  const encoded = { threadId: ThreadId.make("thread-paste"), value: "testing-secret-value" };
  const decoded = decodePastedSecret(encoded);
  expect(Redacted.value(decoded.value)).toBe(encoded.value);
  expect(JSON.stringify(decoded)).not.toContain(encoded.value);
  expect(encodePastedSecret(decoded)).toEqual(encoded);
});

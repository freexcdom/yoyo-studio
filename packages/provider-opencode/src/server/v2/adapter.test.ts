import { Form, Session } from "@opencode/client/effect";
import { describe, expect, it } from "vite-plus/test";
import { resolveFormAnswer } from "./adapter.ts";

describe("OpenCode 2 resolveFormAnswer", () => {
  const form: Parameters<typeof resolveFormAnswer>[0] = {
    id: Form.ID.make("frm_1"),
    sessionID: Session.ID.make("ses_1"),
    title: "Checks",
    fields: [
      {
        key: "checks",
        type: "multiselect",
        custom: true,
        maxItems: 1,
        options: [
          { value: "Tests", label: "Tests" },
          { value: "Docs", label: "Docs" },
        ],
      },
      {
        key: "single",
        type: "string",
        custom: true,
        maxLength: 5,
        options: [{ value: "Tests", label: "Tests" }],
      },
    ],
  };

  it("rejects non-empty optionNote rather than mutating preset values or violating maxItems/maxLength", () => {
    const multiselectResult = resolveFormAnswer(form, {
      checks: { selectedOptionValues: ["Tests"], optionNote: "Docs" },
    });
    expect(multiselectResult.ok).toBe(false);

    const singleResult = resolveFormAnswer(form, {
      single: { selectedOptionValues: ["Tests"], optionNote: "Docs" },
    });
    expect(singleResult.ok).toBe(false);
  });

  it("preserves exact selected values when optionNote is empty", () => {
    expect(
      resolveFormAnswer(form, {
        checks: { selectedOptionValues: ["Tests"], optionNote: "   " },
        single: { selectedOptionValues: ["Tests"], optionNote: "" },
      }),
    ).toEqual({
      ok: true,
      answer: {
        checks: ["Tests"],
        single: "Tests",
      },
    });
  });
});

// @effect-diagnostics nodeBuiltinImport:off -- fixtures name transcript files by URL, hold exclusive locks, and create Windows directory junctions.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityChildWork,
  readAntigravityPendingReply,
} from "./AntigravityChildWork.ts";
import { sanitizeAntigravityToolPayload } from "./AntigravityProtocol.ts";
import {
  autoApproved,
  CHILD,
  invokeStep,
  LAUNCH,
  makeProfile,
  plannerStep,
  ROOT,
  transcriptLines,
} from "./AntigravityChildWork.testkit.ts";

const directorySymlinkType = HostProcess.Platform.defaultValue() === "win32" ? "junction" : "dir";

const read = (
  profileDirectory: string,
  nativeTaskId: string,
  launch: { readonly title: string | null; readonly prompt: string } = {
    title: null,
    prompt: "Readme check",
  },
  siblings: ReadonlyArray<{
    readonly nativeTaskId: string;
    readonly title: string | null;
    readonly prompt: string;
  }> = [],
) =>
  readAntigravityChildWork({
    profileDirectory,
    rootSessionId: ROOT,
    nativeTaskId,
    launch,
    siblings,
  });

it.layer(NodeServices.layer)("readAntigravityChildWork", (it) => {
  it.effect("follows an auto-approved call id through its planner step to the record", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({ steps: autoApproved });
      const [child, ...rest] = yield* read(profile, `${ROOT}:1`);
      expect(rest).toEqual([]);
      expect(child).toMatchObject({
        conversationId: CHILD,
        role: LAUNCH.role,
        prompt: LAUNCH.prompt,
        truncated: false,
      });
      // The launch envelope repeats the prompt shown above, so the steps start with the child's work.
      expect(child?.steps?.map((step) => step.text ?? step.toolCalls[0]?.name)).toEqual([
        "view_file",
        "2: child read marker 4242",
        "marker 4242 found",
      ]);
      expect(child?.steps?.[0]?.toolCalls[0]?.input).toBe('{"AbsolutePath":"/project/README.md"}');
    }),
  );

  it.effect("needs proof that the call id belongs to the parent's record", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          ...autoApproved(logUri),
          [5, 15, plannerStep(["call-b", "call-c"])],
          [
            6,
            127,
            invokeStep({ callId: "call-b", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
          [
            7,
            127,
            invokeStep({ callId: "call-c", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      // Another session's id, a step that is not the planner call, and parallel calls that share one id.
      expect(yield* read(profile, `00000000-0000-4000-8000-000000000000:1`)).toEqual([]);
      expect(yield* read(profile, `${ROOT}:2`)).toEqual([]);
      expect(yield* read(profile, `${ROOT}:5`)).toEqual([]);
    }),
  );

  it.effect("matches a permission-prompt call by its launch text, only when unique", () =>
    Effect.gen(function* () {
      const other = { role: "Test Runner", prompt: "Run the tests" };
      const long = { role: "Long Reader", prompt: `Read this:\n🚀${"x".repeat(7_999)}` };
      // A role's leading byte order mark is part of its text.
      const marked = { role: "\uFEFFMarked", prompt: "Check the mark" };
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          [
            2,
            127,
            invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
          [
            8,
            127,
            invokeStep({ callId: "w", launches: [long], children: [{ id: CHILD, logUri }] }),
          ],
          [
            10,
            127,
            invokeStep({ callId: "v", launches: [marked], children: [{ id: CHILD, logUri }] }),
          ],
          [
            4,
            127,
            invokeStep({ callId: "y", launches: [other], children: [{ id: CHILD, logUri }] }),
          ],
          [
            6,
            127,
            invokeStep({ callId: "z", launches: [other], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      const matched = yield* read(profile, opaque, describeAntigravitySubagentLaunches([LAUNCH]));
      expect(matched.map((child) => child.role)).toEqual([LAUNCH.role]);
      // T3 knows a second batch with this text that the agent has not recorded yet.
      const twin = { nativeTaskId: "f00d", ...describeAntigravitySubagentLaunches([LAUNCH]) };
      expect(
        yield* read(profile, opaque, describeAntigravitySubagentLaunches([LAUNCH]), [twin]),
      ).toEqual([]);
      // T3 stores the launch from the bounded tool payload, which keeps only a long prompt's tail.
      const stored = antigravitySubagentLaunches(
        sanitizeAntigravityToolPayload({ Subagents: [{ Role: long.role, Prompt: long.prompt }] }),
      );
      const longMatch = yield* read(profile, opaque, describeAntigravitySubagentLaunches(stored!));
      expect(longMatch.map((child) => child.prompt)).toEqual([long.prompt]);
      const savedLaunch = {
        title: long.role,
        prompt: `[Earlier output truncated]\n\n\uDE80${"x".repeat(7_999)}`,
      };
      expect((yield* read(profile, opaque, savedLaunch)).map((child) => child.prompt)).toEqual([
        long.prompt,
      ]);
      expect(
        yield* read(profile, opaque, describeAntigravitySubagentLaunches([marked])),
      ).toHaveLength(1);
      expect(yield* read(profile, opaque, { title: "Marked", prompt: marked.prompt })).toEqual([]);
      expect(yield* read(profile, opaque, describeAntigravitySubagentLaunches([other]))).toEqual(
        [],
      );
      expect(yield* read(profile, opaque, { title: null, prompt: "Readme check" })).toEqual([]);
    }),
  );

  it.effect("leaves an auto-approved batch's record out of a launch-text match", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({ steps: autoApproved });
      const launch = describeAntigravitySubagentLaunches([LAUNCH]);
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      expect(yield* read(profile, opaque, launch)).toHaveLength(1);
      // An earlier auto-approved batch stored no launch text, but its planner step claims the record.
      const auto = {
        nativeTaskId: `${ROOT}:1`,
        title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
        prompt: "",
      };
      expect(yield* read(profile, opaque, launch, [auto])).toEqual([]);
      // A sibling that cannot be ruled out refuses the match: its planner step is unreadable,
      // or it is a permission batch whose launch text is missing or cut.
      for (const sibling of [
        { ...auto, nativeTaskId: `${ROOT}:99` },
        { nativeTaskId: "0ld", title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE, prompt: "Running" },
        // Its stored launch was cut, so it may be this same launch.
        { nativeTaskId: "cut", title: LAUNCH.role, prompt: "[Earlier output truncated]\n\nmarker" },
        { nativeTaskId: "cut", title: "[Earlier output truncated]\n\nReader", prompt: "x" },
        { nativeTaskId: "cut", title: null, prompt: "[Earlier output truncated]\n\nx" },
      ]) {
        expect(yield* read(profile, opaque, launch, [sibling])).toEqual([]);
      }
      // A cut prompt under different roles is another launch.
      const other = {
        nativeTaskId: "cut",
        title: "Test Runner",
        prompt: "[Earlier output truncated]\n\nx",
      };
      expect(yield* read(profile, opaque, launch, [other])).toHaveLength(1);
    }),
  );

  it.effect("reads no transcript outside the child's own profile path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-outside-" });
      const secret = path.join(outside, "transcript.jsonl");
      yield* fs.writeFileString(secret, JSON.stringify(transcriptLines[3]) + "\n");
      const named = yield* makeProfile({
        steps: () => autoApproved(NodeURL.pathToFileURL(secret).href),
      });
      const [namedChild] = yield* read(named.profile, `${ROOT}:1`);
      expect(namedChild?.role).toBe(LAUNCH.role);
      expect(namedChild?.steps).toBeNull();

      const linkedDir = yield* makeProfile({ steps: autoApproved });
      const logsDir = path.dirname(linkedDir.transcriptPath);
      yield* fs.remove(logsDir, { recursive: true });
      yield* Effect.promise(() => NodeFSP.symlink(outside, logsDir, directorySymlinkType));
      const [linkedDirChild] = yield* read(linkedDir.profile, `${ROOT}:1`);
      expect(linkedDirChild?.steps).toBeNull();

      if (symlinksSupported) {
        const linked = yield* makeProfile({ steps: autoApproved });
        yield* fs.remove(linked.transcriptPath);
        yield* fs.symlink(secret, linked.transcriptPath);
        const [linkedChild] = yield* read(linked.profile, `${ROOT}:1`);
        expect(linkedChild?.steps).toBeNull();
      }
    }),
  );

  it.effect("reads only the tail of a large transcript", () =>
    Effect.gen(function* () {
      const filler = JSON.stringify({
        step_index: 0,
        type: "VIEW_FILE",
        status: "DONE",
        content: "x".repeat(10_000),
      });
      const { profile } = yield* makeProfile({
        steps: autoApproved,
        transcript: `${Array.from({ length: 40 }, () => filler).join("\n")}\n${JSON.stringify(transcriptLines[3])}\n`,
      });
      const [child] = yield* read(profile, `${ROOT}:1`);
      expect(child?.truncated).toBe(true);
      expect(child?.steps?.length).toBeLessThan(40);
      expect(child?.steps?.at(-1)?.text).toBe("marker 4242 found");
      expect(child?.steps?.[0]?.text?.length).toBeLessThanOrEqual(4_001);

      const lastLine = JSON.stringify(transcriptLines[3]) + "\n";
      const step = { step_index: 2, type: "VIEW_FILE", content: "" };
      const remaining = 256 * 1024 - Buffer.byteLength(JSON.stringify(step) + "\n" + lastLine);
      const firstLine = JSON.stringify({
        ...step,
        content: "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2),
      });
      const aligned = yield* makeProfile({
        steps: autoApproved,
        transcript: `${filler}\n${firstLine}\n${lastLine}`,
      });
      const [alignedChild] = yield* read(aligned.profile, `${ROOT}:1`);
      expect(alignedChild).toMatchObject({
        truncated: true,
        steps: [{ index: 2 }, { index: 3 }],
      });

      const paddedLine = firstLine.padEnd(firstLine.length + Buffer.byteLength(lastLine) + 1);
      const undelimited = yield* makeProfile({
        steps: autoApproved,
        transcript: filler + paddedLine,
      });
      const [undelimitedChild] = yield* read(undelimited.profile, `${ROOT}:1`);
      expect(undelimitedChild).toMatchObject({ truncated: true, steps: [] });
    }),
  );

  it.effect("refuses links between children and sessions inside the same profile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sibling = "b468c0e1d2f34a5b6c7d8e9f0a1b2c3d";
      // The record names this child's literal path, but the child directory links to a sibling.
      const linked = yield* makeProfile({ steps: autoApproved });
      const brain = path.join(linked.profile, "antigravity-acp", "brain");
      yield* fs.rename(path.join(brain, CHILD), path.join(brain, sibling));
      yield* Effect.promise(() =>
        NodeFSP.symlink(path.join(brain, sibling), path.join(brain, CHILD), directorySymlinkType),
      );
      const [child] = yield* read(linked.profile, `${ROOT}:1`);
      expect(child?.role).toBe(LAUNCH.role);
      expect(child?.steps).toBeNull();

      // This session's database links to another session's records.
      if (symlinksSupported) {
        const other = yield* makeProfile({ steps: autoApproved });
        const conversations = path.join(other.profile, "antigravity-acp", "conversations");
        const peer = path.join(conversations, "00000000-0000-4000-8000-000000000000.db");
        yield* fs.rename(path.join(conversations, `${ROOT}.db`), peer);
        yield* fs.symlink(peer, path.join(conversations, `${ROOT}.db`));
        expect(yield* read(other.profile, `${ROOT}:1`)).toEqual([]);
      }
    }),
  );

  it.effect("declines a launch-text match it cannot prove unique within its scan bounds", () =>
    Effect.gen(function* () {
      const record = (callId: string, logUri: string) =>
        invokeStep({ callId, launches: [LAUNCH], children: [{ id: CHILD, logUri }] });
      const other = { role: "Test Runner", prompt: "Run the tests" };
      const filler = (idx: number, logUri: string) =>
        [
          idx,
          127,
          invokeStep({ callId: `f${idx}`, launches: [other], children: [{ id: CHILD, logUri }] }),
        ] as const;
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      const launch = describeAntigravitySubagentLaunches([LAUNCH]);
      const cases = [
        // More records than one open may scan.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          ...Array.from({ length: 200 }, (_, index) => filler(index + 2, logUri)),
        ],
        // An oversized record could hold an identical launch.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          [2, 127, new Uint8Array(1024 * 1024 + 1)] as const,
        ],
        // So could one this reader cannot decode.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          [2, 127, Uint8Array.from([0xff, 0xff])] as const,
        ],
      ];
      for (const steps of cases) {
        const { profile } = yield* makeProfile({ steps });
        expect(yield* read(profile, opaque, launch)).toEqual([]);
      }
    }),
  );

  it.effect("keeps the batch view for a batch over the child limit", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          [1, 15, plannerStep(["call-a"])],
          [
            2,
            127,
            invokeStep({
              callId: "call-a",
              launches: Array.from({ length: 17 }, () => LAUNCH),
              children: Array.from({ length: 17 }, () => ({ id: CHILD, logUri })),
            }),
          ],
        ],
      });
      expect(yield* read(profile, `${ROOT}:1`)).toEqual([]);
    }),
  );

  it.effect("follows a detached 1.5 launch id through the child's inbox to its transcript", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-detached-" });
      const sibling = "b468c0e1-d2f3-4a5b-6c7d-8e9f0a1b2c3d";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const writeTranscript = (
        conversationId: string,
        lines: ReadonlyArray<Record<string, unknown>>,
      ) => {
        const file = path.join(
          profile,
          "antigravity-acp",
          "brain",
          conversationId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n"),
            ),
          );
      };

      // Matches real agy 1.5.12 records (no legacy step_type=127 database row).
      yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
        conversationId: CHILD,
        subagentDescriptor: { typeName: "research", role: LAUNCH.role },
        state: "SUBAGENT_STATE_ALIVE",
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: LAUNCH.prompt,
        sourceMetadata: {
          tool: {
            conversationId: ROOT,
            stepIndex: 2,
            toolCall: {
              id: "call_11340266277043349041",
              name: "invoke_subagent",
              argumentsJson: JSON.stringify({
                TypeName: "research",
                Role: LAUNCH.role,
                Prompt: LAUNCH.prompt,
              }),
            },
          },
        },
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "read.json"], { launch: true });
      yield* writeTranscript(CHILD, [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${ROOT} content=${LAUNCH.prompt}\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: { Path: '"/project/README.md"' } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: "2: MAGIC_TOKEN=probe-38478-ok",
        },
      ]);

      // A second detached child without argumentsJson falls back to descriptor role + message content.
      yield* writeJson([ROOT, ".system_generated", "subagents", `${sibling}.json`], {
        conversationId: sibling,
        subagentDescriptor: { typeName: "research", role: "Line Counter" },
      });
      yield* writeJson([sibling, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: "Count lines in README.md",
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_22340266277043349042", name: "invoke_subagent" },
          },
        },
      });
      // A follow-up send_message must not be treated as a launch.
      yield* writeJson([sibling, ".system_generated", "messages", "followup.json"], {
        sender: ROOT,
        content: "Also check LICENSE",
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_followup", name: "send_message" },
          },
        },
      });

      const [first, ...firstRest] = yield* read(profile, "call_11340266277043349041", {
        title: LAUNCH.role,
        prompt: LAUNCH.prompt,
      });
      expect(firstRest).toEqual([]);
      expect(first).toMatchObject({
        conversationId: CHILD,
        role: LAUNCH.role,
        prompt: LAUNCH.prompt,
        truncated: false,
      });
      expect(first?.steps?.map((step) => step.text ?? step.toolCalls[0]?.name)).toEqual([
        "read_file",
        "2: MAGIC_TOKEN=probe-38478-ok",
      ]);
      expect(first?.steps?.[0]?.toolCalls[0]?.input).toBe('{"Path":"/project/README.md"}');

      // Missing transcript still returns the proven child with steps: null.
      const [second] = yield* read(profile, "call_22340266277043349042", {
        title: "Line Counter",
        prompt: "Count lines in README.md",
      });
      expect(second).toEqual({
        conversationId: sibling,
        role: "Line Counter",
        prompt: "Count lines in README.md",
        steps: null,
        truncated: false,
      });

      // Unknown id and send_message id return nothing.
      expect(yield* read(profile, "call_unknown")).toEqual([]);
      expect(yield* read(profile, "call_followup")).toEqual([]);

      // Another child claiming the same toolCall id makes ownership ambiguous.
      yield* writeJson([sibling, ".system_generated", "messages", "dup.json"], {
        sender: ROOT,
        content: LAUNCH.prompt,
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_11340266277043349041", name: "invoke_subagent" },
          },
        },
      });
      expect(yield* read(profile, "call_11340266277043349041")).toEqual([]);
    }),
  );

  it.effect("counts a detached child killed before it reported as no longer at work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-killed-" });
      const killed = "0a591388-d9d9-439d-a2a0-90932fd25b39";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const child = (conversationId: string, state: string, callId: string) =>
        Effect.all([
          writeJson([ROOT, ".system_generated", "subagents", `${conversationId}.json`], {
            conversationId,
            subagentDescriptor: { typeName: "research", role: LAUNCH.role },
            state,
          }),
          writeJson([conversationId, ".system_generated", "messages", "launch.json"], {
            sender: ROOT,
            content: LAUNCH.prompt,
            sourceMetadata: {
              tool: { conversationId: ROOT, toolCall: { id: callId, name: "invoke_subagent" } },
            },
          }),
        ]);

      // agy 1.5.13 `manage_subagents(kill)` only rewrites the record's state; nothing reaches the parent's inbox.
      yield* child(CHILD, "SUBAGENT_STATE_ALIVE", "call_alive");
      yield* child(killed, "SUBAGENT_STATE_KILLED", "call_killed");

      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_alive", "call_killed"],
        }),
      ).toEqual(["call_alive"]);
    }),
  );

  it.effect(
    "fails closed instead of returning empty when a partial JSON sits beside a valid detached child",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const makeFixture = Effect.fn("makePartialJsonFixture")(function* () {
          const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-partial-child-" });
          const writeRaw = (segments: ReadonlyArray<string>, contents: string) => {
            const file = path.join(profile, "antigravity-acp", "brain", ...segments);
            return fs
              .makeDirectory(path.dirname(file), { recursive: true })
              .pipe(Effect.andThen(fs.writeFileString(file, contents)));
          };
          yield* writeRaw(
            [ROOT, ".system_generated", "subagents", `${CHILD}.json`],
            JSON.stringify({
              conversationId: CHILD,
              subagentDescriptor: { typeName: "research", role: LAUNCH.role },
              state: "SUBAGENT_STATE_ALIVE",
            }),
          );
          yield* writeRaw(
            [CHILD, ".system_generated", "messages", "launch.json"],
            JSON.stringify({
              sender: ROOT,
              content: LAUNCH.prompt,
              sourceMetadata: {
                tool: {
                  conversationId: ROOT,
                  toolCall: { id: "call_child", name: "invoke_subagent" },
                },
              },
            }),
          );
          return { profile, writeRaw };
        });

        // 1. Half-written JSON in child inbox beside valid launch.json -> must fail closed (never []).
        const childPartial = yield* makeFixture();
        yield* childPartial.writeRaw(
          [CHILD, ".system_generated", "messages", "partial.json"],
          '{"sender":"half',
        );
        const childExit = yield* readAntigravityChildrenAtWork({
          profileDirectory: childPartial.profile,
          rootSessionId: ROOT,
        }).pipe(Effect.exit);
        expect(Exit.isFailure(childExit)).toBe(true);

        // 2. Half-written JSON in parent inbox -> must fail closed (never []).
        const parentPartial = yield* makeFixture();
        yield* parentPartial.writeRaw(
          [ROOT, ".system_generated", "messages", "partial.json"],
          '{"sender":"half',
        );
        const parentExit = yield* readAntigravityChildrenAtWork({
          profileDirectory: parentPartial.profile,
          rootSessionId: ROOT,
        }).pipe(Effect.exit);
        expect(Exit.isFailure(parentExit)).toBe(true);

        // 3. Half-written JSON in subagents/ directory -> must fail closed (never []).
        const subagentPartial = yield* makeFixture();
        yield* subagentPartial.writeRaw(
          [ROOT, ".system_generated", "subagents", "partial.json"],
          '{"state":"SUBAGENT',
        );
        const subagentExit = yield* readAntigravityChildrenAtWork({
          profileDirectory: subagentPartial.profile,
          rootSessionId: ROOT,
        }).pipe(Effect.exit);
        expect(Exit.isFailure(subagentExit)).toBe(true);

        // 4. Non-UUID JSON filename in subagents/ (even syntactically valid {}) -> must fail closed.
        const nonUuid = yield* makeFixture();
        yield* nonUuid.writeRaw(
          [ROOT, ".system_generated", "subagents", "not-a-uuid.json"],
          JSON.stringify({}),
        );
        const nonUuidExit = yield* readAntigravityChildrenAtWork({
          profileDirectory: nonUuid.profile,
          rootSessionId: ROOT,
        }).pipe(Effect.exit);
        expect(Exit.isFailure(nonUuidExit)).toBe(true);
      }),
  );

  it.effect(
    "treats an unreported ALIVE detached child without a launch message as active instead of empty",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        for (const inboxState of ["missing_inbox", "read_json_only"] as const) {
          const profile = yield* fs.makeTempDirectoryScoped({
            prefix: `t3-agy-alive-nolaunch-${inboxState}-`,
          });
          const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
            const file = path.join(profile, "antigravity-acp", "brain", ...segments);
            return fs
              .makeDirectory(path.dirname(file), { recursive: true })
              .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
          };
          yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
            conversationId: CHILD,
            subagentDescriptor: { typeName: "research", role: LAUNCH.role },
            state: "SUBAGENT_STATE_ALIVE",
          });
          if (inboxState === "read_json_only") {
            yield* writeJson([CHILD, ".system_generated", "messages", "read.json"], {});
          }

          // Full-session check must report the ALIVE unreported child (never []).
          const full = yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
          });
          expect(full).toEqual([CHILD]);

          // Filtered check cannot prove this ALIVE child is not one of the target calls -> fails closed.
          const filteredExit = yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_other"],
          }).pipe(Effect.exit);
          expect(Exit.isFailure(filteredExit)).toBe(true);
        }
      }),
  );

  it.effect("shares one transcript budget across the batch", () =>
    Effect.gen(function* () {
      const filler = JSON.stringify({
        step_index: 0,
        type: "VIEW_FILE",
        status: "DONE",
        content: "x".repeat(1_000),
      });
      const transcript = `${Array.from({ length: 300 }, () => filler).join("\n")}\n`;
      const { profile } = yield* makeProfile({
        transcript,
        steps: (logUri) => [
          [1, 15, plannerStep(["call-a"])],
          [
            2,
            127,
            invokeStep({
              callId: "call-a",
              launches: Array.from({ length: 16 }, () => LAUNCH),
              children: Array.from({ length: 16 }, () => ({ id: CHILD, logUri })),
            }),
          ],
        ],
      });
      const children = yield* read(profile, `${ROOT}:1`);
      expect(children).toHaveLength(16);
      expect(children.every((child) => child.truncated)).toBe(true);
      expect(JSON.stringify(children).length).toBeLessThan(600 * 1024);
    }),
  );

  it.effect(
    "detects unread high-priority inbox wakes and trailing waking SYSTEM_MESSAGE steps",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-pending-reply-" });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(
            profile,
            "antigravity-acp",
            "brain",
            ROOT,
            ".system_generated",
            ...segments,
          );
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const pending = () =>
          readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT });

        // Empty profile or invalid session id fails closed.
        expect(yield* pending()).toBe(false);
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: "../escape" }),
        ).toBe(false);

        // Low-priority unread notices (e.g. cancelled task / server restart) do not wake the agent.
        yield* write(
          ["messages", "low-1.json"],
          JSON.stringify({ id: "low-1", priority: "MESSAGE_PRIORITY_LOW", sender: "system" }),
        );
        expect(yield* pending()).toBe(false);

        // An unread high-priority message indicates a queued wake.
        yield* write(
          ["messages", "high-1.json"],
          JSON.stringify({
            id: "high-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: `${ROOT}/task-1`,
          }),
        );
        expect(yield* pending()).toBe(true);

        // Once marked read in read.json and followed by a completed PLANNER_RESPONSE, nothing is pending.
        yield* write(["messages", "read.json"], JSON.stringify({ "high-1": true }));
        yield* write(
          ["logs", "transcript.jsonl"],
          `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Done." })}\n`,
        );
        expect(yield* pending()).toBe(false);

        // A trailing waking SYSTEM_MESSAGE (even past a >64 KiB prefix) means the reply is in flight.
        const filler = JSON.stringify({
          step_index: 0,
          type: "GENERIC",
          status: "DONE",
          content: "x".repeat(8_000),
        });
        yield* write(
          ["logs", "transcript.jsonl"],
          `${Array.from({ length: 12 }, () => filler).join("\n")}\n${JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "priority=MESSAGE_PRIORITY_HIGH task-2 finished",
          })}\n`,
        );
        expect(yield* pending()).toBe(true);

        // A low-priority-only trailing SYSTEM_MESSAGE does not hold the turn open.
        yield* write(
          ["logs", "transcript.jsonl"],
          `${JSON.stringify({
            step_index: 3,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "priority=MESSAGE_PRIORITY_LOW server restart notice",
          })}\n`,
        );
        expect(yield* pending()).toBe(false);

        // Corrupt read.json while a high-priority wake exists fails closed (error) so retirement is blocked.
        yield* write(["messages", "read.json"], "{not json");
        const corruptReceiptExit = yield* pending().pipe(Effect.exit);
        expect(Exit.isFailure(corruptReceiptExit)).toBe(true);

        // Restore valid read.json so the symlinked-transcript check below isolates transcript validation.
        yield* write(["messages", "read.json"], JSON.stringify({ "high-1": true }));

        // Symlinked transcript fails closed.
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-pending-outside-" });
        const external = path.join(outside, "transcript.jsonl");
        yield* fs.writeFileString(
          external,
          `${JSON.stringify({ step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", content: "priority=MESSAGE_PRIORITY_HIGH" })}\n`,
        );
        const transcriptPath = path.join(
          profile,
          "antigravity-acp",
          "brain",
          ROOT,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        const logsDir = path.dirname(transcriptPath);
        if (symlinksSupported) {
          yield* fs.remove(transcriptPath);
          yield* fs.symlink(external, transcriptPath);
          expect(yield* pending()).toBe(false);
        }
        yield* fs.remove(logsDir, { recursive: true });
        yield* Effect.promise(() => NodeFSP.symlink(outside, logsDir, directorySymlinkType));
        expect(yield* pending()).toBe(false);
      }),
  );

  // regression: Round 4 P1 #2 an inbox with >256 message files must fail closed with
  // AntigravityChildWorkReadError (never false), both with and without corrupt read.json.
  it.effect.each(["without_read_json", "with_corrupt_read_json"] as const)(
    "fails closed when pending-reply inbox exceeds 256 message files (%s)",
    (mode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: `t3-agy-inbox-cap-${mode}-` });
        const messagesDir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          ROOT,
          ".system_generated",
          "messages",
        );
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(messagesDir, "high-unread.json"),
          JSON.stringify({ id: "high-unread", priority: "MESSAGE_PRIORITY_HIGH" }),
        );
        for (let index = 0; index < 256; index += 1) {
          yield* fs.writeFileString(
            path.join(messagesDir, `low-${String(index).padStart(3, "0")}.json`),
            JSON.stringify({ id: `low-${index}`, priority: "MESSAGE_PRIORITY_LOW" }),
          );
        }
        if (mode === "with_corrupt_read_json") {
          yield* fs.writeFileString(path.join(messagesDir, "read.json"), "{truncated");
        }
        const exit = yield* readAntigravityPendingReply({
          profileDirectory: profile,
          sessionId: ROOT,
        }).pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
      }),
  );

  // regression: Round 5 P1 #2 unreadable (EBUSY), oversized (>1 MiB), or malformed unread inbox
  // message files must fail closed with AntigravityChildWorkReadError instead of skipping to false.
  it.effect.each(["ebusy_read_error", "oversized_over_1mib", "malformed_json"] as const)(
    "fails closed when an unread inbox message file cannot be verified (%s)",
    (failureMode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-mf-",
        });
        const messagesDir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          ROOT,
          ".system_generated",
          "messages",
        );
        yield* fs.makeDirectory(messagesDir, { recursive: true });
        const messagePath = path.join(messagesDir, "high-unread.json");
        if (failureMode === "oversized_over_1mib") {
          yield* fs.writeFileString(
            messagePath,
            JSON.stringify({
              id: "high-unread",
              priority: "MESSAGE_PRIORITY_HIGH",
              content: "x".repeat(1_100_000),
            }),
          );
        } else if (failureMode === "malformed_json") {
          yield* fs.writeFileString(messagePath, '{"id":"high-unread","priority":');
        } else {
          yield* fs.writeFileString(
            messagePath,
            JSON.stringify({ id: "high-unread", priority: "MESSAGE_PRIORITY_HIGH" }),
          );
        }

        const lockExclusivelyScoped = (targetPath: string) =>
          Effect.acquireRelease(
            Effect.promise(async () => {
              if (HostProcess.Platform.defaultValue() === "win32") {
                const winLockPath = targetPath.startsWith("\\\\?\\")
                  ? targetPath
                  : `\\\\?\\${targetPath}`;
                const child = NodeChildProcess.spawn(
                  "powershell.exe",
                  [
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "$ErrorActionPreference = 'Stop'; $s = [System.IO.File]::Open($env:T3_LOCK_FILE, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [System.Threading.Thread]::Sleep(60000); $s.Dispose()",
                  ],
                  {
                    env: { ...process.env, T3_LOCK_FILE: winLockPath },
                    stdio: ["ignore", "pipe", "pipe"],
                  },
                );
                await new Promise<void>((resolve, reject) => {
                  let out = "";
                  let err = "";
                  child.stdout.on("data", (chunk: Buffer) => {
                    out += chunk.toString("utf8");
                    if (out.includes("LOCKED")) resolve();
                  });
                  child.stderr.on("data", (chunk: Buffer) => {
                    err += chunk.toString("utf8");
                  });
                  child.once("error", reject);
                  child.once("exit", (code) => {
                    if (!out.includes("LOCKED")) {
                      reject(
                        new Error(`Exclusive lock helper exited early with code ${code}: ${err}`),
                      );
                    }
                  });
                });
                return async () => {
                  await new Promise<void>((resolve) => {
                    if (child.exitCode !== null || child.killed) {
                      resolve();
                      return;
                    }
                    child.once("exit", () => resolve());
                    child.kill();
                  });
                };
              }
              await NodeFSP.chmod(targetPath, 0o000);
              return async () => {
                await NodeFSP.chmod(targetPath, 0o600).catch(() => undefined);
              };
            }),
            (release) => Effect.promise(release),
          );

        if (failureMode === "ebusy_read_error") {
          yield* lockExclusivelyScoped(messagePath);
        }
        const exit = yield* readAntigravityPendingReply({
          profileDirectory: profile,
          sessionId: ROOT,
        }).pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
      }),
  );
});

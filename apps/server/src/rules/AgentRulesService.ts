import {
  AGENT_RULE_MAX_BYTES,
  AgentRuleError,
  type AgentRuleFileName,
  type AgentRuleProvider,
  type AgentRuleTarget,
  type GlobalAgentRuleCoordinate,
  type GlobalAgentRuleSummary,
  type GlobalAgentRuleTarget,
  type ListAgentRulesInput,
  type ListAgentRulesResult,
  PROJECT_AGENT_RULE_FILES,
  type ProjectAgentRuleFileSummary,
  type ProjectAgentRuleGroup,
  type ReadAgentRuleInput,
  type ReadAgentRuleResult,
  type SyncGlobalAgentRulesInput,
  type SyncGlobalAgentRulesResult,
  type WriteAgentRuleInput,
  type WriteAgentRuleResult,
  isAllowedGlobalAgentRule,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";

const CANONICAL_GLOBAL_RULE_COORDINATES: ReadonlyArray<GlobalAgentRuleCoordinate> = [
  { provider: "codex", file: "AGENTS.md" },
  { provider: "antigravity", file: "AGENTS.md" },
  { provider: "antigravity", file: "GEMINI.md" },
  { provider: "claudeAgent", file: "CLAUDE.md" },
];

const CODEX_OVERRIDE_FILE = "AGENTS.override.md";
const MAX_SYMLINK_HOPS = 16;
const WINDOWS_RENAME_RETRY_DELAYS_MS = [30, 80, 150] as const;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");

function isWindowsTransientRenameError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    if ("reason" in error) {
      const reason = (error as { readonly reason?: { readonly _tag?: unknown } }).reason;
      if (reason?._tag === "Busy" || reason?._tag === "PermissionDenied") {
        return true;
      }
    }
    if ("code" in error) {
      const code = (error as { readonly code?: unknown }).code;
      if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
        return true;
      }
    }
    if (
      "cause" in error &&
      isWindowsTransientRenameError((error as { readonly cause?: unknown }).cause)
    ) {
      return true;
    }
  }
  return /\b(?:EBUSY|EPERM|EACCES)\b/i.test(String(error));
}

function normalizeAgentRuleContentForHash(content: string): string {
  return content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function countRuleLines(content: string): number {
  const normalized = normalizeAgentRuleContentForHash(content);
  if (normalized.length === 0) return 0;
  const withoutTrailingNewline = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return withoutTrailingNewline.length === 0 ? 1 : withoutTrailingNewline.split("\n").length;
}

function isAgentsPointerContent(file: AgentRuleFileName, content: string): boolean {
  return file === "CLAUDE.md" && content.trim() === "@AGENTS.md";
}

function formatTargetLabel(target: AgentRuleTarget): string {
  return target.scope === "global"
    ? `${target.provider}/${target.file}`
    : `project:${target.projectId}/${target.file}`;
}

function readEnvironmentVariable(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") {
    const value = environment[name]?.trim();
    return value ? value : undefined;
  }
  const expected = name.toUpperCase();
  for (const [key, raw] of Object.entries(environment)) {
    if (key.toUpperCase() === expected) {
      const value = raw?.trim();
      if (value) return value;
    }
  }
  return undefined;
}

function isStrictlyInsideRoot(
  path: Path.Path,
  platform: NodeJS.Platform,
  resolvedRoot: string,
  resolvedCandidate: string,
): boolean {
  const normalizedRoot = path.resolve(resolvedRoot);
  const normalizedCandidate = path.resolve(resolvedCandidate);
  const rootForCompare = platform === "win32" ? normalizedRoot.toLowerCase() : normalizedRoot;
  const candidateForCompare =
    platform === "win32" ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  const relative = path.relative(rootForCompare, candidateForCompare);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !relative.startsWith("../") &&
    !path.isAbsolute(relative)
  );
}

function formatFileMtime(mtime: Option.Option<Date>): string | null {
  return Option.isSome(mtime) ? DateTime.formatIso(DateTime.fromDateUnsafe(mtime.value)) : null;
}

export class AgentRulesService extends Context.Service<
  AgentRulesService,
  {
    readonly listRules: (
      input: ListAgentRulesInput,
    ) => Effect.Effect<ListAgentRulesResult, AgentRuleError>;
    readonly readRule: (
      input: ReadAgentRuleInput,
    ) => Effect.Effect<ReadAgentRuleResult, AgentRuleError>;
    readonly writeRule: (
      input: WriteAgentRuleInput,
    ) => Effect.Effect<WriteAgentRuleResult, AgentRuleError>;
    readonly syncGlobalRules: (
      input: SyncGlobalAgentRulesInput,
    ) => Effect.Effect<SyncGlobalAgentRulesResult, AgentRuleError>;
  }
>()("t3/rules/AgentRulesService") {}

interface InspectedRuleFile {
  readonly exists: boolean;
  readonly directPath: string;
  readonly readPath: string;
  readonly sizeBytes: number;
  readonly updatedAt: string | null;
  readonly mode: number | null;
}

interface ResolvedTargetLocation {
  readonly targetLabel: string;
  readonly baseDir: string;
  readonly fileName: AgentRuleFileName;
  readonly displayPath: string;
  readonly allowCreateDir: boolean;
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const projectStore = yield* ProjectStore.ProjectStoreV2;

  const pathLocks = new Map<string, Semaphore.Semaphore>();
  const pathLocksGuard = yield* Semaphore.make(1);
  let stagingNonce = 0;

  const getPathSemaphore = (key: string): Effect.Effect<Semaphore.Semaphore> =>
    pathLocksGuard.withPermits(1)(
      Effect.gen(function* () {
        let existing = pathLocks.get(key);
        if (existing === undefined) {
          existing = yield* Semaphore.make(1);
          pathLocks.set(key, existing);
        }
        return existing;
      }),
    );

  // Always acquire multi-target locks in deterministic sorted order to prevent deadlocks.
  const withPathLocks = <A, E, R>(
    rawKeys: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    const sortedUniqueKeys = [...new Set(rawKeys)].sort();
    const acquireNext = (index: number): Effect.Effect<A, E, R> => {
      const key = sortedUniqueKeys[index];
      if (key === undefined) {
        return effect;
      }
      return getPathSemaphore(key).pipe(
        Effect.flatMap((semaphore) => semaphore.withPermits(1)(acquireNext(index + 1))),
      );
    };
    return acquireNext(0);
  };

  const computeContentHash = Effect.fnUntraced(function* (
    content: string,
    targetLabel: string,
  ): Effect.fn.Return<string, AgentRuleError> {
    const normalized = normalizeAgentRuleContentForHash(content);
    const bytes = yield* digest
      .digest(Digest.sha256, utf8Encoder.encode(normalized))
      .pipe(
        Effect.mapError((cause) => new AgentRuleError({ code: "io-failed", targetLabel, cause })),
      );
    return Hex.encode(bytes);
  });

  const resolveUserHome = Effect.fnUntraced(function* () {
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    return {
      platform,
      environment,
      userHome: resolveAntigravityUserHome(platform, environment, homeDirectory),
    };
  });

  const resolveGlobalProviderDir = Effect.fnUntraced(function* (provider: AgentRuleProvider) {
    const { platform, environment, userHome } = yield* resolveUserHome();
    switch (provider) {
      case "codex": {
        const override = readEnvironmentVariable(environment, "CODEX_HOME", platform);
        return override
          ? path.resolve(expandHomePath(override, userHome))
          : path.join(userHome, ".codex");
      }
      case "antigravity":
        return path.join(userHome, ".gemini");
      case "claudeAgent": {
        const override = readEnvironmentVariable(environment, "CLAUDE_CONFIG_DIR", platform);
        return override
          ? path.resolve(expandHomePath(override, userHome))
          : path.join(userHome, ".claude");
      }
    }
  });

  // Canonicalize the nearest existing ancestor so lock keys stay identical before and after mkdir.
  const computeLockKey = Effect.fnUntraced(function* (
    baseDir: string,
    fileName: AgentRuleFileName,
  ): Effect.fn.Return<string> {
    const platform = yield* HostProcess.Platform;
    const resolvedBase = path.resolve(baseDir);
    const trailingSegments: string[] = [];
    let current = resolvedBase;
    let canonicalDir = resolvedBase;

    while (true) {
      const real = yield* fileSystem.realPath(current).pipe(
        Effect.asSome,
        Effect.orElseSucceed(() => Option.none<string>()),
      );
      if (Option.isSome(real)) {
        canonicalDir = path.resolve(real.value, ...trailingSegments);
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      trailingSegments.unshift(path.basename(current));
      current = parent;
    }

    const fullPath = path.join(canonicalDir, fileName);
    return platform === "win32" ? fullPath.toLowerCase() : fullPath;
  });

  const assertNoDanglingSymlinkInMissingDir = Effect.fnUntraced(function* (
    baseDir: string,
    targetLabel: string,
  ): Effect.fn.Return<void, AgentRuleError> {
    const resolvedBase = path.resolve(baseDir);
    const trailingSegments: string[] = [];
    let current = resolvedBase;
    let existingAncestor: string | null = null;

    while (true) {
      const real = yield* fileSystem.realPath(current).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeedNone
              : Effect.fail(new AgentRuleError({ code: "io-failed", targetLabel, cause })),
        }),
      );
      if (Option.isSome(real)) {
        existingAncestor = real.value;
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      trailingSegments.unshift(path.basename(current));
      current = parent;
    }

    if (existingAncestor !== null && trailingSegments.length > 0) {
      const firstMissingEntry = path.join(existingAncestor, trailingSegments[0]!);
      const isDanglingLink = yield* fileSystem.readLink(firstMissingEntry).pipe(
        Effect.as(true),
        Effect.catchTags({
          PlatformError: () => Effect.succeed(false),
        }),
      );
      if (isDanglingLink) {
        return yield* new AgentRuleError({ code: "path-escape", targetLabel });
      }
    }
  });

  const resolveExistingRoot = Effect.fnUntraced(function* (
    baseDir: string,
    targetLabel: string,
    missingCode: "project-root-missing" | null,
  ): Effect.fn.Return<string | null, AgentRuleError> {
    const resolved = yield* fileSystem.realPath(baseDir).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeedNone
            : Effect.fail(new AgentRuleError({ code: "io-failed", targetLabel, cause })),
      }),
    );
    if (Option.isNone(resolved)) {
      yield* assertNoDanglingSymlinkInMissingDir(baseDir, targetLabel);
      if (missingCode !== null) {
        return yield* new AgentRuleError({ code: missingCode, targetLabel });
      }
      return null;
    }
    const stat = yield* fileSystem.stat(resolved.value).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : Effect.fail(new AgentRuleError({ code: "io-failed", targetLabel, cause })),
      }),
    );
    if (stat === null) {
      if (missingCode !== null) {
        return yield* new AgentRuleError({ code: missingCode, targetLabel });
      }
      return null;
    }
    if (stat.type !== "Directory") {
      return yield* new AgentRuleError({
        code: missingCode ?? "not-a-file",
        targetLabel,
      });
    }
    return resolved.value;
  });

  // Walk every segment from the canonicalized root downwards so multi-hop and dangling symlinks
  // cannot escape the allowed root through intermediate directories or non-existent targets.
  const verifyPathWithinRoot: (
    resolvedRoot: string,
    candidatePath: string,
    targetLabel: string,
    remainingHops: number,
  ) => Effect.Effect<void, AgentRuleError> = Effect.fnUntraced(function* (
    resolvedRoot: string,
    candidatePath: string,
    targetLabel: string,
    remainingHops: number,
  ): Effect.fn.Return<void, AgentRuleError> {
    const platform = yield* HostProcess.Platform;
    if (!isStrictlyInsideRoot(path, platform, resolvedRoot, candidatePath)) {
      return yield* new AgentRuleError({ code: "path-escape", targetLabel });
    }
    const relative = path.relative(path.resolve(resolvedRoot), path.resolve(candidatePath));
    const segments = relative.split(/[\\/]+/).filter((segment) => segment.length > 0);
    let current = path.resolve(resolvedRoot);
    for (const segment of segments) {
      current = path.join(current, segment);
      const linkTarget = yield* fileSystem.readLink(current).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: () => Effect.succeedNone,
        }),
      );
      if (Option.isSome(linkTarget)) {
        if (remainingHops <= 0) {
          return yield* new AgentRuleError({ code: "path-escape", targetLabel });
        }
        const nextTarget = path.resolve(path.dirname(current), linkTarget.value);
        if (!isStrictlyInsideRoot(path, platform, resolvedRoot, nextTarget)) {
          return yield* new AgentRuleError({ code: "path-escape", targetLabel });
        }
        const resolvedHop = yield* fileSystem.realPath(current).pipe(
          Effect.asSome,
          Effect.catchTags({
            PlatformError: (cause) =>
              cause.reason._tag === "NotFound"
                ? Effect.succeedNone
                : Effect.fail(new AgentRuleError({ code: "io-failed", targetLabel, cause })),
          }),
        );
        if (
          Option.isNone(resolvedHop) ||
          !isStrictlyInsideRoot(path, platform, resolvedRoot, resolvedHop.value)
        ) {
          return yield* new AgentRuleError({ code: "path-escape", targetLabel });
        }
        yield* verifyPathWithinRoot(resolvedRoot, nextTarget, targetLabel, remainingHops - 1);
        current = resolvedHop.value;
      }
    }
  });

  const inspectFileInRoot = Effect.fnUntraced(function* (
    resolvedRoot: string,
    fileName: string,
    targetLabel: string,
    options?: { readonly forWrite?: boolean },
  ): Effect.fn.Return<InspectedRuleFile, AgentRuleError> {
    const platform = yield* HostProcess.Platform;
    const directPath = path.join(resolvedRoot, fileName);

    const directLink = yield* fileSystem.readLink(directPath).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: () => Effect.succeedNone,
      }),
    );
    if (Option.isSome(directLink)) {
      // Never write through a symlink target; reads only allow non-dangling symlinks staying inside root.
      if (options?.forWrite === true) {
        return yield* new AgentRuleError({ code: "path-escape", targetLabel });
      }
      yield* verifyPathWithinRoot(resolvedRoot, directPath, targetLabel, MAX_SYMLINK_HOPS);
    }

    const stat = yield* fileSystem.stat(directPath).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeedNone
            : Effect.fail(new AgentRuleError({ code: "io-failed", targetLabel, cause })),
      }),
    );
    if (Option.isNone(stat)) {
      return {
        exists: false,
        directPath,
        readPath: directPath,
        sizeBytes: 0,
        updatedAt: null,
        mode: null,
      };
    }

    const realTarget = yield* fileSystem
      .realPath(directPath)
      .pipe(
        Effect.mapError((cause) => new AgentRuleError({ code: "io-failed", targetLabel, cause })),
      );
    if (!isStrictlyInsideRoot(path, platform, resolvedRoot, realTarget)) {
      return yield* new AgentRuleError({ code: "path-escape", targetLabel });
    }
    if (stat.value.type !== "File") {
      return yield* new AgentRuleError({ code: "not-a-file", targetLabel });
    }

    return {
      exists: true,
      directPath,
      readPath: realTarget,
      sizeBytes: Number(stat.value.size),
      updatedAt: formatFileMtime(stat.value.mtime),
      mode: typeof stat.value.mode === "number" ? stat.value.mode & 0o777 : null,
    };
  });

  const readBoundedFileBytes = Effect.fnUntraced(function* (
    inspected: InspectedRuleFile,
    targetLabel: string,
  ): Effect.fn.Return<
    { readonly bytes: Uint8Array; readonly content: string; readonly sizeBytes: number },
    AgentRuleError
  > {
    if (inspected.sizeBytes > AGENT_RULE_MAX_BYTES) {
      return yield* new AgentRuleError({
        code: "file-too-large",
        targetLabel,
        sizeBytes: inspected.sizeBytes,
        maxBytes: AGENT_RULE_MAX_BYTES,
      });
    }
    const rawBytes = yield* fileSystem
      .readFile(inspected.readPath)
      .pipe(
        Effect.mapError((cause) => new AgentRuleError({ code: "io-failed", targetLabel, cause })),
      );
    if (rawBytes.byteLength > AGENT_RULE_MAX_BYTES) {
      return yield* new AgentRuleError({
        code: "file-too-large",
        targetLabel,
        sizeBytes: rawBytes.byteLength,
        maxBytes: AGENT_RULE_MAX_BYTES,
      });
    }
    return {
      bytes: rawBytes,
      content: utf8Decoder.decode(rawBytes),
      sizeBytes: rawBytes.byteLength,
    };
  });

  const verifyExpectedContentHash = Effect.fnUntraced(function* (
    inspected: InspectedRuleFile,
    expectedContentHash: string | null | undefined,
    targetLabel: string,
  ): Effect.fn.Return<void, AgentRuleError> {
    if (expectedContentHash === undefined) {
      return;
    }
    if (expectedContentHash === null) {
      if (inspected.exists) {
        return yield* new AgentRuleError({
          code: "conflict",
          targetLabel,
        });
      }
      return;
    }
    if (!inspected.exists || inspected.sizeBytes > AGENT_RULE_MAX_BYTES) {
      return yield* new AgentRuleError({
        code: "conflict",
        targetLabel,
      });
    }
    const currentLoaded = yield* readBoundedFileBytes(inspected, targetLabel);
    const currentHash = yield* computeContentHash(currentLoaded.content, targetLabel);
    if (currentHash !== expectedContentHash) {
      return yield* new AgentRuleError({
        code: "conflict",
        targetLabel,
      });
    }
  });

  // Stage in an exclusive sibling temp file so writes never follow a symlink or expose partial bytes.
  // createExclusive publishes via hard-link so concurrent targets fail atomically with AlreadyExists.
  const writeBytesAtomicNoFollow = Effect.fnUntraced(function* (
    resolvedRoot: string,
    fileName: string,
    directPath: string,
    bytes: Uint8Array,
    targetLabel: string,
    options?: {
      readonly onCommitted?: () => void;
      readonly createExclusive?: boolean;
      readonly expectedContentHash?: string | null;
    },
  ): Effect.fn.Return<void, AgentRuleError> {
    // Re-verify immediately before staging/publish that directPath is not a symlink or directory.
    const current = yield* inspectFileInRoot(resolvedRoot, fileName, targetLabel, {
      forWrite: true,
    });
    const platform = yield* HostProcess.Platform;

    if (options?.createExclusive === true && current.exists) {
      return yield* new AgentRuleError({
        code: "sync-overwrite-blocked",
        targetLabel,
        conflictingTargets: [targetLabel],
      });
    }

    if (options?.expectedContentHash === null && current.exists) {
      return yield* new AgentRuleError({
        code: "conflict",
        targetLabel,
      });
    }

    const targetMode =
      options?.createExclusive === true
        ? 0o600
        : current.exists && current.mode !== null
          ? current.mode
          : 0o600;

    const nowMillis = DateTime.toEpochMillis(yield* DateTime.now);
    stagingNonce += 1;
    const stagingPath = path.join(resolvedRoot, `.${fileName}.t3-tmp-${nowMillis}-${stagingNonce}`);

    if (options?.createExclusive === true) {
      yield* fileSystem.writeFile(stagingPath, bytes, { flag: "wx", mode: targetMode }).pipe(
        Effect.andThen(
          platform === "win32" ? Effect.void : fileSystem.chmod(stagingPath, targetMode),
        ),
        Effect.mapError((cause) => new AgentRuleError({ code: "io-failed", targetLabel, cause })),
        Effect.andThen(
          // Keep atomic hard-link publish and caller's commit callback uninterruptible so interruption cannot split them.
          Effect.uninterruptible(
            fileSystem.link(stagingPath, directPath).pipe(
              Effect.tap(() => Effect.sync(() => options?.onCommitted?.())),
              Effect.catchTags({
                PlatformError: (cause) =>
                  cause.reason._tag === "AlreadyExists"
                    ? Effect.fail(
                        new AgentRuleError({
                          code: "sync-overwrite-blocked",
                          targetLabel,
                          conflictingTargets: [targetLabel],
                        }),
                      )
                    : Effect.fail(new AgentRuleError({ code: "io-failed", targetLabel, cause })),
              }),
            ),
          ),
        ),
        // Always unlink stagingPath whether link succeeded, failed, or was interrupted.
        Effect.ensuring(fileSystem.remove(stagingPath, { force: true }).pipe(Effect.ignore)),
      );
      return;
    }

    const commitRenameWithRetry = Effect.fnUntraced(function* () {
      for (let attempt = 0; ; attempt += 1) {
        if (attempt > 0) {
          const reinspected = yield* inspectFileInRoot(resolvedRoot, fileName, targetLabel, {
            forWrite: true,
          });
          yield* verifyExpectedContentHash(reinspected, options?.expectedContentHash, targetLabel);
        }
        const result = yield* Effect.uninterruptible(
          fileSystem
            .rename(stagingPath, directPath)
            .pipe(Effect.tap(() => Effect.sync(() => options?.onCommitted?.()))),
        ).pipe(Effect.result);
        if (result._tag === "Success") {
          return;
        }
        const delayMs = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
        if (
          platform === "win32" &&
          delayMs !== undefined &&
          isWindowsTransientRenameError(result.failure)
        ) {
          yield* Effect.sleep(delayMs);
          continue;
        }
        return yield* new AgentRuleError({
          code: "io-failed",
          targetLabel,
          cause: result.failure,
        });
      }
    });

    yield* fileSystem.writeFile(stagingPath, bytes, { flag: "wx", mode: targetMode }).pipe(
      Effect.andThen(
        platform === "win32" ? Effect.void : fileSystem.chmod(stagingPath, targetMode),
      ),
      Effect.mapError((cause) => new AgentRuleError({ code: "io-failed", targetLabel, cause })),
      Effect.andThen(commitRenameWithRetry()),
      Effect.onExit((exit) =>
        Exit.isFailure(exit)
          ? fileSystem.remove(stagingPath, { force: true }).pipe(Effect.ignore)
          : Effect.void,
      ),
    );
  });

  const resolveTargetLocation = Effect.fnUntraced(function* (
    target: AgentRuleTarget,
  ): Effect.fn.Return<ResolvedTargetLocation, AgentRuleError> {
    const targetLabel = formatTargetLabel(target);
    if (target.scope === "global") {
      if (!isAllowedGlobalAgentRule(target.provider, target.file)) {
        return yield* new AgentRuleError({ code: "invalid-target", targetLabel });
      }
      const baseDir = yield* resolveGlobalProviderDir(target.provider);
      return {
        targetLabel,
        baseDir,
        fileName: target.file,
        displayPath: path.join(baseDir, target.file),
        allowCreateDir: true,
      };
    }

    const project = yield* projectStore
      .get(target.projectId)
      .pipe(
        Effect.mapError((cause) => new AgentRuleError({ code: "io-failed", targetLabel, cause })),
      );
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* new AgentRuleError({ code: "project-not-found", targetLabel });
    }
    const { userHome } = yield* resolveUserHome();
    const baseDir = path.resolve(expandHomePath(project.value.workspaceRoot.trim(), userHome));
    return {
      targetLabel,
      baseDir,
      fileName: target.file,
      displayPath: path.join(baseDir, target.file),
      allowCreateDir: false,
    };
  });

  const summarizeGlobalCoordinate = Effect.fnUntraced(function* (
    coord: GlobalAgentRuleCoordinate,
  ): Effect.fn.Return<GlobalAgentRuleSummary, AgentRuleError> {
    const targetLabel = `${coord.provider}/${coord.file}`;
    const baseDir = yield* resolveGlobalProviderDir(coord.provider);
    const displayPath = path.join(baseDir, coord.file);
    const resolvedRoot = yield* resolveExistingRoot(baseDir, targetLabel, null).pipe(
      Effect.orElseSucceed(() => null),
    );
    const hasOverride =
      coord.provider === "codex"
        ? resolvedRoot === null
          ? false
          : yield* inspectFileInRoot(
              resolvedRoot,
              CODEX_OVERRIDE_FILE,
              `${coord.provider}/${CODEX_OVERRIDE_FILE}`,
            ).pipe(
              Effect.map((info) => info.exists),
              Effect.orElseSucceed(() => false),
            )
        : undefined;

    if (resolvedRoot === null) {
      return {
        provider: coord.provider,
        file: coord.file,
        displayPath,
        exists: false,
        sizeBytes: 0,
        lineCount: 0,
        updatedAt: null,
        contentHash: null,
        ...(hasOverride === undefined ? {} : { hasOverride }),
      };
    }

    const inspected = yield* inspectFileInRoot(resolvedRoot, coord.file, targetLabel).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (inspected === null || !inspected.exists) {
      return {
        provider: coord.provider,
        file: coord.file,
        displayPath,
        exists: false,
        sizeBytes: 0,
        lineCount: 0,
        updatedAt: null,
        contentHash: null,
        ...(hasOverride === undefined ? {} : { hasOverride }),
      };
    }

    if (inspected.sizeBytes > AGENT_RULE_MAX_BYTES) {
      return {
        provider: coord.provider,
        file: coord.file,
        displayPath,
        exists: true,
        sizeBytes: inspected.sizeBytes,
        lineCount: 0,
        updatedAt: inspected.updatedAt,
        contentHash: null,
        ...(hasOverride === undefined ? {} : { hasOverride }),
      };
    }

    const loaded = yield* readBoundedFileBytes(inspected, targetLabel).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (loaded === null) {
      return {
        provider: coord.provider,
        file: coord.file,
        displayPath,
        exists: true,
        sizeBytes: inspected.sizeBytes,
        lineCount: 0,
        updatedAt: inspected.updatedAt,
        contentHash: null,
        ...(hasOverride === undefined ? {} : { hasOverride }),
      };
    }

    const contentHash = yield* computeContentHash(loaded.content, targetLabel);
    return {
      provider: coord.provider,
      file: coord.file,
      displayPath,
      exists: true,
      sizeBytes: loaded.sizeBytes,
      lineCount: countRuleLines(loaded.content),
      updatedAt: inspected.updatedAt,
      contentHash,
      ...(hasOverride === undefined ? {} : { hasOverride }),
    };
  });

  const summarizeProjectFile = Effect.fnUntraced(function* (
    resolvedRoot: string | null,
    projectId: string,
    file: AgentRuleFileName,
  ): Effect.fn.Return<ProjectAgentRuleFileSummary, AgentRuleError> {
    if (resolvedRoot === null) {
      return {
        file,
        exists: false,
        sizeBytes: 0,
        lineCount: 0,
        updatedAt: null,
        contentHash: null,
        isAgentsPointer: false,
      };
    }
    const targetLabel = `project:${projectId}/${file}`;
    const inspected = yield* inspectFileInRoot(resolvedRoot, file, targetLabel).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (inspected === null || !inspected.exists) {
      return {
        file,
        exists: false,
        sizeBytes: 0,
        lineCount: 0,
        updatedAt: null,
        contentHash: null,
        isAgentsPointer: false,
      };
    }
    if (inspected.sizeBytes > AGENT_RULE_MAX_BYTES) {
      return {
        file,
        exists: true,
        sizeBytes: inspected.sizeBytes,
        lineCount: 0,
        updatedAt: inspected.updatedAt,
        contentHash: null,
        isAgentsPointer: false,
      };
    }
    const loaded = yield* readBoundedFileBytes(inspected, targetLabel).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (loaded === null) {
      return {
        file,
        exists: true,
        sizeBytes: inspected.sizeBytes,
        lineCount: 0,
        updatedAt: inspected.updatedAt,
        contentHash: null,
        isAgentsPointer: false,
      };
    }
    const contentHash = yield* computeContentHash(loaded.content, targetLabel);
    return {
      file,
      exists: true,
      sizeBytes: loaded.sizeBytes,
      lineCount: countRuleLines(loaded.content),
      updatedAt: inspected.updatedAt,
      contentHash,
      isAgentsPointer: isAgentsPointerContent(file, loaded.content),
    };
  });

  const readRuleAtLocation = Effect.fnUntraced(function* (
    target: AgentRuleTarget,
    location: ResolvedTargetLocation,
  ): Effect.fn.Return<ReadAgentRuleResult, AgentRuleError> {
    const resolvedRoot = yield* resolveExistingRoot(
      location.baseDir,
      location.targetLabel,
      location.allowCreateDir ? null : "project-root-missing",
    );
    if (resolvedRoot === null) {
      return {
        target,
        displayPath: location.displayPath,
        exists: false,
        content: "",
        sizeBytes: 0,
        lineCount: 0,
        updatedAt: null,
        contentHash: null,
      };
    }

    const inspected = yield* inspectFileInRoot(
      resolvedRoot,
      location.fileName,
      location.targetLabel,
    );
    if (!inspected.exists) {
      return {
        target,
        displayPath: location.displayPath,
        exists: false,
        content: "",
        sizeBytes: 0,
        lineCount: 0,
        updatedAt: null,
        contentHash: null,
      };
    }

    const loaded = yield* readBoundedFileBytes(inspected, location.targetLabel);
    const contentHash = yield* computeContentHash(loaded.content, location.targetLabel);
    return {
      target,
      displayPath: location.displayPath,
      exists: true,
      content: loaded.content,
      sizeBytes: loaded.sizeBytes,
      lineCount: countRuleLines(loaded.content),
      updatedAt: inspected.updatedAt,
      contentHash,
    };
  });

  const writeRuleAtLocationUnlocked = Effect.fnUntraced(function* (
    input: WriteAgentRuleInput,
    location: ResolvedTargetLocation,
    options?: {
      readonly onCommitted?: () => void;
      readonly createExclusive?: boolean;
    },
  ): Effect.fn.Return<WriteAgentRuleResult, AgentRuleError> {
    const payloadBytes = utf8Encoder.encode(input.content);
    if (payloadBytes.byteLength > AGENT_RULE_MAX_BYTES) {
      return yield* new AgentRuleError({
        code: "file-too-large",
        targetLabel: location.targetLabel,
        sizeBytes: payloadBytes.byteLength,
        maxBytes: AGENT_RULE_MAX_BYTES,
      });
    }

    let resolvedRoot = yield* resolveExistingRoot(
      location.baseDir,
      location.targetLabel,
      location.allowCreateDir ? null : "project-root-missing",
    );

    if (resolvedRoot === null) {
      // Only global provider directories reach here; validate expectedContentHash before creating dirs.
      if (typeof input.expectedContentHash === "string") {
        return yield* new AgentRuleError({ code: "conflict", targetLabel: location.targetLabel });
      }
      yield* fileSystem
        .makeDirectory(location.baseDir, { recursive: true })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AgentRuleError({ code: "io-failed", targetLabel: location.targetLabel, cause }),
          ),
        );
      resolvedRoot = yield* resolveExistingRoot(location.baseDir, location.targetLabel, null);
      if (resolvedRoot === null) {
        return yield* new AgentRuleError({
          code: "io-failed",
          targetLabel: location.targetLabel,
        });
      }
    }

    const inspected = yield* inspectFileInRoot(
      resolvedRoot,
      location.fileName,
      location.targetLabel,
      { forWrite: true },
    );

    yield* verifyExpectedContentHash(inspected, input.expectedContentHash, location.targetLabel);

    if (options?.createExclusive === true && inspected.exists) {
      return yield* new AgentRuleError({
        code: "sync-overwrite-blocked",
        targetLabel: location.targetLabel,
        conflictingTargets: [location.targetLabel],
      });
    }

    yield* writeBytesAtomicNoFollow(
      resolvedRoot,
      location.fileName,
      inspected.directPath,
      payloadBytes,
      location.targetLabel,
      {
        ...(options?.onCommitted === undefined ? {} : { onCommitted: options.onCommitted }),
        ...(options?.createExclusive === true ? { createExclusive: true } : {}),
        ...(input.expectedContentHash === undefined
          ? {}
          : { expectedContentHash: input.expectedContentHash }),
      },
    );

    const writtenStat = yield* fileSystem
      .stat(inspected.directPath)
      .pipe(
        Effect.mapError(
          (cause) =>
            new AgentRuleError({ code: "io-failed", targetLabel: location.targetLabel, cause }),
        ),
      );
    const updatedAt = formatFileMtime(writtenStat.mtime) ?? DateTime.formatIso(yield* DateTime.now);
    const contentHash = yield* computeContentHash(input.content, location.targetLabel);

    return {
      target: input.target,
      displayPath: location.displayPath,
      exists: true as const,
      sizeBytes: payloadBytes.byteLength,
      lineCount: countRuleLines(input.content),
      updatedAt,
      contentHash,
    };
  });

  const listRules: AgentRulesService["Service"]["listRules"] = Effect.fn(
    "AgentRulesService.listRules",
  )(function* (input) {
    const globalRules = yield* Effect.forEach(
      CANONICAL_GLOBAL_RULE_COORDINATES,
      summarizeGlobalCoordinate,
      { concurrency: 4 },
    );

    const projectRows = yield* projectStore
      .list()
      .pipe(Effect.mapError((cause) => new AgentRuleError({ code: "io-failed", cause })));
    const visibleProjects =
      input.includeArchived === true
        ? projectRows
        : projectRows.filter((row) => row.archivedAt === null);

    const { userHome } = yield* resolveUserHome();
    const projectRules = yield* Effect.forEach(
      visibleProjects,
      Effect.fnUntraced(function* (project): Effect.fn.Return<
        ProjectAgentRuleGroup,
        AgentRuleError
      > {
        const workspaceRoot = path.resolve(expandHomePath(project.workspaceRoot.trim(), userHome));
        const resolvedRoot = yield* resolveExistingRoot(
          workspaceRoot,
          `project:${project.projectId}`,
          null,
        ).pipe(Effect.orElseSucceed(() => null));
        const files = yield* Effect.forEach(
          PROJECT_AGENT_RULE_FILES,
          (file) => summarizeProjectFile(resolvedRoot, project.projectId, file),
          { concurrency: 3 },
        );
        return {
          projectId: project.projectId,
          projectTitle: project.title,
          workspaceRoot,
          archived: project.archivedAt !== null,
          files,
        };
      }),
      { concurrency: 8 },
    );

    return {
      globalRules,
      projectRules,
    };
  });

  const readRule: AgentRulesService["Service"]["readRule"] = Effect.fn(
    "AgentRulesService.readRule",
  )(function* (input) {
    const location = yield* resolveTargetLocation(input.target);
    return yield* readRuleAtLocation(input.target, location);
  });

  const writeRule: AgentRulesService["Service"]["writeRule"] = Effect.fn(
    "AgentRulesService.writeRule",
  )(function* (input) {
    const location = yield* resolveTargetLocation(input.target);
    const lockKey = yield* computeLockKey(location.baseDir, location.fileName);
    return yield* withPathLocks([lockKey], writeRuleAtLocationUnlocked(input, location));
  });

  const syncGlobalRules: AgentRulesService["Service"]["syncGlobalRules"] = Effect.fn(
    "AgentRulesService.syncGlobalRules",
  )(function* (input) {
    const sourceLabel = `${input.sourceProvider}/${input.sourceFile}`;
    if (!isAllowedGlobalAgentRule(input.sourceProvider, input.sourceFile)) {
      return yield* new AgentRuleError({ code: "invalid-target", targetLabel: sourceLabel });
    }
    if (input.targets.length === 0) {
      return yield* new AgentRuleError({ code: "invalid-target", targetLabel: "targets" });
    }

    const dedupedTargets: GlobalAgentRuleCoordinate[] = [];
    const seen = new Set<string>();
    for (const target of input.targets) {
      const label = `${target.provider}/${target.file}`;
      if (!isAllowedGlobalAgentRule(target.provider, target.file)) {
        return yield* new AgentRuleError({ code: "invalid-target", targetLabel: label });
      }
      if (target.provider === input.sourceProvider && target.file === input.sourceFile) {
        return yield* new AgentRuleError({ code: "invalid-target", targetLabel: label });
      }
      if (!seen.has(label)) {
        seen.add(label);
        dedupedTargets.push(target);
      }
    }

    const sourceTarget = {
      scope: "global" as const,
      provider: input.sourceProvider,
      file: input.sourceFile,
    };
    const sourceLocation = yield* resolveTargetLocation(sourceTarget);
    const targetLocations = yield* Effect.forEach(dedupedTargets, (target) =>
      resolveTargetLocation({ scope: "global", provider: target.provider, file: target.file }),
    );

    const lockKeys = yield* Effect.forEach([sourceLocation, ...targetLocations], (location) =>
      computeLockKey(location.baseDir, location.fileName),
    );

    return yield* withPathLocks(
      lockKeys,
      Effect.gen(function* () {
        const sourceData = yield* readRuleAtLocation(sourceTarget, sourceLocation);
        if (
          !sourceData.exists ||
          sourceData.content.trim().length === 0 ||
          !sourceData.contentHash
        ) {
          return yield* new AgentRuleError({ code: "source-empty", targetLabel: sourceLabel });
        }

        // Strict all-target preflight before writing any byte: reject path escapes, oversized targets,
        // or any differing existing targets (including empty files when overwriteNonEmpty is not true)
        // with zero disk writes. Under overwriteNonEmpty !== true, we never execute an overwriting rename.
        type SyncTargetAction = "create" | "skip-identical" | "overwrite";
        const conflictingTargets: string[] = [];
        const targetActions: SyncTargetAction[] = [];
        for (let index = 0; index < dedupedTargets.length; index += 1) {
          const target = dedupedTargets[index]!;
          const location = targetLocations[index]!;
          const resolvedRoot = yield* resolveExistingRoot(
            location.baseDir,
            location.targetLabel,
            null,
          );
          if (resolvedRoot === null) {
            targetActions.push(input.overwriteNonEmpty === true ? "overwrite" : "create");
            continue;
          }
          const inspected = yield* inspectFileInRoot(
            resolvedRoot,
            target.file,
            location.targetLabel,
            { forWrite: true },
          );
          if (!inspected.exists) {
            targetActions.push(input.overwriteNonEmpty === true ? "overwrite" : "create");
            continue;
          }
          if (inspected.sizeBytes > AGENT_RULE_MAX_BYTES) {
            return yield* new AgentRuleError({
              code: "file-too-large",
              targetLabel: location.targetLabel,
              sizeBytes: inspected.sizeBytes,
              maxBytes: AGENT_RULE_MAX_BYTES,
            });
          }
          const current = yield* readBoundedFileBytes(inspected, location.targetLabel);
          if (input.overwriteNonEmpty === true) {
            targetActions.push("overwrite");
            continue;
          }
          const currentHash = yield* computeContentHash(current.content, location.targetLabel);
          if (currentHash === sourceData.contentHash) {
            targetActions.push("skip-identical");
          } else {
            conflictingTargets.push(location.targetLabel);
          }
        }

        if (conflictingTargets.length > 0) {
          return yield* new AgentRuleError({
            code: "sync-overwrite-blocked",
            conflictingTargets,
          });
        }

        // Write each target atomically without destructive rollback; if any target fails mid-batch,
        // honestly report which targets committed and which failed/were not written.
        const allTargets: ReadonlyArray<GlobalAgentRuleTarget> = dedupedTargets.map((target) => ({
          scope: "global",
          provider: target.provider,
          file: target.file,
        }));
        const syncedTargets: GlobalAgentRuleTarget[] = [];

        const verifyIdenticalTarget = Effect.fnUntraced(function* (
          location: ResolvedTargetLocation,
        ): Effect.fn.Return<void, AgentRuleError> {
          const resolvedRoot = yield* resolveExistingRoot(
            location.baseDir,
            location.targetLabel,
            null,
          );
          if (resolvedRoot === null) {
            return yield* new AgentRuleError({
              code: "conflict",
              targetLabel: location.targetLabel,
            });
          }
          const inspected = yield* inspectFileInRoot(
            resolvedRoot,
            location.fileName,
            location.targetLabel,
            { forWrite: true },
          );
          if (!inspected.exists) {
            return yield* new AgentRuleError({
              code: "conflict",
              targetLabel: location.targetLabel,
            });
          }
          if (inspected.sizeBytes > AGENT_RULE_MAX_BYTES) {
            return yield* new AgentRuleError({
              code: "file-too-large",
              targetLabel: location.targetLabel,
              sizeBytes: inspected.sizeBytes,
              maxBytes: AGENT_RULE_MAX_BYTES,
            });
          }
          const current = yield* readBoundedFileBytes(inspected, location.targetLabel);
          const currentHash = yield* computeContentHash(current.content, location.targetLabel);
          if (currentHash !== sourceData.contentHash) {
            return yield* new AgentRuleError({
              code: "sync-overwrite-blocked",
              targetLabel: location.targetLabel,
              conflictingTargets: [location.targetLabel],
            });
          }
        });

        for (let index = 0; index < allTargets.length; index += 1) {
          const globalTarget = allTargets[index]!;
          const location = targetLocations[index]!;
          const action = targetActions[index]!;
          let committed = false;
          const step =
            action === "skip-identical"
              ? verifyIdenticalTarget(location).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      committed = true;
                      syncedTargets.push(globalTarget);
                    }),
                  ),
                )
              : writeRuleAtLocationUnlocked(
                  {
                    target: globalTarget,
                    content: sourceData.content,
                  },
                  location,
                  {
                    onCommitted: () => {
                      committed = true;
                      syncedTargets.push(globalTarget);
                    },
                    ...(action === "create" ? { createExclusive: true } : {}),
                  },
                );

          yield* step.pipe(
            Effect.catch((error) => {
              const failedTargets = committed
                ? allTargets.slice(index + 1)
                : allTargets.slice(index);
              return Effect.fail(
                new AgentRuleError({
                  code: error.code,
                  ...(error.targetLabel === undefined ? {} : { targetLabel: error.targetLabel }),
                  ...(error.sizeBytes === undefined ? {} : { sizeBytes: error.sizeBytes }),
                  ...(error.maxBytes === undefined ? {} : { maxBytes: error.maxBytes }),
                  ...(error.conflictingTargets === undefined
                    ? {}
                    : { conflictingTargets: error.conflictingTargets }),
                  ...(syncedTargets.length === 0 ? {} : { syncedTargets }),
                  ...(failedTargets.length === 0 ? {} : { failedTargets }),
                  ...(error.cause === undefined ? {} : { cause: error.cause }),
                }),
              );
            }),
          );
        }

        const source = yield* summarizeGlobalCoordinate({
          provider: input.sourceProvider,
          file: input.sourceFile,
        });
        const updatedTargets = yield* Effect.forEach(dedupedTargets, summarizeGlobalCoordinate, {
          concurrency: 4,
        });

        // Reconcile skipped no-op targets against their final summaries so we never return Success
        // with a summary showing a skipped target changed or vanished while later targets published.
        const changedSkipped: GlobalAgentRuleTarget[] = [];
        const missingSkipped: GlobalAgentRuleTarget[] = [];
        const finalSyncedTargets: GlobalAgentRuleTarget[] = [];
        const finalFailedTargets: GlobalAgentRuleTarget[] = [];

        for (let index = 0; index < allTargets.length; index += 1) {
          const target = allTargets[index]!;
          const summary = updatedTargets[index]!;
          if (targetActions[index] === "skip-identical") {
            if (!summary.exists) {
              missingSkipped.push(target);
              finalFailedTargets.push(target);
              continue;
            }
            if (summary.contentHash !== sourceData.contentHash) {
              changedSkipped.push(target);
              finalFailedTargets.push(target);
              continue;
            }
          }
          finalSyncedTargets.push(target);
        }

        if (finalFailedTargets.length > 0) {
          if (changedSkipped.length > 0) {
            return yield* new AgentRuleError({
              code: "sync-overwrite-blocked",
              conflictingTargets: changedSkipped.map(formatTargetLabel),
              ...(finalSyncedTargets.length === 0 ? {} : { syncedTargets: finalSyncedTargets }),
              failedTargets: finalFailedTargets,
            });
          }
          return yield* new AgentRuleError({
            code: "conflict",
            targetLabel: formatTargetLabel(missingSkipped[0]!),
            ...(finalSyncedTargets.length === 0 ? {} : { syncedTargets: finalSyncedTargets }),
            failedTargets: finalFailedTargets,
          });
        }

        return {
          source,
          updatedTargets,
        };
      }),
    );
  });

  return AgentRulesService.of({
    listRules,
    readRule,
    writeRule,
    syncGlobalRules,
  });
});

export const layer = Layer.effect(AgentRulesService, make);

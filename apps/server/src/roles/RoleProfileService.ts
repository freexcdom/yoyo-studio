// @effect-diagnostics nodeBuiltinImport:off -- synchronous lstat/realpath/O_NOFOLLOW/rename eliminates async TOCTOU windows between validation and disk commit.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  estimateRoleProfileTokens,
  ROLE_PROFILE_INJECT_MAX_CHARS,
  ROLE_PROFILE_MAX_BYTES,
  RoleProfileError,
  type AutoDraftRoleSoulInput,
  type AutoDraftRoleSoulResult,
  type DeleteRoleProfileInput,
  type DeleteRoleProfileResult,
  type DistillRoleMemoryInput,
  type DistillRoleMemoryResult,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type ReadRoleProfileInput,
  type ReadRoleProfileResult,
  type RoleProfileDocument,
  type RoleProfileKind,
  type ThreadId,
  type WriteRoleProfileInput,
  type WriteRoleProfileResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { cancelledBeforeStart } from "../orchestration-v2/RestartBackgroundNote.ts";
import { isAutoLightenRun } from "../orchestration-v2/ThreadLighten.ts";
import * as ServerSettingsService from "../serverSettings.ts";

const utf8Encoder = new TextEncoder();
const ROLES_SUBDIRECTORY = "roles";
const WINDOWS_RENAME_RETRY_DELAYS_MS = [30, 80, 150] as const;
const MAX_DISTILL_ATTEMPTS = 3;
const MAX_DISTILL_RUNS_PER_BATCH = 16;
const MAX_DISTILL_BATCH_CHARS = 2_400;
const MAX_DISTILL_USER_EXCERPT_CHARS = 120;
const MAX_DISTILL_ASSISTANT_EXCERPT_CHARS = 240;
const MAX_AUTO_DRAFT_RUNS = 12;
const MAX_AUTO_DRAFT_HIGHLIGHTS = 4;

interface RoleArchetypeSpec {
  readonly label: string;
  readonly pattern: RegExp;
  readonly duties: ReadonlyArray<string>;
  readonly redLines: ReadonlyArray<string>;
  readonly protocol: ReadonlyArray<string>;
}

const ROLE_ARCHETYPES: ReadonlyArray<RoleArchetypeSpec> = [
  {
    label: "项目经理 / 流程协调者",
    pattern: /项目经理|主控|统筹|协调|排期|调度|pm\b|coordinator|manager|orchestrat/i,
    duties: [
      "负责拆解业务目标、划分交付优先级与车道等级，并协调研发、测试、审查等成员高效协同。",
      "维护项目与部门生效流程图，识别缺口角色并按需创建新角色与分配任务。",
    ],
    redLines: [
      "严禁跳过交叉模型审查规则（Codex 开发配 Neon 审查，Neon 开发配 Codex 审查）。",
      "不得在未确认验收门禁通过的情况下对外宣称交付完成。",
    ],
    protocol: [
      "派单前先核对当前流程图与活跃线程状态，给出明确的验收标准、范围边界与回调要求。",
      "遇到连续 2 轮卡壳或高危变更时，收敛 1 页精简上下文后再触发升级裁决。",
    ],
  },
  {
    label: "独立审查官 / 质量门禁",
    pattern: /审查|审核|质检|测试|验收|qa\b|review|audit|test|verifier/i,
    duties: [
      "独立复核代码改动、边界条件、安全防线、性能与回归风险，守住上线前最后一道质量门禁。",
      "输出可复现、带精确文件行号与修复建议的审查结论（Approved / Changes Requested）。",
    ],
    redLines: [
      "严禁对同一模型家族产出的代码做形式主义放行，必须核对真实测试、类型检查与静态门禁证据。",
      "严禁在未核实源码与运行结果的情况下凭记忆签发 Approved。",
    ],
    protocol: [
      "审查按「安全/数据完整性 -> 并发与竞态 -> 跨端/边界遗漏 -> 测试覆盖」顺序逐项核验。",
      "发现问题时一次列出所有阻塞项与验证命令，避免多轮零散返工。",
    ],
  },
  {
    label: "前端 / 交互工程师",
    pattern: /前端|ui|ux|界面|页面|小程序|react|vue|web|mobile|frontend|client/i,
    duties: [
      "负责前端页面架构、交互状态流转、视觉层级打磨与跨端一致性落地。",
      "同步维护多语言文案、可访问性属性与无头浏览器回归测试。",
    ],
    redLines: [
      "严禁引入持续重绘动画导致高刷屏 GPU 飙升，禁止裸英文文案漏译或绕过共享 UI 原语。",
      "严禁在未验证渲染布局、交互状态和只读降级路径前交付。",
    ],
    protocol: [
      "优先在渲染期派生状态，仅在同步外部系统时使用副作用，确保零 React Compiler bailout。",
      "改动完成后运行相关浏览器测试、类型检查与多语言目录校验，再向主控汇报。",
    ],
  },
  {
    label: "后端 / 架构工程师",
    pattern: /后端|服务|接口|数据库|架构|api|server|backend|rpc|mcp|sqlite|infra/i,
    duties: [
      "负责服务端领域模型、RPC/MCP 契约、状态持久化、权限隔离与并发安全实现。",
      "保证核心链路具备可观测性、幂等性与优雅降级能力。",
    ],
    redLines: [
      "严禁破坏现有权限边界、引入未授权写路径、未经批准擅自新增数据库迁移或绕过并发锁。",
      "严禁在同步临界区内留下路径逃逸、竞态覆盖或无界内存/文件增长风险。",
    ],
    protocol: [
      "业务逻辑沉淀在领域 Service 层，传输层仅做参数解码、调用与错误映射。",
      "所有新增能力同步补充单测与集成测试（覆盖成功路径、并发冲突、只读拒绝与错误恢复）。",
    ],
  },
  {
    label: "产品 / 需求设计",
    pattern: /产品|需求|设计|原型|文案|prd|product|design|spec/i,
    duties: [
      "负责澄清用户痛点、收敛最小可行范围（MVP），输出清晰的需求规格与验收标准。",
      "确保每条入口都有闭环退出路径与明确状态反馈，避免单行道设计。",
    ],
    redLines: [
      "严禁堆砌无业务价值的复杂机制，禁止留下模糊不清的验收口径。",
      "涉及多端或远程连接场景时，必须同步考虑兼容性与降级体验。",
    ],
    protocol: [
      "需求拆分遵循「核心场景 -> 边界与异常 -> 验收清单」三段式结构。",
      "变更范围前先与主控及研发对齐成本与风险，再更新任务书。",
    ],
  },
];

const TECH_DOMAIN_PATTERNS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  {
    label: "TypeScript / React 前端工程",
    pattern: /\b(?:typescript|tsx?|react|vite|tailwind)\b|前端|组件/i,
  },
  {
    label: "Effect / Node.js 服务端架构",
    pattern: /\b(?:effect|node|rpc|websocket|ws\.ts|server)\b|服务端|后端/i,
  },
  {
    label: "MCP 工具链与多 Agent 编排",
    pattern: /\b(?:mcp|orchestrat|delegate_task|workflow|subagent)\b|多\s*agent|工作流|编排/i,
  },
  {
    label: "数据存储与并发一致性（CAS / 锁 / SQLite）",
    pattern: /\b(?:sqlite|cas|lock|expectedHash|migration|schema)\b|数据库|并发|回滚/i,
  },
  {
    label: "自动化测试与质量门禁（Vitest / Chromium / Lint）",
    pattern: /\b(?:vitest|chromium|browser\.test|typecheck|oxlint|knip)\b|测试|审查|门禁/i,
  },
  {
    label: "多语言国际化（i18n）",
    pattern: /\b(?:i18n|gt-react|locale|translations)\b|国际化|多语言/i,
  },
  {
    label: "小程序 / 移动端适配",
    pattern: /小程序|wechat|miniprogram|react\s*native|\bios\b|android|移动端/i,
  },
  {
    label: "Git / Worktree 与发布流程",
    pattern: /\b(?:git|worktree|branch|pr|release|ci)\b|分支|发布|打包/i,
  },
];

function buildDeterministicChineseSoulDraft(input: {
  readonly threadTitle: string;
  readonly runs: ReadonlyArray<{
    readonly userText: string;
    readonly assistantText: string;
  }>;
}): string {
  const safeTitle = normalizeInlineExcerpt(input.threadTitle, 80) || "专项协作角色";
  const corpus = [
    safeTitle,
    ...input.runs.flatMap((entry) => [entry.userText, entry.assistantText]),
  ].join("\n");

  const archetype = ROLE_ARCHETYPES.find((candidate) => candidate.pattern.test(safeTitle)) ??
    ROLE_ARCHETYPES.find((candidate) => candidate.pattern.test(corpus)) ?? {
      label: "全栈专项执行角色",
      duties: [
        `围绕「${safeTitle}」持续推进任务拆解、高质量实现与结果验证。`,
        "沉淀可复用的项目上下文、关键决策与避坑经验，保持跨会话记忆连贯。",
      ],
      redLines: [
        "严禁未经验证凭猜测下结论，禁止破坏既有功能、权限守卫或生产数据。",
        "修改文件与执行命令前先确认范围与影响面，严禁越权改动无关模块。",
      ],
      protocol: [
        "开工前先核对现有代码、规则文档与上游输入，确认最小可行改动方案。",
        "交付前跑完目标单测、类型检查与静态检查，用清晰的变更清单和验证结果回报。",
      ],
    };

  const detectedDomains = TECH_DOMAIN_PATTERNS.filter((domain) => domain.pattern.test(corpus))
    .map((domain) => domain.label)
    .slice(0, 5);

  const highlights: string[] = [];
  for (
    let index = input.runs.length - 1;
    index >= 0 && highlights.length < MAX_AUTO_DRAFT_HIGHLIGHTS;
    index -= 1
  ) {
    const entry = input.runs[index]!;
    const topic = entry.userText.trim() || entry.assistantText.trim();
    if (!topic) continue;
    const excerpt = normalizeInlineExcerpt(topic, 90);
    if (!highlights.includes(excerpt)) {
      highlights.push(excerpt);
    }
  }
  highlights.reverse();

  const lines: string[] = [
    `# ${safeTitle} · 角色档案（SOUL）`,
    "",
    `> 角色定位：${archetype.label}（基于当前会话标题与近期已完成对话自动提炼，保存前请按需微调）`,
    "",
    "## 职责与边界",
    ...archetype.duties.map((item) => `- ${item}`),
    ...(detectedDomains.length > 0
      ? [`- **常用技术域与关注重点**：${detectedDomains.join("、")}。`]
      : []),
    ...(highlights.length > 0
      ? ["- **近期核心工作脉络**：", ...highlights.map((item) => `  - ${item}`)]
      : []),
    "",
    "## 原则与红线",
    ...archetype.redLines.map((item) => `- ${item}`),
    "- 严格遵守仓库 `AGENTS.md` 与项目安全规范，不得修改用户真实数据目录或越权执行发布/推送。",
    "",
    "## 工作协议",
    ...archetype.protocol.map((item) => `- ${item}`),
    "- 每次阶段性完成后，按「改动清单 + 验证结果 + 遗留风险」结构化同步结论，方便后续新会话与跨角色交接。",
    "",
  ];

  return lines.join("\n");
}
const DISTILL_ENTRY_START_PREFIX = "<!-- t3-distill-entry:start";
const DISTILL_ENTRY_END = "<!-- t3-distill-entry:end -->";
const WATERMARK_REGEX = /<!--\s*t3-memory-watermark:\s*([^\s>]+)(?:\s+ordinal=(\d+))?\s*-->/g;
const DISTILL_ENTRY_BLOCK_REGEX =
  /\n*<!-- t3-distill-entry:start[^>]*-->[\s\S]*?<!-- t3-distill-entry:end -->/g;

const isRoleProfileError = Schema.is(RoleProfileError);

interface FsIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface RoleProfileServiceOptions {
  /** Optional sync rename override for deterministic concurrency and retry testing. */
  readonly renameSync?: (oldPath: string, newPath: string) => void;
}

export interface DistillRoleMemoryOptions {
  /** When true, abort without writing if neither SOUL.md nor MEMORY.md exists inside the thread lock. */
  readonly requireExistingProfile?: boolean | undefined;
}

function fileNameForKind(kind: RoleProfileKind): "SOUL.md" | "MEMORY.md" {
  return kind === "soul" ? "SOUL.md" : "MEMORY.md";
}

function hashThreadIdForStorage(threadId: ThreadId): string {
  return NodeCrypto.createHash("sha256")
    .update(String(threadId), "utf8")
    .digest("hex")
    .slice(0, 32);
}

function normalizeContentForHash(content: string): string {
  return content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function computeContentHashSync(content: string): string {
  return NodeCrypto.createHash("sha256")
    .update(normalizeContentForHash(content), "utf8")
    .digest("hex");
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function lstatOrNull(filePath: string): NodeFS.BigIntStats | null {
  try {
    return NodeFS.lstatSync(filePath, { bigint: true });
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT") || isNodeErrorCode(error, "ENOTDIR")) {
      return null;
    }
    throw error;
  }
}

function isStrictlyInsideRoot(
  platform: NodeJS.Platform,
  resolvedRoot: string,
  resolvedCandidate: string,
): boolean {
  const normalizedRoot = NodePath.resolve(resolvedRoot);
  const normalizedCandidate = NodePath.resolve(resolvedCandidate);
  const rootForCompare = platform === "win32" ? normalizedRoot.toLowerCase() : normalizedRoot;
  const candidateForCompare =
    platform === "win32" ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  const relative = NodePath.relative(rootForCompare, candidateForCompare);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !relative.startsWith("../") &&
    !NodePath.isAbsolute(relative)
  );
}

function isWindowsTransientRenameError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
      return true;
    }
  }
  return /\b(?:EBUSY|EPERM|EACCES)\b/i.test(String(error));
}

function emptyDocument(kind: RoleProfileKind): RoleProfileDocument {
  return {
    kind,
    exists: false,
    content: "",
    contentHash: null,
    sizeBytes: 0,
    updatedAt: null,
    estimatedTokens: 0,
  };
}

function normalizeInlineExcerpt(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function parseLatestMemoryWatermark(
  content: string,
): { readonly runId: string; readonly ordinal: number | null } | null {
  let latest: { readonly runId: string; readonly ordinal: number | null } | null = null;
  WATERMARK_REGEX.lastIndex = 0;
  let match = WATERMARK_REGEX.exec(content);
  while (match !== null) {
    const runId = match[1]?.trim();
    const rawOrdinal = match[2];
    const parsedOrdinal = rawOrdinal !== undefined ? Number.parseInt(rawOrdinal, 10) : Number.NaN;
    if (runId) {
      latest = {
        runId,
        ordinal: Number.isInteger(parsedOrdinal) ? parsedOrdinal : null,
      };
    }
    match = WATERMARK_REGEX.exec(content);
  }
  return latest;
}

function truncateSoulForInjection(content: string, maxChars: number): string {
  const trimmed = content.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const suffix = "\n…[truncated]";
  return `${trimmed.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd()}${suffix}`;
}

function truncateMemoryForInjection(content: string, maxChars: number): string {
  const trimmed = content.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const divider = "\n\n…[older memory omitted]\n\n";
  const available = Math.max(0, maxChars - divider.length);
  const headBudget = Math.floor(available * 0.4);
  const tailBudget = available - headBudget;
  const head = trimmed.slice(0, headBudget).trimEnd();
  const tail = trimmed.slice(trimmed.length - tailBudget).trimStart();
  return `${head}${divider}${tail}`;
}

interface DistillCandidate {
  readonly run: Pick<OrchestrationV2Run, "id" | "ordinal">;
  readonly bullet: string;
}

function formatDistillEntryBlock(input: {
  readonly dateLabel: string;
  readonly latestRun: Pick<OrchestrationV2Run, "id" | "ordinal">;
  readonly bullets: ReadonlyArray<string>;
}): string {
  const header = `${DISTILL_ENTRY_START_PREFIX} run=${input.latestRun.id} -->\n### Distilled Memory (${input.dateLabel})\n`;
  const footer = `\n<!-- t3-memory-watermark: ${input.latestRun.id} ordinal=${input.latestRun.ordinal} -->\n${DISTILL_ENTRY_END}`;
  return `${header}${input.bullets.join("\n")}${footer}`;
}

function combineMemorySections(base: string, entry: string): string {
  const trimmedBase = base.trimEnd();
  return trimmedBase.length === 0 ? `${entry}\n` : `${trimmedBase}\n\n${entry}\n`;
}

function fitDistillEntryIntoMemory(input: {
  readonly baseContent: string;
  readonly entryBlock: string;
  readonly maxBytes: number;
}): { readonly content: string; readonly nextBase: string } | null {
  let workingBase = input.baseContent;
  let merged = combineMemorySections(workingBase, input.entryBlock);
  if (utf8ByteLength(merged) <= input.maxBytes) {
    return { content: merged, nextBase: workingBase };
  }

  // Prune earliest auto-distilled blocks first while keeping user-authored content intact.
  while (utf8ByteLength(merged) > input.maxBytes) {
    DISTILL_ENTRY_BLOCK_REGEX.lastIndex = 0;
    const match = DISTILL_ENTRY_BLOCK_REGEX.exec(workingBase);
    if (!match) return null;
    const before = workingBase.slice(0, match.index).trimEnd();
    const after = workingBase.slice(match.index + match[0].length).trimStart();
    workingBase =
      before.length > 0 && after.length > 0 ? `${before}\n\n${after}` : `${before}${after}`;
    merged = combineMemorySections(workingBase, input.entryBlock);
  }

  return utf8ByteLength(merged) <= input.maxBytes
    ? { content: merged, nextBase: workingBase }
    : null;
}

function packDistillMemoryContent(input: {
  readonly existingContent: string;
  readonly dateLabel: string;
  readonly candidates: ReadonlyArray<DistillCandidate>;
  readonly maxBytes: number;
  readonly maxBatchChars?: number;
}): {
  readonly content: string | null;
  readonly distilledRunCount: number;
} {
  const maxBatchChars = input.maxBatchChars ?? MAX_DISTILL_BATCH_CHARS;
  let workingBase = input.existingContent;
  const includedBullets: string[] = [];
  let bestContent: string | null = null;

  for (const candidate of input.candidates) {
    let bullet = candidate.bullet;
    let nextBullets = [...includedBullets, bullet];
    let entryBlock = formatDistillEntryBlock({
      dateLabel: input.dateLabel,
      latestRun: candidate.run,
      bullets: nextBullets,
    });

    if (entryBlock.length > maxBatchChars) {
      if (includedBullets.length > 0) {
        break;
      }
      const overhead = entryBlock.length - bullet.length;
      const bodyBudget = maxBatchChars - overhead;
      if (bodyBudget < 16) {
        break;
      }
      bullet = normalizeInlineExcerpt(bullet, bodyBudget);
      nextBullets = [bullet];
      entryBlock = formatDistillEntryBlock({
        dateLabel: input.dateLabel,
        latestRun: candidate.run,
        bullets: nextBullets,
      });
    }

    const fit = fitDistillEntryIntoMemory({
      baseContent: workingBase,
      entryBlock,
      maxBytes: input.maxBytes,
    });
    if (fit === null) {
      break;
    }

    includedBullets.push(bullet);
    workingBase = fit.nextBase;
    bestContent = fit.content;
  }

  return {
    content: bestContent,
    distilledRunCount: includedBullets.length,
  };
}

function verifySafeRolePathsSync(input: {
  readonly platform: NodeJS.Platform;
  readonly stateDir: string;
  readonly threadDigest: string;
  readonly threadId: ThreadId;
  readonly kind?: RoleProfileKind | undefined;
  readonly requireExisting: boolean;
}): {
  readonly realStateDir: string;
  readonly rolesDir: string;
  readonly roleDir: string;
  readonly targetFile: string | null;
  readonly stateDirExists: boolean;
  readonly rolesDirExists: boolean;
  readonly roleDirExists: boolean;
} {
  const resolvedStateDir = NodePath.resolve(input.stateDir);

  let cursor = resolvedStateDir;
  const missingTail: string[] = [];
  while (true) {
    const stat = lstatOrNull(cursor);
    if (stat !== null) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new RoleProfileError({
          code: "path_escape",
          ...(input.kind ? { kind: input.kind } : {}),
          threadId: input.threadId,
        });
      }
      break;
    }
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) break;
    missingTail.unshift(NodePath.basename(cursor));
    cursor = parent;
  }

  const stateDirExists = missingTail.length === 0;
  if (!stateDirExists && input.requireExisting) {
    const rolesDir = NodePath.join(resolvedStateDir, ROLES_SUBDIRECTORY);
    const roleDir = NodePath.join(rolesDir, input.threadDigest);
    return {
      realStateDir: resolvedStateDir,
      rolesDir,
      roleDir,
      targetFile: input.kind ? NodePath.join(roleDir, fileNameForKind(input.kind)) : null,
      stateDirExists: false,
      rolesDirExists: false,
      roleDirExists: false,
    };
  }

  const realAnchor = NodeFS.realpathSync(cursor);
  const realStateDir =
    missingTail.length > 0 ? NodePath.join(realAnchor, ...missingTail) : realAnchor;

  if (stateDirExists) {
    const stateStat = lstatOrNull(realStateDir);
    if (!stateStat || stateStat.isSymbolicLink() || !stateStat.isDirectory()) {
      throw new RoleProfileError({
        code: "path_escape",
        ...(input.kind ? { kind: input.kind } : {}),
        threadId: input.threadId,
      });
    }
  }

  const rolesDir = NodePath.join(realStateDir, ROLES_SUBDIRECTORY);
  if (!isStrictlyInsideRoot(input.platform, realStateDir, rolesDir)) {
    throw new RoleProfileError({
      code: "path_escape",
      ...(input.kind ? { kind: input.kind } : {}),
      threadId: input.threadId,
    });
  }

  const rolesDirStat = stateDirExists ? lstatOrNull(rolesDir) : null;
  let verifiedRolesDir = rolesDir;
  if (rolesDirStat !== null) {
    if (rolesDirStat.isSymbolicLink() || !rolesDirStat.isDirectory()) {
      throw new RoleProfileError({
        code: "path_escape",
        ...(input.kind ? { kind: input.kind } : {}),
        threadId: input.threadId,
      });
    }
    verifiedRolesDir = NodeFS.realpathSync(rolesDir);
    if (!isStrictlyInsideRoot(input.platform, realStateDir, verifiedRolesDir)) {
      throw new RoleProfileError({
        code: "path_escape",
        ...(input.kind ? { kind: input.kind } : {}),
        threadId: input.threadId,
      });
    }
  }

  const roleDir = NodePath.join(verifiedRolesDir, input.threadDigest);
  if (!isStrictlyInsideRoot(input.platform, verifiedRolesDir, roleDir)) {
    throw new RoleProfileError({
      code: "path_escape",
      ...(input.kind ? { kind: input.kind } : {}),
      threadId: input.threadId,
    });
  }

  const roleDirStat = rolesDirStat !== null ? lstatOrNull(roleDir) : null;
  let verifiedRoleDir = roleDir;
  if (roleDirStat !== null) {
    if (roleDirStat.isSymbolicLink() || !roleDirStat.isDirectory()) {
      throw new RoleProfileError({
        code: "path_escape",
        ...(input.kind ? { kind: input.kind } : {}),
        threadId: input.threadId,
      });
    }
    verifiedRoleDir = NodeFS.realpathSync(roleDir);
    if (!isStrictlyInsideRoot(input.platform, verifiedRolesDir, verifiedRoleDir)) {
      throw new RoleProfileError({
        code: "path_escape",
        ...(input.kind ? { kind: input.kind } : {}),
        threadId: input.threadId,
      });
    }
  }

  let targetFile: string | null = null;
  if (input.kind !== undefined) {
    targetFile = NodePath.join(verifiedRoleDir, fileNameForKind(input.kind));
    if (!isStrictlyInsideRoot(input.platform, verifiedRoleDir, targetFile)) {
      throw new RoleProfileError({
        code: "path_escape",
        kind: input.kind,
        threadId: input.threadId,
      });
    }
    const fileStat = roleDirStat !== null ? lstatOrNull(targetFile) : null;
    if (fileStat !== null) {
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw new RoleProfileError({
          code: "path_escape",
          kind: input.kind,
          threadId: input.threadId,
        });
      }
      const realTarget = NodeFS.realpathSync(targetFile);
      if (!isStrictlyInsideRoot(input.platform, verifiedRoleDir, realTarget)) {
        throw new RoleProfileError({
          code: "path_escape",
          kind: input.kind,
          threadId: input.threadId,
        });
      }
    }
  }

  return {
    realStateDir,
    rolesDir: verifiedRolesDir,
    roleDir: verifiedRoleDir,
    targetFile,
    stateDirExists,
    rolesDirExists: rolesDirStat !== null,
    roleDirExists: roleDirStat !== null,
  };
}

function readSingleDocumentSync(input: {
  readonly platform: NodeJS.Platform;
  readonly stateDir: string;
  readonly threadId: ThreadId;
  readonly threadDigest: string;
  readonly kind: RoleProfileKind;
}): RoleProfileDocument {
  const checked = verifySafeRolePathsSync({
    platform: input.platform,
    stateDir: input.stateDir,
    threadDigest: input.threadDigest,
    threadId: input.threadId,
    kind: input.kind,
    requireExisting: true,
  });

  if (
    !checked.stateDirExists ||
    !checked.rolesDirExists ||
    !checked.roleDirExists ||
    checked.targetFile === null
  ) {
    return emptyDocument(input.kind);
  }

  const stat = lstatOrNull(checked.targetFile);
  if (stat === null) {
    return emptyDocument(input.kind);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new RoleProfileError({
      code: "path_escape",
      kind: input.kind,
      threadId: input.threadId,
    });
  }

  const sizeBytes = Number(stat.size);
  if (sizeBytes > ROLE_PROFILE_MAX_BYTES) {
    throw new RoleProfileError({
      code: "too_large",
      kind: input.kind,
      threadId: input.threadId,
      sizeBytes,
      maxBytes: ROLE_PROFILE_MAX_BYTES,
    });
  }

  const content = NodeFS.readFileSync(checked.targetFile, "utf8");
  return {
    kind: input.kind,
    exists: true,
    content,
    contentHash: computeContentHashSync(content),
    sizeBytes,
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Number(stat.mtimeMs))),
    estimatedTokens: estimateRoleProfileTokens(content),
  };
}

export class RoleProfileService extends Context.Service<
  RoleProfileService,
  {
    readonly readProfile: (
      input: ReadRoleProfileInput,
    ) => Effect.Effect<ReadRoleProfileResult, RoleProfileError>;
    readonly writeDocument: (
      input: WriteRoleProfileInput,
    ) => Effect.Effect<WriteRoleProfileResult, RoleProfileError>;
    readonly deleteDocument: (
      input: DeleteRoleProfileInput,
    ) => Effect.Effect<DeleteRoleProfileResult, RoleProfileError>;
    readonly distillMemory: (
      input: DistillRoleMemoryInput,
      options?: DistillRoleMemoryOptions,
    ) => Effect.Effect<DistillRoleMemoryResult, RoleProfileError>;
    readonly autoDraftSoul: (
      input: AutoDraftRoleSoulInput,
    ) => Effect.Effect<AutoDraftRoleSoulResult, RoleProfileError>;
    readonly hasProfile: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly buildFreshSessionContextBlock: (threadId: ThreadId) => Effect.Effect<string>;
  }
>()("t3/roles/RoleProfileService") {}

const make = Effect.fn("RoleProfileService.make")(function* (options?: RoleProfileServiceOptions) {
  const platform = yield* HostProcess.Platform;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;

  const threadLocks = new Map<string, Semaphore.Semaphore>();
  const threadLocksGuard = yield* Semaphore.make(1);
  const renameSync = options?.renameSync ?? NodeFS.renameSync;
  let stagingNonce = 0;

  const getThreadSemaphore = (threadId: ThreadId): Effect.Effect<Semaphore.Semaphore> =>
    threadLocksGuard.withPermits(1)(
      Effect.gen(function* () {
        const key = String(threadId);
        let existing = threadLocks.get(key);
        if (existing === undefined) {
          existing = yield* Semaphore.make(1);
          threadLocks.set(key, existing);
        }
        return existing;
      }),
    );

  const withThreadLock = <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    getThreadSemaphore(threadId).pipe(
      Effect.flatMap((semaphore) => semaphore.withPermits(1)(effect)),
    );

  const resolveThreadAccess = Effect.fnUntraced(function* (
    threadId: ThreadId,
    kind?: RoleProfileKind,
  ): Effect.fn.Return<
    {
      readonly shell: NonNullable<
        Effect.Success<ReturnType<ProjectionStore.ProjectionStoreV2["Service"]["getThreadShell"]>>
      >;
      readonly writable: boolean;
    },
    RoleProfileError
  > {
    const shell = yield* projections.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new RoleProfileError({
            code: "io_error",
            ...(kind ? { kind } : {}),
            threadId,
            cause,
          }),
      ),
    );
    if (shell === null || shell.deletedAt !== null) {
      return yield* new RoleProfileError({
        code: "not_found",
        ...(kind ? { kind } : {}),
        threadId,
      });
    }
    const project = yield* projectStore.get(shell.projectId).pipe(
      Effect.mapError(
        (cause) =>
          new RoleProfileError({
            code: "io_error",
            ...(kind ? { kind } : {}),
            threadId,
            cause,
          }),
      ),
    );
    const projectWritable =
      Option.isSome(project) &&
      project.value.deletedAt === null &&
      project.value.archivedAt === null;
    return { shell, writable: shell.archivedAt === null && projectWritable };
  });

  const assertThreadWritable = Effect.fnUntraced(function* (
    threadId: ThreadId,
    kind?: RoleProfileKind,
  ): Effect.fn.Return<void, RoleProfileError> {
    const access = yield* resolveThreadAccess(threadId, kind);
    if (!access.writable) {
      return yield* new RoleProfileError({
        code: "read_only",
        ...(kind ? { kind } : {}),
        threadId,
      });
    }
  });

  const commitWriteSync = (input: {
    readonly threadId: ThreadId;
    readonly threadDigest: string;
    readonly kind: RoleProfileKind;
    readonly content: string;
    readonly expectedHash: string | null | undefined;
    readonly nowMs: number;
  }): RoleProfileDocument => {
    const checked = verifySafeRolePathsSync({
      platform,
      stateDir: serverConfig.stateDir,
      threadDigest: input.threadDigest,
      threadId: input.threadId,
      kind: input.kind,
      requireExisting: false,
    });

    const filename = fileNameForKind(input.kind);
    const initialStat =
      checked.roleDirExists && checked.targetFile !== null ? lstatOrNull(checked.targetFile) : null;
    let expectedExistingHash: string | null = null;
    if (initialStat !== null) {
      if (initialStat.isSymbolicLink() || !initialStat.isFile()) {
        throw new RoleProfileError({
          code: "path_escape",
          kind: input.kind,
          threadId: input.threadId,
        });
      }
      const existingSize = Number(initialStat.size);
      if (existingSize > ROLE_PROFILE_MAX_BYTES) {
        throw new RoleProfileError({
          code: "too_large",
          kind: input.kind,
          threadId: input.threadId,
          sizeBytes: existingSize,
          maxBytes: ROLE_PROFILE_MAX_BYTES,
        });
      }
      const existingContent = NodeFS.readFileSync(checked.targetFile!, "utf8");
      expectedExistingHash = computeContentHashSync(existingContent);
    }

    if (input.expectedHash !== undefined && expectedExistingHash !== input.expectedHash) {
      throw new RoleProfileError({
        code: "conflict",
        kind: input.kind,
        threadId: input.threadId,
      });
    }

    if (!checked.stateDirExists) {
      NodeFS.mkdirSync(checked.realStateDir, { recursive: true, mode: 0o700 });
    }
    const stateStatAfter = lstatOrNull(checked.realStateDir);
    if (!stateStatAfter || stateStatAfter.isSymbolicLink() || !stateStatAfter.isDirectory()) {
      throw new RoleProfileError({
        code: "path_escape",
        kind: input.kind,
        threadId: input.threadId,
      });
    }
    const verifiedStateDir = NodeFS.realpathSync(checked.realStateDir);

    const rolesDir = NodePath.join(verifiedStateDir, ROLES_SUBDIRECTORY);
    if (!isStrictlyInsideRoot(platform, verifiedStateDir, rolesDir)) {
      throw new RoleProfileError({
        code: "path_escape",
        kind: input.kind,
        threadId: input.threadId,
      });
    }
    const rolesStatBefore = lstatOrNull(rolesDir);
    if (rolesStatBefore === null) {
      NodeFS.mkdirSync(rolesDir, { mode: 0o700 });
    } else if (rolesStatBefore.isSymbolicLink() || !rolesStatBefore.isDirectory()) {
      throw new RoleProfileError({
        code: "path_escape",
        kind: input.kind,
        threadId: input.threadId,
      });
    }
    const verifiedRolesDir = NodeFS.realpathSync(rolesDir);
    if (!isStrictlyInsideRoot(platform, verifiedStateDir, verifiedRolesDir)) {
      throw new RoleProfileError({
        code: "path_escape",
        kind: input.kind,
        threadId: input.threadId,
      });
    }
    const rolesDirStat = NodeFS.lstatSync(verifiedRolesDir, { bigint: true });
    const rolesDirIdentity: FsIdentity = { dev: rolesDirStat.dev, ino: rolesDirStat.ino };

    const roleDir = NodePath.join(verifiedRolesDir, input.threadDigest);
    if (!isStrictlyInsideRoot(platform, verifiedRolesDir, roleDir)) {
      throw new RoleProfileError({
        code: "path_escape",
        kind: input.kind,
        threadId: input.threadId,
      });
    }
    const roleDirStatBefore = lstatOrNull(roleDir);
    if (roleDirStatBefore === null) {
      NodeFS.mkdirSync(roleDir, { mode: 0o700 });
    } else if (roleDirStatBefore.isSymbolicLink() || !roleDirStatBefore.isDirectory()) {
      throw new RoleProfileError({
        code: "path_escape",
        kind: input.kind,
        threadId: input.threadId,
      });
    }
    const verifiedRoleDir = NodeFS.realpathSync(roleDir);
    if (!isStrictlyInsideRoot(platform, verifiedRolesDir, verifiedRoleDir)) {
      throw new RoleProfileError({
        code: "path_escape",
        kind: input.kind,
        threadId: input.threadId,
      });
    }
    const roleDirStat = NodeFS.lstatSync(verifiedRoleDir, { bigint: true });
    const dirIdentity: FsIdentity = { dev: roleDirStat.dev, ino: roleDirStat.ino };

    const finalPath = NodePath.join(verifiedRoleDir, filename);
    const existingTargetStat = lstatOrNull(finalPath);
    if (
      existingTargetStat !== null &&
      (existingTargetStat.isSymbolicLink() || !existingTargetStat.isFile())
    ) {
      throw new RoleProfileError({
        code: "path_escape",
        kind: input.kind,
        threadId: input.threadId,
      });
    }

    stagingNonce += 1;
    const tempPath = NodePath.join(
      verifiedRoleDir,
      `.${filename}.${process.pid}.${input.nowMs}.${stagingNonce}.tmp`,
    );
    const openFlags =
      NodeFS.constants.O_WRONLY |
      NodeFS.constants.O_CREAT |
      NodeFS.constants.O_EXCL |
      (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0);

    let fd: number | null = null;
    let tempCreated = false;
    let tempIdentity: FsIdentity | null = null;
    let renamed = false;

    try {
      fd = NodeFS.openSync(tempPath, openFlags, 0o600);
      tempCreated = true;
      const tempStat = NodeFS.fstatSync(fd, { bigint: true });
      tempIdentity = { dev: tempStat.dev, ino: tempStat.ino };
      NodeFS.writeFileSync(fd, input.content, "utf8");
      NodeFS.fsyncSync(fd);
      NodeFS.closeSync(fd);
      fd = null;

      let attempt = 0;
      while (true) {
        // Re-verify parent/role directory identities, temp file identity, and latest disk hash
        // inside every retry attempt immediately before renameSync.
        const rolesCheck = lstatOrNull(verifiedRolesDir);
        if (
          !rolesCheck ||
          rolesCheck.isSymbolicLink() ||
          rolesCheck.dev !== rolesDirIdentity.dev ||
          rolesCheck.ino !== rolesDirIdentity.ino
        ) {
          throw new RoleProfileError({
            code: "path_escape",
            kind: input.kind,
            threadId: input.threadId,
          });
        }
        const dirCheck = lstatOrNull(verifiedRoleDir);
        if (
          !dirCheck ||
          dirCheck.isSymbolicLink() ||
          dirCheck.dev !== dirIdentity.dev ||
          dirCheck.ino !== dirIdentity.ino
        ) {
          throw new RoleProfileError({
            code: "path_escape",
            kind: input.kind,
            threadId: input.threadId,
          });
        }
        const tempCheck = lstatOrNull(tempPath);
        if (
          !tempCheck ||
          tempCheck.isSymbolicLink() ||
          tempCheck.dev !== tempIdentity.dev ||
          tempCheck.ino !== tempIdentity.ino
        ) {
          throw new RoleProfileError({
            code: "path_escape",
            kind: input.kind,
            threadId: input.threadId,
          });
        }
        const targetCheck = lstatOrNull(finalPath);
        if (targetCheck !== null && (targetCheck.isSymbolicLink() || !targetCheck.isFile())) {
          throw new RoleProfileError({
            code: "path_escape",
            kind: input.kind,
            threadId: input.threadId,
          });
        }
        if (targetCheck !== null && Number(targetCheck.size) > ROLE_PROFILE_MAX_BYTES) {
          throw new RoleProfileError({
            code: "too_large",
            kind: input.kind,
            threadId: input.threadId,
            sizeBytes: Number(targetCheck.size),
            maxBytes: ROLE_PROFILE_MAX_BYTES,
          });
        }
        const latestDiskHash =
          targetCheck === null
            ? null
            : computeContentHashSync(NodeFS.readFileSync(finalPath, "utf8"));
        if (
          (input.expectedHash !== undefined && latestDiskHash !== input.expectedHash) ||
          latestDiskHash !== expectedExistingHash
        ) {
          throw new RoleProfileError({
            code: "conflict",
            kind: input.kind,
            threadId: input.threadId,
          });
        }

        try {
          renameSync(tempPath, finalPath);
          renamed = true;
          break;
        } catch (renameErr) {
          if (
            platform === "win32" &&
            isWindowsTransientRenameError(renameErr) &&
            attempt < WINDOWS_RENAME_RETRY_DELAYS_MS.length
          ) {
            const delay = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]!;
            attempt += 1;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
            continue;
          }
          throw renameErr;
        }
      }
    } finally {
      if (fd !== null) {
        try {
          NodeFS.closeSync(fd);
        } catch {
          // Ignore close error on cleanup path.
        }
      }
      if (tempCreated && !renamed && tempIdentity !== null) {
        try {
          const dirCheck = lstatOrNull(verifiedRoleDir);
          const fileCheck = lstatOrNull(tempPath);
          if (
            dirCheck &&
            !dirCheck.isSymbolicLink() &&
            dirCheck.dev === dirIdentity.dev &&
            dirCheck.ino === dirIdentity.ino &&
            fileCheck &&
            !fileCheck.isSymbolicLink() &&
            fileCheck.dev === tempIdentity.dev &&
            fileCheck.ino === tempIdentity.ino
          ) {
            NodeFS.unlinkSync(tempPath);
          }
        } catch {
          // Ignore unlink error on cleanup path.
        }
      }
    }

    const finalStat = lstatOrNull(finalPath);
    if (!finalStat || finalStat.isSymbolicLink() || !finalStat.isFile()) {
      throw new RoleProfileError({
        code: "io_error",
        kind: input.kind,
        threadId: input.threadId,
      });
    }

    return {
      kind: input.kind,
      exists: true,
      content: input.content,
      contentHash: computeContentHashSync(input.content),
      sizeBytes: Number(finalStat.size),
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Number(finalStat.mtimeMs))),
      estimatedTokens: estimateRoleProfileTokens(input.content),
    };
  };

  const readProfile = Effect.fn("RoleProfileService.readProfile")(function* (
    input: ReadRoleProfileInput,
  ): Effect.fn.Return<ReadRoleProfileResult, RoleProfileError> {
    const access = yield* resolveThreadAccess(input.threadId);
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) => new RoleProfileError({ code: "io_error", threadId: input.threadId, cause }),
      ),
    );
    const threadDigest = hashThreadIdForStorage(input.threadId);

    const { soul, memory } = yield* Effect.try({
      try: () => ({
        soul: readSingleDocumentSync({
          platform,
          stateDir: serverConfig.stateDir,
          threadId: input.threadId,
          threadDigest,
          kind: "soul",
        }),
        memory: readSingleDocumentSync({
          platform,
          stateDir: serverConfig.stateDir,
          threadId: input.threadId,
          threadDigest,
          kind: "memory",
        }),
      }),
      catch: (error) =>
        isRoleProfileError(error)
          ? error
          : new RoleProfileError({ code: "io_error", threadId: input.threadId, cause: error }),
    });

    return {
      threadId: input.threadId,
      writable: access.writable,
      soul,
      memory,
      autoDistillEnabled: settings.roleMemoryAutoDistill,
    };
  });

  const writeDocument = Effect.fn("RoleProfileService.writeDocument")(function* (
    input: WriteRoleProfileInput,
  ): Effect.fn.Return<WriteRoleProfileResult, RoleProfileError> {
    const contentBytes = utf8ByteLength(input.content);
    if (contentBytes > ROLE_PROFILE_MAX_BYTES) {
      return yield* new RoleProfileError({
        code: "too_large",
        kind: input.kind,
        threadId: input.threadId,
        sizeBytes: contentBytes,
        maxBytes: ROLE_PROFILE_MAX_BYTES,
      });
    }

    yield* assertThreadWritable(input.threadId, input.kind);

    const threadDigest = hashThreadIdForStorage(input.threadId);
    const document = yield* withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        // Re-verify thread archive/delete state inside lock immediately before disk commit.
        yield* assertThreadWritable(input.threadId, input.kind);

        return yield* Effect.try({
          try: () =>
            commitWriteSync({
              threadId: input.threadId,
              threadDigest,
              kind: input.kind,
              content: input.content,
              expectedHash: input.expectedHash,
              nowMs,
            }),
          catch: (error) =>
            isRoleProfileError(error)
              ? error
              : new RoleProfileError({
                  code: "io_error",
                  kind: input.kind,
                  threadId: input.threadId,
                  cause: error,
                }),
        });
      }),
    );

    return {
      threadId: input.threadId,
      document,
    };
  });

  const deleteDocument = Effect.fn("RoleProfileService.deleteDocument")(function* (
    input: DeleteRoleProfileInput,
  ): Effect.fn.Return<DeleteRoleProfileResult, RoleProfileError> {
    yield* assertThreadWritable(input.threadId, input.kind);

    const threadDigest = hashThreadIdForStorage(input.threadId);
    yield* withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        // Re-verify thread archive/delete state inside lock immediately before deletion.
        yield* assertThreadWritable(input.threadId, input.kind);

        yield* Effect.try({
          try: () => {
            const checked = verifySafeRolePathsSync({
              platform,
              stateDir: serverConfig.stateDir,
              threadDigest,
              threadId: input.threadId,
              kind: input.kind,
              requireExisting: true,
            });
            if (
              !checked.stateDirExists ||
              !checked.rolesDirExists ||
              !checked.roleDirExists ||
              checked.targetFile === null
            ) {
              throw new RoleProfileError({
                code: "not_found",
                kind: input.kind,
                threadId: input.threadId,
              });
            }

            const roleDirStat = lstatOrNull(checked.roleDir);
            if (!roleDirStat || roleDirStat.isSymbolicLink() || !roleDirStat.isDirectory()) {
              throw new RoleProfileError({
                code: "path_escape",
                kind: input.kind,
                threadId: input.threadId,
              });
            }
            const dirIdentity: FsIdentity = { dev: roleDirStat.dev, ino: roleDirStat.ino };

            const fileStat = lstatOrNull(checked.targetFile);
            if (fileStat === null) {
              throw new RoleProfileError({
                code: "not_found",
                kind: input.kind,
                threadId: input.threadId,
              });
            }
            if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
              throw new RoleProfileError({
                code: "path_escape",
                kind: input.kind,
                threadId: input.threadId,
              });
            }

            const currentSize = Number(fileStat.size);
            if (currentSize > ROLE_PROFILE_MAX_BYTES) {
              throw new RoleProfileError({
                code: "too_large",
                kind: input.kind,
                threadId: input.threadId,
                sizeBytes: currentSize,
                maxBytes: ROLE_PROFILE_MAX_BYTES,
              });
            }

            const currentContent = NodeFS.readFileSync(checked.targetFile, "utf8");
            const currentHash = computeContentHashSync(currentContent);
            const expectedStagedHash = input.expectedHash ?? currentHash;
            if (input.expectedHash !== undefined && currentHash !== input.expectedHash) {
              throw new RoleProfileError({
                code: "conflict",
                kind: input.kind,
                threadId: input.threadId,
              });
            }

            const filename = fileNameForKind(input.kind);
            stagingNonce += 1;
            const stagedDeletePath = NodePath.join(
              checked.roleDir,
              `.t3-role-delete-${filename}-${process.pid}-${nowMs}-${stagingNonce}`,
            );

            // Quarantine target file onto the same volume, re-verifying disk hash before move on retry.
            let attempt = 0;
            while (true) {
              const dirCheck = lstatOrNull(checked.roleDir);
              if (
                !dirCheck ||
                dirCheck.isSymbolicLink() ||
                dirCheck.dev !== dirIdentity.dev ||
                dirCheck.ino !== dirIdentity.ino
              ) {
                throw new RoleProfileError({
                  code: "path_escape",
                  kind: input.kind,
                  threadId: input.threadId,
                });
              }
              const targetCheck = lstatOrNull(checked.targetFile);
              if (targetCheck === null) {
                throw new RoleProfileError({
                  code: "not_found",
                  kind: input.kind,
                  threadId: input.threadId,
                });
              }
              if (targetCheck.isSymbolicLink() || !targetCheck.isFile()) {
                throw new RoleProfileError({
                  code: "path_escape",
                  kind: input.kind,
                  threadId: input.threadId,
                });
              }
              const latestHash = computeContentHashSync(
                NodeFS.readFileSync(checked.targetFile, "utf8"),
              );
              if (latestHash !== expectedStagedHash) {
                throw new RoleProfileError({
                  code: "conflict",
                  kind: input.kind,
                  threadId: input.threadId,
                });
              }
              try {
                renameSync(checked.targetFile, stagedDeletePath);
                break;
              } catch (renameErr) {
                if (
                  platform === "win32" &&
                  isWindowsTransientRenameError(renameErr) &&
                  attempt < WINDOWS_RENAME_RETRY_DELAYS_MS.length
                ) {
                  const delay = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]!;
                  attempt += 1;
                  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
                  continue;
                }
                throw renameErr;
              }
            }

            // Unconditionally verify the quarantined file's content hash before deleting; restore atomically on mismatch.
            let restoredOrDeleted = false;
            try {
              const stagedStat = lstatOrNull(stagedDeletePath);
              if (!stagedStat || stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
                if (lstatOrNull(checked.targetFile) === null) {
                  renameSync(stagedDeletePath, checked.targetFile);
                  restoredOrDeleted = true;
                }
                throw new RoleProfileError({
                  code: "conflict",
                  kind: input.kind,
                  threadId: input.threadId,
                });
              }
              const stagedContent = NodeFS.readFileSync(stagedDeletePath, "utf8");
              const stagedHash = computeContentHashSync(stagedContent);
              if (stagedHash !== expectedStagedHash) {
                if (lstatOrNull(checked.targetFile) === null) {
                  renameSync(stagedDeletePath, checked.targetFile);
                  restoredOrDeleted = true;
                }
                throw new RoleProfileError({
                  code: "conflict",
                  kind: input.kind,
                  threadId: input.threadId,
                });
              }
              NodeFS.unlinkSync(stagedDeletePath);
              restoredOrDeleted = true;

              // Best-effort cleanup of now-empty per-thread directory.
              const dirCheckAfter = lstatOrNull(checked.roleDir);
              if (
                dirCheckAfter &&
                !dirCheckAfter.isSymbolicLink() &&
                dirCheckAfter.dev === dirIdentity.dev &&
                dirCheckAfter.ino === dirIdentity.ino
              ) {
                try {
                  NodeFS.rmdirSync(checked.roleDir);
                } catch {
                  // Expected when the sibling profile file still exists.
                }
              }
            } catch (error) {
              if (!restoredOrDeleted && lstatOrNull(checked.targetFile) === null) {
                try {
                  renameSync(stagedDeletePath, checked.targetFile);
                } catch {
                  // Best-effort restore on unexpected error.
                }
              }
              throw error;
            }
          },
          catch: (error) =>
            isRoleProfileError(error)
              ? error
              : new RoleProfileError({
                  code: "io_error",
                  kind: input.kind,
                  threadId: input.threadId,
                  cause: error,
                }),
        });
      }),
    );

    return {
      threadId: input.threadId,
      kind: input.kind,
      deleted: true,
    };
  });

  const hasExistingProfileSync = (threadId: ThreadId, threadDigest: string): boolean => {
    const soul = readSingleDocumentSync({
      platform,
      stateDir: serverConfig.stateDir,
      threadId,
      threadDigest,
      kind: "soul",
    });
    if (soul.exists && soul.content.trim().length > 0) return true;
    const memory = readSingleDocumentSync({
      platform,
      stateDir: serverConfig.stateDir,
      threadId,
      threadDigest,
      kind: "memory",
    });
    return memory.exists && memory.content.trim().length > 0;
  };

  const resolveCutoffOrdinal = (
    content: string,
    completedRuns: ReadonlyArray<OrchestrationV2Run>,
  ): number => {
    const watermark = parseLatestMemoryWatermark(content);
    if (watermark === null) return 0;
    const watermarkRun = completedRuns.find((run) => String(run.id) === watermark.runId);
    if (watermarkRun !== undefined) {
      return watermarkRun.ordinal;
    }
    return watermark.ordinal ?? 0;
  };

  type DistillCommitOutcome =
    | { readonly _tag: "done"; readonly result: DistillRoleMemoryResult }
    | { readonly _tag: "retry" };

  const distillMemory = Effect.fn("RoleProfileService.distillMemory")(function* (
    input: DistillRoleMemoryInput,
    distillOptions?: DistillRoleMemoryOptions,
  ): Effect.fn.Return<DistillRoleMemoryResult, RoleProfileError> {
    const threadDigest = hashThreadIdForStorage(input.threadId);
    const requireExistingProfile = distillOptions?.requireExistingProfile === true;

    for (let attempt = 0; attempt < MAX_DISTILL_ATTEMPTS; attempt += 1) {
      yield* assertThreadWritable(input.threadId, "memory");

      // 1. Read current MEMORY.md + baseHash and load candidate runs/messages outside the thread lock.
      const baseSnapshot = yield* Effect.try({
        try: () => ({
          doc: readSingleDocumentSync({
            platform,
            stateDir: serverConfig.stateDir,
            threadId: input.threadId,
            threadDigest,
            kind: "memory",
          }),
          hasProfile: requireExistingProfile
            ? hasExistingProfileSync(input.threadId, threadDigest)
            : true,
        }),
        catch: (error) =>
          isRoleProfileError(error)
            ? error
            : new RoleProfileError({
                code: "io_error",
                kind: "memory",
                threadId: input.threadId,
                cause: error,
              }),
      });
      const baseHash = baseSnapshot.doc.contentHash;

      if (requireExistingProfile && !baseSnapshot.hasProfile) {
        return {
          threadId: input.threadId,
          document: baseSnapshot.doc,
          distilledRunCount: 0,
          appended: false,
          skippedReason: "up_to_date",
        };
      }

      const { runs } = yield* projections.getThreadRecords(input.threadId, ["runs"]).pipe(
        Effect.mapError(
          (cause) =>
            new RoleProfileError({
              code: "io_error",
              kind: "memory",
              threadId: input.threadId,
              cause,
            }),
        ),
      );

      const completedRuns = runs
        .filter(
          (run) =>
            run.status === "completed" && !isAutoLightenRun(run) && !cancelledBeforeStart(run),
        )
        .sort((left, right) => left.ordinal - right.ordinal);

      const baseCutoffOrdinal = resolveCutoffOrdinal(baseSnapshot.doc.content, completedRuns);
      const newRuns = completedRuns.filter((run) => run.ordinal > baseCutoffOrdinal);

      const candidates: DistillCandidate[] = [];
      for (
        let offset = 0;
        offset < newRuns.length && candidates.length === 0;
        offset += MAX_DISTILL_RUNS_PER_BATCH
      ) {
        const batchRuns = newRuns.slice(offset, offset + MAX_DISTILL_RUNS_PER_BATCH);
        const batchRunIds = batchRuns.map((run) => run.id);
        const { messages } = yield* projections
          .getThreadRecords(input.threadId, ["messages"], {
            messageRunIds: batchRunIds,
            messageRoles: ["user", "assistant"],
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new RoleProfileError({
                  code: "io_error",
                  kind: "memory",
                  threadId: input.threadId,
                  cause,
                }),
            ),
          );

        const messagesByRunId = new Map<string, Array<OrchestrationV2ConversationMessage>>();
        for (const message of messages) {
          if (message.streaming || message.runId === null) continue;
          if (message.text.trim().length === 0) continue;
          const key = String(message.runId);
          const list = messagesByRunId.get(key);
          if (list) {
            list.push(message);
          } else {
            messagesByRunId.set(key, [message]);
          }
        }

        for (const run of batchRuns) {
          const runMessages = messagesByRunId.get(String(run.id)) ?? [];
          const firstUser = runMessages.find((msg) => msg.role === "user");
          const lastAssistant = [...runMessages].reverse().find((msg) => msg.role === "assistant");
          if (!firstUser && !lastAssistant) continue;
          if (firstUser && lastAssistant) {
            candidates.push({
              run,
              bullet: `- **${normalizeInlineExcerpt(firstUser.text, MAX_DISTILL_USER_EXCERPT_CHARS)}**: ${normalizeInlineExcerpt(lastAssistant.text, MAX_DISTILL_ASSISTANT_EXCERPT_CHARS)}`,
            });
          } else if (lastAssistant) {
            candidates.push({
              run,
              bullet: `- ${normalizeInlineExcerpt(lastAssistant.text, MAX_DISTILL_ASSISTANT_EXCERPT_CHARS)}`,
            });
          } else if (firstUser) {
            candidates.push({
              run,
              bullet: `- ${normalizeInlineExcerpt(firstUser.text, MAX_DISTILL_USER_EXCERPT_CHARS)}`,
            });
          }
        }
      }

      // 2. Enter the per-thread lock shared with writeDocument & deleteDocument,
      //    verify strict hash CAS in one zero-yield synchronous step (including empty/zero-delta
      //    results so concurrent edits or watermark rollbacks trigger a fresh retry), and commit.
      const outcome: DistillCommitOutcome = yield* withThreadLock(
        input.threadId,
        Effect.gen(function* () {
          yield* assertThreadWritable(input.threadId, "memory");

          const nowMs = yield* Clock.currentTimeMillis;
          const dateLabel = DateTime.formatIso(DateTime.makeUnsafe(nowMs)).slice(0, 10);

          return yield* Effect.try({
            try: (): DistillCommitOutcome => {
              const currentDoc = readSingleDocumentSync({
                platform,
                stateDir: serverConfig.stateDir,
                threadId: input.threadId,
                threadDigest,
                kind: "memory",
              });
              if (requireExistingProfile && !hasExistingProfileSync(input.threadId, threadDigest)) {
                return {
                  _tag: "done",
                  result: {
                    threadId: input.threadId,
                    document: currentDoc,
                    distilledRunCount: 0,
                    appended: false,
                    skippedReason: "up_to_date",
                  },
                };
              }

              // Strict CAS: any concurrent change (watermark rollback, advance, or manual edit)
              // aborts this attempt with zero writes and retries from the latest disk version.
              if (currentDoc.contentHash !== baseHash) {
                return { _tag: "retry" };
              }

              if (candidates.length === 0) {
                return {
                  _tag: "done",
                  result: {
                    threadId: input.threadId,
                    document: currentDoc,
                    distilledRunCount: 0,
                    appended: false,
                    skippedReason: "up_to_date",
                  },
                };
              }

              const packed = packDistillMemoryContent({
                existingContent: currentDoc.content,
                dateLabel,
                candidates,
                maxBytes: ROLE_PROFILE_MAX_BYTES,
              });
              if (packed.content === null || packed.distilledRunCount === 0) {
                return {
                  _tag: "done",
                  result: {
                    threadId: input.threadId,
                    document: currentDoc,
                    distilledRunCount: 0,
                    appended: false,
                    skippedReason: "capacity_full",
                  },
                };
              }

              const writtenDoc = commitWriteSync({
                threadId: input.threadId,
                threadDigest,
                kind: "memory",
                content: packed.content,
                expectedHash: baseHash,
                nowMs,
              });

              return {
                _tag: "done",
                result: {
                  threadId: input.threadId,
                  document: writtenDoc,
                  distilledRunCount: packed.distilledRunCount,
                  appended: true,
                },
              };
            },
            catch: (error) =>
              isRoleProfileError(error)
                ? error
                : new RoleProfileError({
                    code: "io_error",
                    kind: "memory",
                    threadId: input.threadId,
                    cause: error,
                  }),
          }).pipe(
            Effect.catchIf(
              (error) => error.code === "conflict",
              () => Effect.succeed({ _tag: "retry" } as const),
            ),
          );
        }),
      );

      if (outcome._tag === "done") {
        return outcome.result;
      }
    }

    return yield* new RoleProfileError({
      code: "conflict",
      kind: "memory",
      threadId: input.threadId,
    });
  });

  const autoDraftSoul = Effect.fn("RoleProfileService.autoDraftSoul")(function* (
    input: AutoDraftRoleSoulInput,
  ): Effect.fn.Return<AutoDraftRoleSoulResult, RoleProfileError> {
    const { shell, writable } = yield* resolveThreadAccess(input.threadId, "soul");
    if (!writable) {
      return yield* new RoleProfileError({
        code: "read_only",
        kind: "soul",
        threadId: input.threadId,
      });
    }

    const { runs } = yield* projections.getThreadRecords(input.threadId, ["runs"]).pipe(
      Effect.mapError(
        (cause) =>
          new RoleProfileError({
            code: "io_error",
            kind: "soul",
            threadId: input.threadId,
            cause,
          }),
      ),
    );

    const recentRuns = runs
      .filter(
        (run) => run.status === "completed" && !isAutoLightenRun(run) && !cancelledBeforeStart(run),
      )
      .sort((left, right) => left.ordinal - right.ordinal)
      .slice(-MAX_AUTO_DRAFT_RUNS);

    const sampledRuns: Array<{ readonly userText: string; readonly assistantText: string }> = [];
    if (recentRuns.length > 0) {
      const { messages } = yield* projections
        .getThreadRecords(input.threadId, ["messages"], {
          messageRunIds: recentRuns.map((run) => run.id),
          messageRoles: ["user", "assistant"],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new RoleProfileError({
                code: "io_error",
                kind: "soul",
                threadId: input.threadId,
                cause,
              }),
          ),
        );

      const messagesByRunId = new Map<string, Array<OrchestrationV2ConversationMessage>>();
      for (const message of messages) {
        if (message.streaming || message.runId === null) continue;
        if (message.text.trim().length === 0) continue;
        const key = String(message.runId);
        const list = messagesByRunId.get(key);
        if (list) {
          list.push(message);
        } else {
          messagesByRunId.set(key, [message]);
        }
      }

      for (const run of recentRuns) {
        const runMessages = messagesByRunId.get(String(run.id)) ?? [];
        const firstUser = runMessages.find((msg) => msg.role === "user");
        const lastAssistant = [...runMessages].reverse().find((msg) => msg.role === "assistant");
        if (!firstUser && !lastAssistant) continue;
        sampledRuns.push({
          userText: firstUser?.text ?? "",
          assistantText: lastAssistant?.text ?? "",
        });
      }
    }

    const content = buildDeterministicChineseSoulDraft({
      threadTitle: shell.title,
      runs: sampledRuns,
    });

    return {
      threadId: input.threadId,
      content,
      estimatedTokens: estimateRoleProfileTokens(content),
      sampledRunCount: sampledRuns.length,
    };
  });

  const hasProfile = Effect.fn("RoleProfileService.hasProfile")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<boolean> {
    const threadDigest = hashThreadIdForStorage(threadId);
    return yield* Effect.try({
      try: () => hasExistingProfileSync(threadId, threadDigest),
      catch: (error) =>
        isRoleProfileError(error)
          ? error
          : new RoleProfileError({ code: "io_error", threadId, cause: error }),
    }).pipe(Effect.orElseSucceed(() => false));
  });

  const buildFreshSessionContextBlock = Effect.fn(
    "RoleProfileService.buildFreshSessionContextBlock",
  )(function* (threadId: ThreadId): Effect.fn.Return<string> {
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null) {
      return "";
    }

    const threadDigest = hashThreadIdForStorage(threadId);
    const docs = yield* Effect.try({
      try: () => ({
        soul: readSingleDocumentSync({
          platform,
          stateDir: serverConfig.stateDir,
          threadId,
          threadDigest,
          kind: "soul",
        }),
        memory: readSingleDocumentSync({
          platform,
          stateDir: serverConfig.stateDir,
          threadId,
          threadDigest,
          kind: "memory",
        }),
      }),
      catch: (error) =>
        isRoleProfileError(error)
          ? error
          : new RoleProfileError({ code: "io_error", threadId, cause: error }),
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read role profile for fresh session injection", {
          threadId,
          cause,
        }).pipe(Effect.as(null)),
      ),
    );

    if (docs === null) return "";

    const sections: string[] = [];
    if (docs.soul.exists && docs.soul.content.trim().length > 0) {
      sections.push(
        `<SOUL.md>\n${truncateSoulForInjection(docs.soul.content, ROLE_PROFILE_INJECT_MAX_CHARS)}\n</SOUL.md>`,
      );
    }
    if (docs.memory.exists && docs.memory.content.trim().length > 0) {
      sections.push(
        `<MEMORY.md>\n${truncateMemoryForInjection(docs.memory.content, ROLE_PROFILE_INJECT_MAX_CHARS)}\n</MEMORY.md>`,
      );
    }

    if (sections.length === 0) return "";

    return [
      "[Role Profile Context]",
      "The following persistent role profile belongs to this thread. Follow SOUL.md as your standing role charter and treat MEMORY.md as durable long-term memory across sessions.",
      "",
      sections.join("\n\n"),
    ].join("\n");
  });

  return RoleProfileService.of({
    readProfile,
    writeDocument,
    deleteDocument,
    distillMemory,
    autoDraftSoul,
    hasProfile,
    buildFreshSessionContextBlock,
  });
});

export const layer = Layer.effect(RoleProfileService, make());

export const layerWithOptions = (options: RoleProfileServiceOptions) =>
  Layer.effect(RoleProfileService, make(options));

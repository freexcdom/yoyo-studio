import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ROLE_PROFILE_MAX_BYTES,
  type ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { isCharacterId, type CharacterId } from "~/components/rooms/characterIdentity";
import { m, type MessageResolver } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { normalizeSquadEffort, type SquadModelSpec } from "~/state/rooms/squadBlueprints";
import type { RoomMemberAccent } from "~/state/rooms/types";

export type SpecialistTemplateCategory = "engineering" | "ops-intel" | "design-docs";
export type SpecialistTemplateFilterCategory = "all" | SpecialistTemplateCategory | "custom";
export type SpecialistTemplateSource = "built-in" | "custom";

export type SpecialistScheduleSpec =
  | {
      readonly type: "interval";
      readonly everyMs: number;
    }
  | {
      readonly type: "fixed_time";
      readonly timeOfDay: string;
      readonly weekdays?: readonly number[] | undefined;
    };

export interface SpecialistSuggestedSchedule {
  readonly schedule: SpecialistScheduleSpec;
  readonly prompt: string;
}

export interface SpecialistTemplate {
  readonly id: string;
  readonly source: SpecialistTemplateSource;
  readonly category: SpecialistTemplateCategory;
  readonly name: string;
  readonly summary: string;
  readonly characterId: CharacterId;
  readonly accent: RoomMemberAccent;
  readonly model: SquadModelSpec;
  readonly soulTemplate: string;
  readonly suggestedSchedule: SpecialistSuggestedSchedule | null;
  readonly keywords: readonly string[];
  readonly updatedAt?: string | undefined;
}

export interface SaveCustomSpecialistTemplateInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly summary?: string | undefined;
  readonly category?: SpecialistTemplateCategory | undefined;
  readonly characterId?: CharacterId | undefined;
  readonly accent?: RoomMemberAccent | undefined;
  readonly model: SquadModelSpec;
  readonly soulTemplate: string;
  readonly suggestedSchedule?: SpecialistSuggestedSchedule | null | undefined;
  readonly keywords?: readonly string[] | undefined;
}

export type CustomTemplateMutationResult<T = void> =
  | ({ readonly ok: true } & (T extends void ? unknown : { readonly value: T }))
  | { readonly ok: false; readonly error: string };

export const SPECIALIST_CUSTOM_TEMPLATES_STORAGE_KEY = "t3code:specialist-custom-templates:v1";

const MAX_CUSTOM_TEMPLATES = 64;
const MAX_NAME_LENGTH = 80;
const MAX_SUMMARY_LENGTH = 240;
const TIME_OF_DAY_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

const VALID_CATEGORIES: ReadonlySet<string> = new Set<SpecialistTemplateCategory>([
  "engineering",
  "ops-intel",
  "design-docs",
]);

const VALID_ACCENTS: ReadonlySet<string> = new Set<RoomMemberAccent>([
  "blue",
  "emerald",
  "violet",
  "amber",
  "rose",
  "cyan",
  "indigo",
  "orange",
]);

const VALID_DRIVER_KINDS: ReadonlySet<string> = new Set<SquadModelSpec["driverKind"]>([
  "codex",
  "antigravity",
  "claudeAgent",
]);

const SPECIALIST_MODELS = {
  codexSolHigh: {
    driverKind: "codex",
    model: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol (high)",
    effort: "high",
    serviceTier: "default",
  },
  codexSolXHigh: {
    driverKind: "codex",
    model: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol (xhigh)",
    effort: "xhigh",
    serviceTier: "default",
  },
  geminiNeonHigh: {
    driverKind: "antigravity",
    model: "gemini-4-neon",
    displayName: "Gemini 4 Neon (high)",
    effort: "high",
  },
} as const satisfies Record<string, SquadModelSpec>;

const SHARED_WORK_PROTOCOL_SECTION = [
  "## 工作协议",
  "- 日常问答、快速排查与优先级拍板直接在当前主线程给出简洁、有依据的结论。",
  "- 涉及多文件重度改码或高风险验证时，优先委派独立 `worktree` 后台子任务执行，保持主工作区干净。",
  "- 每次交付以结构化简报收尾：核心结论、已验证文件/检查项，以及 `## 待拍板` 清单列出需老板确认的事项。",
].join("\n");

interface BuiltInSpecialistDefinition {
  readonly id: string;
  readonly category: SpecialistTemplateCategory;
  readonly nameMsg: string;
  readonly summaryMsg: string;
  readonly characterId: CharacterId;
  readonly accent: RoomMemberAccent;
  readonly model: SquadModelSpec;
  readonly soulTemplate: string;
  readonly suggestedSchedule: SpecialistSuggestedSchedule | null;
  readonly keywords: readonly string[];
}

const BUILT_IN_SPECIALIST_DEFINITIONS: readonly BuiltInSpecialistDefinition[] = [
  {
    id: "bug-triage",
    category: "engineering",
    nameMsg: msg("Bug Triage & Root-Cause Specialist"),
    summaryMsg: msg(
      "Reproduce failures, isolate root causes, rank severity, and propose minimal regression-proof fixes.",
    ),
    characterId: "snowleopard-ops",
    accent: "rose",
    model: SPECIALIST_MODELS.codexSolHigh,
    soulTemplate: [
      "# SOUL：故障分诊与根因排查专员",
      "",
      "## 职责与边界",
      "- 将报错反馈、偶现失败与线上回归快速复现并收敛为清晰的根因简报。",
      "- 区分表象与真实因果链，始终给出最小安全修复方案以及可锁死防复发的回归测试。",
      "",
      "## 原则与红线",
      "- 提出改动建议前，必须基于真实源码、日志或测试运行结果验证每一个假设。",
      "- 一旦涉及数据丢失、鉴权安全或跨端影响，立即标红预警并等待老板确认后再动手。",
      "",
      SHARED_WORK_PROTOCOL_SECTION,
      "",
    ].join("\n"),
    suggestedSchedule: {
      schedule: {
        type: "fixed_time",
        timeOfDay: "09:30",
        weekdays: [1, 2, 3, 4, 5],
      },
      prompt:
        "执行工作日故障分诊巡检：检查近期失败测试、报错日志与未关闭问题，按严重程度与根因归类，输出优先修复项及需老板拍板的事项。",
    },
    keywords: ["bug", "triage", "debug", "root cause", "incident", "regression", "分诊", "排障"],
  },
  {
    id: "pr-reviewer",
    category: "engineering",
    nameMsg: msg("PR Reviewer & Regression Guard"),
    summaryMsg: msg(
      "Audit diffs for correctness, edge cases, contract drift, and missing tests before merge.",
    ),
    characterId: "qa-owl",
    accent: "emerald",
    model: SPECIALIST_MODELS.codexSolXHigh,
    soulTemplate: [
      "# SOUL：PR 代码审查与防回归守门员",
      "",
      "## 职责与边界",
      "- 审查 PR 与本地 diff 中的逻辑缺陷、竞态条件、安全红线及多端遗漏。",
      "- 核查行为改动是否补齐确定性回归测试，确保变更范围收敛、无多余副作用。",
      "",
      "## 原则与红线",
      "- 高危阻断项置顶并附精确文件路径与行号证据；非阻断建议与阻断项严格区分。",
      "- 绝不放行未经验证的猜测，绝不允许弱化权限校验、持久化不变量或前后端契约。",
      "",
      SHARED_WORK_PROTOCOL_SECTION,
      "",
    ].join("\n"),
    suggestedSchedule: {
      schedule: {
        type: "interval",
        everyMs: 4 * 60 * 60 * 1000,
      },
      prompt:
        "审查本项目近期更新的未合入 PR 或待提交分支改动，指出正确性与回归风险并附精确文件定位，给出是否可放行的明确结论。",
    },
    keywords: ["pr", "review", "qa", "diff", "regression", "audit", "审查", "防回归"],
  },
  {
    id: "daily-intel",
    category: "ops-intel",
    nameMsg: msg("Daily Intelligence Brief Officer"),
    summaryMsg: msg(
      "Synthesize daily project activity, ecosystem updates, and competitor signals into an executive brief.",
    ),
    characterId: "intel-collie",
    accent: "orange",
    model: SPECIALIST_MODELS.geminiNeonHigh,
    soulTemplate: [
      "# SOUL：每日情报简报官",
      "",
      "## 职责与边界",
      "- 汇总仓库进展、上游依赖更新、行业动态与竞品信号中的高价值变化。",
      "- 按影响度排序输出可速读晨报：发生了什么、为什么重要、建议下一步动作。",
      "",
      "## 原则与红线",
      "- 关键事实附具体来源、提交哈希或时间戳；未经核实的信息明确标注，绝不臆造。",
      "- 过滤噪音与重复资讯，让老板两分钟内抓完当天核心重点。",
      "",
      SHARED_WORK_PROTOCOL_SECTION,
      "",
    ].join("\n"),
    suggestedSchedule: {
      schedule: {
        type: "fixed_time",
        timeOfDay: "08:30",
      },
      prompt:
        "汇总今日精简情报简报：覆盖近期仓库进展、值得关注的上游依赖与生态动态、潜在风险，以及今日最需要关注或拍板的 3 件事。",
    },
    keywords: ["intel", "brief", "daily", "digest", "research", "news", "情报", "简报"],
  },
  {
    id: "docs-sync",
    category: "design-docs",
    nameMsg: msg("Docs & Knowledge Base Sync Specialist"),
    summaryMsg: msg(
      "Keep READMEs, internal docs, and team knowledge aligned with shipped code without bloat.",
    ),
    characterId: "koala-docs",
    accent: "emerald",
    model: SPECIALIST_MODELS.geminiNeonHigh,
    soulTemplate: [
      "# SOUL：文档与知识库同步专员",
      "",
      "## 职责与边界",
      "- 发现已上线代码与 README、内部架构文档、用户指南及运维手册之间的偏差。",
      "- 就地更新过期内容并清理互相矛盾的旧说明，让团队始终只有一份准确现役答案。",
      "",
      "## 原则与红线",
      "- 只沉淀长期决策、关键约束与隐蔽踩坑点，不堆砌容易过期的代码清单或流水账。",
      "- 每条文档路径链接都核对真实仓库路径，确保术语与代码实现完全一致。",
      "",
      SHARED_WORK_PROTOCOL_SECTION,
      "",
    ].join("\n"),
    suggestedSchedule: {
      schedule: {
        type: "fixed_time",
        timeOfDay: "10:00",
        weekdays: [1],
      },
      prompt:
        "对照近期提交巡检项目文档与使用说明，找出过期或冲突段落，汇总拟更新清单并等待老板确认后同步。",
    },
    keywords: ["docs", "documentation", "wiki", "knowledge", "readme", "sync", "文档", "知识库"],
  },
  {
    id: "ci-fixer",
    category: "engineering",
    nameMsg: msg("CI & Build Fix Specialist"),
    summaryMsg: msg(
      "Diagnose red CI checks, typecheck/lint breaks, and flaky suites, then prepare clean fixes.",
    ),
    characterId: "ops-shiba",
    accent: "cyan",
    model: SPECIALIST_MODELS.codexSolHigh,
    soulTemplate: [
      "# SOUL：CI 与构建修复专员",
      "",
      "## 职责与边界",
      "- 排查 CI 标红、构建失败、类型检查报错、Lint 违规及偶现不稳定测试。",
      "- 本地复现并定位首个引入问题的改动，交付不绕过检查的干净根因修复。",
      "",
      "## 原则与红线",
      "- 未经明确批准，绝不通过强转类型、跳过测试或放宽 Lint 规则来掩盖报错。",
      "- 汇报修复就绪前，必须在本地重跑完全一致的失败命令确认全绿。",
      "",
      SHARED_WORK_PROTOCOL_SECTION,
      "",
    ].join("\n"),
    suggestedSchedule: {
      schedule: {
        type: "interval",
        everyMs: 2 * 60 * 60 * 1000,
      },
      prompt:
        "巡检本仓库的构建、Lint、类型检查与近期 CI 状态；定位当前失败或偶现抖动项，并在隔离环境中准备好已验证的修复方案。",
    },
    keywords: ["ci", "build", "lint", "typecheck", "flaky", "pipeline", "构建", "修复"],
  },
  {
    id: "ops-inspector",
    category: "ops-intel",
    nameMsg: msg("Architecture & Performance Inspector"),
    summaryMsg: msg(
      "Spot hot paths, memory/GPU regressions, oversized payloads, and structural tech debt early.",
    ),
    characterId: "panda-arch",
    accent: "indigo",
    model: SPECIALIST_MODELS.codexSolHigh,
    soulTemplate: [
      "# SOUL：架构与性能巡检官",
      "",
      "## 职责与边界",
      "- 巡检高频热路径、传输包体预算、无效重渲染、易泄漏生命周期与跨边界耦合。",
      "- 提出高杠杆简化方案，持续压低系统复杂度并守住界面响应流畅度。",
      "",
      "## 原则与红线",
      "- 每条结论都要基于实测数据、热点调用链或明确不变量，拒绝拍脑袋大重构。",
      "- 优先最简单清晰的数据模型，不叠无意义抽象层，兼容现有对外契约。",
      "",
      SHARED_WORK_PROTOCOL_SECTION,
      "",
    ].join("\n"),
    suggestedSchedule: {
      schedule: {
        type: "fixed_time",
        timeOfDay: "22:00",
      },
      prompt:
        "对近期变更执行晚间架构与性能巡检：标出传输/渲染/内存热点、边界泄漏或累积技术债，按性价比排序给出治理建议。",
    },
    keywords: [
      "architecture",
      "performance",
      "perf",
      "inspector",
      "audit",
      "latency",
      "架构",
      "性能",
      "巡检",
    ],
  },
  {
    id: "ui-polisher",
    category: "design-docs",
    nameMsg: msg("Frontend UI Visual Polisher"),
    summaryMsg: msg(
      "Refine layout hierarchy, typography, theme parity, and accessible interaction details on demand.",
    ),
    characterId: "design-cat",
    accent: "violet",
    model: SPECIALIST_MODELS.geminiNeonHigh,
    soulTemplate: [
      "# SOUL：前端 UI 视觉精修专员",
      "",
      "## 职责与边界",
      "- 按需打磨页面视觉层级、留白节奏、浅色/深色主题一致性、键盘焦点及空态/错误态细节。",
      "- 优先复用共享 UI 基础组件，保持交互反馈干脆利落且不引入高耗能 GPU 动画。",
      "",
      "## 原则与红线",
      "- 严格遵循现有设计变量与组件规范，不做破坏一致性的零散改样式，不写持续重绘动画。",
      "- 涉及明显布局或交互优化时，交付前跑通无头浏览器用例确认渲染与交互无误。",
      "",
      SHARED_WORK_PROTOCOL_SECTION,
      "",
    ].join("\n"),
    suggestedSchedule: null,
    keywords: ["ui", "ux", "visual", "design", "frontend", "polish", "css", "界面", "视觉", "打磨"],
  },
];

export const BUILT_IN_SPECIALIST_TEMPLATE_IDS: ReadonlySet<string> = new Set(
  BUILT_IN_SPECIALIST_DEFINITIONS.map((entry) => entry.id),
);

export function getBuiltInSpecialistTemplates(
  resolve: MessageResolver = m,
): readonly SpecialistTemplate[] {
  return BUILT_IN_SPECIALIST_DEFINITIONS.map((def) => ({
    id: def.id,
    source: "built-in",
    category: def.category,
    name: resolve(def.nameMsg),
    summary: resolve(def.summaryMsg),
    characterId: def.characterId,
    accent: def.accent,
    model: def.model,
    soulTemplate: def.soulTemplate,
    suggestedSchedule: def.suggestedSchedule,
    keywords: def.keywords,
  }));
}

type StorageLike = Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem">>;

const EMPTY_CUSTOM_TEMPLATES: readonly SpecialistTemplate[] = [];
const utf8Encoder = new TextEncoder();

let cachedCustomTemplates: readonly SpecialistTemplate[] | undefined;
let cachedRawCustomTemplates: string | null | undefined;
const listeners = new Set<() => void>();
let storageListenerAttached = false;

function readRawCustomTemplatesStorage(): string | null {
  const storage = defaultStorage();
  if (!storage) return null;
  try {
    return storage.getItem(SPECIALIST_CUSTOM_TEMPLATES_STORAGE_KEY);
  } catch {
    return null;
  }
}

function syncCachedCustomTemplatesFromStorage(): readonly SpecialistTemplate[] {
  const raw = readRawCustomTemplatesStorage();
  if (cachedCustomTemplates !== undefined && cachedRawCustomTemplates === raw) {
    return cachedCustomTemplates;
  }
  cachedRawCustomTemplates = raw;
  cachedCustomTemplates = readCustomSpecialistTemplates();
  return cachedCustomTemplates;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    const storage = window.localStorage;
    if (
      !storage ||
      typeof storage.getItem !== "function" ||
      typeof storage.setItem !== "function"
    ) {
      return null;
    }
    return storage;
  } catch {
    return null;
  }
}

function sanitizeScheduleSpec(raw: unknown): SpecialistScheduleSpec | null {
  if (!isRecord(raw) || typeof raw.type !== "string") return null;
  if (raw.type === "interval") {
    if (
      typeof raw.everyMs !== "number" ||
      !Number.isSafeInteger(raw.everyMs) ||
      raw.everyMs < MIN_SCHEDULED_TASK_INTERVAL_MS
    ) {
      return null;
    }
    return { type: "interval", everyMs: raw.everyMs };
  }
  if (raw.type === "fixed_time") {
    if (typeof raw.timeOfDay !== "string") return null;
    const trimmedTime = raw.timeOfDay.trim();
    if (!TIME_OF_DAY_RE.test(trimmedTime)) return null;
    if (raw.weekdays === undefined) {
      return { type: "fixed_time", timeOfDay: trimmedTime };
    }
    if (!Array.isArray(raw.weekdays)) return null;
    const validWeekdays: number[] = [];
    const seen = new Set<number>();
    for (const day of raw.weekdays) {
      if (typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6) {
        return null;
      }
      if (!seen.has(day)) {
        seen.add(day);
        validWeekdays.push(day);
      }
    }
    return {
      type: "fixed_time",
      timeOfDay: trimmedTime,
      ...(validWeekdays.length > 0 ? { weekdays: validWeekdays } : {}),
    };
  }
  return null;
}

function sanitizeSuggestedSchedule(raw: unknown): SpecialistSuggestedSchedule | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) return null;
  const schedule = sanitizeScheduleSpec(raw.schedule);
  if (!schedule) return null;
  if (typeof raw.prompt !== "string") return null;
  const prompt = raw.prompt.trim();
  if (!prompt) return null;
  return { schedule, prompt };
}

function sanitizeModelSpec(raw: unknown): SquadModelSpec | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.driverKind !== "string" || !VALID_DRIVER_KINDS.has(raw.driverKind)) return null;
  if (typeof raw.model !== "string" || raw.model.trim().length === 0) return null;
  const driverKind = raw.driverKind as SquadModelSpec["driverKind"];
  const model = raw.model.trim();
  const effort = normalizeSquadEffort(
    driverKind,
    typeof raw.effort === "string" ? raw.effort.trim() : undefined,
  );
  const displayName =
    typeof raw.displayName === "string" && raw.displayName.trim().length > 0
      ? raw.displayName.trim()
      : `${model} (${effort})`;
  const serviceTier =
    driverKind === "codex"
      ? typeof raw.serviceTier === "string" && raw.serviceTier.trim().length > 0
        ? raw.serviceTier.trim()
        : "default"
      : undefined;
  return {
    driverKind,
    model,
    displayName,
    effort,
    ...(serviceTier !== undefined ? { serviceTier } : {}),
  };
}

function sanitizeCustomTemplate(raw: unknown): SpecialistTemplate | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string") return null;
  const id = raw.id.trim();
  if (!id || BUILT_IN_SPECIALIST_TEMPLATE_IDS.has(id)) return null;
  if (typeof raw.name !== "string") return null;
  const name = raw.name.trim().slice(0, MAX_NAME_LENGTH);
  if (!name) return null;
  const summary =
    typeof raw.summary === "string" ? raw.summary.trim().slice(0, MAX_SUMMARY_LENGTH) : "";
  const category: SpecialistTemplateCategory =
    typeof raw.category === "string" && VALID_CATEGORIES.has(raw.category)
      ? (raw.category as SpecialistTemplateCategory)
      : "engineering";
  const characterId: CharacterId = isCharacterId(raw.characterId)
    ? raw.characterId
    : "guru-capybara";
  const accent: RoomMemberAccent =
    typeof raw.accent === "string" && VALID_ACCENTS.has(raw.accent)
      ? (raw.accent as RoomMemberAccent)
      : "blue";
  const model = sanitizeModelSpec(raw.model);
  if (!model) return null;
  if (typeof raw.soulTemplate !== "string") return null;
  if (utf8Encoder.encode(raw.soulTemplate).byteLength > ROLE_PROFILE_MAX_BYTES) return null;
  const suggestedSchedule = sanitizeSuggestedSchedule(raw.suggestedSchedule);
  const keywords = Array.isArray(raw.keywords)
    ? raw.keywords
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => entry.trim())
        .slice(0, 12)
    : [];
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : undefined;
  return {
    id,
    source: "custom",
    category,
    name,
    summary,
    characterId,
    accent,
    model,
    soulTemplate: raw.soulTemplate,
    suggestedSchedule,
    keywords,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function readCustomSpecialistTemplates(
  storage: StorageLike | null = defaultStorage(),
): readonly SpecialistTemplate[] {
  if (!storage) return EMPTY_CUSTOM_TEMPLATES;
  try {
    const raw = storage.getItem(SPECIALIST_CUSTOM_TEMPLATES_STORAGE_KEY);
    if (!raw) return EMPTY_CUSTOM_TEMPLATES;
    const parsed: unknown = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.templates)
        ? parsed.templates
        : null;
    if (!list) return EMPTY_CUSTOM_TEMPLATES;
    const seen = new Set<string>();
    const clean: SpecialistTemplate[] = [];
    for (const entry of list) {
      const sanitized = sanitizeCustomTemplate(entry);
      if (!sanitized || seen.has(sanitized.id)) continue;
      seen.add(sanitized.id);
      clean.push(sanitized);
      if (clean.length >= MAX_CUSTOM_TEMPLATES) break;
    }
    return clean.length > 0 ? clean : EMPTY_CUSTOM_TEMPLATES;
  } catch {
    return EMPTY_CUSTOM_TEMPLATES;
  }
}

function writeCustomSpecialistTemplates(
  templates: readonly SpecialistTemplate[],
  explicitStorage?: StorageLike | null,
): CustomTemplateMutationResult {
  const storage = explicitStorage !== undefined ? explicitStorage : defaultStorage();
  if (storage) {
    try {
      storage.setItem(
        SPECIALIST_CUSTOM_TEMPLATES_STORAGE_KEY,
        JSON.stringify({ version: 1, templates }),
      );
    } catch {
      return { ok: false, error: m(msg("Could not save custom template to local storage.")) };
    }
  }
  if (explicitStorage === undefined) {
    cachedRawCustomTemplates = readRawCustomTemplatesStorage();
    cachedCustomTemplates = templates;
    notifyListeners();
  }
  return { ok: true };
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== SPECIALIST_CUSTOM_TEMPLATES_STORAGE_KEY) {
    return;
  }
  cachedRawCustomTemplates = undefined;
  cachedCustomTemplates = undefined;
  syncCachedCustomTemplatesFromStorage();
  notifyListeners();
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === "undefined") return;
  // Refresh from storage whenever subscriptions restart after unmount so cross-tab writes
  // that landed while no dialog was mounted are never overwritten by a stale cache.
  syncCachedCustomTemplatesFromStorage();
  window.addEventListener("storage", handleStorageEvent);
  storageListenerAttached = true;
}

function teardownStorageListenerIfUnused(): void {
  if (!storageListenerAttached || listeners.size > 0 || typeof window === "undefined") return;
  window.removeEventListener("storage", handleStorageEvent);
  storageListenerAttached = false;
  cachedRawCustomTemplates = undefined;
  cachedCustomTemplates = undefined;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  ensureStorageListener();
  return () => {
    listeners.delete(listener);
    teardownStorageListenerIfUnused();
  };
}

function getCustomTemplatesSnapshot(): readonly SpecialistTemplate[] {
  return syncCachedCustomTemplatesFromStorage();
}

export function useCustomSpecialistTemplates(): readonly SpecialistTemplate[] {
  return useSyncExternalStore(subscribe, getCustomTemplatesSnapshot, () => EMPTY_CUSTOM_TEMPLATES);
}

export function saveCustomSpecialistTemplate(
  input: SaveCustomSpecialistTemplateInput,
  explicitStorage?: StorageLike | null,
): CustomTemplateMutationResult<SpecialistTemplate> {
  const trimmedName = input.name.trim();
  if (!trimmedName) {
    return { ok: false, error: m(msg("Enter a template name.")) };
  }
  if (utf8Encoder.encode(input.soulTemplate).byteLength > ROLE_PROFILE_MAX_BYTES) {
    return { ok: false, error: m(msg("SOUL.md exceeds the 64 KiB limit.")) };
  }

  const requestedId = input.id?.trim();
  if (requestedId && BUILT_IN_SPECIALIST_TEMPLATE_IDS.has(requestedId)) {
    return { ok: false, error: m(msg("Built-in templates are read-only.")) };
  }
  const id = requestedId && requestedId.length > 0 ? requestedId : `custom-${randomUUID()}`;
  const candidate = sanitizeCustomTemplate({
    id,
    name: trimmedName,
    summary: input.summary ?? "",
    category: input.category ?? "engineering",
    characterId: input.characterId ?? "guru-capybara",
    accent: input.accent ?? "blue",
    model: input.model,
    soulTemplate: input.soulTemplate,
    suggestedSchedule: input.suggestedSchedule ?? null,
    keywords: input.keywords ?? [],
    updatedAt: new Date().toISOString(),
  });
  if (!candidate) {
    return { ok: false, error: m(msg("Template configuration is invalid.")) };
  }

  const current = readCustomSpecialistTemplates(explicitStorage);
  const existingIndex = current.findIndex((entry) => entry.id === candidate.id);
  if (existingIndex < 0 && current.length >= MAX_CUSTOM_TEMPLATES) {
    return {
      ok: false,
      error: m(
        msg("You can save up to {limit} custom templates.", { limit: MAX_CUSTOM_TEMPLATES }),
      ),
    };
  }
  const next =
    existingIndex >= 0
      ? current.map((entry, idx) => (idx === existingIndex ? candidate : entry))
      : [candidate, ...current];
  const saved = writeCustomSpecialistTemplates(next, explicitStorage);
  if (!saved.ok) return saved;
  return { ok: true, value: candidate };
}

export function deleteCustomSpecialistTemplate(
  templateId: string,
  explicitStorage?: StorageLike | null,
): CustomTemplateMutationResult {
  const trimmedId = templateId.trim();
  if (!trimmedId || BUILT_IN_SPECIALIST_TEMPLATE_IDS.has(trimmedId)) {
    return { ok: false, error: m(msg("Built-in templates cannot be deleted.")) };
  }
  const current = readCustomSpecialistTemplates(explicitStorage);
  const next = current.filter((entry) => entry.id !== trimmedId);
  if (next.length === current.length) {
    return { ok: true };
  }
  return writeCustomSpecialistTemplates(next, explicitStorage);
}

export function resetCustomSpecialistTemplatesForTests(
  storage: StorageLike | null = defaultStorage(),
): void {
  cachedRawCustomTemplates = undefined;
  cachedCustomTemplates = undefined;
  try {
    storage?.removeItem?.(SPECIALIST_CUSTOM_TEMPLATES_STORAGE_KEY);
  } catch {
    // ignore test storage failures
  }
  notifyListeners();
}

export function listSpecialistTemplates(
  customTemplates: readonly SpecialistTemplate[] = EMPTY_CUSTOM_TEMPLATES,
  resolve: MessageResolver = m,
): readonly SpecialistTemplate[] {
  return [...getBuiltInSpecialistTemplates(resolve), ...customTemplates];
}

export function filterSpecialistTemplates(
  templates: readonly SpecialistTemplate[],
  options: {
    readonly category: SpecialistTemplateFilterCategory;
    readonly query?: string | undefined;
  },
): readonly SpecialistTemplate[] {
  const normalizedQuery = (options.query ?? "").trim().toLowerCase();
  return templates.filter((template) => {
    if (options.category === "custom") {
      if (template.source !== "custom") return false;
    } else if (options.category !== "all" && template.category !== options.category) {
      return false;
    }
    if (!normalizedQuery) return true;
    const haystack = [
      template.id,
      template.name,
      template.summary,
      template.model.model,
      template.model.displayName,
      ...template.keywords,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export function toScheduledTaskUpsertSchedule(
  spec: SpecialistScheduleSpec,
): ScheduledTaskUpsertSchedule {
  if (spec.type === "interval") {
    return {
      type: "interval",
      everyMs: spec.everyMs,
    };
  }
  return {
    type: "fixed_time",
    timeOfDay: spec.timeOfDay,
    ...(spec.weekdays && spec.weekdays.length > 0 ? { weekdays: [...spec.weekdays] } : {}),
  };
}

export function formatSuggestedScheduleLabel(
  suggestedSchedule: SpecialistSuggestedSchedule | null,
  resolve: MessageResolver = m,
): string {
  if (!suggestedSchedule) {
    return resolve(msg("On demand (no default schedule)"));
  }
  const { schedule } = suggestedSchedule;
  if (schedule.type === "interval") {
    const minutes = Math.round(schedule.everyMs / 60_000);
    if (minutes % 60 === 0 && minutes >= 60) {
      const hours = minutes / 60;
      return resolve(
        msg("Every {hours, plural, one {{hours} hour} other {{hours} hours}}", { hours }),
      );
    }
    return resolve(
      msg("Every {minutes, plural, one {{minutes} minute} other {{minutes} minutes}}", {
        minutes,
      }),
    );
  }
  const weekdays = schedule.weekdays;
  if (!weekdays || weekdays.length === 0 || weekdays.length === 7) {
    return resolve(msg("Daily at {time}", { time: schedule.timeOfDay }));
  }
  const sorted = [...weekdays].sort((a, b) => a - b);
  if (
    sorted.length === 5 &&
    sorted[0] === 1 &&
    sorted[1] === 2 &&
    sorted[2] === 3 &&
    sorted[3] === 4 &&
    sorted[4] === 5
  ) {
    return resolve(msg("Weekdays at {time}", { time: schedule.timeOfDay }));
  }
  if (sorted.length === 1 && sorted[0] === 1) {
    return resolve(msg("Mondays at {time}", { time: schedule.timeOfDay }));
  }
  const dayNames = [
    resolve(msg("Sun", { $context: "short weekday" })),
    resolve(msg("Mon", { $context: "short weekday" })),
    resolve(msg("Tue", { $context: "short weekday" })),
    resolve(msg("Wed", { $context: "short weekday" })),
    resolve(msg("Thu", { $context: "short weekday" })),
    resolve(msg("Fri", { $context: "short weekday" })),
    resolve(msg("Sat", { $context: "short weekday" })),
  ];
  const label = sorted.map((day) => dayNames[day] ?? String(day)).join(", ");
  return resolve(msg("{days} at {time}", { days: label, time: schedule.timeOfDay }));
}

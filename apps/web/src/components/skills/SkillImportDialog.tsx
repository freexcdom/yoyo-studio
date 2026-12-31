import {
  AGENT_SKILL_BUILTIN_CATEGORIES,
  AGENT_SKILL_MAX_IMPORT_BYTES,
  AGENT_SKILL_MAX_IMPORT_FILES,
  type AgentSkillCatalogMeta,
  type AgentSkillImportFileEntry,
  type GlobalAgentSkillLocation,
  type ImportAgentSkillInput,
  type ManagedAgentSkillProjectSummary,
  type ProjectAgentSkillLocation,
  type ProjectId,
} from "@t3tools/contracts";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  CheckIcon,
  ClipboardPasteIcon,
  FolderUpIcon,
  GithubIcon,
  TagIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "../../lib/utils";
import {
  ALL_GLOBAL_SKILL_LOCATIONS,
  agentSkillCategoryLabel,
  agentSkillLocationLabel,
  agentSkillProviderLabel,
  normalizeSkillSlugInput,
} from "../settings/agentSkillsLogic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";

type ImportTab = "upload" | "paste" | "github";

type StagedUpload =
  | {
      readonly kind: "zip";
      readonly fileName: string;
      readonly archiveBase64: string;
      readonly sizeBytes: number;
    }
  | {
      readonly kind: "files";
      readonly label: string;
      readonly files: ReadonlyArray<AgentSkillImportFileEntry>;
      readonly totalBytes: number;
    };

export interface SkillImportDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly projects: ReadonlyArray<ManagedAgentSkillProjectSummary>;
  readonly defaultProjectId: ProjectId | null;
  readonly supportsStandbyMode?: boolean;
  readonly submitting: boolean;
  readonly onSubmit: (input: ImportAgentSkillInput) => Promise<boolean>;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function inferRelativePathFromFile(file: File): string {
  const rel = (file as File & { readonly webkitRelativePath?: string }).webkitRelativePath;
  if (rel && rel.trim().length > 0) {
    return rel.replace(/\\/g, "/");
  }
  return file.name;
}

/**
 * Wrapper unmounts the inner form whenever closed so reopening always starts cleanly with the
 * latest `defaultProjectId` & `projects` and never retains stale staged files or overwrite flags.
 */
export function SkillImportDialog({
  open,
  onOpenChange,
  projects,
  defaultProjectId,
  supportsStandbyMode = true,
  submitting,
  onSubmit,
}: SkillImportDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submitting) return;
        onOpenChange(nextOpen);
      }}
    >
      {open ? (
        <SkillImportDialogBody
          projects={projects}
          defaultProjectId={defaultProjectId}
          supportsStandbyMode={supportsStandbyMode}
          submitting={submitting}
          onClose={() => onOpenChange(false)}
          onSubmit={onSubmit}
        />
      ) : null}
    </Dialog>
  );
}

interface SkillImportDialogBodyProps {
  readonly projects: ReadonlyArray<ManagedAgentSkillProjectSummary>;
  readonly defaultProjectId: ProjectId | null;
  readonly supportsStandbyMode: boolean;
  readonly submitting: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (input: ImportAgentSkillInput) => Promise<boolean>;
}

function SkillImportDialogBody({
  projects,
  defaultProjectId,
  supportsStandbyMode,
  submitting,
  onClose,
  onSubmit,
}: SkillImportDialogBodyProps) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [tab, setTab] = useState<ImportTab>("upload");
  const [stagedUpload, setStagedUpload] = useState<StagedUpload | null>(null);
  const [stagingFiles, setStagingFiles] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const [pasteContent, setPasteContent] = useState("");
  const [githubUrl, setGithubUrl] = useState("");

  const [scope, setScope] = useState<"global" | "project">(
    defaultProjectId && projects.some((p) => p.projectId === defaultProjectId)
      ? "project"
      : "global",
  );
  const [globalLocations, setGlobalLocations] = useState<ReadonlyArray<GlobalAgentSkillLocation>>(
    ALL_GLOBAL_SKILL_LOCATIONS,
  );
  const [projectId, setProjectId] = useState<ProjectId | "">(
    (defaultProjectId && projects.some((p) => p.projectId === defaultProjectId)
      ? defaultProjectId
      : projects[0]?.projectId) ?? "",
  );
  const [projectLocation, setProjectLocation] = useState<ProjectAgentSkillLocation>("agents");
  const [customSlug, setCustomSlug] = useState("");
  const [humanTitle, setHumanTitle] = useState("");
  const [humanCategory, setHumanCategory] = useState<string>("__auto__");
  const [autoDescribe, setAutoDescribe] = useState(true);
  const [initialMode, setInitialMode] = useState<"standby" | "auto">("standby");
  const [overwriteExisting, setOverwriteExisting] = useState(false);

  const stageSeqRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  async function stageFileList(fileList: FileList | ReadonlyArray<File>) {
    const seq = stageSeqRef.current + 1;
    stageSeqRef.current = seq;
    // Always clear any previously staged upload immediately so a rejected selection can never
    // leave an older file armed for accidental submission.
    setStagedUpload(null);
    setUploadError(null);
    setStagingFiles(true);

    try {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      // Single .zip file -> use native zip importer
      if (files.length === 1 && files[0]!.name.toLowerCase().endsWith(".zip")) {
        const zipFile = files[0]!;
        if (zipFile.size > AGENT_SKILL_MAX_IMPORT_BYTES) {
          if (stageSeqRef.current === seq) {
            setUploadError(gt("ZIP file exceeds the 10 MB limit."));
          }
          return;
        }
        const buffer = await zipFile.arrayBuffer();
        if (stageSeqRef.current !== seq) return;
        setStagedUpload({
          kind: "zip",
          fileName: zipFile.name,
          archiveBase64: arrayBufferToBase64(buffer),
          sizeBytes: zipFile.size,
        });
        return;
      }

      if (files.length > AGENT_SKILL_MAX_IMPORT_FILES * 2) {
        if (stageSeqRef.current === seq) {
          setUploadError(
            gt("Too many files selected (limit {limit}).", { limit: AGENT_SKILL_MAX_IMPORT_FILES }),
          );
        }
        return;
      }

      let totalBytes = 0;
      const entries: AgentSkillImportFileEntry[] = [];
      for (const file of files) {
        const relativePath = inferRelativePathFromFile(file);
        if (
          relativePath.includes("/.git/") ||
          relativePath.startsWith(".git/") ||
          relativePath.endsWith("/.DS_Store") ||
          relativePath === ".DS_Store"
        ) {
          continue;
        }
        totalBytes += file.size;
        if (totalBytes > AGENT_SKILL_MAX_IMPORT_BYTES) {
          if (stageSeqRef.current === seq) {
            setUploadError(gt("Selected files exceed the 10 MB total limit."));
          }
          return;
        }
        const buffer = await file.arrayBuffer();
        if (stageSeqRef.current !== seq) return;
        entries.push({
          relativePath,
          contentBase64: arrayBufferToBase64(buffer),
        });
      }

      if (stageSeqRef.current !== seq) return;
      if (entries.length === 0) {
        setUploadError(gt("No usable files found in selection."));
        return;
      }

      const firstFolder = entries[0]?.relativePath.includes("/")
        ? entries[0]!.relativePath.split("/")[0]!
        : entries[0]!.relativePath;
      setStagedUpload({
        kind: "files",
        label: firstFolder,
        files: entries,
        totalBytes,
      });
    } finally {
      if (stageSeqRef.current === seq) {
        setStagingFiles(false);
      }
    }
  }

  const toggleGlobalLocation = (location: GlobalAgentSkillLocation) => {
    setGlobalLocations((prev) => {
      if (prev.includes(location)) {
        if (prev.length === 1) return prev;
        return prev.filter((item) => item !== location);
      }
      return [...prev, location];
    });
  };

  const validProjectId =
    projectId && projects.some((project) => project.projectId === projectId)
      ? projectId
      : (projects[0]?.projectId ?? "");

  const canSubmit = (() => {
    if (submitting || stagingFiles) return false;
    if (scope === "project" && !validProjectId) return false;
    if (scope === "global" && globalLocations.length === 0) return false;
    if (tab === "upload") return stagedUpload !== null;
    if (tab === "paste") return pasteContent.trim().length > 0;
    return githubUrl.trim().length > 0;
  })();

  async function handleConfirmImport() {
    if (!canSubmit) return;
    let source: ImportAgentSkillInput["source"];
    if (tab === "upload") {
      if (!stagedUpload) return;
      source =
        stagedUpload.kind === "zip"
          ? {
              kind: "zip",
              archiveBase64: stagedUpload.archiveBase64,
              fileName: stagedUpload.fileName,
            }
          : {
              kind: "files",
              files: stagedUpload.files,
            };
    } else if (tab === "paste") {
      source = { kind: "paste", content: pasteContent };
    } else {
      source = { kind: "github", url: githubUrl.trim() };
    }

    const normalizedCustomSlug = customSlug.trim() ? normalizeSkillSlugInput(customSlug) : "";
    const catalogMeta: AgentSkillCatalogMeta | undefined =
      humanTitle.trim() || humanCategory !== "__auto__"
        ? {
            ...(humanTitle.trim() ? { title: humanTitle.trim() } : {}),
            ...(humanCategory !== "__auto__" ? { category: humanCategory } : {}),
          }
        : undefined;

    const ok = await onSubmit({
      source,
      scope,
      ...(normalizedCustomSlug ? { skillSlug: normalizedCustomSlug } : {}),
      ...(scope === "global" ? { globalLocations } : {}),
      ...(scope === "project" && validProjectId
        ? { projectId: validProjectId, projectLocation }
        : {}),
      overwriteExisting,
      autoDescribe,
      ...(supportsStandbyMode ? { initialMode } : {}),
      locale,
      ...(catalogMeta ? { catalogMeta } : {}),
    });

    if (ok) {
      stageSeqRef.current += 1;
      onClose();
    }
  }

  return (
    <DialogPopup data-testid="import-skill-dialog" className="max-w-xl">
      <DialogHeader>
        <DialogTitle>
          <T>Import skill</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Import a skill from a folder, ZIP archive, pasted Markdown, or GitHub URL and sync it
            across models automatically.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4 text-xs">
          {/* Import source mode tabs */}
          <div
            role="tablist"
            aria-label={gt("Import source")}
            className="grid grid-cols-3 gap-1 rounded-lg border border-border/80 bg-muted/40 p-1"
          >
            {(
              [
                {
                  key: "upload",
                  icon: FolderUpIcon,
                  label: gt("Folder / ZIP"),
                },
                {
                  key: "paste",
                  icon: ClipboardPasteIcon,
                  label: gt("Paste SKILL.md"),
                },
                {
                  key: "github",
                  icon: GithubIcon,
                  label: gt("GitHub URL"),
                },
              ] as const
            ).map((entry) => {
              const Icon = entry.icon;
              const active = tab === entry.key;
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`import-skill-tab-${entry.key}`}
                  onClick={() => setTab(entry.key)}
                  className={cn(
                    "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    active
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon aria-hidden className="size-3.5 shrink-0" />
                  <span className="truncate">{entry.label}</span>
                </button>
              );
            })}
          </div>

          {tab === "upload" ? (
            <div className="space-y-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,.md,text/markdown,application/zip"
                multiple
                className="hidden"
                data-testid="import-skill-file-input"
                onChange={(event) => {
                  if (event.target.files) void stageFileList(event.target.files);
                  event.target.value = "";
                }}
              />
              <input
                ref={folderInputRef}
                type="file"
                multiple
                // @ts-expect-error -- webkitdirectory is standard in Chromium/Electron for folder uploads
                webkitdirectory=""
                className="hidden"
                data-testid="import-skill-folder-input"
                onChange={(event) => {
                  if (event.target.files) void stageFileList(event.target.files);
                  event.target.value = "";
                }}
              />
              <div
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  if (event.dataTransfer.files.length > 0) {
                    void stageFileList(event.dataTransfer.files);
                  }
                }}
                className={cn(
                  "flex flex-col items-center justify-center gap-2.5 rounded-lg border border-dashed px-4 py-5 text-center transition-colors",
                  dragging
                    ? "border-primary bg-primary/8"
                    : "border-border/80 bg-muted/20 hover:border-border",
                )}
              >
                <UploadIcon aria-hidden className="size-5 text-muted-foreground" />
                <p className="text-xs text-muted-foreground">
                  <T>Drop a .zip archive or SKILL.md here, or pick a local folder</T>
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    size="xs"
                    variant="outline"
                    type="button"
                    onClick={() => folderInputRef.current?.click()}
                  >
                    <T>Choose folder</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <T>Choose ZIP / SKILL.md</T>
                  </Button>
                </div>
              </div>

              {stagedUpload ? (
                <div
                  data-testid="import-skill-staged-summary"
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/70 px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-foreground">
                      {stagedUpload.kind === "zip" ? stagedUpload.fileName : stagedUpload.label}
                    </p>
                    <p className="text-3xs text-muted-foreground tabular-nums">
                      {stagedUpload.kind === "zip"
                        ? gt("ZIP archive · {kb} KB", {
                            kb: Math.max(1, Math.round(stagedUpload.sizeBytes / 1024)),
                          })
                        : gt("{count} files · {kb} KB", {
                            count: stagedUpload.files.length,
                            kb: Math.max(1, Math.round(stagedUpload.totalBytes / 1024)),
                          })}
                    </p>
                  </div>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    type="button"
                    aria-label={gt("Remove selected files")}
                    onClick={() => {
                      stageSeqRef.current += 1;
                      setStagedUpload(null);
                      setStagingFiles(false);
                    }}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </div>
              ) : null}

              {uploadError ? <p className="text-2xs text-destructive">{uploadError}</p> : null}
            </div>
          ) : null}

          {tab === "paste" ? (
            <div className="space-y-1.5">
              <label className="font-medium text-foreground">
                <T>Paste SKILL.md or prompt instructions</T>
              </label>
              <textarea
                data-testid="import-skill-paste-textarea"
                value={pasteContent}
                onChange={(event) => setPasteContent(event.target.value)}
                rows={8}
                placeholder={gt(
                  "Paste a full SKILL.md (frontmatter optional; missing header will be added automatically)…",
                )}
                className="w-full rounded-lg border border-input bg-background p-2.5 font-mono text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              />
            </div>
          ) : null}

          {tab === "github" ? (
            <div className="space-y-1.5">
              <label className="font-medium text-foreground">
                <T>GitHub skill URL</T>
              </label>
              <Input
                data-testid="import-skill-github-input"
                value={githubUrl}
                onChange={(event) => setGithubUrl(event.target.value)}
                placeholder="https://github.com/owner/repo/tree/main/skills/my-skill"
              />
              <p className="text-3xs text-muted-foreground">
                <T>
                  Supports GitHub repo/folder links (/tree/…), SKILL.md links (/blob/…), and
                  raw.githubusercontent.com links. Companion scripts and references are imported
                  too.
                </T>
              </p>
            </div>
          ) : null}

          {/* Target scope & cross-model sync */}
          <div className="space-y-2.5 rounded-lg border border-border/60 bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                <T>Save to</T>
              </span>
              <div className="flex gap-1.5">
                <Button
                  size="xs"
                  type="button"
                  variant={scope === "global" ? "secondary" : "outline"}
                  data-testid="import-skill-scope-global"
                  onClick={() => setScope("global")}
                >
                  <T>All projects (Global)</T>
                </Button>
                <Button
                  size="xs"
                  type="button"
                  variant={scope === "project" ? "secondary" : "outline"}
                  data-testid="import-skill-scope-project"
                  disabled={projects.length === 0}
                  onClick={() => setScope("project")}
                >
                  <T>Specific project</T>
                </Button>
              </div>
            </div>

            {scope === "global" ? (
              <div className="space-y-1.5">
                <p className="text-3xs text-muted-foreground">
                  <T>Sync to models (save once, usable across all selected engines)</T>
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {ALL_GLOBAL_SKILL_LOCATIONS.map((loc) => {
                    const active = globalLocations.includes(loc);
                    return (
                      <button
                        key={loc}
                        type="button"
                        data-testid={`import-skill-engine-${loc}`}
                        onClick={() => toggleGlobalLocation(loc)}
                        className={cn(
                          "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 text-2xs font-medium transition-colors",
                          active
                            ? "border-primary/50 bg-primary/10 text-foreground"
                            : "border-border/70 bg-background text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {active ? <CheckIcon aria-hidden className="size-3 text-primary" /> : null}
                        <span>{agentSkillProviderLabel(loc)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Select
                  value={validProjectId || null}
                  onValueChange={(value) => {
                    if (value) setProjectId(value as ProjectId);
                  }}
                >
                  <SelectTrigger size="sm" data-testid="import-skill-project-select">
                    <SelectValue>
                      {projects.find((p) => p.projectId === validProjectId)?.projectTitle ??
                        gt("Select project")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {projects.map((project) => (
                      <SelectItem key={project.projectId} value={project.projectId}>
                        {project.projectTitle}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Select
                  value={projectLocation}
                  onValueChange={(value) => {
                    if (value === "agents" || value === "claudeAgent") setProjectLocation(value);
                  }}
                >
                  <SelectTrigger size="sm">
                    <SelectValue>{m(agentSkillLocationLabel(projectLocation))}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="agents">{m(agentSkillLocationLabel("agents"))}</SelectItem>
                    <SelectItem value="claudeAgent">
                      {m(agentSkillLocationLabel("claudeAgent"))}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            )}

            {/* Optional human title, category, slug */}
            <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-3">
              <div className="space-y-1">
                <label className="text-3xs text-muted-foreground">
                  <T>Plain title (optional)</T>
                </label>
                <Input
                  data-testid="import-skill-human-title-input"
                  value={humanTitle}
                  onChange={(event) => setHumanTitle(event.target.value)}
                  placeholder={gt("e.g. Promo video maker")}
                />
              </div>
              <div className="space-y-1">
                <label className="text-3xs text-muted-foreground">
                  <T>Category</T>
                </label>
                <Select
                  value={humanCategory}
                  onValueChange={(value) => {
                    if (value) setHumanCategory(value);
                  }}
                >
                  <SelectTrigger size="sm" data-testid="import-skill-category-select">
                    <SelectValue>
                      {humanCategory === "__auto__"
                        ? gt("Auto detect")
                        : agentSkillCategoryLabel(humanCategory)
                          ? m(agentSkillCategoryLabel(humanCategory)!)
                          : humanCategory}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="__auto__">{gt("Auto detect")}</SelectItem>
                    {AGENT_SKILL_BUILTIN_CATEGORIES.map((cat) => (
                      <SelectItem key={cat} value={cat}>
                        {m(agentSkillCategoryLabel(cat)!)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <div className="space-y-1">
                <label className="text-3xs text-muted-foreground">
                  <T>Folder ID (optional)</T>
                </label>
                <Input
                  data-testid="import-skill-slug-input"
                  value={customSlug}
                  onChange={(event) => setCustomSlug(event.target.value)}
                  placeholder={gt("Auto from skill")}
                />
              </div>
            </div>

            {/* Initial activation mode (default Standby = 0 tokens when idle) */}
            {supportsStandbyMode ? (
              <div className="space-y-1.5 pt-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-3xs font-medium text-muted-foreground">
                    <T>Initial mode after import</T>
                  </span>
                  <div
                    role="radiogroup"
                    aria-label={gt("Initial mode after import")}
                    className="inline-flex items-center gap-1 rounded-lg border border-border/80 bg-background p-0.5"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={initialMode === "standby"}
                      data-testid="import-skill-mode-standby"
                      onClick={() => setInitialMode("standby")}
                      className={cn(
                        "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs font-medium transition-colors",
                        initialMode === "standby"
                          ? "bg-info/15 text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <span aria-hidden className="size-1.5 rounded-full bg-info" />
                      <T>Standby (0 tok, recommended)</T>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={initialMode === "auto"}
                      data-testid="import-skill-mode-auto"
                      onClick={() => setInitialMode("auto")}
                      className={cn(
                        "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs font-medium transition-colors",
                        initialMode === "auto"
                          ? "bg-success/15 text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <span aria-hidden className="size-1.5 rounded-full bg-success" />
                      <T>Auto (always loaded)</T>
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <label className="inline-flex cursor-pointer items-center gap-2 text-2xs text-foreground">
                <Switch
                  checked={autoDescribe}
                  onCheckedChange={(checked) => setAutoDescribe(Boolean(checked))}
                />
                <TagIcon aria-hidden className="size-3.5 text-primary" />
                <span>
                  <T>Auto-generate summary &amp; category</T>
                </span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 text-2xs text-muted-foreground">
                <Switch
                  data-testid="import-skill-overwrite-switch"
                  checked={overwriteExisting}
                  onCheckedChange={(checked) => setOverwriteExisting(Boolean(checked))}
                />
                <span>
                  <T>Overwrite if exists</T>
                </span>
              </label>
            </div>
          </div>
        </div>
      </DialogPanel>
      <DialogFooter>
        <Badge variant="outline" size="sm" className="me-auto hidden sm:inline-flex">
          {scope === "global"
            ? gt("{count} engines", { count: globalLocations.length })
            : gt("Project skill")}
        </Badge>
        <Button
          variant="ghost"
          size="sm"
          disabled={submitting}
          onClick={() => {
            stageSeqRef.current += 1;
            onClose();
          }}
        >
          <T>Cancel</T>
        </Button>
        <Button
          size="sm"
          data-testid="import-skill-submit"
          disabled={!canSubmit}
          onClick={() => void handleConfirmImport()}
        >
          {submitting ? <T>Importing…</T> : <T>Import skill</T>}
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
}

import { T, useGT } from "gt-react";
import { EyeIcon, GitForkIcon } from "lucide-react";

import {
  isForkProject,
  projectWatchlistSubtitle,
  watchlistProjectKey,
  type SourceControlWatchlistState,
  type WatchableProject,
} from "../state/sourceControlWatchlist";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { CheckboxMark } from "./ui/checkbox";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "./ui/empty";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";

interface WatchlistProjectRow {
  readonly project: WatchableProject;
  readonly key: string;
  readonly environmentLabel?: string | undefined;
}

function toWatchlistRows(
  projects: ReadonlyArray<WatchableProject>,
  environmentLabels: ReadonlyMap<string, string>,
): ReadonlyArray<WatchlistProjectRow> {
  const showEnvironment = new Set(projects.map((project) => project.environmentId)).size > 1;
  return projects.map((project) => ({
    project,
    key: watchlistProjectKey(project),
    environmentLabel: showEnvironment ? environmentLabels.get(project.environmentId) : undefined,
  }));
}

export function SourceControlWatchlistMenu({
  projects,
  environmentLabels,
  watchlist,
  onToggleProject,
  onSetMode,
  onSetIncludeUpstream,
}: {
  readonly projects: ReadonlyArray<WatchableProject>;
  readonly environmentLabels: ReadonlyMap<string, string>;
  readonly watchlist: SourceControlWatchlistState;
  readonly onToggleProject: (projectKey: string) => void;
  readonly onSetMode: (mode: "watched" | "all") => void;
  readonly onSetIncludeUpstream: (includeUpstream: boolean) => void;
}) {
  const gt = useGT();
  const rows = toWatchlistRows(projects, environmentLabels);
  const watchedSet = new Set(watchlist.projectKeys);
  const activeWatchedCount = rows.filter((row) => watchedSet.has(row.key)).length;
  const hasForks = rows.some((row) => isForkProject(row.project));

  const buttonLabel =
    watchlist.mode === "all"
      ? gt("All projects")
      : activeWatchedCount > 0
        ? gt("Following ({count})", { count: activeWatchedCount })
        : gt("Following");

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            size="sm"
            variant="outline"
            data-testid="watchlist-menu-trigger"
            aria-label={gt("Followed projects")}
          />
        }
      >
        <EyeIcon aria-hidden className="size-3.5" />
        <span>{buttonLabel}</span>
      </PopoverTrigger>
      <PopoverPopup align="end" width="md" padding="compact">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
            <span className="text-xs font-medium text-foreground">
              <T>Followed projects</T>
            </span>
            <Button
              size="xs"
              variant="ghost"
              data-testid="watchlist-mode-toggle"
              onClick={() => onSetMode(watchlist.mode === "all" ? "watched" : "all")}
            >
              {watchlist.mode === "all" ? gt("Following only") : gt("Show all")}
            </Button>
          </div>

          {rows.length === 0 ? (
            <p className="px-1 py-2 text-xs text-muted-foreground">
              <T>No projects with a remote repository yet.</T>
            </p>
          ) : (
            <ul className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
              {rows.map(({ project, key, environmentLabel }) => {
                const checked = watchlist.mode === "all" || watchedSet.has(key);
                const subtitle = projectWatchlistSubtitle(project, watchlist.includeUpstream);
                const fork = isForkProject(project);
                return (
                  <li key={key}>
                    <button
                      type="button"
                      data-testid={`watchlist-project-${project.id}`}
                      onClick={() => onToggleProject(key)}
                      className="flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                    >
                      <span className="mt-0.5 shrink-0">
                        <CheckboxMark checked={checked} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                          <span className="truncate">{project.title}</span>
                          {fork ? (
                            <Badge variant="outline" size="sm">
                              <GitForkIcon aria-hidden className="size-2.5" />
                              <T>Fork</T>
                            </Badge>
                          ) : null}
                        </span>
                        {subtitle.primaryRepo ? (
                          <span className="block truncate text-2xs text-muted-foreground">
                            {environmentLabel
                              ? `${environmentLabel} · ${subtitle.primaryRepo}`
                              : subtitle.primaryRepo}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {hasForks ? (
            <div className="border-t border-border/60 pt-2">
              <button
                type="button"
                data-testid="watchlist-include-upstream-toggle"
                onClick={() => onSetIncludeUpstream(!watchlist.includeUpstream)}
                className="flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
              >
                <span className="mt-0.5 shrink-0">
                  <CheckboxMark checked={watchlist.includeUpstream} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-foreground">
                    <T>Include upstream repos</T>
                  </span>
                  <span className="block text-2xs text-muted-foreground">
                    <T>
                      When off, forked projects hide noise from their upstream open-source repo.
                    </T>
                  </span>
                </span>
              </button>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function SourceControlWatchlistEmptyState({
  projects,
  environmentLabels,
  includeUpstream,
  onToggleProject,
  onShowAll,
}: {
  readonly projects: ReadonlyArray<WatchableProject>;
  readonly environmentLabels: ReadonlyMap<string, string>;
  readonly includeUpstream: boolean;
  readonly onToggleProject: (projectKey: string) => void;
  readonly onShowAll: () => void;
}) {
  const rows = toWatchlistRows(projects, environmentLabels);

  return (
    <Empty data-testid="watchlist-empty-state">
      <EmptyMedia variant="icon">
        <EyeIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>Choose projects to follow</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>
            Only issues and PRs from projects you follow appear here, keeping out noise from
            unrelated or upstream repositories.
          </T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        {rows.length > 0 ? (
          <div className="flex w-full max-w-md flex-col gap-1.5">
            {rows.map(({ project, key, environmentLabel }) => {
              const subtitle = projectWatchlistSubtitle(project, includeUpstream);
              const fork = isForkProject(project);
              return (
                <button
                  key={key}
                  type="button"
                  data-testid={`watchlist-pick-${project.id}`}
                  onClick={() => onToggleProject(key)}
                  className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                      <span className="truncate">{project.title}</span>
                      {fork ? (
                        <Badge variant="outline" size="sm">
                          <GitForkIcon aria-hidden className="size-2.5" />
                          <T>Fork</T>
                        </Badge>
                      ) : null}
                    </span>
                    {subtitle.primaryRepo ? (
                      <span className="block truncate text-xs text-muted-foreground">
                        {environmentLabel
                          ? `${environmentLabel} · ${subtitle.primaryRepo}`
                          : subtitle.primaryRepo}
                      </span>
                    ) : null}
                  </span>
                  <span className="shrink-0 text-xs font-medium text-primary">
                    <T>Follow</T>
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
        <Button variant="ghost" size="sm" onClick={onShowAll} data-testid="watchlist-show-all">
          <T>Show all projects</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

export function SourceControlUpstreamHiddenState({
  onIncludeUpstream,
}: {
  readonly onIncludeUpstream: () => void;
}) {
  return (
    <Empty data-testid="watchlist-upstream-hidden">
      <EmptyMedia variant="icon">
        <GitForkIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>Upstream pull requests are hidden</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>
            Your followed projects are forks pointing to upstream repositories. Turn on upstream
            repos if you want to browse their pull requests.
          </T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          variant="outline"
          size="sm"
          onClick={onIncludeUpstream}
          data-testid="watchlist-enable-upstream"
        >
          <T>Include upstream repos</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

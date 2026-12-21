import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../test/render";

import {
  setIncludeUpstream,
  setWatchlistMode,
  toggleWatchedProject,
  type SourceControlWatchlistState,
  type WatchableProject,
} from "../state/sourceControlWatchlist";
import {
  SourceControlWatchlistEmptyState,
  SourceControlWatchlistMenu,
} from "./SourceControlWatchlistControl";

const ENV_LOCAL = EnvironmentId.make("env-local");
const PROJ_MOD = ProjectId.make("proj-mod");
const PROJ_APP = ProjectId.make("proj-app");

const FORK_IDENTITY: RepositoryIdentity = {
  canonicalKey: "github.com/pingdotgg/t3code",
  provider: SourceControlProviderKind.make("github"),
  displayName: "pingdotgg/t3code",
  locator: {
    source: "git-remote",
    remoteName: "upstream",
    remoteUrl: "https://github.com/pingdotgg/t3code.git",
  },
  origin: {
    canonicalKey: "github.com/freexcdom/yoyo-t3-mod",
    remoteUrl: "https://github.com/freexcdom/yoyo-t3-mod.git",
    displayName: "freexcdom/yoyo-t3-mod",
  },
};

const OWN_IDENTITY: RepositoryIdentity = {
  canonicalKey: "github.com/freexcdom/my-app",
  provider: SourceControlProviderKind.make("github"),
  displayName: "freexcdom/my-app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/freexcdom/my-app.git",
  },
};

const PROJECTS: ReadonlyArray<WatchableProject> = [
  { environmentId: ENV_LOCAL, id: PROJ_MOD, title: "YoYo Mod", repositoryIdentity: FORK_IDENTITY },
  { environmentId: ENV_LOCAL, id: PROJ_APP, title: "My App", repositoryIdentity: OWN_IDENTITY },
];

const ENV_LABELS = new Map([[ENV_LOCAL, "Local"]]);

function Harness() {
  const [watchlist, setWatchlist] = useState<SourceControlWatchlistState>({
    mode: "watched",
    projectKeys: [],
    includeUpstream: false,
  });
  return (
    <div>
      <SourceControlWatchlistMenu
        projects={PROJECTS}
        environmentLabels={ENV_LABELS}
        watchlist={watchlist}
        onToggleProject={(key) => setWatchlist((current) => toggleWatchedProject(current, key))}
        onSetMode={(mode) => setWatchlist((current) => setWatchlistMode(current, mode))}
        onSetIncludeUpstream={(includeUpstream) =>
          setWatchlist((current) => setIncludeUpstream(current, includeUpstream))
        }
      />
      {watchlist.mode === "watched" && watchlist.projectKeys.length === 0 ? (
        <SourceControlWatchlistEmptyState
          projects={PROJECTS}
          environmentLabels={ENV_LABELS}
          includeUpstream={watchlist.includeUpstream}
          onToggleProject={(key) => setWatchlist((current) => toggleWatchedProject(current, key))}
          onShowAll={() => setWatchlist((current) => setWatchlistMode(current, "all"))}
        />
      ) : (
        <div data-testid="active-state">
          {watchlist.mode}:{watchlist.projectKeys.length}:{String(watchlist.includeUpstream)}
        </div>
      )}
    </div>
  );
}

describe("SourceControlWatchlistControl", () => {
  it("starts with the onboarding picker showing the user's own fork name and lets them follow in one click", async () => {
    await using screen = await render(<Harness />);

    await expect.element(screen.getByTestId("watchlist-empty-state")).toBeVisible();
    await expect.element(screen.getByText("freexcdom/yoyo-t3-mod")).toBeVisible();
    await expect.element(screen.getByText("freexcdom/my-app")).toBeVisible();

    await screen.getByTestId(`watchlist-pick-${PROJ_MOD}`).click();
    await expect.element(screen.getByTestId("active-state")).toHaveTextContent("watched:1:false");
    await expect
      .element(screen.getByTestId("watchlist-menu-trigger"))
      .toHaveTextContent("Following (1)");

    await screen.getByTestId("watchlist-menu-trigger").click();
    await screen.getByTestId("watchlist-include-upstream-toggle").click();
    await expect.element(screen.getByTestId("active-state")).toHaveTextContent("watched:1:true");
  });
});

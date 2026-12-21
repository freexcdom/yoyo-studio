import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isForkProject,
  isForkUpstreamRepository,
  projectWatchlistSubtitle,
  readSourceControlWatchlist,
  resolveEffectiveWatchlistProjects,
  setIncludeUpstream,
  setWatchlistMode,
  toggleWatchedProject,
  watchlistProjectKey,
  writeSourceControlWatchlist,
} from "./sourceControlWatchlist";

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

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

describe("sourceControlWatchlist", () => {
  it("defaults to watched allowlist mode with upstream fork repos excluded", () => {
    const storage = makeMemoryStorage();
    expect(readSourceControlWatchlist(storage)).toEqual({
      mode: "watched",
      projectKeys: [],
      includeUpstream: false,
    });
  });

  it("persists watched projects, mode, and includeUpstream cleanly", () => {
    const storage = makeMemoryStorage();
    const modKey = watchlistProjectKey({ environmentId: ENV_LOCAL, id: PROJ_MOD });
    let state = readSourceControlWatchlist(storage);
    state = toggleWatchedProject(state, modKey);
    state = setIncludeUpstream(state, true);
    writeSourceControlWatchlist(state, storage);

    expect(readSourceControlWatchlist(storage)).toEqual({
      mode: "watched",
      projectKeys: [modKey],
      includeUpstream: true,
    });

    state = setWatchlistMode(state, "all");
    writeSourceControlWatchlist(state, storage);
    expect(readSourceControlWatchlist(storage).mode).toBe("all");
  });

  it("filters projects by watched allowlist and returns all projects in all mode", () => {
    const projects = [
      { environmentId: ENV_LOCAL, id: PROJ_MOD, name: "YoYo Mod" },
      { environmentId: ENV_LOCAL, id: PROJ_APP, name: "My App" },
    ];
    const modKey = watchlistProjectKey(projects[0]!);

    expect(
      resolveEffectiveWatchlistProjects(projects, {
        mode: "watched",
        projectKeys: [],
        includeUpstream: false,
      }),
    ).toEqual([]);

    expect(
      resolveEffectiveWatchlistProjects(projects, {
        mode: "watched",
        projectKeys: [modKey],
        includeUpstream: false,
      }).map((p) => p.id),
    ).toEqual([PROJ_MOD]);

    expect(
      resolveEffectiveWatchlistProjects(projects, {
        mode: "all",
        projectKeys: [],
        includeUpstream: false,
      }).map((p) => p.id),
    ).toEqual([PROJ_MOD, PROJ_APP]);
  });

  it("detects fork upstream repositories while allowing the user's own origin fork", () => {
    const forkProject = { repositoryIdentity: FORK_IDENTITY };
    const ownProject = { repositoryIdentity: OWN_IDENTITY };

    expect(isForkProject(forkProject)).toBe(true);
    expect(isForkProject(ownProject)).toBe(false);

    expect(isForkUpstreamRepository(forkProject, "pingdotgg/t3code")).toBe(true);
    expect(isForkUpstreamRepository(forkProject, "freexcdom/yoyo-t3-mod")).toBe(false);
    expect(isForkUpstreamRepository(forkProject, "FREEXCDOM/YOYO-T3-MOD")).toBe(false);
    expect(isForkUpstreamRepository(ownProject, "freexcdom/my-app")).toBe(false);
  });

  it("shows the user's own origin repo as primary subtitle for forks", () => {
    expect(projectWatchlistSubtitle({ repositoryIdentity: FORK_IDENTITY }, false)).toEqual({
      primaryRepo: "freexcdom/yoyo-t3-mod",
      upstreamRepo: "pingdotgg/t3code",
    });
    expect(projectWatchlistSubtitle({ repositoryIdentity: FORK_IDENTITY }, true)).toEqual({
      primaryRepo: "freexcdom/yoyo-t3-mod",
      upstreamRepo: null,
    });
    expect(projectWatchlistSubtitle({ repositoryIdentity: OWN_IDENTITY }, false)).toEqual({
      primaryRepo: "freexcdom/my-app",
      upstreamRepo: null,
    });
  });
});

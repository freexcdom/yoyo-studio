import { createMemoryHistory } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { startPostCommitAppServices } from "../appInit";
import { getRouter } from "../router";
import { createProjectDepartment, readProjectDepartmentsStorage } from "./departments/storage";
import { readRoomsStorage } from "./rooms/storage";
import { createStoredRoom } from "./rooms/useRoomsController";

vi.mock(import("./primaryEnvironment"), async (original) => ({
  ...(await original()),
  primaryEnvironmentIdAtom: Atom.make(EnvironmentId.make("workspace-org-startup")),
}));
vi.mock(import("../components/pullRequest/guide/PullRequestGuideRunCoordinator"), () => ({
  startGuideRunNotifications: () => () => {},
}));

it("fails room and department writes when the synchronization module fails to load", async () => {
  const protocol = cdp();
  await protocol.send("Network.enable");
  await protocol.send("Network.setBlockedURLs", { urls: ["*workspaceOrgSync.ts*"] });
  const logged = Promise.withResolvers<void>();
  const logger = vi.spyOn(console, "error").mockImplementation(() => logged.resolve());
  const stop = startPostCommitAppServices(getRouter(createMemoryHistory()));
  try {
    await logged.promise;
    expect(
      await createStoredRoom({ name: "Room", description: "", members: [], defaultOwnerKey: null }),
    ).toMatchObject({ ok: false, error: expect.any(String) });
    expect(
      await createProjectDepartment({
        name: "Department",
        projectKey: "workspace-org-startup:project",
      }),
    ).toMatchObject({ ok: false, error: expect.any(String) });
    expect(readRoomsStorage().rooms).toEqual([]);
    expect(readProjectDepartmentsStorage().departments).toEqual([]);
  } finally {
    stop();
    logger.mockRestore();
    await protocol.send("Network.setBlockedURLs", { urls: [] });
    localStorage.clear();
  }
});

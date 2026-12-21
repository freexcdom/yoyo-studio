import type { ThreadLinkedPullRequest, ThreadPullRequestLink } from "@t3tools/contracts";
import {
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";

type LegacyLinkedPullRequest = Pick<ThreadLinkedPullRequest, "repository" | "number">;

/** Include every stack link and project identity; another checkout is a different branch. */
export function pullRequestPanelContext(
  thread: {
    readonly projectId: string | null;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly linkedPullRequest?: LegacyLinkedPullRequest | null | undefined;
    readonly branchPullRequest?: LegacyLinkedPullRequest | null | undefined;
  },
  surface: {
    readonly projectId: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  },
): "page" | "thread" {
  if (thread.projectId !== surface.projectId) return "page";
  const links = visibleThreadPullRequests(thread.pullRequests ?? []);
  if (links.length > 0) {
    const repository = surface.repository.toLowerCase();
    const target =
      surface.host === undefined
        ? null
        : { host: surface.host, repository: surface.repository, number: surface.number };
    return links.some((link) =>
      target !== null
        ? threadPullRequestKeysEqual(link, target)
        : link.number === surface.number && link.repository.toLowerCase() === repository,
    )
      ? "thread"
      : "page";
  }
  const legacy = thread.linkedPullRequest ?? thread.branchPullRequest ?? null;
  return legacy !== null &&
    legacy.repository === surface.repository &&
    legacy.number === surface.number
    ? "thread"
    : "page";
}

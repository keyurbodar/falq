import type {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import { resolveThreadCurrentPullRequestLink } from "~/components/pullRequest/compat/thread-pull-requests";

export function threadPullRequestPanelTarget(thread: {
  readonly projectId: string;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null | undefined;
}) {
  const current = resolveThreadCurrentPullRequestLink(thread.pullRequests ?? []);
  if (current !== null) {
    return {
      projectId: thread.projectId,
      host: current.host,
      repository: current.repository,
      number: current.number,
      url: current.url,
    };
  }
  return thread.linkedPullRequest ?? thread.branchPullRequest ?? null;
}

import * as AzureDevOps from "./azure-devops/definition.ts";
import * as Bitbucket from "./bitbucket/definition.ts";
import { makeSourceControlDefinitionRegistry } from "./definition.ts";
import * as CursorOrigin from "./cursor-origin/definition.ts";
import * as Forgejo from "./forgejo/definition.ts";
import * as GitCafe from "./gitcafe/definition.ts";
import * as GitHub from "./github/definition.ts";
import * as GitLab from "./gitlab/definition.ts";
import * as TanStackSource from "./tanstack-source/definition.ts";

export { canonicalizePullRequestUrl as canonicalizeGitCafePullRequestUrl } from "./gitcafe/definition.ts";

/**
 * GitHub comes first as the client default for unknown hosts. GitCafe, TanStack Source and Origin
 * claim URLs first: GitHub and Forgejo accept the same routes on any hostname. GitLab's `/-/` routes
 * claim before GitHub's, which a nested project path can also match. TanStack Source is a
 * private beta: every reader knows its URLs, and only a server with its flag on offers the forge.
 */
export const builtInSourceControlDefinitions = makeSourceControlDefinitionRegistry(
  [
    GitHub.definition,
    CursorOrigin.definition,
    GitLab.definition,
    GitCafe.definition,
    TanStackSource.definition,
    Forgejo.definition,
    Bitbucket.definition,
    AzureDevOps.definition,
  ],
  {
    claimChangeRequestUrlsFirst: [
      GitCafe.definition.kind,
      TanStackSource.definition.kind,
      CursorOrigin.definition.kind,
      AzureDevOps.definition.kind,
      GitLab.definition.kind,
    ],
    recognizeRemotesIn: [
      GitCafe.definition.kind,
      TanStackSource.definition.kind,
      CursorOrigin.definition.kind,
      Forgejo.definition.kind,
      GitHub.definition.kind,
      GitLab.definition.kind,
      AzureDevOps.definition.kind,
      Bitbucket.definition.kind,
    ],
  },
);

import { makeSourceControlDefinitionRegistry } from "@falq/source-control-core/shared/definition";

export const builtInSourceControlDefinitions = makeSourceControlDefinitionRegistry([]);

export function canonicalizeGitCafePullRequestUrl(url: string): string | null {
  return null;
}

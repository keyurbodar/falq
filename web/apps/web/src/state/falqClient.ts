import { makeFalqClient } from "@t3tools/client-runtime/falq";
import * as Effect from "effect/Effect";

export function renderFalqMermaid(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly source: string;
  readonly theme: "dark" | "light";
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token }).renderMermaid(
      input.source,
      input.theme,
    ),
  );
}

export function fetchFalqWorkspaceArchivePreview(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly maxEntries: number;
  readonly cwd?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token }).workspaceArchivePreview(
      input.projectId,
      input.path,
      input.maxEntries,
      input.cwd,
    ),
  );
}

export function fetchFalqWorkspaceCsvPreview(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly offset: number;
  readonly limit: number;
  readonly cwd?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token }).workspaceCsvPreview(
      input.projectId,
      input.path,
      input.offset,
      input.limit,
      input.cwd,
    ),
  );
}

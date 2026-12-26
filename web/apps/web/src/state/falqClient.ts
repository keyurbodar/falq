import { falqBlobThumbnailUrl, makeFalqClient } from "@t3tools/client-runtime/falq";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

export { falqBlobThumbnailUrl };

import { readPrimaryBearerToken } from "~/environments/primary/accessKey";
import { readPrimaryEnvironmentTarget } from "~/environments/primary/target";
import { readPreparedConnection } from "./session";

export interface ResolvedFalqEnvironmentTarget {
  readonly httpBaseUrl: string;
  readonly token: string | null;
}

/**
 * Resolves `{ httpBaseUrl, token }` for `environmentId` when provided, falling back to the
 * primary environment target when `environmentId` is omitted or has no prepared connection.
 */
export async function resolveFalqEnvironmentTarget(
  environmentId?: EnvironmentId | null,
): Promise<ResolvedFalqEnvironmentTarget | null> {
  if (environmentId !== undefined && environmentId !== null) {
    const prepared = readPreparedConnection(environmentId);
    if (prepared && prepared.httpBaseUrl !== "") {
      const auth = prepared.httpAuthorization;
      const token =
        auth?._tag === "Bearer"
          ? auth.token
          : auth?._tag === "Dpop"
            ? auth.accessToken
            : await readPrimaryBearerToken();
      return {
        httpBaseUrl: prepared.httpBaseUrl,
        token,
      };
    }
  }
  const primary = readPrimaryEnvironmentTarget()?.target.httpBaseUrl ?? null;
  if (primary === null || primary === "") return null;
  return {
    httpBaseUrl: primary,
    token: await readPrimaryBearerToken(),
  };
}

/** Synchronously resolves the HTTP base URL for `environmentId`, falling back to primary. */
export function resolveFalqHttpBaseUrl(environmentId?: EnvironmentId | null): string | null {
  if (environmentId !== undefined && environmentId !== null) {
    const prepared = readPreparedConnection(environmentId);
    if (prepared && prepared.httpBaseUrl !== "") {
      return prepared.httpBaseUrl;
    }
  }
  const primary = readPrimaryEnvironmentTarget()?.target.httpBaseUrl ?? null;
  return primary && primary !== "" ? primary : null;
}

/** Builds Blood's `/api/v1/projects/{id}/workspace/preview/thumbnail` URL for fast image previews. */
export function buildFalqWorkspaceThumbnailUrl(input: {
  readonly environmentId?: EnvironmentId | null;
  readonly projectId: string;
  readonly path: string;
  readonly maxDim?: number;
  readonly cwd?: string | undefined;
}): string | null {
  const httpBaseUrl = resolveFalqHttpBaseUrl(input.environmentId);
  if (httpBaseUrl === null) return null;
  return makeFalqClient({ httpBaseUrl, token: null }).workspaceThumbnailUrl(
    input.projectId,
    input.path,
    input.maxDim,
    input.cwd,
  );
}

export async function fetchFalqWorkspaceEntriesBatch(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly paths: ReadonlyArray<string>;
}) {
  if (input.paths.length === 0) return null;
  const target = await resolveFalqEnvironmentTarget(input.environmentId);
  if (target === null) return null;
  const client = makeFalqClient(target);
  return Effect.runPromise(
    client.workspaceEntriesBatch("", { cwd: input.cwd, paths: input.paths }).pipe(
      Effect.catch(() => Effect.succeed(null)),
    ),
  );
}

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

export function fetchFalqWorkspaceArchiveEntryPreview(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly entry: string;
  readonly cwd?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({
      httpBaseUrl: input.httpBaseUrl,
      token: input.token,
    }).workspaceArchiveEntryPreview(input.projectId, input.path, input.entry, input.cwd),
  );
}

export function fetchFalqWorkspaceSyntaxTokens(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path?: string | undefined;
  readonly lang?: string | undefined;
  readonly code: string;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token }).workspaceSyntaxTokens(
      input.projectId,
      {
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.lang !== undefined ? { lang: input.lang } : {}),
        code: input.code,
      },
    ),
  );
}

export function fetchFalqWorkspaceMarkdownChunks(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly targetChars?: number | undefined;
  readonly cwd?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token }).workspaceMarkdownChunks(
      input.projectId,
      input.path,
      {
        ...(input.cwd !== undefined && input.cwd !== "" ? { cwd: input.cwd } : {}),
        ...(input.targetChars !== undefined ? { target_chars: input.targetChars } : {}),
      },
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

export function fetchFalqWorkspaceFileLines(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly startLine: number;
  readonly lineCount: number;
  readonly cwd?: string | undefined;
  readonly query?: string | undefined;
  readonly grep?: string | undefined;
}) {
  const query = input.query ?? input.grep;
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token }).workspaceFileLines(
      input.projectId,
      {
        path: input.path,
        start_line: input.startLine,
        limit: input.lineCount,
        ...(input.cwd !== undefined && input.cwd !== "" ? { cwd: input.cwd } : {}),
        ...(query !== undefined && query !== "" ? { query } : {}),
      },
    ),
  );
}

export function fetchFalqWorkspaceMarkdownOutline(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly cwd?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token })
      .workspaceMarkdownOutline(
        input.projectId,
        input.path,
        input.cwd !== undefined && input.cwd !== "" ? { cwd: input.cwd } : {},
      )
      .pipe(Effect.catch(() => Effect.succeed(null))),
  );
}

export function renderFalqMarkdown(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly markdown: string;
  readonly highlight?: boolean | undefined;
  readonly math?: boolean | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token })
      .markdownRender(input.markdown, input.highlight ?? true, input.math ?? true)
      .pipe(Effect.catch(() => Effect.succeed(null))),
  );
}

export function renderFalqMarkdownBatch(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly items: ReadonlyArray<{ readonly id: string; readonly markdown: string }>;
  readonly highlight?: boolean | undefined;
  readonly math?: boolean | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token })
      .markdownRenderBatch(input.items, input.highlight ?? true, input.math ?? true)
      .pipe(Effect.catch(() => Effect.succeed(null))),
  );
}

export function fetchFalqWorkspacePreviewDocument(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly cwd?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token })
      .workspacePreviewDocument(input.projectId, input.path, input.cwd)
      .pipe(Effect.catch(() => Effect.succeed(null))),
  );
}

export function fetchFalqWorkspacePreviewPdfMeta(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly cwd?: string | undefined;
  readonly query?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token })
      .workspacePreviewPdfMeta(input.projectId, input.path, {
        ...(input.cwd !== undefined && input.cwd !== "" ? { cwd: input.cwd } : {}),
        ...(input.query !== undefined && input.query !== "" ? { query: input.query } : {}),
      })
      .pipe(Effect.catch(() => Effect.succeed(null))),
  );
}

export function buildFalqWorkspacePdfPageUrl(input: {
  readonly httpBaseUrl: string;
  readonly projectId: string;
  readonly path: string;
  readonly page: number;
  readonly cwd?: string | undefined;
}): string {
  return makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: null }).workspacePreviewPdfPageUrl(
    input.projectId,
    input.path,
    input.page,
    input.cwd,
  );
}

export function fetchFalqWorkspacePreviewParquet(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly cwd?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token })
      .workspacePreviewParquet(input.projectId, input.path, input.cwd)
      .pipe(Effect.catch(() => Effect.succeed(null))),
  );
}

export function fetchFalqWorkspacePreviewBinaryInfo(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly cwd?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token })
      .workspacePreviewBinaryInfo(input.projectId, input.path, input.cwd)
      .pipe(Effect.catch(() => Effect.succeed(null))),
  );
}

export function fetchFalqWorkspaceSymbols(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly projectId: string;
  readonly path: string;
  readonly query?: string | undefined;
  readonly cwd?: string | undefined;
}) {
  if (input.path.trim() === "") return Promise.resolve(null);
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token })
      .workspaceSymbols(input.projectId, input.path, input.query, input.cwd)
      .pipe(Effect.catch(() => Effect.succeed(null))),
  );
}

export function searchFalqDocuments(input: {
  readonly httpBaseUrl: string;
  readonly token: string | null;
  readonly query: string;
  readonly limit?: number | undefined;
  readonly projectId?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token })
      .searchDocuments({
        query: input.query,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.projectId !== undefined ? { project_id: input.projectId } : {}),
      })
      .pipe(Effect.catch(() => Effect.succeed(null))),
  );
}

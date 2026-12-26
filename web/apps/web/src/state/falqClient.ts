import { makeFalqClient } from "@t3tools/client-runtime/falq";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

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
  readonly grep?: string | undefined;
}) {
  return Effect.runPromise(
    makeFalqClient({ httpBaseUrl: input.httpBaseUrl, token: input.token }).workspaceFileLines(
      input.projectId,
      {
        path: input.path,
        start_line: input.startLine,
        line_count: input.lineCount,
        ...(input.cwd !== undefined && input.cwd !== "" ? { cwd: input.cwd } : {}),
        ...(input.grep !== undefined && input.grep !== "" ? { grep: input.grep } : {}),
      },
    ),
  );
}

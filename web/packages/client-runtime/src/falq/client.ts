/** Falq's HTTP API (`/api/v1/...`), typed. */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { FalqRequestError } from "./errors.ts";
import { falqHttpUrl, type FalqQuery } from "./url.ts";
import * as Wire from "./wire.ts";

export interface FalqClientOptions {
  /** Leave out for same-origin relative URLs. */
  readonly httpBaseUrl?: string;
  /** Sent as `Authorization: Bearer`; leave out when the server has no access key. */
  readonly token?: string | null;
  readonly fetch?: typeof globalThis.fetch;
}

interface RequestOptions {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly query?: FalqQuery;
  readonly json?: unknown;
  readonly body?: BodyInit;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface FalqThreadPatch {
  readonly title?: string;
  readonly model?: string;
  readonly harness?: string;
  readonly brief?: string;
  readonly interaction_mode?: string;
  readonly runtime_mode?: string;
  readonly pinned?: boolean;
  readonly archived?: boolean;
  readonly settled?: boolean;
  readonly snoozed_until_ms?: number;
  readonly unread?: boolean;
  readonly tags_json?: string;
}

export interface FalqSendInput {
  readonly prompt: string;
  readonly op_id: string;
  readonly model?: string;
  readonly harness?: string;
  readonly interaction_mode?: string;
  readonly attachment_ids?: ReadonlyArray<string>;
}

const segment = encodeURIComponent;

/**
 * Falq's handlers answer `{code, message}` and its body checks `{title, status, detail}`; a proxy
 * in front of it may answer anything.
 */
const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
      detail: Schema.optionalKey(Schema.String),
    }),
  ),
);

function describeFailure(status: number, body: string): { code: string; message: string } {
  const failure = Option.getOrUndefined(decodeFailure(body));
  return {
    code: failure?.code ?? `http_${status}`,
    message: failure?.message ?? failure?.detail ?? `Falq answered with HTTP ${status}.`,
  };
}

export function makeFalqClient(options: FalqClientOptions = {}) {
  const authorization: Record<string, string> = options.token
    ? { authorization: `Bearer ${options.token}` }
    : {};

  const send = Effect.fnUntraced(function* (path: string, request: RequestOptions = {}) {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        (options.fetch ?? globalThis.fetch)(falqHttpUrl(options.httpBaseUrl, path, request.query), {
          method: request.method ?? "GET",
          headers: {
            ...authorization,
            ...(request.json === undefined ? {} : { "content-type": "application/json" }),
            ...request.headers,
          },
          ...(request.json === undefined
            ? request.body === undefined
              ? {}
              : { body: request.body }
            : { body: JSON.stringify(request.json) }),
          signal,
        }),
      catch: (cause) =>
        new FalqRequestError({
          path,
          status: 0,
          code: "unreachable",
          message: "Could not reach the Falq server.",
          cause,
        }),
    });
    if (response.ok) return response;
    const body = yield* Effect.promise(() => response.text().catch(() => ""));
    return yield* new FalqRequestError({
      path,
      status: response.status,
      ...describeFailure(response.status, body),
    });
  });

  const request = <S extends Schema.ConstraintDecoder<unknown>>(
    schema: S,
    path: string,
    init?: RequestOptions,
  ): Effect.Effect<S["Type"], FalqRequestError> =>
    send(path, init).pipe(
      Effect.flatMap((response) =>
        Effect.tryPromise({
          try: async () => Schema.decodeUnknownSync(schema)(await response.json()),
          catch: (cause) =>
            new FalqRequestError({
              path,
              status: response.status,
              code: "invalid_response",
              message: "Falq sent a reply this app cannot read.",
              cause,
            }),
        }),
      ),
    );

  /** Many Falq endpoints answer 200 with `ok: false` and a reason. */
  const accepted = <
    S extends Schema.ConstraintDecoder<{ readonly ok: boolean; readonly error: string }>,
  >(
    schema: S,
    path: string,
    init?: RequestOptions,
  ): Effect.Effect<S["Type"], FalqRequestError> =>
    request(schema, path, init).pipe(
      Effect.flatMap((reply) =>
        reply.ok
          ? Effect.succeed(reply)
          : Effect.fail(
              new FalqRequestError({
                path,
                status: 200,
                code: "rejected",
                message: reply.error === "" ? "Falq rejected the request." : reply.error,
              }),
            ),
      ),
    );

  const thread = (id: string, rest = "") => `/api/v1/threads/${segment(id)}${rest}`;
  const git = (action: string) => `/api/v1/git/${action}`;

  return {
    health: request(Wire.FalqHealth, "/api/v1/health"),
    bootstrap: request(Wire.FalqBootstrap, "/api/v1/bootstrap"),
    pendingTurns: request(Wire.FalqPendingTurns, "/api/v1/turns/pending"),
    refreshModels: request(Wire.FalqModelsReply, "/api/v1/models/refresh", { method: "POST" }),

    createProject: (row: Wire.FalqProject) =>
      accepted(Wire.FalqOk, "/api/v1/projects", { method: "POST", json: row }),
    updateProject: (
      id: string,
      patch: {
        readonly name?: string;
        readonly root_path?: string;
        readonly default_model?: string;
      },
    ) =>
      accepted(Wire.FalqProjectUpdateReply, `/api/v1/projects/${segment(id)}`, {
        method: "PATCH",
        json: patch,
      }),
    deleteProject: (id: string) =>
      accepted(Wire.FalqOk, `/api/v1/projects/${segment(id)}`, { method: "DELETE" }),

    thread: (id: string) => request(Wire.FalqThreadReply, thread(id)),
    createThread: (row: Wire.FalqThread) =>
      accepted(Wire.FalqOk, "/api/v1/threads", { method: "POST", json: row }),
    updateThread: (id: string, patch: FalqThreadPatch) =>
      accepted(Wire.FalqThreadUpdateReply, thread(id), { method: "PATCH", json: patch }),
    deleteThread: (id: string) => accepted(Wire.FalqOk, thread(id), { method: "DELETE" }),
    forkThread: (id: string, input: { readonly new_id: string; readonly title?: string }) =>
      accepted(Wire.FalqThreadUpdateReply, thread(id, "/fork"), { method: "POST", json: input }),
    searchThreads: (query: string, limit: number) =>
      request(Wire.FalqThreadList, "/api/v1/threads/search", {
        method: "POST",
        json: { query, limit },
      }),

    send: (id: string, input: FalqSendInput) =>
      accepted(Wire.FalqSendReply, thread(id, "/send"), {
        method: "POST",
        json: { ...input, sync: false },
      }),
    steer: (id: string, prompt: string) =>
      accepted(Wire.FalqSteerReply, thread(id, "/steer"), { method: "POST", json: { prompt } }),
    abort: (id: string) => accepted(Wire.FalqOk, thread(id, "/abort"), { method: "POST" }),
    confirm: (id: string, call_id: string, approved: boolean) =>
      accepted(Wire.FalqOk, thread(id, "/confirm"), {
        method: "POST",
        json: { call_id, approved },
      }),
    answer: (id: string, call_id: string, answer: string) =>
      accepted(Wire.FalqOk, thread(id, "/answer"), { method: "POST", json: { call_id, answer } }),
    secret: (id: string, call_id: string, key: string, value: string) =>
      accepted(Wire.FalqOk, thread(id, "/secret"), {
        method: "POST",
        json: { call_id, key, value },
      }),

    threadDiff: (id: string) => request(Wire.FalqDiff, thread(id, "/diff")),
    turnDiff: (turnId: string) =>
      request(Wire.FalqDiff, `/api/v1/checkpoints/${segment(turnId)}/diff`),
    undoTurn: (turnId: string) =>
      accepted(Wire.FalqUndoReply, `/api/v1/checkpoints/${segment(turnId)}/undo`, {
        method: "POST",
      }),

    workspaceEntries: (
      project_id: string,
      input: { readonly path?: string; readonly limit?: number; readonly depth?: number } = {},
    ) =>
      request(Wire.FalqWorkspaceEntries, "/api/v1/workspace/entries", {
        query: { project_id, ...input },
      }),
    workspaceSearch: (project_id: string, q: string, limit?: number) =>
      request(Wire.FalqWorkspaceSearch, "/api/v1/workspace/search", {
        query: { project_id, q, limit },
      }),
    /** `pattern` is a regular expression. */
    workspaceGrep: (project_id: string, pattern: string, limit?: number) =>
      request(Wire.FalqWorkspaceGrep, "/api/v1/workspace/grep", {
        query: { project_id, q: pattern, limit },
      }),
    readFile: (project_id: string, path: string) =>
      accepted(Wire.FalqWorkspaceFile, "/api/v1/workspace/file", { query: { project_id, path } }),
    writeFile: (project_id: string, path: string, content: string) =>
      accepted(Wire.FalqOk, "/api/v1/workspace/file", {
        method: "PUT",
        json: { project_id, path, content },
      }),

    gitStatus: (dir: string) =>
      request(Wire.FalqGitStatus, git("status"), { method: "POST", json: { dir } }),
    gitBranches: (dir: string) =>
      accepted(Wire.FalqGitBranches, git("branches"), { method: "POST", json: { dir } }),
    gitLog: (dir: string, limit = 20) =>
      accepted(Wire.FalqGitLog, git("log"), { method: "POST", json: { dir, limit } }),
    gitDiff: (dir: string, staged = false) =>
      accepted(Wire.FalqGitDiff, git("diff"), { method: "POST", json: { dir, staged } }),
    gitWorktrees: (dir: string) =>
      accepted(Wire.FalqGitWorktrees, git("worktrees"), { method: "POST", json: { dir } }),
    gitStage: (cwd: string, paths: ReadonlyArray<string> | "all") =>
      accepted(Wire.FalqOk, git("stage"), {
        method: "POST",
        json: paths === "all" ? { cwd, all: true } : { cwd, paths },
      }),
    gitUnstage: (cwd: string, paths: ReadonlyArray<string> | "all") =>
      accepted(Wire.FalqOk, git("unstage"), {
        method: "POST",
        json: paths === "all" ? { cwd, all: true } : { cwd, paths },
      }),
    /** On success `error` carries the new commit's hash. */
    gitCommit: (dir: string, message: string, paths: ReadonlyArray<string> = []) =>
      accepted(Wire.FalqOk, git("commit"), { method: "POST", json: { dir, message, paths } }),
    gitCheckout: (cwd: string, branch: string, create = false) =>
      accepted(Wire.FalqOk, git("checkout"), { method: "POST", json: { cwd, branch, create } }),
    gitPull: (cwd: string) => accepted(Wire.FalqOk, git("pull"), { method: "POST", json: { cwd } }),
    gitPush: (
      cwd: string,
      input: {
        readonly remote?: string;
        readonly branch?: string;
        readonly set_upstream?: boolean;
      } = {},
    ) => accepted(Wire.FalqOk, git("push"), { method: "POST", json: { cwd, ...input } }),
    gitCreateWorktree: (repo_dir: string, path: string, branch: string) =>
      accepted(Wire.FalqOk, git("worktree/create"), {
        method: "POST",
        json: { repo_dir, path, branch },
      }),
    gitRemoveWorktree: (repo_dir: string, path: string) =>
      accepted(Wire.FalqOk, git("worktree/remove"), {
        method: "POST",
        json: { repo_dir, path, branch: "" },
      }),

    uploadBlob: (file: Blob, input: { readonly name: string; readonly mimeType: string }) =>
      accepted(Wire.FalqBlob, FALQ_BLOB_UPLOAD_PATH, {
        method: "POST",
        body: file,
        headers: falqBlobHeaders(input),
      }),
    deleteBlob: (id: string) =>
      accepted(Wire.FalqOk, `/api/v1/blobs/${segment(id)}`, { method: "DELETE" }),
    /** Whether the resource at `path` exists, without reading its bytes. */
    reachable: (path: string) =>
      send(path, { headers: { range: "bytes=0-0" } }).pipe(
        Effect.tap((response) => Effect.promise(async () => response.body?.cancel())),
        Effect.as(true),
        Effect.catch((error) =>
          error.status === 416
            ? Effect.succeed(true)
            : error.status === 404 || error.status === 400
              ? Effect.succeed(false)
              : Effect.fail(error),
        ),
      ),
    bytes: (path: string) =>
      send(path).pipe(Effect.flatMap((response) => Effect.promise(() => response.blob()))),

    terminals: request(Wire.FalqTerminals, "/api/v1/terminals"),
    openTerminal: (input: {
      readonly id: string;
      readonly cwd: string;
      readonly rows: number;
      readonly cols: number;
    }) => request(Wire.FalqTerminal, "/api/v1/terminals/open", { method: "POST", json: input }),
    closeTerminal: (id: string) =>
      accepted(Wire.FalqOk, `/api/v1/terminals/${segment(id)}`, { method: "DELETE" }),
  };
}

export type FalqClient = ReturnType<typeof makeFalqClient>;

export const FALQ_BLOB_UPLOAD_PATH = "/api/v1/blobs/raw";
export const FALQ_BLOB_MAX_BYTES = 25 * 1024 * 1024;

/** Header values are ASCII, so the file name travels percent-encoded. */
export function falqBlobHeaders(input: { readonly name: string; readonly mimeType: string }) {
  return { "content-type": input.mimeType, "x-filename": encodeURIComponent(input.name) };
}

export const falqBlobPath = (id: string) => `/api/v1/blobs/${segment(id)}/raw`;
export const falqWorkspaceRawPath = (project_id: string, path: string) =>
  falqHttpUrl(undefined, "/api/v1/workspace/raw", { project_id, path });

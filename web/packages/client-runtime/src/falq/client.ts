/** Falq's HTTP API (`/api/v1/...`), typed. */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { FalqRequestError, FalqUnsupportedError, isMissingRoute } from "./errors.ts";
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
  /** Moves the thread to another folder; the server refuses while a turn runs. */
  readonly cwd?: string;
  readonly regenerate_title?: boolean;
}

export interface FalqSendInput {
  readonly prompt: string;
  readonly op_id: string;
  readonly model?: string;
  readonly harness?: string;
  readonly interaction_mode?: string;
  readonly attachment_ids?: ReadonlyArray<string>;
  /** Settings of an ACP agent by option id, such as `thought_level`. */
  readonly config_overrides?: Readonly<Record<string, string>>;
}

export interface FalqQueueInput {
  readonly content: string;
  readonly attachments_json: string;
  readonly model?: string;
  readonly harness?: string;
  readonly interaction_mode?: string;
  readonly runtime_mode?: string;
}

export interface FalqQueuePatch {
  readonly content?: string;
  readonly attachments_json?: string;
  readonly model?: string;
  /** Moves the message before `before_id`, or to the end without one. */
  readonly reorder?: boolean;
  readonly before_id?: string;
}

export interface FalqForkInput {
  readonly new_id: string;
  readonly title?: string;
  readonly side_chat?: boolean;
  /** Leaves out what came after this turn. */
  readonly up_to_turn_id?: string;
}

/** `decision` and `feedback` refine `approved`, which alone decides on an older server. */
export interface FalqConfirmInput {
  readonly call_id: string;
  readonly approved: boolean;
  readonly decision?: "accept" | "accept_for_session" | "accept_always" | "decline" | "cancel";
  readonly feedback?: string;
}

/** `answers_json` is a form's fields by id. */
export interface FalqAnswerInput {
  readonly call_id: string;
  readonly answer: string;
  readonly answers_json?: string;
  readonly dismissed?: boolean;
}

export interface FalqBtwInput {
  readonly question: string;
  /** Continues an earlier aside. */
  readonly topic_id?: string;
  readonly model?: string;
  readonly allow_inject?: boolean;
}

/** A git checkout of the project to read instead of the project's own folder. */
interface InFolder {
  readonly cwd?: string | undefined;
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

  /** An endpoint that not every version of Falq has. */
  const optional = <A>(feature: string, asked: Effect.Effect<A, FalqRequestError>) =>
    asked.pipe(
      Effect.catchIf(isMissingRoute, () =>
        Effect.fail(new FalqUnsupportedError({ method: feature })),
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
        readonly default_harness?: string;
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
    timeline: (id: string, after_seq: number, limit: number) =>
      request(Wire.FalqTimeline, thread(id, "/timeline"), { query: { after_seq, limit } }),
    todos: (id: string) => request(Wire.FalqTodos, thread(id, "/todos")),
    threadFamily: (id: string) => request(Wire.FalqFamily, thread(id, "/family")),
    threadUsage: (id: string) => request(Wire.FalqThreadUsage, thread(id, "/usage")),
    threadContext: (id: string) => request(Wire.FalqThreadContext, thread(id, "/context")),
    compactThread: (id: string, instructions: string) =>
      optional(
        "compacting a thread",
        accepted(Wire.FalqCompactReply, thread(id, "/compact"), {
          method: "POST",
          json: { instructions },
        }),
      ),
    mergeBack: (id: string, input: { readonly summary: string; readonly apply_patch: boolean }) =>
      accepted(Wire.FalqMergeBackReply, thread(id, "/merge-back"), { method: "POST", json: input }),
    btwTopics: (id: string) => request(Wire.FalqBtwTopics, thread(id, "/btw")),
    askBtw: (id: string, input: FalqBtwInput) =>
      accepted(Wire.FalqBtwReply, thread(id, "/btw"), { method: "POST", json: input }),
    deleteBtw: (id: string, topicId: string) =>
      accepted(Wire.FalqOk, thread(id, `/btw/${segment(topicId)}`), { method: "DELETE" }),
    forkThread: (id: string, input: FalqForkInput) =>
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
    steer: (id: string, input: { readonly prompt: string; readonly op_id: string }) =>
      accepted(Wire.FalqSteerReply, thread(id, "/steer"), { method: "POST", json: input }),
    /** `hold_queue` keeps the follow-ups waiting instead of starting the next one. */
    abort: (id: string, input: { readonly hold_queue: boolean }) =>
      accepted(Wire.FalqOk, thread(id, "/abort"), { method: "POST", json: input }),
    forceStop: (id: string) =>
      optional(
        "force-stopping a thread",
        accepted(Wire.FalqOk, thread(id, "/force-stop"), { method: "POST", json: {} }),
      ),
    confirm: (id: string, input: FalqConfirmInput) =>
      accepted(Wire.FalqOk, thread(id, "/confirm"), { method: "POST", json: input }),
    answer: (id: string, input: FalqAnswerInput) =>
      accepted(Wire.FalqOk, thread(id, "/answer"), { method: "POST", json: input }),
    secret: (id: string, call_id: string, key: string, value: string) =>
      accepted(Wire.FalqOk, thread(id, "/secret"), {
        method: "POST",
        json: { call_id, key, value },
      }),

    queue: (id: string) => request(Wire.FalqQueue, thread(id, "/queue")),
    enqueue: (id: string, input: FalqQueueInput) =>
      request(Wire.FalqQueuedMessage, thread(id, "/queue"), { method: "POST", json: input }),
    updateQueued: (id: string, queueId: string, patch: FalqQueuePatch) =>
      request(Wire.FalqQueue, thread(id, `/queue/${segment(queueId)}`), {
        method: "PATCH",
        json: patch,
      }),
    deleteQueued: (id: string, queueId: string) =>
      accepted(Wire.FalqOk, thread(id, `/queue/${segment(queueId)}`), { method: "DELETE" }),
    /** Sends the follow-up now: into the running turn, or as a turn of its own. */
    promoteQueued: (id: string, queueId: string) =>
      accepted(Wire.FalqPromoteReply, thread(id, `/queue/${segment(queueId)}/promote`), {
        method: "POST",
        json: {},
      }),
    /** Lets follow-ups that `hold_queue` kept waiting start again. */
    resumeQueue: (id: string) =>
      request(Wire.FalqQueue, thread(id, "/queue/resume"), { method: "POST" }),

    subagents: request(Wire.FalqSubagents, "/api/v1/subagents"),
    cancelSubagent: (taskId: string) =>
      accepted(Wire.FalqOk, `/api/v1/subagents/${segment(taskId)}/cancel`, { method: "POST" }),

    harnesses: request(Wire.FalqHarnesses, "/api/v1/harnesses"),
    probeHarness: (id: string) =>
      optional(
        "probing an agent",
        accepted(Wire.FalqHarnessProbe, `/api/v1/harnesses/${segment(id)}/probe`, {
          method: "POST",
        }),
      ),
    acpRegistry: optional(
      "the ACP registry",
      request(Wire.FalqAcpRegistry, "/api/v1/acp-registry"),
    ),
    installAcpAgent: (id: string) =>
      optional(
        "installing an agent",
        accepted(Wire.FalqOk, "/api/v1/acp-registry/install", { method: "POST", json: { id } }),
      ),
    routines: request(Wire.FalqRoutines, "/api/v1/routines"),
    saveRoutine: (row: Wire.FalqRoutine) =>
      accepted(Wire.FalqOk, "/api/v1/routines", { method: "POST", json: row }),
    deleteRoutine: (id: string) =>
      optional(
        "deleting a routine",
        accepted(Wire.FalqOk, `/api/v1/routines/${segment(id)}`, { method: "DELETE" }),
      ),
    runRoutine: (id: string) =>
      optional(
        "running a routine now",
        accepted(Wire.FalqOk, `/api/v1/routines/${segment(id)}/run`, { method: "POST" }),
      ),
    threadDiff: (id: string) => request(Wire.FalqDiff, thread(id, "/diff")),
    turnDiff: (turnId: string) =>
      request(Wire.FalqDiff, `/api/v1/checkpoints/${segment(turnId)}/diff`),
    undoTurn: (turnId: string) =>
      accepted(Wire.FalqUndoReply, `/api/v1/checkpoints/${segment(turnId)}/undo`, {
        method: "POST",
      }),

    /** Folders of the server's machine, starting at its home directory without a `path`. */
    browse: (path?: string) => request(Wire.FalqBrowse, "/api/v1/fs/browse", { query: { path } }),
    workspaceEntries: (
      project_id: string,
      input: InFolder & {
        readonly path?: string;
        readonly limit?: number;
        readonly depth?: number;
      } = {},
    ) =>
      request(Wire.FalqWorkspaceEntries, "/api/v1/workspace/entries", {
        query: { project_id, ...input },
      }),
    workspaceSearch: (
      project_id: string,
      input: InFolder & { readonly q: string; readonly limit?: number },
    ) =>
      request(Wire.FalqWorkspaceSearch, "/api/v1/workspace/search", {
        query: { project_id, ...input },
      }),
    /** `q` is a regular expression. */
    workspaceGrep: (
      project_id: string,
      input: InFolder & { readonly q: string; readonly limit?: number },
    ) =>
      request(Wire.FalqWorkspaceGrep, "/api/v1/workspace/grep", {
        query: { project_id, ...input },
      }),
    /** A file over Falq's size limit answers `ok: false` with its size. */
    readFile: (project_id: string, input: InFolder & { readonly path: string }) =>
      request(Wire.FalqWorkspaceFile, "/api/v1/workspace/file", {
        query: { project_id, ...input },
      }),
    writeFile: (
      project_id: string,
      input: InFolder & {
        readonly path: string;
        readonly content: string;
        /** Writes only over one of these versions of the file. */
        readonly if_revisions?: ReadonlyArray<string>;
      },
    ) =>
      accepted(Wire.FalqOk, "/api/v1/workspace/file", {
        method: "PUT",
        json: { project_id, ...input },
      }),

    gitStatus: (dir: string) =>
      request(Wire.FalqGitStatus, git("status"), { method: "POST", json: { dir } }),
    gitBranches: (dir: string) =>
      accepted(Wire.FalqGitBranches, git("branches"), { method: "POST", json: { dir } }),
    gitLog: (dir: string, limit = 20) =>
      accepted(Wire.FalqGitLog, git("log"), { method: "POST", json: { dir, limit } }),
    /**
     * Everything not committed yet, untracked files included; with `base_ref` what the branch added
     * since it left that ref, and with `commit_sha` what one commit changed.
     */
    gitDiff: (
      dir: string,
      input: { readonly base_ref?: string; readonly commit_sha?: string } = {},
    ) => accepted(Wire.FalqGitDiff, git("diff"), { method: "POST", json: { dir, ...input } }),
    gitFileAtRef: (dir: string, git_ref: string, path: string) =>
      request(Wire.FalqGitFile, git("file-at-ref"), {
        method: "POST",
        json: { dir, git_ref, path },
      }),
    gitUpstream: (dir: string) =>
      accepted(Wire.FalqGitUpstream, git("upstream"), { method: "POST", json: { dir } }),
    gitInit: (dir: string) => accepted(Wire.FalqOk, git("init"), { method: "POST", json: { dir } }),
    gitCreateBranch: (
      dir: string,
      input: {
        readonly branch: string;
        readonly base_ref?: string;
        readonly switch_to: boolean;
      },
    ) => accepted(Wire.FalqOk, git("branch/create"), { method: "POST", json: { dir, ...input } }),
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
    gitCreateWorktree: (input: {
      readonly repo_dir: string;
      readonly path: string;
      readonly branch: string;
      readonly base_ref?: string;
      readonly reset_existing?: boolean;
    }) => accepted(Wire.FalqOk, git("worktree/create"), { method: "POST", json: input }),
    /** Without `force`, git keeps a worktree that has uncommitted changes. */
    gitRemoveWorktree: (repo_dir: string, path: string, force: boolean) =>
      accepted(Wire.FalqOk, git("worktree/remove"), {
        method: "POST",
        json: { repo_dir, path, branch: "", force },
      }),

    uploadBlob: (file: Blob, input: { readonly name: string; readonly mimeType: string }) =>
      accepted(Wire.FalqBlob, FALQ_BLOB_UPLOAD_PATH, {
        method: "POST",
        body: file,
        headers: falqBlobHeaders(input),
      }),
    /** The file with its bytes, as base64; `falqBlobPath` serves them as they are. */
    blob: (id: string) => request(Wire.FalqBlobFile, `/api/v1/blobs/${segment(id)}`),
    deleteBlob: (id: string) =>
      accepted(Wire.FalqOk, `/api/v1/blobs/${segment(id)}`, { method: "DELETE" }),
    /** The type and size of a stored file, without its bytes. Null once it is deleted. */
    blobInfo: (id: string) =>
      send(falqBlobPath(id), { headers: { range: "bytes=0-0" } }).pipe(
        Effect.tap((response) => Effect.promise(async () => response.body?.cancel())),
        Effect.map(({ headers }) => ({
          mimeType: headers.get("content-type") ?? "",
          sizeBytes: Number(
            /\/(\d+)$/.exec(headers.get("content-range") ?? "")?.[1] ??
              headers.get("content-length") ??
              0,
          ),
        })),
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.succeed(null),
        ),
      ),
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
    /** The first `limit` bytes of the text at `path`. */
    textStart: (path: string, limit: number) =>
      send(path, { headers: { range: `bytes=0-${limit - 1}` } }).pipe(
        Effect.flatMap((response) => Effect.promise(() => response.arrayBuffer())),
        // `stream` leaves out a character the limit cuts in two.
        Effect.map((bytes) => new TextDecoder().decode(bytes, { stream: true })),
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
    /** Drops the scrollback Falq replays to whoever attaches. */
    clearTerminal: (id: string) =>
      accepted(Wire.FalqOk, `/api/v1/terminals/${segment(id)}/clear`, { method: "POST" }),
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
export const falqWorkspaceRawPath = (
  project_id: string,
  input: InFolder & { readonly path: string },
) => falqHttpUrl(undefined, "/api/v1/workspace/raw", { project_id, ...input });

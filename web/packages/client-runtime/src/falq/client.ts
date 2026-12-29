/** Falq's HTTP API (`/api/v1/...`), typed. */
import * as Effect from "effect/Effect";

import { FalqRequestError, FalqUnsupportedError, isMissingRoute } from "./errors.ts";
import { falqHttpUrl, type FalqQuery } from "./url.ts";
import * as Wire from "./wire.ts";

export interface FalqPreloadEntry {
  readonly promise: Promise<{
    readonly status: number;
    readonly ok: boolean;
    readonly json: unknown;
  }>;
  readonly startedAtMs: number;
}

export interface FalqPreloadRegistry {
  readonly tokenHash: string;
  readonly consume: (pathWithQuery: string, tokenHash: string) => FalqPreloadEntry | null;
}

/** Synchronous FNV-1a 32-bit hex hash of a bearer token (never stores raw tokens). */
export function hashFalqToken(token: string | null | undefined): string {
  let hash = 0x811c9dc5;
  const input = token ?? "";
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalizeJson(entryValue)}`).join(",")}}`;
}

interface CoalescePolicy {
  readonly coalesce: boolean;
  readonly ttlMs: number;
  readonly negative404TtlMs: number;
}

const NO_COALESCE: CoalescePolicy = { coalesce: false, ttlMs: 0, negative404TtlMs: 0 };
const READ_ONLY_GIT_POSTS = new Set([
  "/api/v1/git/refs",
  "/api/v1/git/upstream",
  "/api/v1/git/branches",
  "/api/v1/git/worktrees",
]);
const NON_MUTATING_POST_EXACT = new Set([
  "/api/v1/git/status",
  "/api/v1/git/refs",
  "/api/v1/git/upstream",
  "/api/v1/git/branches",
  "/api/v1/git/worktrees",
  "/api/v1/git/log",
  "/api/v1/git/diff",
  "/api/v1/git/diff-file-contents",
  "/api/v1/git/file-at-ref",
  "/api/v1/git/branch-commits",
  "/api/v1/threads/search",
  "/api/v1/source-control/discover",
  "/api/v1/pull-requests/list",
  "/api/v1/pull-requests/list-stats",
  "/api/v1/pull-requests/filter-options",
  "/api/v1/pull-requests/view",
  "/api/v1/pull-requests/summary",
  "/api/v1/pull-requests/detail",
  "/api/v1/pull-requests/preview",
  "/api/v1/pull-requests/checks",
  "/api/v1/pull-requests/activity",
  "/api/v1/pull-requests/thread-comments",
  "/api/v1/pull-requests/diff-file-contents",
  "/api/v1/pull-requests/files-viewed",
  "/api/v1/pull-requests/change-breakdown",
  "/api/v1/pull-requests/reviewer-candidates",
  "/api/v1/pull-requests/label-candidates",
  "/api/v1/pull-requests/linked-threads",
  "/api/v1/mermaid/render",
  "/api/v1/markdown/render",
  "/api/v1/markdown/render-batch",
]);

const THREAD_SNAPSHOT_RE = /^\/api\/v1\/threads\/[^/]+\/snapshot$/;
const THREAD_HISTORY_RE = /^\/api\/v1\/threads\/[^/]+\/history$/;
const THREAD_TURN_WORK_RE = /^\/api\/v1\/threads\/[^/]+\/turns\/[^/]+\/work$/;
const THREAD_FAMILY_RE = /^\/api\/v1\/threads\/[^/]+\/family$/;
const PROJECT_METADATA_RE = /^\/api\/v1\/projects\/[^/]+\/workspace\/metadata$/;
const PROJECT_METADATA_BATCH_RE = /^\/api\/v1\/projects\/[^/]+\/workspace\/metadata\/batch$/;
const PROJECT_SYNTAX_RE = /^\/api\/v1\/projects\/[^/]+\/workspace\/syntax$/;
const PROJECT_PREVIEW_GET_RE =
  /^\/api\/v1\/projects\/[^/]+\/workspace\/(?:markdown-outline|symbols|preview\/(?:document|pdf\/meta|parquet|binary-info))$/;

function readCoalescePolicy(method: string, pathname: string): CoalescePolicy {
  if (method === "GET") {
    if (pathname === "/api/v1/health") return { coalesce: true, ttlMs: 10_000, negative404TtlMs: 0 };
    if (pathname === "/api/v1/bootstrap") return { coalesce: true, ttlMs: 0, negative404TtlMs: 0 };
    if (THREAD_SNAPSHOT_RE.test(pathname)) return { coalesce: true, ttlMs: 0, negative404TtlMs: 0 };
    if (THREAD_HISTORY_RE.test(pathname)) return { coalesce: true, ttlMs: 0, negative404TtlMs: 0 };
    if (THREAD_TURN_WORK_RE.test(pathname)) return { coalesce: true, ttlMs: 0, negative404TtlMs: 0 };
    if (THREAD_FAMILY_RE.test(pathname)) return { coalesce: true, ttlMs: 3_000, negative404TtlMs: 0 };
    if (PROJECT_METADATA_RE.test(pathname))
      return { coalesce: true, ttlMs: 5_000, negative404TtlMs: 0 };
    if (PROJECT_PREVIEW_GET_RE.test(pathname))
      return { coalesce: true, ttlMs: 5_000, negative404TtlMs: 0 };
    if (pathname === "/api/v1/workspace/file")
      return { coalesce: true, ttlMs: 0, negative404TtlMs: 30_000 };
    return NO_COALESCE;
  }
  if (method === "POST") {
    if (pathname === "/api/v1/git/status")
      return { coalesce: true, ttlMs: 1_500, negative404TtlMs: 0 };
    if (READ_ONLY_GIT_POSTS.has(pathname))
      return { coalesce: true, ttlMs: 2_000, negative404TtlMs: 0 };
    return NO_COALESCE;
  }
  return NO_COALESCE;
}

function invalidationPrefixesFor(method: string, pathname: string): ReadonlyArray<string> {
  if (method === "GET") return [];
  if (
    method === "POST" &&
    (NON_MUTATING_POST_EXACT.has(pathname) ||
      PROJECT_METADATA_BATCH_RE.test(pathname) ||
      PROJECT_SYNTAX_RE.test(pathname))
  ) {
    return [];
  }
  if (pathname.startsWith("/api/v1/git/")) return ["/api/v1/git/"];
  if (pathname.startsWith("/api/v1/workspace/file")) {
    return ["/api/v1/workspace/file", "/api/v1/projects/"];
  }
  if (pathname.startsWith("/api/v1/threads/")) return ["/api/v1/threads/"];
  if (pathname.startsWith("/api/v1/projects/")) {
    return ["/api/v1/projects/", "/api/v1/workspace/file"];
  }
  return [pathname];
}

type CoalescerCacheEntry =
  | {
      readonly kind: "ok";
      readonly path: string;
      readonly json: unknown;
      readonly expiresAtMs: number;
    }
  | {
      readonly kind: "error";
      readonly path: string;
      readonly error: FalqRequestError;
      readonly expiresAtMs: number;
    };

export interface FalqRequestCoalescerOptions {
  readonly maxEntries?: number;
  readonly now?: () => number;
}

/**
 * Single-flight + bounded LRU TTL cache on parsed JSON payloads, with `window.__falqPreload`
 * handoff and prefix invalidation for mutations and live WebSocket events.
 */
export class FalqRequestCoalescer {
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, CoalescerCacheEntry>();
  readonly #inflight = new Map<string, { readonly path: string; readonly promise: Promise<unknown> }>();

  constructor(options: FalqRequestCoalescerOptions = {}) {
    this.#maxEntries = Math.max(1, options.maxEntries ?? 512);
    this.#now = options.now ?? Date.now;
  }

  get size(): number {
    return this.#cache.size;
  }

  invalidate(prefix: string): void {
    if (prefix === "") return;
    for (const [key, entry] of this.#cache) {
      if (entry.path.startsWith(prefix) || key.includes(prefix)) {
        this.#cache.delete(key);
      }
    }
    for (const [key, entry] of this.#inflight) {
      if (entry.path.startsWith(prefix) || key.includes(prefix)) {
        this.#inflight.delete(key);
      }
    }
  }

  clear(): void {
    this.#cache.clear();
    this.#inflight.clear();
  }

  #getCached(key: string): CoalescerCacheEntry | undefined {
    const entry = this.#cache.get(key);
    if (entry === undefined) return undefined;
    if (this.#now() >= entry.expiresAtMs) {
      this.#cache.delete(key);
      return undefined;
    }
    // Refresh LRU recency.
    this.#cache.delete(key);
    this.#cache.set(key, entry);
    return entry;
  }

  #setCached(key: string, entry: CoalescerCacheEntry): void {
    if (this.#cache.has(key)) this.#cache.delete(key);
    this.#cache.set(key, entry);
    while (this.#cache.size > this.#maxEntries) {
      const oldest = this.#cache.keys().next();
      if (oldest.done) break;
      this.#cache.delete(oldest.value);
    }
  }

  execute(
    input: {
      readonly origin: string;
      readonly tokenHash: string;
      readonly method: string;
      readonly pathname: string;
      readonly pathWithQuery: string;
      readonly canonicalBody: string;
    },
    runFetch: () => Promise<unknown>,
  ): Promise<unknown> {
    const { origin, tokenHash, method, pathname, pathWithQuery, canonicalBody } = input;
    const policy = readCoalescePolicy(method, pathname);
    const key = `${origin}|${tokenHash}|${method}|${pathWithQuery}|${canonicalBody}`;

    if (policy.coalesce) {
      const cached = this.#getCached(key);
      if (cached !== undefined) {
        return cached.kind === "ok" ? Promise.resolve(cached.json) : Promise.reject(cached.error);
      }
      const existing = this.#inflight.get(key);
      if (existing !== undefined) return existing.promise;
    }

    const start = (): Promise<unknown> => {
      if (method === "GET") {
        const preload = (
          globalThis as { readonly __falqPreload?: FalqPreloadRegistry }
        ).__falqPreload;
        const preloaded = preload?.consume(pathWithQuery, tokenHash) ?? null;
        if (preloaded !== null) {
          return preloaded.promise.then(
            (res) => {
              if (res.ok) return res.json;
              const obj =
                res.json !== null && typeof res.json === "object"
                  ? (res.json as { code?: unknown; message?: unknown; detail?: unknown })
                  : null;
              const code =
                typeof obj?.code === "string" && obj.code !== ""
                  ? obj.code
                  : `http_${res.status}`;
              const message =
                typeof obj?.message === "string" && obj.message !== ""
                  ? obj.message
                  : typeof obj?.detail === "string" && obj.detail !== ""
                    ? obj.detail
                    : `Falq answered with HTTP ${res.status}.`;
              throw new FalqRequestError({ path: pathname, status: res.status, code, message });
            },
            (cause) => {
              if (cause instanceof FalqRequestError) throw cause;
              throw new FalqRequestError({
                path: pathname,
                status: 0,
                code: "unreachable",
                message: "Could not reach the Falq server.",
                cause,
              });
            },
          );
        }
      }
      return runFetch();
    };

    if (!policy.coalesce) {
      const prefixes = invalidationPrefixesFor(method, pathname);
      if (prefixes.length > 0) {
        for (const prefix of prefixes) this.invalidate(prefix);
      }
      return start().then(
        (result) => {
          for (const prefix of prefixes) this.invalidate(prefix);
          return result;
        },
        (error) => {
          for (const prefix of prefixes) this.invalidate(prefix);
          throw error;
        },
      );
    }

    const promise = start().then(
      (json) => {
        const stillActive = this.#inflight.get(key)?.promise === promise;
        if (stillActive) {
          this.#inflight.delete(key);
        }
        if (stillActive && policy.ttlMs > 0) {
          this.#setCached(key, {
            kind: "ok",
            path: pathname,
            json,
            expiresAtMs: this.#now() + policy.ttlMs,
          });
        }
        return json;
      },
      (error) => {
        const stillActive = this.#inflight.get(key)?.promise === promise;
        if (stillActive) {
          this.#inflight.delete(key);
        }
        if (
          stillActive &&
          policy.negative404TtlMs > 0 &&
          error instanceof FalqRequestError &&
          error.status === 404
        ) {
          this.#setCached(key, {
            kind: "error",
            path: pathname,
            error,
            expiresAtMs: this.#now() + policy.negative404TtlMs,
          });
        }
        throw error;
      },
    );
    this.#inflight.set(key, { path: pathname, promise });
    return promise;
  }
}

/** Shared default coalescer for all production clients using `globalThis.fetch`. */
export const defaultFalqRequestCoalescer = new FalqRequestCoalescer();
const fetchScopedCoalescers = new WeakMap<typeof globalThis.fetch, FalqRequestCoalescer>();

function resolveCoalescer(options: FalqClientOptions): FalqRequestCoalescer {
  if (options.coalescer !== undefined) return options.coalescer;
  if (options.fetch === undefined || options.fetch === globalThis.fetch) {
    return defaultFalqRequestCoalescer;
  }
  let scoped = fetchScopedCoalescers.get(options.fetch);
  if (scoped === undefined) {
    scoped = new FalqRequestCoalescer();
    fetchScopedCoalescers.set(options.fetch, scoped);
  }
  return scoped;
}

function originOf(httpBaseUrl?: string): string {
  if (httpBaseUrl !== undefined && httpBaseUrl !== "") {
    try {
      return new URL(httpBaseUrl).origin;
    } catch {
      return httpBaseUrl.replace(/\/+$/, "");
    }
  }
  if (typeof globalThis.location?.origin === "string") {
    return globalThis.location.origin;
  }
  return "";
}

export interface FalqClientOptions {
  /** Leave out for same-origin relative URLs. */
  readonly httpBaseUrl?: string;
  /** Sent as `Authorization: Bearer`; leave out when the server has no access key. */
  readonly token?: string | null;
  readonly fetch?: typeof globalThis.fetch;
  /** Optional coalescer injection for test isolation. */
  readonly coalescer?: FalqRequestCoalescer;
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
  readonly last_visited_at_ms?: number;
  readonly has_proposed_plan?: boolean;
  readonly model_options_json?: string;
  readonly goal_json?: string;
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
  /** Runs the fork on another machine, in `cwd` there. */
  readonly machine_id?: string;
  readonly cwd?: string;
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

export interface FalqSecretAnswerOptions {
  readonly values?: Readonly<Record<string, string>>;
  readonly declined?: boolean;
  readonly reference?: { readonly provider: string; readonly reference: string };
}

export interface FalqLinkAnswerInput {
  readonly call_id: string;
  readonly type: "link" | "use-existing" | "decline";
  readonly environment_id?: string;
  readonly label?: string;
  readonly urls?: ReadonlyArray<string>;
  readonly access?: string;
  readonly pairing_code?: string;
  readonly declined?: boolean;
}

export interface FalqHandoffAnswerInput {
  readonly call_id: string;
  readonly status: "accepted" | "declined" | "cancelled";
  readonly environment_id?: string;
  readonly label?: string;
  readonly project_id?: string;
  readonly handoff_id?: string;
  readonly declined?: boolean;
}

export interface FalqBtwInput {
  readonly question: string;
  /** Continues an earlier aside. */
  readonly topic_id?: string;
  readonly model?: string;
  readonly allow_inject?: boolean;
  readonly async_run?: boolean;
}

export interface FalqLimitRecoverySetInput {
  readonly run_id?: string;
  readonly reset_at?: string;
  readonly auto_resume?: boolean;
  readonly snooze?: boolean;
  readonly clear?: boolean;
}

/** A git checkout of the project to read instead of the project's own folder. */
interface InFolder {
  readonly cwd?: string | undefined;
}

/** Items of a thread that are read before it first shows. */
export const FALQ_SNAPSHOT_TAIL = 80;

const INLINE_SYNTAX_CACHE_LIMIT = 64;
const inlineSyntaxCache = new Map<string, Wire.FalqWorkspaceSyntaxTokens>();

function inlineSyntaxKey(projectId: string, path: string, content: string): string {
  return `${projectId}:${path}:${content.length}:${content.slice(0, 64)}`;
}

/** Caches inline Blood syntax tokens piggybacked on `workspace/file?syntax=1`. */
export function cacheFalqInlineSyntax(
  projectId: string,
  path: string,
  content: string,
  syntax: Wire.FalqWorkspaceSyntaxTokens | null | undefined,
): void {
  if (syntax == null || !syntax.ok || !syntax.supported || syntax.lines.length === 0) return;
  const key = inlineSyntaxKey(projectId, path, content);
  inlineSyntaxCache.delete(key);
  inlineSyntaxCache.set(key, syntax);
  while (inlineSyntaxCache.size > INLINE_SYNTAX_CACHE_LIMIT) {
    const oldest = inlineSyntaxCache.keys().next();
    if (oldest.done) break;
    inlineSyntaxCache.delete(oldest.value);
  }
}

/** Reads previously piggybacked inline Blood syntax tokens, avoiding an extra `/workspace/syntax` RTT. */
export function getCachedFalqInlineSyntax(
  projectId: string,
  path: string,
  content: string,
): Wire.FalqWorkspaceSyntaxTokens | null {
  const key = inlineSyntaxKey(projectId, path, content);
  return inlineSyntaxCache.get(key) ?? null;
}

const segment = encodeURIComponent;

/**
 * Falq's handlers answer `{code, message}` and its body checks `{title, status, detail}`; a proxy
 * in front of it may answer anything.
 */
function describeFailure(status: number, body: string): { code: string; message: string } {
  let code: string | undefined;
  let message: string | undefined;
  let detail: string | undefined;
  if (body.length > 0 && body.charCodeAt(0) === 123 /* '{' */) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.code === "string") code = record.code;
        if (typeof record.message === "string") message = record.message;
        if (typeof record.detail === "string") detail = record.detail;
      }
    } catch {
      // Non-JSON proxy body; fall back to HTTP status.
    }
  }
  return {
    code: code ?? `http_${status}`,
    message: message ?? detail ?? `Falq answered with HTTP ${status}.`,
  };
}

export function makeFalqClient(options: FalqClientOptions = {}) {
  const authorization: Record<string, string> = options.token
    ? { authorization: `Bearer ${options.token}` }
    : {};
  const coalescer = resolveCoalescer(options);
  const origin = originOf(options.httpBaseUrl);
  const tokenHash = hashFalqToken(options.token);
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const send = Effect.fnUntraced(function* (path: string, request: RequestOptions = {}) {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetchImpl(falqHttpUrl(options.httpBaseUrl, path, request.query), {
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

  const request = <T>(
    parse: Wire.FalqParser<T>,
    path: string,
    init?: RequestOptions,
  ): Effect.Effect<T, FalqRequestError> =>
    Effect.tryPromise({
      try: async () => {
        const method = init?.method ?? "GET";
        const pathWithQuery = falqHttpUrl(undefined, path, init?.query);
        const canonicalBody = init?.json === undefined ? "" : canonicalizeJson(init.json);
        const rawJson = await coalescer.execute(
          {
            origin,
            tokenHash,
            method,
            pathname: path,
            pathWithQuery,
            canonicalBody,
          },
          async () => {
            let response: Response;
            try {
              response = await fetchImpl(falqHttpUrl(options.httpBaseUrl, path, init?.query), {
                method,
                headers: {
                  ...authorization,
                  ...(init?.json === undefined ? {} : { "content-type": "application/json" }),
                  ...init?.headers,
                },
                ...(init?.json === undefined
                  ? init?.body === undefined
                    ? {}
                    : { body: init.body }
                  : { body: JSON.stringify(init.json) }),
              });
            } catch (cause) {
              throw new FalqRequestError({
                path,
                status: 0,
                code: "unreachable",
                message: "Could not reach the Falq server.",
                cause,
              });
            }
            if (!response.ok) {
              const body = await response.text().catch(() => "");
              throw new FalqRequestError({
                path,
                status: response.status,
                ...describeFailure(response.status, body),
              });
            }
            try {
              return await response.json();
            } catch (cause) {
              throw new FalqRequestError({
                path,
                status: response.status,
                code: "invalid_response",
                message: "Falq sent a reply this app cannot read.",
                cause,
              });
            }
          },
        );
        try {
          return Wire.decodeOrThrow(parse, rawJson);
        } catch (cause) {
          throw new FalqRequestError({
            path,
            status: 200,
            code: "invalid_response",
            message: "Falq sent a reply this app cannot read.",
            cause,
          });
        }
      },
      catch: (cause) =>
        cause instanceof FalqRequestError
          ? cause
          : new FalqRequestError({
              path,
              status: 0,
              code: "unreachable",
              message: "Could not reach the Falq server.",
              cause,
            }),
    });

  /** Many Falq endpoints answer 200 with `ok: false` and a reason. */
  const accepted = <
    T extends {
      readonly ok: boolean;
      readonly error: string;
      readonly reason?: string;
    },
  >(
    parse: Wire.FalqParser<T>,
    path: string,
    init?: RequestOptions,
  ): Effect.Effect<T, FalqRequestError> =>
    request(parse, path, init).pipe(
      Effect.flatMap((reply) =>
        reply.ok
          ? Effect.succeed(reply)
          : Effect.fail(
              new FalqRequestError({
                path,
                status: 200,
                code: "rejected",
                message: reply.error === "" ? "Falq rejected the request." : reply.error,
                ...(typeof reply.reason === "string" && reply.reason !== ""
                  ? { reason: reply.reason }
                  : {}),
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
    coalescer,
    health: request(Wire.parseFalqHealth, "/api/v1/health"),
    bootstrap: request(Wire.parseFalqBootstrap, "/api/v1/bootstrap"),
    pendingTurns: request(Wire.parseFalqPendingTurns, "/api/v1/turns/pending"),
    refreshModels: request(Wire.parseFalqModelsReply, "/api/v1/models/refresh", { method: "POST" }),

    saveSettings: (settingsJson: string) =>
      optional(
        "saving server settings",
        accepted(Wire.parseFalqOk, "/api/v1/settings", {
          method: "PUT",
          json: { settings_json: settingsJson },
        }),
      ),

    createProject: (row: Wire.FalqProject) =>
      accepted(Wire.parseFalqOk, "/api/v1/projects", { method: "POST", json: row }),
    updateProject: (
      id: string,
      patch: {
        readonly name?: string;
        readonly root_path?: string;
        readonly default_model?: string;
        readonly default_harness?: string;
        readonly ui_meta_json?: string;
      },
    ) =>
      accepted(Wire.parseFalqProjectUpdateReply, `/api/v1/projects/${segment(id)}`, {
        method: "PATCH",
        json: patch,
      }),
    patchProject: (
      id: string,
      patch: {
        readonly name?: string;
        readonly root_path?: string;
        readonly default_model?: string;
        readonly default_harness?: string;
        readonly ui_meta_json?: string;
      },
    ) =>
      optional(
        "updating project metadata",
        accepted(Wire.parseFalqProjectUpdateReply, `/api/v1/projects/${segment(id)}`, {
          method: "PATCH",
          json: patch,
        }),
      ),
    /** Makes a new folder with an empty repository, where Falq keeps new projects by default. */
    createNewProject: (input: {
      readonly name: string;
      readonly parent_dir?: string;
      readonly machine_id?: string;
    }) =>
      optional(
        "making a new project folder",
        accepted(Wire.parseFalqProjectReply, "/api/v1/projects/create-new", {
          method: "POST",
          json: input,
        }),
      ),
    /** The project of threads that have none of their own. */
    ensureScratch: optional(
      "threads without a project",
      accepted(Wire.parseFalqProjectReply, "/api/v1/projects/ensure-scratch", { method: "POST" }),
    ),
    /** Turns an isolated scratch thread folder into a real project. */
    createProjectFromThread: (thread_id: string) =>
      optional(
        "turning a scratch thread into a project",
        accepted(Wire.parseFalqProjectReply, "/api/v1/projects/from-thread", {
          method: "POST",
          json: { thread_id },
        }),
      ),
    /** `project_clone_progress` tells how it goes, and the project once there is one. */
    cloneProject: (input: {
      readonly url: string;
      readonly parent_dir?: string;
      readonly name?: string;
      readonly subdirectory?: string;
    }) =>
      optional(
        "cloning a repository",
        accepted(Wire.parseFalqCloneReply, "/api/v1/projects/clone", { method: "POST", json: input }),
      ),
    cancelClone: (cloneId: string) =>
      optional(
        "cancelling a clone",
        accepted(Wire.parseFalqOk, `/api/v1/projects/clone/${segment(cloneId)}/cancel`, {
          method: "POST",
        }),
      ),
    ignoredFiles: (projectId: string, input: InFolder = {}) =>
      optional(
        "listing ignored files",
        accepted(Wire.parseFalqIgnoredFiles,
          `/api/v1/projects/${segment(projectId)}/workspace/ignored-files`,
          { query: { ...input } },
        ),
      ),
    pathMetadata: (projectId: string, input: InFolder & { readonly path: string }) =>
      optional(
        "describing a file",
        accepted(Wire.parseFalqPathMetadata,
          `/api/v1/projects/${segment(projectId)}/workspace/metadata`,
          { query: { ...input } },
        ),
      ),
    workspaceMarkdownOutline: (projectId: string, path: string, input: InFolder = {}) =>
      optional(
        "reading a markdown outline",
        request(
          Wire.parseFalqWorkspaceMarkdownOutline,
          `/api/v1/projects/${segment(projectId)}/workspace/markdown-outline`,
          { query: { ...input, path } },
        ),
      ),
    workspaceMarkdownChunks: (
      projectId: string,
      path: string,
      input: InFolder & { readonly target_chars?: number } = {},
    ) =>
      optional(
        "reading markdown chunks",
        request(
          Wire.parseFalqMarkdownChunksReply,
          `/api/v1/projects/${segment(projectId)}/workspace/markdown-chunks`,
          { query: { ...input, path } },
        ),
      ),
    markdownRender: (markdown: string, highlight = true, math = true) =>
      optional(
        "rendering markdown",
        request(Wire.parseFalqMarkdownRenderReply, "/api/v1/markdown/render", {
          method: "POST",
          json: { markdown, highlight, math },
        }),
      ),
    markdownRenderBatch: (
      items: ReadonlyArray<{ readonly id: string; readonly markdown: string }>,
      highlight = true,
      math = true,
    ) =>
      optional(
        "batch rendering markdown",
        request(Wire.parseFalqMarkdownRenderBatchReply, "/api/v1/markdown/render-batch", {
          method: "POST",
          json: { items, highlight, math },
        }),
      ),
    workspacePreviewDocument: (projectId: string, path: string, cwd?: string) =>
      optional(
        "previewing a document",
        request(
          Wire.parseFalqWorkspacePreviewDocument,
          `/api/v1/projects/${segment(projectId)}/workspace/preview/document`,
          {
            query: {
              path,
              ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
            },
          },
        ),
      ),
    workspacePreviewPdfMeta: (
      projectId: string,
      path: string,
      opts: InFolder & { readonly query?: string } = {},
    ) =>
      optional(
        "reading PDF metadata",
        request(
          Wire.parseFalqWorkspacePreviewPdfMeta,
          `/api/v1/projects/${segment(projectId)}/workspace/preview/pdf/meta`,
          {
            query: {
              path,
              ...(opts.cwd !== undefined && opts.cwd !== "" ? { cwd: opts.cwd } : {}),
              ...(opts.query !== undefined && opts.query !== "" ? { query: opts.query } : {}),
            },
          },
        ),
      ),
    workspacePreviewPdfPageUrl: (
      projectId: string,
      path: string,
      page: number,
      cwd?: string,
    ) =>
      falqHttpUrl(
        options.httpBaseUrl,
        `/api/v1/projects/${segment(projectId)}/workspace/preview/pdf/page/${Math.max(1, Math.floor(page))}`,
        {
          path,
          ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
        },
      ),
    workspacePreviewParquet: (projectId: string, path: string, cwd?: string) =>
      optional(
        "previewing a Parquet file",
        request(
          Wire.parseFalqWorkspacePreviewParquet,
          `/api/v1/projects/${segment(projectId)}/workspace/preview/parquet`,
          {
            query: {
              path,
              ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
            },
          },
        ),
      ),
    workspacePreviewBinaryInfo: (projectId: string, path: string, cwd?: string) =>
      optional(
        "inspecting a binary file",
        request(
          Wire.parseFalqWorkspacePreviewBinaryInfo,
          `/api/v1/projects/${segment(projectId)}/workspace/preview/binary-info`,
          {
            query: {
              path,
              ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
            },
          },
        ),
      ),
    workspaceSymbols: (projectId: string, path: string, query?: string, cwd?: string) => {
      const trimmedPath = path.trim();
      if (trimmedPath === "") {
        return Effect.succeed<Wire.FalqWorkspaceSymbolsReply>({
          ok: false,
          path: "",
          symbols: [],
          truncated: false,
          error: "path is required",
        });
      }
      return optional(
        "listing workspace symbols",
        request(
          Wire.parseFalqWorkspaceSymbolsReply,
          `/api/v1/projects/${segment(projectId)}/workspace/symbols`,
          {
            query: {
              path: trimmedPath,
              ...(query !== undefined && query !== "" ? { query } : {}),
              ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
            },
          },
        ),
      );
    },
    searchDocuments: (input: {
      readonly query: string;
      readonly limit?: number;
      readonly project_id?: string;
    }) =>
      optional(
        "searching documents",
        request(Wire.parseFalqDocumentSearchReply, "/api/v1/documents/search", {
          query: {
            q: input.query,
            limit: input.limit,
            project_id: input.project_id,
          },
        }),
      ),
    /** Renders a Mermaid diagram (flowchart, sequence, state) into strict XSS-free SVG via Blood 0.0.23. */
    renderMermaid: (diagram: string, theme: "light" | "dark" = "light") =>
      optional(
        "rendering Mermaid diagrams",
        request(Wire.parseFalqMermaidReply, "/api/v1/mermaid/render", {
          method: "POST",
          json: { diagram, theme },
        }),
      ),
    /** Previews entries of a `.zip`/`.tar`/`.tar.gz` archive server-side without downloading the raw blob. */
    workspaceArchivePreview: (projectId: string, path: string, limit?: number, cwd?: string) =>
      optional(
        "previewing an archive",
        request(
          Wire.parseFalqWorkspaceArchivePreview,
          `/api/v1/projects/${segment(projectId)}/workspace/preview/archive`,
          {
            query: {
              path,
              ...(limit !== undefined ? { limit } : {}),
              ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
            },
          },
        ),
      ),
    /** Reads a single entry of a `.zip`/`.tar`/`.tar.gz`/`.gz` archive server-side without downloading the archive. */
    workspaceArchiveEntryPreview: (
      projectId: string,
      path: string,
      entry: string,
      cwd?: string,
    ) =>
      optional(
        "previewing an archive entry",
        request(
          Wire.parseFalqWorkspaceArchiveEntryPreview,
          `/api/v1/projects/${segment(projectId)}/workspace/preview/archive-entry`,
          {
            query: {
              path,
              entry,
              ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
            },
          },
        ),
      ),
    /** Previews paginated rows of a CSV/TSV file server-side without downloading the raw blob. */
    workspaceCsvPreview: (
      projectId: string,
      path: string,
      offset?: number,
      limit?: number,
      cwd?: string,
    ) =>
      optional(
        "previewing a CSV file",
        request(
          Wire.parseFalqWorkspaceCsvPreview,
          `/api/v1/projects/${segment(projectId)}/workspace/preview/csv`,
          {
            query: {
              path,
              ...(offset !== undefined ? { offset } : {}),
              ...(limit !== undefined ? { limit } : {}),
              ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
            },
          },
        ),
      ),
    /** Returns the URL for a server-generated thumbnail of a workspace image. */
    workspaceThumbnailUrl: (projectId: string, path: string, maxDim?: number, cwd?: string) =>
      falqHttpUrl(
        options.httpBaseUrl,
        `/api/v1/projects/${segment(projectId)}/workspace/preview/thumbnail`,
        {
          path,
          ...(maxDim !== undefined ? { max_dim: maxDim } : {}),
          ...(cwd !== undefined && cwd !== "" ? { cwd } : {}),
        },
      ),
    /** Requests server-side syntax tokens for a workspace file or code snippet. */
    workspaceSyntaxTokens: (
      projectId: string,
      input: { readonly path?: string; readonly lang?: string; readonly code: string },
    ) =>
      optional(
        "highlighting syntax",
        request(
          Wire.parseFalqWorkspaceSyntaxTokens,
          `/api/v1/projects/${segment(projectId)}/workspace/syntax`,
          { method: "POST", json: input },
        ),
      ),
    /** Reads a workspace file from the project route, optionally piggybacking inline Blood syntax tokens (`?syntax=1`). */
    workspaceFile: (
      projectId: string,
      input: InFolder & {
        readonly path: string;
        readonly start_line?: number;
        readonly line_count?: number;
        readonly syntax?: boolean;
      },
    ) =>
      optional(
        "reading a project workspace file",
        request(
          Wire.parseFalqWorkspaceFile,
          `/api/v1/projects/${segment(projectId)}/workspace/file`,
          {
            query: {
              path: input.path,
              ...(input.cwd !== undefined && input.cwd !== "" ? { cwd: input.cwd } : {}),
              ...(input.start_line !== undefined ? { start_line: input.start_line } : {}),
              ...(input.line_count !== undefined ? { line_count: input.line_count } : {}),
              ...(input.syntax === true ? { syntax: "1" } : {}),
            },
          },
        ),
      ),
    /** Streams a line window (and optional server grep) of a large workspace text file. */
    workspaceFileLines: (
      projectId: string,
      input: InFolder & {
        readonly path: string;
        readonly start_line?: number;
        readonly limit?: number;
        readonly line_count?: number;
        readonly query?: string;
        readonly grep?: string;
      },
    ) => {
      const resolvedLimit = input.limit ?? input.line_count;
      const resolvedQuery = input.query ?? input.grep;
      return optional(
        "streaming file lines",
        request(
          Wire.parseFalqWorkspaceFileLinesReply,
          `/api/v1/projects/${segment(projectId)}/workspace/file-lines`,
          {
            query: {
              path: input.path,
              ...(input.cwd !== undefined && input.cwd !== "" ? { cwd: input.cwd } : {}),
              ...(input.start_line !== undefined ? { start_line: input.start_line } : {}),
              ...(resolvedLimit !== undefined ? { limit: resolvedLimit } : {}),
              ...(resolvedQuery !== undefined && resolvedQuery !== ""
                ? { query: resolvedQuery }
                : {}),
            },
          },
        ),
      );
    },
    pathMetadataBatch: (
      projectId: string,
      input: InFolder & { readonly paths: ReadonlyArray<string> },
    ) =>
      input.paths.length === 0
        ? Effect.succeed({
            ok: true,
            items: [] as ReadonlyArray<Wire.FalqPathMetadata>,
            error: "",
          })
        : accepted(Wire.parseFalqPathMetadataBatch,
            `/api/v1/projects/${segment(projectId)}/workspace/metadata/batch`,
            { method: "POST", json: { cwd: input.cwd ?? "", paths: input.paths } },
          ).pipe(
            Effect.catchIf(
              (error) => error.status === 404 || error.status === 405,
              () =>
                Effect.forEach(
                  input.paths,
                  (path) =>
                    optional(
                      "describing a file",
                      accepted(Wire.parseFalqPathMetadata,
                        `/api/v1/projects/${segment(projectId)}/workspace/metadata`,
                        {
                          query: {
                            ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
                            path,
                          },
                        },
                      ),
                    ),
                  { concurrency: 6 },
                ).pipe(Effect.map((items) => ({ ok: true, items, error: "" }))),
            ),
          ),
    /** Opens a path in an editor on the server's own machine. */
    openInEditor: (input: {
      readonly path: string;
      readonly line?: number;
      readonly editor?: string;
    }) =>
      optional(
        "opening files in an editor",
        accepted(Wire.parseFalqOk, "/api/v1/shell/open-in-editor", { method: "POST", json: input }),
      ),
    storageStats: optional(
      "storage statistics",
      request(Wire.parseFalqStorageStats, "/api/v1/storage/stats"),
    ),
    reclaimStorage: optional(
      "reclaiming storage",
      request(Wire.parseFalqStorageStats, "/api/v1/storage/reclaim", { method: "POST" }),
    ),
    setVaultSecret: (
      key: string,
      value: string,
      options?: { readonly reference?: string | { readonly provider: string; readonly reference: string } },
    ) =>
      optional(
        "storing secrets",
        accepted(Wire.parseFalqOk, "/api/v1/vault/set", {
          method: "POST",
          json: {
            key,
            value,
            ...(options?.reference !== undefined ? { reference: options.reference } : {}),
          },
        }),
      ),
    deleteVaultSecret: (key: string) =>
      accepted(Wire.parseFalqOk, `/api/v1/vault/${segment(key)}`, { method: "DELETE" }),
    deleteProject: (id: string) =>
      accepted(Wire.parseFalqOk, `/api/v1/projects/${segment(id)}`, { method: "DELETE" }),

    thread: (id: string) => request(Wire.parseFalqThreadReply, thread(id)),
    createThread: (row: Wire.FalqThread) =>
      accepted(Wire.parseFalqCreateThreadReply, "/api/v1/threads", { method: "POST", json: row }),
    updateThread: (id: string, patch: FalqThreadPatch) =>
      accepted(Wire.parseFalqThreadUpdateReply, thread(id), { method: "PATCH", json: patch }),
    deleteThread: (id: string) => accepted(Wire.parseFalqOk, thread(id), { method: "DELETE" }),
    timeline: (id: string, after_seq: number, limit: number) =>
      request(Wire.parseFalqTimeline, thread(id, "/timeline"), { query: { after_seq, limit } }),
    /**
     * The last `tail` items of a thread, those before `beforeSeq` if given, with all else the app
     * shows of it. An unknown thread answers without a `thread`.
     */
    threadSnapshot: (
      id: string,
      input: { readonly tail?: number; readonly beforeSeq?: number } = {},
    ) =>
      optional(
        "reading a thread at once",
        request(Wire.parseFalqThreadSnapshot, thread(id, "/snapshot"), {
          query: {
            ...(input.tail !== undefined ? { tail: input.tail } : {}),
            ...(input.beforeSeq !== undefined ? { before_seq: input.beforeSeq } : {}),
          },
        }),
      ),
    /** Reads one paginated history slice of a thread (`GET /api/v1/threads/{id}/history`). */
    threadHistory: (
      id: string,
      opts: {
        readonly beforeSeq?: number;
        readonly turns?: number;
        readonly aroundItemId?: string;
        readonly deferOlderWork?: boolean;
      } = {},
    ) =>
      optional(
        "reading thread history",
        request(Wire.parseFalqThreadHistoryReply, thread(id, "/history"), {
          query: {
            ...(opts.beforeSeq !== undefined ? { before_seq: opts.beforeSeq } : {}),
            ...(opts.turns !== undefined ? { turns: opts.turns } : {}),
            ...(opts.aroundItemId !== undefined ? { around_item_id: opts.aroundItemId } : {}),
            ...(opts.deferOlderWork !== undefined
              ? { defer_older_work: opts.deferOlderWork ? "1" : "0" }
              : {}),
          },
        }),
      ),
    /** Fetches 100% verbatim tool/thinking work items for a single turn (`GET /api/v1/threads/{id}/turns/{turn_id}/work`). */
    threadTurnWork: (
      id: string,
      turnId: string,
      opts: { readonly afterSeq?: number } = {},
    ) =>
      optional(
        "reading turn work",
        request(Wire.parseFalqThreadTurnWorkReply, thread(id, `/turns/${segment(turnId)}/work`), {
          query: {
            ...(opts.afterSeq !== undefined ? { after_seq: opts.afterSeq } : {}),
          },
        }),
      ),
    /** Drops what came after the turn, and leaves the files as they are. */
    rewindThread: (id: string, keep_through_turn_id: string) =>
      optional(
        "rewinding a conversation",
        accepted(Wire.parseFalqOk, thread(id, "/rewind"), {
          method: "POST",
          json: { keep_through_turn_id },
        }),
      ),
    createGuestShare: (
      id: string,
      input: { readonly expires_at_ms: number; readonly allow_comments: boolean },
    ) =>
      optional(
        "sharing a thread with a guest",
        accepted(Wire.parseFalqGuestShareReply, thread(id, "/guest-share"), {
          method: "POST",
          json: input,
        }),
      ),
    closeGuestShare: (id: string) =>
      optional(
        "closing a guest link",
        accepted(Wire.parseFalqOk, thread(id, "/guest-share"), { method: "DELETE" }),
      ),
    /** Notes the name a guest gave when they opened the link. */
    redeemGuestShare: (
      id: string,
      input: { readonly share_id: string; readonly guest_name: string },
    ) =>
      optional(
        "guests with a name",
        accepted(Wire.parseFalqOk, thread(id, "/guest-share/redeem"), { method: "POST", json: input }),
      ),
    addGuestMessage: (
      id: string,
      input: {
        readonly id: string;
        readonly share_id: string;
        readonly author_name: string;
        readonly content: string;
        readonly attachment_ids?: ReadonlyArray<string>;
      },
    ) =>
      optional(
        "messages from guests",
        accepted(Wire.parseFalqOk, thread(id, "/guest-share/messages"), { method: "POST", json: input }),
      ),
    dismissGuestMessage: (id: string, messageId: string) =>
      optional(
        "messages from guests",
        accepted(Wire.parseFalqOk, thread(id, `/guest-share/messages/${segment(messageId)}/dismiss`), {
          method: "POST",
        }),
      ),
    todos: (id: string) => request(Wire.parseFalqTodos, thread(id, "/todos")),
    threadFamily: (id: string) => request(Wire.parseFalqFamily, thread(id, "/family")),
    threadUsage: (id: string) => request(Wire.parseFalqThreadUsage, thread(id, "/usage")),
    threadContext: (id: string) => request(Wire.parseFalqThreadContext, thread(id, "/context")),
    compactThread: (id: string, instructions: string) =>
      optional(
        "compacting a thread",
        accepted(Wire.parseFalqCompactReply, thread(id, "/compact"), {
          method: "POST",
          json: { instructions },
        }),
      ),
    overrideCompaction: (id: string) =>
      optional(
        "overriding compaction",
        accepted(Wire.parseFalqCompactionOverrideReply, thread(id, "/compaction/override"), {
          method: "POST",
          json: {},
        }),
      ),
    getLimitRecovery: (id: string) =>
      optional(
        "reading limit recovery",
        request(Wire.parseFalqLimitRecoveryReply, thread(id, "/limit-recovery")),
      ),
    setLimitRecovery: (id: string, input: FalqLimitRecoverySetInput) =>
      optional(
        "updating limit recovery",
        accepted(Wire.parseFalqLimitRecoveryReply, thread(id, "/limit-recovery"), {
          method: "POST",
          json: input,
        }),
      ),
    mergeBack: (id: string, input: { readonly summary: string; readonly apply_patch: boolean }) =>
      accepted(Wire.parseFalqMergeBackReply, thread(id, "/merge-back"), { method: "POST", json: input }),
    btwTopics: (id: string) => request(Wire.parseFalqBtwTopics, thread(id, "/btw")),
    askBtw: (id: string, input: FalqBtwInput) =>
      accepted(Wire.parseFalqBtwReply, thread(id, "/btw"), {
        method: "POST",
        json: { async_run: true, ...input },
      }),
    deleteBtw: (id: string, topicId: string) =>
      accepted(Wire.parseFalqOk, thread(id, `/btw/${segment(topicId)}`), { method: "DELETE" }),
    forkThread: (id: string, input: FalqForkInput) =>
      accepted(Wire.parseFalqThreadUpdateReply, thread(id, "/fork"), { method: "POST", json: input }),
    searchThreads: (query: string, limit: number) =>
      request(Wire.parseFalqThreadSearchReply, "/api/v1/threads/search", {
        method: "POST",
        json: { query, limit },
      }),
    /** Searches all events in a single thread via Blood FTS5 (`POST /api/v1/threads/{id}/search`). */
    searchThreadEvents: (id: string, query: string, limit = 50) =>
      optional(
        "searching thread events",
        request(Wire.parseFalqThreadEventSearchReply, thread(id, "/search"), {
          method: "POST",
          json: { query, limit },
        }),
      ),

    send: (id: string, input: FalqSendInput) =>
      accepted(Wire.parseFalqSendReply, thread(id, "/send"), {
        method: "POST",
        json: { ...input, sync: false },
      }),
    steer: (id: string, input: { readonly prompt: string; readonly op_id: string }) =>
      accepted(Wire.parseFalqSteerReply, thread(id, "/steer"), { method: "POST", json: input }),
    /** `hold_queue` keeps the follow-ups waiting instead of starting the next one. */
    abort: (id: string, input: { readonly hold_queue: boolean }) =>
      accepted(Wire.parseFalqOk, thread(id, "/abort"), { method: "POST", json: input }),
    forceStop: (id: string) =>
      optional(
        "force-stopping a thread",
        accepted(Wire.parseFalqOk, thread(id, "/force-stop"), { method: "POST", json: {} }),
      ),
    confirm: (id: string, input: FalqConfirmInput) =>
      accepted(Wire.parseFalqOk, thread(id, "/confirm"), { method: "POST", json: input }),
    answer: (id: string, input: FalqAnswerInput) =>
      accepted(Wire.parseFalqOk, thread(id, "/answer"), { method: "POST", json: input }),
    secret: (
      id: string,
      call_id: string,
      key: string,
      value: string,
      options?: FalqSecretAnswerOptions,
    ) =>
      accepted(Wire.parseFalqOk, thread(id, "/secret"), {
        method: "POST",
        json: {
          call_id,
          key,
          value,
          ...(options?.values !== undefined ? { values: options.values } : {}),
          ...(options?.declined === true ? { declined: true } : {}),
          ...(options?.reference !== undefined ? { reference: options.reference } : {}),
        },
      }),
    linkAnswer: (id: string, input: FalqLinkAnswerInput) =>
      accepted(Wire.parseFalqLinkAnswerReply, thread(id, "/link-answer"), {
        method: "POST",
        json: input,
      }),
    handoffAnswer: (id: string, input: FalqHandoffAnswerInput) =>
      accepted(Wire.parseFalqHandoffAnswerReply, thread(id, "/handoff-answer"), {
        method: "POST",
        json: input,
      }),
    startThreadHandoff: (
      id: string,
      input: {
        readonly target_peer_id: string;
        readonly environment_id?: string;
        readonly target_cwd?: string;
        readonly project_id?: string;
        readonly include_uncommitted?: boolean;
        readonly continuation_prompt?: string;
        readonly summary?: string;
      },
    ) =>
      accepted(
        (raw) => {
          const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
          return {
            ok: o.ok !== false,
            error: typeof o.error === "string" ? o.error : "",
            handoff_id: typeof o.handoff_id === "string" ? o.handoff_id : "",
            source_thread_id: typeof o.source_thread_id === "string" ? o.source_thread_id : id,
            target_thread_id: typeof o.target_thread_id === "string" ? o.target_thread_id : "",
            target_peer_id: typeof o.target_peer_id === "string" ? o.target_peer_id : input.target_peer_id,
            target_peer_name: typeof o.target_peer_name === "string" ? o.target_peer_name : "",
            status: typeof o.status === "string" ? o.status : "moved",
          };
        },
        thread(id, "/handoff/start"),
        {
          method: "POST",
          json: input,
        },
      ),

    queue: (id: string) => request(Wire.parseFalqQueue, thread(id, "/queue")),
    enqueue: (id: string, input: FalqQueueInput) =>
      request(Wire.parseFalqQueuedMessage, thread(id, "/queue"), { method: "POST", json: input }),
    updateQueued: (id: string, queueId: string, patch: FalqQueuePatch) =>
      request(Wire.parseFalqQueue, thread(id, `/queue/${segment(queueId)}`), {
        method: "PATCH",
        json: patch,
      }),
    deleteQueued: (id: string, queueId: string) =>
      accepted(Wire.parseFalqOk, thread(id, `/queue/${segment(queueId)}`), { method: "DELETE" }),
    /** Sends the follow-up now: into the running turn, or as a turn of its own. */
    promoteQueued: (id: string, queueId: string) =>
      accepted(Wire.parseFalqPromoteReply, thread(id, `/queue/${segment(queueId)}/promote`), {
        method: "POST",
        json: {},
      }),
    /** Lets follow-ups that `hold_queue` kept waiting start again. */
    resumeQueue: (id: string) =>
      request(Wire.parseFalqQueue, thread(id, "/queue/resume"), { method: "POST" }),

    subagents: request(Wire.parseFalqSubagents, "/api/v1/subagents"),
    cancelSubagent: (taskId: string) =>
      accepted(Wire.parseFalqOk, `/api/v1/subagents/${segment(taskId)}/cancel`, { method: "POST" }),

    harnesses: request(Wire.parseFalqHarnesses, "/api/v1/harnesses"),
    upsertHarness: (input: Record<string, unknown>) =>
      accepted(Wire.parseFalqOk, "/api/v1/harnesses", { method: "POST", json: input }),
    deleteHarness: (id: string) =>
      accepted(Wire.parseFalqOk, `/api/v1/harnesses/${segment(id)}`, { method: "DELETE" }),
    probeHarness: (id: string) =>
      optional(
        "probing an agent",
        accepted(Wire.parseFalqHarnessProbe, `/api/v1/harnesses/${segment(id)}/probe`, {
          method: "POST",
        }),
      ),
    harnessStatuses: optional(
      "the state of agents",
      request(Wire.parseFalqHarnessStatuses, "/api/v1/harnesses/status"),
    ),
    harnessCatalog: (input: { readonly cwd?: string; readonly fresh?: boolean } = {}) =>
      optional(
        "the catalog of agents",
        request(Wire.parseFalqHarnessCatalog, "/api/v1/harnesses/catalog", {
          query: {
            ...(input.cwd !== undefined && input.cwd !== "" ? { cwd: input.cwd } : {}),
            ...(input.fresh === true ? { fresh: "1" } : {}),
          },
        }),
      ),
    /** The conversations an agent keeps itself for the folder. */
    harnessSessions: (
      id: string,
      input: InFolder & { readonly thread_id?: string; readonly cursor?: string },
    ) =>
      optional(
        "the conversations of an agent",
        request(Wire.parseFalqHarnessSessions, `/api/v1/harnesses/${segment(id)}/sessions`, {
          query: { ...input },
        }),
      ),
    /** Has `thread_id` go on with a conversation the agent keeps. */
    resumeHarnessSession: (
      id: string,
      input: { readonly thread_id: string; readonly session_id: string },
    ) =>
      optional(
        "taking over a conversation of an agent",
        accepted(Wire.parseFalqHarnessSessionReply, `/api/v1/harnesses/${segment(id)}/sessions`, {
          method: "POST",
          json: { ...input, action: "resume" },
        }),
      ),
    deleteHarnessSession: (id: string, sessionId: string) =>
      optional(
        "deleting a conversation of an agent",
        accepted(Wire.parseFalqOk, `/api/v1/harnesses/${segment(id)}/sessions/${segment(sessionId)}`, {
          method: "DELETE",
        }),
      ),
    mcpTools: optional("MCP servers", request(Wire.parseFalqMcpTools, "/api/v1/mcp/tools")),
    mcpGateway: () =>
      optional("MCP gateway", request(Wire.parseFalqMcpGateway, "/api/v1/mcp/gateway")),
    mcpOAuthStart: (server: string) =>
      optional(
        "signing in to an MCP server",
        accepted(Wire.parseFalqMcpOAuthStart, `/api/v1/mcp/${segment(server)}/oauth/start`, {
          method: "POST",
          json: {},
        }),
      ),
    mcpOAuthComplete: (server: string, callbackUrl: string) =>
      optional(
        "completing MCP server sign-in",
        accepted(Wire.parseFalqMcpOAuthComplete, `/api/v1/mcp/${segment(server)}/oauth/complete`, {
          method: "POST",
          json: { callback_url: callbackUrl },
        }),
      ),
    startMcpSignIn: (server: string) =>
      optional(
        "signing in to an MCP server",
        accepted(Wire.parseFalqMcpOAuthStart, `/api/v1/mcp/${segment(server)}/oauth/start`, {
          method: "POST",
          json: {},
        }),
      ),
    finishMcpSignIn: (server: string, input: { readonly code: string; readonly state: string }) =>
      optional(
        "signing in to an MCP server",
        accepted(Wire.parseFalqOk, `/api/v1/mcp/${segment(server)}/oauth/callback`, { query: input }),
      ),
    acpRegistry: optional(
      "the ACP registry",
      request(Wire.parseFalqAcpRegistry, "/api/v1/acp-registry"),
    ),
    installAcpAgent: (id: string) =>
      optional(
        "installing an agent",
        accepted(Wire.parseFalqOk, "/api/v1/acp-registry/install", { method: "POST", json: { id } }),
      ),
    routines: request(Wire.parseFalqRoutines, "/api/v1/routines"),
    saveRoutine: (row: Wire.FalqRoutine) =>
      accepted(Wire.parseFalqOk, "/api/v1/routines", { method: "POST", json: row }),
    deleteRoutine: (id: string) =>
      optional(
        "deleting a routine",
        accepted(Wire.parseFalqOk, `/api/v1/routines/${segment(id)}`, { method: "DELETE" }),
      ),
    runRoutine: (id: string) =>
      optional(
        "running a routine now",
        accepted(Wire.parseFalqOk, `/api/v1/routines/${segment(id)}/run`, { method: "POST" }),
      ),
    webhooks: request(Wire.parseFalqWebhooks, "/api/v1/webhooks"),
    saveWebhook: (row: Wire.FalqWebhook) =>
      accepted(Wire.parseFalqOk, "/api/v1/webhooks", { method: "POST", json: row }),
    deleteWebhook: (id: string) =>
      optional(
        "deleting a webhook",
        accepted(Wire.parseFalqOk, `/api/v1/webhooks/${segment(id)}`, { method: "DELETE" }),
      ),
    triggerWebhook: (id: string, payload?: Record<string, unknown>) =>
      optional(
        "triggering a webhook",
        accepted(Wire.parseFalqOk, `/api/v1/webhooks/${segment(id)}/trigger`, {
          method: "POST",
          json: payload ?? {},
        }),
      ),
    threadDiff: (id: string) => request(Wire.parseFalqDiff, thread(id, "/diff")),
    turnDiff: (turnId: string) =>
      request(Wire.parseFalqDiff, `/api/v1/checkpoints/${segment(turnId)}/diff`),
    undoTurn: (turnId: string) =>
      accepted(Wire.parseFalqUndoReply, `/api/v1/checkpoints/${segment(turnId)}/undo`, {
        method: "POST",
      }),

    /** Folders of the server's machine, starting at its home directory without a `path`. */
    browse: (path?: string) => request(Wire.parseFalqBrowse, "/api/v1/fs/browse", { query: { path } }),
    workspaceEntries: (
      project_id: string,
      input: InFolder & {
        readonly path?: string;
        readonly limit?: number;
        readonly depth?: number;
      } = {},
    ) =>
      request(Wire.parseFalqWorkspaceEntries, "/api/v1/workspace/entries", {
        query: { project_id, ...input },
      }),
    workspaceEntriesBatch: (
      project_id: string,
      input: InFolder & {
        readonly paths: ReadonlyArray<string>;
        readonly limit?: number;
      },
    ) =>
      optional(
        "batch workspace directory listing",
        request(Wire.parseFalqWorkspaceEntriesBatch, "/api/v1/workspace/entries/batch", {
          method: "POST",
          json: { project_id, ...input },
        }),
      ).pipe(
        Effect.flatMap((batch) =>
          batch !== null
            ? Effect.succeed(batch)
            : Effect.all(
                input.paths.map((path) =>
                  request(Wire.parseFalqWorkspaceEntries, "/api/v1/workspace/entries", {
                    query: {
                      project_id,
                      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
                      ...(input.limit !== undefined ? { limit: input.limit } : {}),
                      path,
                    },
                  }),
                ),
                { concurrency: 6 },
              ).pipe(
                Effect.map(
                  (directories): Wire.FalqWorkspaceEntriesBatch => ({
                    ok: true,
                    items: directories.map((dir) => ({ ...dir, ok: true, error: "" })),
                    directories,
                  }),
                ),
              ),
        ),
      ),
    workspaceSearch: (
      project_id: string,
      input: InFolder & { readonly q: string; readonly limit?: number },
    ) =>
      request(Wire.parseFalqWorkspaceSearch, "/api/v1/workspace/search", {
        query: { project_id, ...input },
      }),
    /** `q` is a regular expression. */
    workspaceGrep: (
      project_id: string,
      input: InFolder & { readonly q: string; readonly limit?: number },
    ) =>
      request(Wire.parseFalqWorkspaceGrep, "/api/v1/workspace/grep", {
        query: { project_id, ...input },
      }),
    /** A file over Falq's size limit answers `ok: false` with its size. */
    readFile: (
      project_id: string,
      input: InFolder & {
        readonly path: string;
        readonly start_line?: number;
        readonly line_count?: number;
        readonly syntax?: boolean;
      },
    ) =>
      request(Wire.parseFalqWorkspaceFile, "/api/v1/workspace/file", {
        query: {
          project_id,
          path: input.path,
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          ...(input.start_line !== undefined ? { start_line: input.start_line } : {}),
          ...(input.line_count !== undefined ? { line_count: input.line_count } : {}),
          ...(input.syntax === true ? { syntax: "1" } : {}),
        },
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
      accepted(Wire.parseFalqOk, "/api/v1/workspace/file", {
        method: "PUT",
        json: { project_id, ...input },
      }),

    gitStatus: (dir: string) =>
      request(Wire.parseFalqGitStatus, git("status"), { method: "POST", json: { dir } }),
    gitRefs: (cwd: string) =>
      optional(
        "listing git refs",
        accepted(Wire.parseFalqGitRefs, git("refs"), { method: "POST", json: { cwd } }),
      ),
    gitBranchCommits: (input: {
      readonly cwd: string;
      readonly base_ref?: string;
      readonly limit?: number;
    }) =>
      optional(
        "listing branch commits",
        accepted(Wire.parseFalqGitBranchCommits, git("branch-commits"), {
          method: "POST",
          json: input,
        }),
      ),
    gitPrCreate: (input: {
      readonly cwd: string;
      readonly title?: string;
      readonly body?: string;
      readonly baseRef?: string;
      readonly base_ref?: string;
      readonly draft?: boolean;
    }) => {
      const { base_ref, baseRef, ...rest } = input;
      const resolvedBaseRef = baseRef ?? base_ref;
      return accepted(Wire.parseFalqGitPrCreateReply, git("pr/create"), {
        method: "POST",
        json: {
          ...rest,
          ...(resolvedBaseRef === undefined ? {} : { baseRef: resolvedBaseRef }),
        },
      });
    },
    gitPrResolve: (input: { readonly cwd: string; readonly reference: string }) =>
      accepted(Wire.parseFalqGitPrResolveReply, git("pr/resolve"), { method: "POST", json: input }),
    gitPrPrepareThread: (input: {
      readonly cwd: string;
      readonly reference: string;
      readonly mode: string;
    }) =>
      accepted(Wire.parseFalqGitPrPrepareThreadReply, git("pr/prepare-thread"), {
        method: "POST",
        json: input,
      }),
    gitBranches: (dir: string) =>
      accepted(Wire.parseFalqGitBranches, git("branches"), { method: "POST", json: { dir } }),
    gitLog: (dir: string, limit = 20) =>
      accepted(Wire.parseFalqGitLog, git("log"), { method: "POST", json: { dir, limit } }),
    /**
     * Everything not committed yet, untracked files included; with `base_ref` what the branch added
     * since it left that ref, and with `commit_sha` what one commit changed.
     */
    gitDiff: (
      dir: string,
      input: {
        readonly base_ref?: string;
        readonly commit_sha?: string;
        readonly ignore_whitespace?: boolean;
      } = {},
    ) => accepted(Wire.parseFalqGitDiff, git("diff"), { method: "POST", json: { dir, ...input } }),
    gitDiffFileContents: (input: {
      readonly cwd: string;
      readonly path: string;
      readonly base_ref?: string;
      readonly head_ref?: string;
      readonly commit?: string;
      readonly staged?: boolean;
    }) =>
      optional(
        "reading 1-file diff contents",
        accepted(Wire.parseFalqGitDiffFileContentsReply, git("diff-file-contents"), {
          method: "POST",
          json: input,
        }),
      ),
    gitFileAtRef: (dir: string, git_ref: string, path: string) =>
      request(Wire.parseFalqGitFile, git("file-at-ref"), {
        method: "POST",
        json: { dir, git_ref, path },
      }),
    gitUpstream: (dir: string) =>
      accepted(Wire.parseFalqGitUpstream, git("upstream"), { method: "POST", json: { dir } }),
    gitInit: (dir: string) => accepted(Wire.parseFalqOk, git("init"), { method: "POST", json: { dir } }),
    gitCreateBranch: (
      dir: string,
      input: {
        readonly branch: string;
        readonly base_ref?: string;
        readonly switch_to: boolean;
      },
    ) => accepted(Wire.parseFalqOk, git("branch/create"), { method: "POST", json: { dir, ...input } }),
    gitWorktrees: (dir: string) =>
      accepted(Wire.parseFalqGitWorktrees, git("worktrees"), { method: "POST", json: { dir } }),
    gitStage: (cwd: string, paths: ReadonlyArray<string> | "all") =>
      accepted(Wire.parseFalqOk, git("stage"), {
        method: "POST",
        json: paths === "all" ? { cwd, all: true } : { cwd, paths },
      }),
    gitUnstage: (cwd: string, paths: ReadonlyArray<string> | "all") =>
      accepted(Wire.parseFalqOk, git("unstage"), {
        method: "POST",
        json: paths === "all" ? { cwd, all: true } : { cwd, paths },
      }),
    /** On success `error` carries the new commit's hash. */
    gitCommit: (dir: string, message: string, paths: ReadonlyArray<string> = []) =>
      accepted(Wire.parseFalqOk, git("commit"), { method: "POST", json: { dir, message, paths } }),
    gitCheckout: (cwd: string, branch: string, create = false) =>
      accepted(Wire.parseFalqOk, git("checkout"), { method: "POST", json: { cwd, branch, create } }),
    gitPull: (cwd: string) => accepted(Wire.parseFalqOk, git("pull"), { method: "POST", json: { cwd } }),
    gitPush: (
      cwd: string,
      input: {
        readonly remote?: string;
        readonly branch?: string;
        readonly set_upstream?: boolean;
      } = {},
    ) => accepted(Wire.parseFalqOk, git("push"), { method: "POST", json: { cwd, ...input } }),
    gitCreateWorktree: (input: {
      readonly repo_dir: string;
      readonly path: string;
      readonly branch: string;
      readonly base_ref?: string;
      readonly reset_existing?: boolean;
      readonly machine_id?: string;
    }) => accepted(Wire.parseFalqOk, git("worktree/create"), { method: "POST", json: input }),
    /** Without `force`, git keeps a worktree that has uncommitted changes. */
    gitRemoveWorktree: (repo_dir: string, path: string, force: boolean) =>
      accepted(Wire.parseFalqOk, git("worktree/remove"), {
        method: "POST",
        json: { repo_dir, path, branch: "", force },
      }),

    uploadBlob: (file: Blob, input: { readonly name: string; readonly mimeType: string }) =>
      accepted(Wire.parseFalqBlob, FALQ_BLOB_UPLOAD_PATH, {
        method: "POST",
        body: file,
        headers: falqBlobHeaders(input),
      }),
    /** The file with its bytes, as base64; `falqBlobPath` serves them as they are. */
    blob: (id: string) => request(Wire.parseFalqBlobFile, `/api/v1/blobs/${segment(id)}`),
    deleteBlob: (id: string) =>
      accepted(Wire.parseFalqOk, `/api/v1/blobs/${segment(id)}`, { method: "DELETE" }),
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

    terminals: request(Wire.parseFalqTerminals, "/api/v1/terminals"),
    openTerminal: (input: {
      readonly id: string;
      readonly cwd: string;
      readonly rows: number;
      readonly cols: number;
      /** For a server that opens terminals on other machines; one that does not leaves it out. */
      readonly machine_id?: string;
    }) => request(Wire.parseFalqTerminal, "/api/v1/terminals/open", { method: "POST", json: input }),
    /** Drops the scrollback Falq replays to whoever attaches. */
    clearTerminal: (id: string) =>
      accepted(Wire.parseFalqOk, `/api/v1/terminals/${segment(id)}/clear`, { method: "POST" }),
    closeTerminal: (id: string) =>
      accepted(Wire.parseFalqOk, `/api/v1/terminals/${segment(id)}`, { method: "DELETE" }),

    // ---- remote machine discovery, worktrees & entries ----
    machineHarnesses: (machineId: string) =>
      request(Wire.parseFalqHarnesses, `/api/v1/machines/${segment(machineId)}/harnesses`),
    machineGitWorktree: (
      machineId: string,
      input: {
        readonly op: "list" | "create" | "remove";
        readonly cwd?: string;
        readonly path?: string;
        readonly branch?: string;
        readonly base_ref?: string;
        readonly force?: boolean;
      },
    ) =>
      request(
        Wire.parseFalqMachineWorktreeReply,
        `/api/v1/machines/${segment(machineId)}/git/worktree`,
        { method: "POST", json: input },
      ),
    machineFsEntries: (
      machineId: string,
      input: { readonly path?: string; readonly limit?: number },
    ) =>
      request(
        Wire.parseFalqMachineFsEntriesReply,
        `/api/v1/machines/${segment(machineId)}/fs/entries`,
        { method: "POST", json: input },
      ),

    // ---- local servers ----
    localServers: optional(
      "discovering local servers",
      request(Wire.parseFalqLocalServersReply, "/api/v1/local-servers"),
    ),
    stopLocalServer: (input: { readonly pid: number; readonly port: number }) =>
      request(Wire.parseFalqStopLocalServerReply, "/api/v1/local-servers/stop", {
        method: "POST",
        json: input,
      }),

    // ---- pull requests & source control ----
    discoverSourceControl: optional(
      "discovering source control",
      accepted(Wire.parseFalqSourceControlDiscoverReply, "/api/v1/source-control/discover", {
        method: "POST",
        json: {},
      }),
    ),
    pullRequestView: (payload: unknown) =>
      optional(
        "reading combined pull request view",
        accepted(Wire.parseFalqPrViewReply, "/api/v1/pull-requests/view", {
          method: "POST",
          json: payload,
        }),
      ),
    prSummary: (payload: unknown) =>
      accepted(Wire.parseFalqPrSummaryReply, "/api/v1/pull-requests/summary", {
        method: "POST",
        json: payload,
      }),
    prDetail: (payload: unknown) =>
      accepted(Wire.parseFalqPrDetailReply, "/api/v1/pull-requests/detail", {
        method: "POST",
        json: payload,
      }),
    prPreview: (payload: unknown) =>
      accepted(Wire.parseFalqPrPreviewReply, "/api/v1/pull-requests/preview", {
        method: "POST",
        json: payload,
      }),
    prChecks: (payload: unknown) =>
      accepted(Wire.parseFalqPrChecksReply, "/api/v1/pull-requests/checks", {
        method: "POST",
        json: payload,
      }),
    prActivity: (payload: unknown) =>
      accepted(Wire.parseFalqPrActivityReply, "/api/v1/pull-requests/activity", {
        method: "POST",
        json: payload,
      }),
    prThreadComments: (payload: unknown) =>
      accepted(Wire.parseFalqPrThreadCommentsReply, "/api/v1/pull-requests/thread-comments", {
        method: "POST",
        json: payload,
      }),
    prDiffFileContents: (payload: unknown) =>
      accepted(Wire.parseFalqPrDiffFileContentsReply, "/api/v1/pull-requests/diff-file-contents", {
        method: "POST",
        json: payload,
      }),
    prFilesViewed: (payload: unknown) =>
      accepted(Wire.parseFalqPrFilesViewedReply, "/api/v1/pull-requests/files-viewed", {
        method: "POST",
        json: payload,
      }),
    prSetFilesViewed: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/set-files-viewed", {
        method: "POST",
        json: payload,
      }),
    prChangeBreakdown: (payload: unknown) =>
      accepted(Wire.parseFalqPrChangeBreakdownReply, "/api/v1/pull-requests/change-breakdown", {
        method: "POST",
        json: payload,
      }),
    prAction: (payload: unknown) =>
      accepted(Wire.parseFalqPrSummaryReply, "/api/v1/pull-requests/action", {
        method: "POST",
        json: payload,
      }),
    prUpdate: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/update", { method: "POST", json: payload }),
    prComment: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/comment", { method: "POST", json: payload }),
    prUpdateComment: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/update-comment", {
        method: "POST",
        json: payload,
      }),
    prSubmitReview: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/submit-review", {
        method: "POST",
        json: payload,
      }),
    prReply: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/reply", { method: "POST", json: payload }),
    prResolve: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/resolve", { method: "POST", json: payload }),
    prReaction: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/reaction", { method: "POST", json: payload }),
    prReviewerCandidates: (payload: unknown) =>
      accepted(Wire.parseFalqPrCandidatesReply, "/api/v1/pull-requests/reviewer-candidates", {
        method: "POST",
        json: payload,
      }),
    prRequestReviewers: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/request-reviewers", {
        method: "POST",
        json: payload,
      }),
    prLabelCandidates: (payload: unknown) =>
      accepted(Wire.parseFalqPrCandidatesReply, "/api/v1/pull-requests/label-candidates", {
        method: "POST",
        json: payload,
      }),
    prSetLabels: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/set-labels", { method: "POST", json: payload }),
    prLinkedThreads: (payload: unknown) =>
      accepted(Wire.parseFalqPrLinkedThreadsReply, "/api/v1/pull-requests/linked-threads", {
        method: "POST",
        json: payload,
      }),
    prInvalidate: (payload: unknown) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/invalidate", { method: "POST", json: payload }),
    linkThreadPr: (id: string, payload: unknown) =>
      accepted(Wire.parseFalqThreadPrLinksReply, thread(id, "/pull-requests/link"), {
        method: "POST",
        json: payload,
      }),
    unlinkThreadPr: (id: string, payload: unknown) =>
      accepted(Wire.parseFalqThreadPrLinksReply, thread(id, "/pull-requests/unlink"), {
        method: "POST",
        json: payload,
      }),
    syncThreadPr: (id: string, payload: unknown) =>
      accepted(Wire.parseFalqThreadPrLinksReply, thread(id, "/pull-requests/sync"), {
        method: "POST",
        json: payload,
      }),
    watchThreadPr: (id: string, payload: unknown) =>
      accepted(Wire.parseFalqThreadPrLinksReply, thread(id, "/pull-requests/watch"), {
        method: "POST",
        json: payload,
      }),
    markThreadRead: (id: string, lastReadSeq: number) =>
      request(Wire.parseFalqThreadReadEvent, thread(id, "/read"), {
        method: "POST",
        json: { last_read_seq: lastReadSeq },
      }),
    updatePresence: (payload: {
      readonly device_id: string;
      readonly platform?: string;
      readonly active_thread_id?: string;
      readonly focused?: boolean;
    }) =>
      request(Wire.parseFalqPresenceReply, "/api/v1/presence", {
        method: "POST",
        json: payload,
      }),
    listPresence: () => request(Wire.parseFalqPresenceReply, "/api/v1/presence"),
    createPairingToken: (payload?: {
      readonly label?: string;
      readonly server_url?: string;
      readonly ttl_sec?: number;
    }) =>
      request(Wire.parseFalqPairingTokenReply, "/api/v1/pairing", {
        method: "POST",
        json: payload ?? {},
      }),
    registerPushDevice: (payload: {
      readonly device_id: string;
      readonly platform?: string;
      readonly kind?: string;
      readonly endpoint: string;
      readonly label?: string;
    }) =>
      request(Wire.parseFalqPushDevice, "/api/v1/push/register", {
        method: "POST",
        json: payload,
      }),
    listPushDevices: () => request(Wire.parseFalqPushDevicesReply, "/api/v1/push/devices"),
    deletePushDevice: (deviceId: string) =>
      accepted(Wire.parseFalqOk, `/api/v1/push/${segment(deviceId)}`, { method: "DELETE" }),
    getExtensionLuaUi: (
      extId: string,
      query?: { readonly surface?: string; readonly thread_id?: string },
    ) =>
      request(
        Wire.parseFalqLuaUiTree,
        falqHttpUrl(undefined, `/api/v1/extensions/${segment(extId)}/ui`, query),
      ),
    invokeExtensionLuaUiAction: (
      extId: string,
      payload: {
        readonly surface?: string;
        readonly action_id: string;
        readonly payload_json?: string;
        readonly thread_id?: string;
      },
    ) =>
      request(Wire.parseFalqLuaUiActionReply, `/api/v1/extensions/${segment(extId)}/ui/action`, {
        method: "POST",
        json: payload,
      }),
    patchSettings: (patch: Record<string, unknown>) =>
      request(
        (raw) => {
          const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
          return {
            ok: o.ok === true,
            settings_json: typeof o.settings_json === "string" ? o.settings_json : "{}",
          };
        },
        "/api/v1/settings",
        { method: "PATCH", json: patch },
      ),
    getSettingsSchema: () =>
      request((raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}), "/api/v1/settings/schema"),

    // ---- Usage & Billing ----
    usage: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/usage",
      ),

    // ---- Diagnostics, System Pressure, Metrics, Traces, Logs, Extension Errors ----
    systemPressure: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/system/pressure",
      ).pipe(
        Effect.catchIf(
          (error) => isMissingRoute(error),
          () =>
            request(
              (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
              "/system/pressure",
            ),
        ),
      ),
    metricsText: () =>
      send("/metrics").pipe(
        Effect.flatMap((response) => Effect.promise(() => response.text())),
      ),
    traces: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/traces",
      ).pipe(
        Effect.catchIf(
          (error) => isMissingRoute(error),
          () =>
            request(
              (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
              "/traces",
            ),
        ),
      ),
    logs: (limit?: number) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/logs",
        limit === undefined ? undefined : { query: { limit } },
      ).pipe(
        Effect.catchIf(
          (error) => isMissingRoute(error),
          () =>
            request(
              (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
              "/logs",
              limit === undefined ? undefined : { query: { limit } },
            ),
        ),
      ),
    extensionErrors: (query?: { readonly ext_id?: string; readonly limit?: number }) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/extensions/errors",
        query === undefined ? undefined : { query },
      ),

    // ---- Attachments (JSON blob upload) & Guest Shares ----
    uploadBlobJson: (input: {
      readonly mime_type: string;
      readonly filename?: string;
      readonly base64_data: string;
    }) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/blobs",
        { method: "POST", json: input },
      ),
    listGuestShares: (threadId?: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        threadId ? `/api/v1/threads/${segment(threadId)}/guest-shares` : "/api/v1/guest-shares",
      ),
    revokeGuestShare: (shareId: string, threadId?: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        threadId
          ? `/api/v1/threads/${segment(threadId)}/guest-share/${segment(shareId)}`
          : `/api/v1/guest-shares/${segment(shareId)}`,
        { method: "DELETE" },
      ),

    // ---- MCP Apps (ui:// resources & tools) ----
    mcpResources: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/mcp/resources",
      ),
    mcpReadResource: (input: { readonly server: string; readonly uri: string }) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/mcp/resources/read",
        { method: "POST", json: input },
      ),
    mcpCallTool: (input: {
      readonly server?: string;
      readonly name: string;
      readonly arguments: Readonly<Record<string, unknown>>;
    }) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/mcp/tools/call",
        { method: "POST", json: input },
      ).pipe(
        Effect.catchIf(
          (error) => isMissingRoute(error),
          () =>
            request(
              (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
              "/api/v1/mcp/tools",
              { method: "POST", json: input },
            ),
        ),
      ),

    // ---- Secrets Check & Theme ----
    checkSecretSource: (query: { readonly provider: string; readonly reference: string }) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/secrets/check",
        { query },
      ),
    setTheme: (theme: string, appearance?: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/theme",
        {
          method: "POST",
          json: appearance === undefined ? { theme } : { theme, appearance },
        },
      ),

    // ---- Pure Full GitHub (/api/v1/github/*) ----
    githubIssuesList: (query: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/github/issues",
        { query },
      ),
    githubIssueGet: (number: string, query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/issues/${segment(number)}`,
        query === undefined ? undefined : { query },
      ),
    githubIssueCreate: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/github/issues",
        { method: "POST", json: input },
      ),
    githubIssueUpdate: (number: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/issues/${segment(number)}`,
        { method: "PATCH", json: input },
      ),
    githubIssueComments: (number: string, query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/issues/${segment(number)}/comments`,
        query === undefined ? undefined : { query },
      ),
    githubIssueComment: (number: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/issues/${segment(number)}/comments`,
        { method: "POST", json: input },
      ),
    githubIssueReact: (number: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/issues/${segment(number)}/reactions`,
        { method: "POST", json: input },
      ),
    githubIssueSetState: (number: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/issues/${segment(number)}`,
        { method: "PATCH", json: input },
      ),
    githubIssueTemplates: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/github/issues/templates",
        query === undefined ? undefined : { query },
      ),
    githubIssueCandidates: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/github/issues/candidates",
        query === undefined ? undefined : { query },
      ),
    githubIssueSummaries: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/github/issues/summaries",
        { method: "POST", json: input },
      ),
    githubIssueLinkedThreads: (number: string, query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/issues/${segment(number)}/threads`,
        query === undefined ? undefined : { query },
      ),
    githubPrGuide: (number: number, query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/prs/${segment(String(number))}/guide`,
        query === undefined ? undefined : { query },
      ),
    githubPrGenerateGuide: (number: number, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/prs/${segment(String(number))}/guide`,
        { method: "POST", json: input },
      ),
    githubPrArtifacts: (number: number, query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/prs/${segment(String(number))}/artifacts`,
        query === undefined ? undefined : { query },
      ),
    githubPrStack: (number: number, query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/github/prs/${segment(String(number))}/stack`,
        query === undefined ? undefined : { query },
      ),
    githubRepoLookup: (query: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/github/repos/lookup",
        { query },
      ),
    githubRepoPublish: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/github/repos/publish",
        { method: "POST", json: input },
      ),
    githubRepoStarred: (query: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/github/repos/star",
        { query },
      ),
    githubRepoStar: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/github/repos/star",
        { method: "POST", json: input },
      ),

    // ---- Workflows (/api/v1/workflows*) ----
    workflowsList: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/workflows",
      ),
    workflowsCounts: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/workflows/counts",
      ),
    workflowGet: (runId: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/workflows/${segment(runId)}`,
      ),
    workflowsAbout: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/workflows/about",
        { method: "POST", json: input },
      ),
    workflowCreate: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/workflows",
        { method: "POST", json: input },
      ),
    workflowStart: (
      id: string,
      input?: {
        readonly payload?: unknown;
        readonly idempotencyKey?: string;
        readonly title?: string;
        readonly steps?: ReadonlyArray<unknown>;
        readonly definition?: unknown;
        readonly [key: string]: unknown;
      },
    ) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/workflows/${segment(id)}/start`,
        { method: "POST", json: input ?? {} },
      ),
    workflowResume: (runId: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/workflows/${segment(runId)}/resume`,
        { method: "POST", json: {} },
      ),
    workflowAnswer: (runId: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/workflows/${segment(runId)}/answer`,
        { method: "POST", json: input },
      ),
    workflowCancel: (
      runId: string,
      input?: {
        readonly reason?: string;
        readonly unsafe?: boolean;
        readonly [key: string]: unknown;
      },
    ) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/workflows/${segment(runId)}/cancel`,
        { method: "POST", json: input ?? {} },
      ),
    workflowDelete: (id: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/workflows/${segment(id)}`,
        { method: "DELETE" },
      ),
    workflowDefinitions: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/workflows/definitions",
      ),
    workflowSaveDefinition: (input: { readonly name: string; readonly source: string }) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/workflows/definitions/${segment(input.name)}`,
        { method: "PUT", json: { name: input.name, source: input.source, content: input.source } },
      ),
    workflowDeleteDefinition: (name: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/workflows/definitions/${segment(name)}`,
        { method: "DELETE" },
      ),

    // ---- Home Widgets, Triage & Storage Cleanup ----
    homeWidgetsList: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/home-widgets",
      ),
    homeWidgetsApplyEdits: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/home-widgets",
        { method: "POST", json: input },
      ),
    homeWidgetsDelete: (id: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/home-widgets/${segment(id)}`,
        { method: "DELETE" },
      ),
    triage: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/triage",
        query === undefined ? undefined : { query },
      ),
    storageCleanupReport: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/storage/cleanup",
      ),
    storageCleanupRun: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/storage/cleanup",
        { method: "POST", json: {} },
      ),
    providerUsageLimits: (refresh?: boolean) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/providers/usage-limits",
        refresh === true ? { query: { refresh: "1" } } : undefined,
      ),
    refreshProviderUsageLimits: (provider?: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/providers/usage-limits/refresh",
        { method: "POST", json: provider ? { provider } : {} },
      ),

    // ---- Wave A/B/C/D Orca Parity Endpoints ----

    // Review Annotations
    reviewAnnotationsList: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/review/annotations",
        query === undefined ? undefined : { query },
      ),
    reviewAnnotationCreate: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/review/annotations",
        { method: "POST", json: input },
      ),
    reviewAnnotationUpdate: (id: string, patch: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/review/annotations/${segment(id)}`,
        { method: "PATCH", json: patch },
      ),
    reviewAnnotationDelete: (id: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/review/annotations/${segment(id)}`,
        { method: "DELETE" },
      ),
    reviewAnnotationsReanchor: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/review/annotations/reanchor",
        { method: "POST", json: input },
      ),
    reviewAnnotationsSendBatch: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/review/annotations/send-batch",
        { method: "POST", json: input },
      ),

    // AI vs Human Attribution
    reviewAttributionGet: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/review/attribution",
        query === undefined ? undefined : { query },
      ),
    reviewAttributionRecord: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/review/attribution",
        { method: "POST", json: input },
      ),

    // Worktree Checkpoints, Cleanup, Preserved Branches, Multi-Repo, Ports, falq.yaml
    worktreeCheckpointsList: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/worktrees/checkpoints",
        query === undefined ? undefined : { query },
      ),
    worktreeCheckpointUpsert: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/worktrees/checkpoints",
        { method: "POST", json: input },
      ),
    worktreeCleanupPreview: (input?: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/worktrees/cleanup/preview",
        { method: "POST", json: input ?? {} },
      ),
    worktreeCleanupRun: (input?: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/worktrees/cleanup/run",
        { method: "POST", json: input ?? {} },
      ),
    worktreePreservedBranchesList: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/worktrees/preserved-branches",
        query === undefined ? undefined : { query },
      ),
    worktreePreservedBranchResolve: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/worktrees/preserved-branches/resolve",
        { method: "POST", json: input },
      ),
    multiRepoScan: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/projects/multi-repo/scan",
        { method: "POST", json: input },
      ),
    multiRepoCreateTaskFolder: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/projects/multi-repo/task-folder",
        { method: "POST", json: input },
      ),
    worktreePortsList: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/worktrees/ports",
        query === undefined ? undefined : { query },
      ),
    worktreeConfigGet: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/worktrees/config",
        query === undefined ? undefined : { query },
      ),
    approveWorktreeLayout: (input: {
      readonly cwd: string;
      readonly commands: ReadonlyArray<Record<string, unknown>>;
    }) =>
      accepted(Wire.parseFalqOk, "/api/v1/worktrees/layout/approve", {
        method: "POST",
        json: input,
      }),
    answerFeedback: (
      threadId: string,
      input: {
        readonly request_id: string;
        readonly rating?: number;
        readonly comment?: string;
        readonly answer?: string;
        readonly dismissed?: boolean;
        readonly include_conversation?: boolean;
      },
    ) =>
      accepted(Wire.parseFalqOk, thread(threadId, "/feedback-answer"), {
        method: "POST",
        json: input,
      }),
    adoptHandoff: (
      threadId: string,
      input: {
        readonly handoff_id?: string;
        readonly target_project_id?: string;
        readonly target_cwd?: string;
        readonly model?: string;
      } = {},
    ) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        thread(threadId, "/handoff/adopt"),
        { method: "POST", json: input },
      ),
    updateMcpAppContext: (
      threadId: string,
      input: {
        readonly server: string;
        readonly uri?: string;
        readonly context: unknown;
      },
    ) =>
      accepted(Wire.parseFalqOk, thread(threadId, "/mcp-app-context"), {
        method: "POST",
        json: input,
      }),
    linkThreadIssue: (
      threadId: string,
      input: {
        readonly repository?: string;
        readonly host?: string;
        readonly number: number;
        readonly url?: string;
        readonly title?: string;
      },
    ) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        thread(threadId, "/issues/link"),
        { method: "POST", json: input },
      ),
    unlinkThreadIssue: (
      threadId: string,
      input: {
        readonly repository?: string;
        readonly host?: string;
        readonly number: number;
      },
    ) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        thread(threadId, "/issues/unlink"),
        { method: "POST", json: input },
      ),
    setThreadToolOverrides: (threadId: string, overrides: unknown) =>
      accepted(Wire.parseFalqOk, thread(threadId, "/tool-overrides"), {
        method: "POST",
        json: { overrides },
      }),
    autoSettleThread: (threadId: string, input: { readonly reason?: string } = {}) =>
      accepted(Wire.parseFalqOk, thread(threadId, "/auto-settle"), {
        method: "POST",
        json: input,
      }),
    detachThreadSession: (
      threadId: string,
      input: { readonly provider_session_id?: string; readonly reason?: string } = {},
    ) =>
      accepted(Wire.parseFalqOk, thread(threadId, "/session/detach"), {
        method: "POST",
        json: input,
      }),
    mcpDiscovered: request(
      (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
      "/api/v1/mcp/discovered",
    ),
    mcpIcons: request(
      (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
      "/api/v1/mcp/icons",
    ),
    pullRequestsList: (payload: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/pull-requests/list",
        { method: "POST", json: payload },
      ),
    prListStats: (payload: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/pull-requests/list-stats",
        { method: "POST", json: payload },
      ),
    prFilterOptions: (payload: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/pull-requests/filter-options",
        { method: "POST", json: payload },
      ),
    prReportState: (payload: Record<string, unknown>) =>
      accepted(Wire.parseFalqOk, "/api/v1/pull-requests/report-state", {
        method: "POST",
        json: payload,
      }),
    listWebhookDeliveries: (id: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/webhooks/${segment(id)}/deliveries`,
      ),
    getWebhookDelivery: (deliveryId: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/webhooks/deliveries/${segment(deliveryId)}`,
      ),
    rotateWebhookToken: (id: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/webhooks/${segment(id)}/rotate-token`,
        { method: "POST", json: {} },
      ),

    // Plugin & Theme System 2.0
    pluginCatalogsList: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/plugins/catalogs",
      ),
    pluginCatalogAdd: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/plugins/catalogs",
        { method: "POST", json: input },
      ),
    pluginCatalogRemove: (id: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/plugins/catalogs/${segment(id)}`,
        { method: "DELETE" },
      ),
    pluginCatalogsRefresh: (input?: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/plugins/catalogs/refresh",
        { method: "POST", json: input ?? {} },
      ),
    pluginCatalogInstall: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/plugins/catalogs/install",
        { method: "POST", json: input },
      ),
    extensionPanelGet: (id: string, query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/extensions/${segment(id)}/panel`,
        query === undefined ? undefined : { query },
      ),
    extensionPanelAction: (id: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/extensions/${segment(id)}/panel/action`,
        { method: "POST", json: input },
      ),
    extensionPanelCheck: (id: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/extensions/${segment(id)}/panel/check`,
        { method: "POST", json: input },
      ),
    themeDerive: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/theme/derive",
        { method: "POST", json: input },
      ),

    // Reliability & Search
    hibernationPolicyGet: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/hibernation/policy",
      ),
    hibernationPolicySet: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/hibernation/policy",
        { method: "POST", json: input },
      ),
    hibernationSweep: (input?: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/hibernation/sweep",
        { method: "POST", json: input ?? {} },
      ),
    diagnosticsHangsList: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/diagnostics/hangs",
        query === undefined ? undefined : { query },
      ),
    diagnosticsHangReport: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/diagnostics/hangs/record",
        { method: "POST", json: input },
      ),
    searchSessions: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/search/sessions",
        query === undefined ? undefined : { query },
      ),
    hostBoundaryGet: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/hosts/boundary",
        query === undefined ? undefined : { query },
      ),
    hostBoundaryCheck: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/hosts/boundary/check",
        { method: "POST", json: input },
      ),

    // ---- Wave 3B: ACP Registry & Provider Auth ----
    acpRegistryProvidersList: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/acp-registry/providers",
      ),
    acpRegistryProviderSave: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/acp-registry/providers",
        { method: "POST", json: input },
      ),
    acpRegistryProviderDelete: (id: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/acp-registry/providers/${segment(id)}`,
        { method: "DELETE" },
      ),
    acpRegistryProviderLogout: (id: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/acp-registry/providers/${segment(id)}/logout`,
        { method: "POST", json: {} },
      ),
    acpRegistryProviderAcceptUrlAuth: (id: string, input?: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/acp-registry/providers/${segment(id)}/accept-url-auth`,
        { method: "POST", json: input ?? {} },
      ),
    providerAuthStart: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/providers/auth/start",
        { method: "POST", json: input },
      ),
    providerAuthRespond: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/providers/auth/respond",
        { method: "POST", json: input },
      ),
    providerAuthComplete: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/providers/auth/complete",
        { method: "POST", json: input },
      ),
    providerAuthCancel: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/providers/auth/cancel",
        { method: "POST", json: input },
      ),
    providerAuthLogout: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/providers/auth/logout",
        { method: "POST", json: input },
      ),
    providerInstallCancel: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/providers/install/cancel",
        { method: "POST", json: input },
      ),
    providerInstallDelete: (id: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/providers/install/${segment(id)}`,
        { method: "DELETE" },
      ),

    // ---- Wave 3B: Pure GitHub Source Control Auth ----
    sourceControlGithubAccess: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/source-control/github/access",
      ),
    sourceControlGithubSignInStart: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/source-control/github/signin/start",
        { method: "POST", json: input },
      ),
    sourceControlGithubSignInWait: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/source-control/github/signin/wait",
        { method: "POST", json: input },
      ),
    sourceControlGithubSignInCancel: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/source-control/github/signin/cancel",
        { method: "POST", json: input },
      ),

    // ---- Wave 3B: Preview Browser Sessions ----
    previewSessionsList: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/preview/sessions",
      ),
    previewSessionCreate: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/preview/sessions",
        { method: "POST", json: input },
      ),
    previewSessionPatch: (id: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/preview/sessions/${segment(id)}`,
        { method: "PATCH", json: input },
      ),
    previewSessionDelete: (id: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/preview/sessions/${segment(id)}`,
        { method: "DELETE" },
      ),
    previewProfilesClear: (input?: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/preview/profiles/clear",
        { method: "POST", json: input ?? {} },
      ),
    previewStatusReport: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/preview/status",
        { method: "POST", json: input },
      ),

    // ---- Wave 3B: Server, Process & Observability Diagnostics ----
    serverProbe: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/server/probe",
      ),
    serverClientError: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/server/client-error",
        { method: "POST", json: input },
      ),
    serverProcessesHistory: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/server/processes/history",
        query === undefined ? undefined : { query },
      ),
    serverProcessesSignal: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/server/processes/signal",
        { method: "POST", json: input },
      ),
    serverOtlpCheck: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/server/otlp/check",
        { method: "POST", json: input },
      ),
    serverTelemetryTier: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/server/telemetry-tier",
        { method: "POST", json: input },
      ),
    serverRuntimeModeLimits: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/server/runtime-mode-limits",
      ),
    serverWrappedHistory: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/server/wrapped-history",
      ),
    listModels: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/models",
      ),
    mobileLatest: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/mobile/latest",
      ),

    // ---- Wave 4A: Cross-Machine peerLinks.* ----
    peerLinksListHttp: () =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/peer-links",
      ),
    peerLinksLink: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/peer-links/link",
        { method: "POST", json: input },
      ),
    peerLinksUnlink: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/peer-links/unlink",
        { method: "POST", json: input },
      ),
    peerLinksPairClient: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/peer-links/pair-client",
        { method: "POST", json: input },
      ),
    peerLinksPairLink: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/peer-links/pair-link",
        { method: "POST", json: input },
      ),
    peerLinksThreadHistory: (peerId: string, threadId: string, query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/peer-links/${segment(peerId)}/threads/${segment(threadId)}/history`,
        query === undefined ? undefined : { query },
      ),
    peerLinksThreadItem: (peerId: string, threadId: string, itemId: string) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/peer-links/${segment(peerId)}/threads/${segment(threadId)}/items/${segment(itemId)}`,
      ),

    // ---- Wave 4A: Device Controller ----
    devicesList: (query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/devices",
        query === undefined ? undefined : { query },
      ),
    devicesConfigure: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/devices/configure",
        { method: "POST", json: input },
      ),
    devicesTestHost: (input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        "/api/v1/devices/test-host",
        { method: "POST", json: input },
      ),
    deviceOpen: (id: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/devices/${segment(id)}/open`,
        { method: "POST", json: input },
      ),
    deviceClose: (id: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/devices/${segment(id)}/close`,
        { method: "POST", json: input },
      ),
    deviceShutdown: (id: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/devices/${segment(id)}/shutdown`,
        { method: "POST", json: input },
      ),
    deviceAction: (id: string, input: Record<string, unknown>) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/devices/${segment(id)}/action`,
        { method: "POST", json: input },
      ),
    deviceDetail: (id: string, query?: FalqQuery) =>
      request(
        (raw) => (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        `/api/v1/devices/${segment(id)}/detail`,
        query === undefined ? undefined : { query },
      ),
  };
}

export type FalqClient = ReturnType<typeof makeFalqClient>;

export const FALQ_BLOB_UPLOAD_PATH = "/api/v1/blobs/raw";
export const FALQ_BLOB_MAX_BYTES = 25 * 1024 * 1024;

/** Header values are ASCII, so the file name travels percent-encoded. */
export function falqBlobHeaders(input: { readonly name: string; readonly mimeType: string }) {
  return { "content-type": input.mimeType, "x-filename": encodeURIComponent(input.name) };
}

export const falqBlobPath = (id: string, options?: { readonly maxEdge?: number }) => {
  const base = `/api/v1/blobs/${segment(id)}/raw`;
  if (options?.maxEdge !== undefined && Number.isFinite(options.maxEdge) && options.maxEdge > 0) {
    return `${base}?max_edge=${Math.floor(options.maxEdge)}`;
  }
  return base;
};

export const FALQ_CHAT_THUMBNAIL_MAX_EDGE = 1600;

/**
 * Appends `?max_edge=<N>` to a Falq `/api/v1/blobs/{id}/raw` URL for fast inline chat thumbnails
 * without mutating non-blob URLs (e.g. `blob:`, `data:`, external URLs, or full-size lightbox URLs).
 */
export function falqBlobThumbnailUrl(
  url: string,
  maxEdge: number = FALQ_CHAT_THUMBNAIL_MAX_EDGE,
): string {
  if (!url || !Number.isFinite(maxEdge) || maxEdge <= 0) return url;
  if (url.startsWith("blob:") || url.startsWith("data:")) return url;
  try {
    const parsed = new URL(url, "http://falq.local");
    if (!/\/api\/v1\/blobs\/[^/]+\/raw$/.test(parsed.pathname)) return url;
    if (parsed.searchParams.has("max_edge")) return url;
    parsed.searchParams.set("max_edge", String(Math.floor(maxEdge)));
    return url.startsWith("/") ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString();
  } catch {
    return url;
  }
}
export const falqWorkspaceRawPath = (
  project_id: string,
  input: InFolder & { readonly path: string },
) => falqHttpUrl(undefined, "/api/v1/workspace/raw", { project_id, ...input });

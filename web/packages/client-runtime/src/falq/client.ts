/** Falq's HTTP API (`/api/v1/...`), typed. */
import * as Effect from "effect/Effect";
import { FalqRequestError, falqUnsupported, isMissingRoute } from "./errors.ts";
import { rawObj } from "./coerce.ts";
import { buildFalqRoutePath, interpolateFalqPath } from "./generated/client.generated.ts";
import { falqHttpUrl, type FalqQuery } from "./url.ts";
import * as Wire from "./wire.ts";

export interface FalqPreloadEntry {
  readonly promise: Promise<{ readonly status: number; readonly ok: boolean; readonly json: unknown }>;
  readonly startedAtMs: number;
}
export interface FalqPreloadRegistry {
  readonly tokenHash: string;
  readonly consume: (pathWithQuery: string, tokenHash: string) => FalqPreloadEntry | null;
}

export function hashFalqToken(token: string | null | undefined): string {
  let hash = 0x811c9dc5;
  const input = token ?? "";
  for (let i = 0; i < input.length; i += 1) { hash ^= input.charCodeAt(i); hash = Math.imul(hash, 0x01000193); }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`).join(",")}}`;
}

interface CoalescePolicy { readonly coalesce: boolean; readonly ttlMs: number; readonly negative404TtlMs: number; }
const NO_COALESCE: CoalescePolicy = { coalesce: false, ttlMs: 0, negative404TtlMs: 0 };
const pr = (op: string) => buildFalqRoutePath("POST", "/api/v1/pull-requests/{op}", { op });
type JsonRec = Record<string, unknown>;

const READ_ONLY_GIT_POSTS = new Set(["/api/v1/git/refs", "/api/v1/git/upstream", "/api/v1/git/branches", "/api/v1/git/worktrees"]);
const NON_MUTATING_POST_EXACT = new Set([
  "/api/v1/git/status", "/api/v1/git/refs", "/api/v1/git/upstream", "/api/v1/git/branches", "/api/v1/git/worktrees",
  "/api/v1/git/log", "/api/v1/git/diff", "/api/v1/git/diff-file-contents", "/api/v1/git/file-at-ref", "/api/v1/git/branch-commits",
  "/api/v1/threads/search", "/api/v1/source-control/discover",
  ...["list", "list-stats", "filter-options", "view", "summary", "detail", "preview", "checks", "activity", "thread-comments", "diff-file-contents", "files-viewed", "change-breakdown", "reviewer-candidates", "label-candidates", "linked-threads"].map(pr),
  "/api/v1/mermaid/render", "/api/v1/markdown/render", "/api/v1/markdown/render-batch",
]);

const THREAD_ZERO_TTL_RE = /^\/api\/v1\/threads\/[^/]+\/(?:snapshot|history|turns\/[^/]+\/work)$/;
const THREAD_FAMILY_RE = /^\/api\/v1\/threads\/[^/]+\/family$/;
const PROJECT_FIVE_SEC_RE = /^\/api\/v1\/projects\/[^/]+\/workspace\/(?:metadata|markdown-outline|symbols|preview\/(?:document|pdf\/meta|parquet|binary-info))$/;
const PROJECT_NON_MUTATING_POST_RE = /^\/api\/v1\/projects\/[^/]+\/workspace\/(?:metadata\/batch|syntax)$/;

function readCoalescePolicy(method: string, pathname: string): CoalescePolicy {
  if (method === "GET") {
    if (pathname === "/api/v1/health") return { coalesce: true, ttlMs: 10_000, negative404TtlMs: 0 };
    if (pathname === "/api/v1/bootstrap" || THREAD_ZERO_TTL_RE.test(pathname)) return { coalesce: true, ttlMs: 0, negative404TtlMs: 0 };
    if (THREAD_FAMILY_RE.test(pathname)) return { coalesce: true, ttlMs: 3_000, negative404TtlMs: 0 };
    if (PROJECT_FIVE_SEC_RE.test(pathname)) return { coalesce: true, ttlMs: 5_000, negative404TtlMs: 0 };
    if (pathname === "/api/v1/workspace/file") return { coalesce: true, ttlMs: 0, negative404TtlMs: 30_000 };
    return NO_COALESCE;
  }
  if (method === "POST") {
    if (pathname === "/api/v1/git/status") return { coalesce: true, ttlMs: 1_500, negative404TtlMs: 0 };
    if (READ_ONLY_GIT_POSTS.has(pathname)) return { coalesce: true, ttlMs: 2_000, negative404TtlMs: 0 };
  }
  return NO_COALESCE;
}

function invalidationPrefixesFor(method: string, pathname: string): ReadonlyArray<string> {
  if (method === "GET" || (method === "POST" && (NON_MUTATING_POST_EXACT.has(pathname) || PROJECT_NON_MUTATING_POST_RE.test(pathname)))) return [];
  if (pathname.startsWith("/api/v1/git/")) return ["/api/v1/git/"];
  if (pathname.startsWith("/api/v1/workspace/file")) return ["/api/v1/workspace/file", "/api/v1/projects/"];
  if (pathname.startsWith("/api/v1/threads/")) return ["/api/v1/threads/"];
  if (pathname.startsWith("/api/v1/projects/")) return ["/api/v1/projects/", "/api/v1/workspace/file"];
  return [pathname];
}

type CoalescerCacheEntry =
  | { readonly kind: "ok"; readonly path: string; readonly json: unknown; readonly expiresAtMs: number }
  | { readonly kind: "error"; readonly path: string; readonly error: FalqRequestError; readonly expiresAtMs: number };

export interface FalqRequestCoalescerOptions { readonly maxEntries?: number; readonly now?: () => number; }

export class FalqRequestCoalescer {
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, CoalescerCacheEntry>();
  readonly #inflight = new Map<string, { readonly path: string; readonly promise: Promise<unknown> }>();

  constructor(options: FalqRequestCoalescerOptions = {}) {
    this.#maxEntries = Math.max(1, options.maxEntries ?? 512);
    this.#now = options.now ?? Date.now;
  }

  get size(): number { return this.#cache.size; }
  clear(): void { this.#cache.clear(); this.#inflight.clear(); }

  invalidate(prefix: string): void {
    if (!prefix) return;
    for (const [k, e] of this.#cache) if (e.path.startsWith(prefix) || k.includes(prefix)) this.#cache.delete(k);
    for (const [k, e] of this.#inflight) if (e.path.startsWith(prefix) || k.includes(prefix)) this.#inflight.delete(k);
  }

  #getCached(key: string): CoalescerCacheEntry | undefined {
    const entry = this.#cache.get(key);
    if (entry === undefined) return undefined;
    if (this.#now() >= entry.expiresAtMs) { this.#cache.delete(key); return undefined; }
    this.#cache.delete(key); this.#cache.set(key, entry);
    return entry;
  }

  #setCached(key: string, entry: CoalescerCacheEntry): void {
    if (this.#cache.has(key)) this.#cache.delete(key);
    this.#cache.set(key, entry);
    while (this.#cache.size > this.#maxEntries) { const o = this.#cache.keys().next(); if (o.done) break; this.#cache.delete(o.value); }
  }

  execute(
    input: { readonly origin: string; readonly tokenHash: string; readonly method: string; readonly pathname: string; readonly pathWithQuery: string; readonly canonicalBody: string },
    runFetch: () => Promise<unknown>,
  ): Promise<unknown> {
    const { origin, tokenHash, method, pathname, pathWithQuery, canonicalBody } = input;
    const policy = readCoalescePolicy(method, pathname);
    const key = `${origin}|${tokenHash}|${method}|${pathWithQuery}|${canonicalBody}`;
    if (policy.coalesce) {
      const cached = this.#getCached(key);
      if (cached !== undefined) return cached.kind === "ok" ? Promise.resolve(cached.json) : Promise.reject(cached.error);
      const existing = this.#inflight.get(key);
      if (existing !== undefined) return existing.promise;
    }
    const start = (): Promise<unknown> => {
      if (method === "GET") {
        const preloaded = (globalThis as { readonly __falqPreload?: FalqPreloadRegistry }).__falqPreload?.consume(pathWithQuery, tokenHash) ?? null;
        if (preloaded !== null) {
          return preloaded.promise.then(
            (res) => {
              if (res.ok) return res.json;
              const obj = res.json && typeof res.json === "object" ? (res.json as Record<string, unknown>) : null;
              const code = typeof obj?.code === "string" && obj.code ? obj.code : `http_${res.status}`;
              const message = (typeof obj?.message === "string" && obj.message) || (typeof obj?.detail === "string" && obj.detail) || `Falq answered with HTTP ${res.status}.`;
              throw new FalqRequestError({ path: pathname, status: res.status, code, message });
            },
            (cause) => {
              if (cause instanceof FalqRequestError) throw cause;
              throw new FalqRequestError({ path: pathname, status: 0, code: "unreachable", message: "Could not reach the Falq server.", cause });
            },
          );
        }
      }
      return runFetch();
    };
    if (!policy.coalesce) {
      const prefixes = invalidationPrefixesFor(method, pathname);
      const inv = () => { for (const p of prefixes) this.invalidate(p); };
      inv();
      return start().then((r) => { inv(); return r; }, (e) => { inv(); throw e; });
    }
    const promise = start().then(
      (json) => {
        if (this.#inflight.get(key)?.promise === promise) {
          this.#inflight.delete(key);
          if (policy.ttlMs > 0) this.#setCached(key, { kind: "ok", path: pathname, json, expiresAtMs: this.#now() + policy.ttlMs });
        }
        return json;
      },
      (error) => {
        if (this.#inflight.get(key)?.promise === promise) {
          this.#inflight.delete(key);
          if (policy.negative404TtlMs > 0 && error instanceof FalqRequestError && error.status === 404) {
            this.#setCached(key, { kind: "error", path: pathname, error, expiresAtMs: this.#now() + policy.negative404TtlMs });
          }
        }
        throw error;
      },
    );
    this.#inflight.set(key, { path: pathname, promise });
    return promise;
  }
}

export const defaultFalqRequestCoalescer = new FalqRequestCoalescer();
const fetchScopedCoalescers = new WeakMap<typeof globalThis.fetch, FalqRequestCoalescer>();

function resolveCoalescer(options: FalqClientOptions): FalqRequestCoalescer {
  if (options.coalescer !== undefined) return options.coalescer;
  if (options.fetch === undefined || options.fetch === globalThis.fetch) return defaultFalqRequestCoalescer;
  let scoped = fetchScopedCoalescers.get(options.fetch);
  if (scoped === undefined) fetchScopedCoalescers.set(options.fetch, (scoped = new FalqRequestCoalescer()));
  return scoped;
}

function originOf(httpBaseUrl?: string): string {
  if (httpBaseUrl) { try { return new URL(httpBaseUrl).origin; } catch { return httpBaseUrl.replace(/\/+$/, ""); } }
  return typeof globalThis.location?.origin === "string" ? globalThis.location.origin : "";
}

export interface FalqClientOptions { readonly httpBaseUrl?: string; readonly token?: string | null; readonly fetch?: typeof globalThis.fetch; readonly coalescer?: FalqRequestCoalescer; }
interface RequestOptions { readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; readonly query?: FalqQuery; readonly json?: unknown; readonly body?: BodyInit; readonly headers?: Readonly<Record<string, string>>; }

export interface FalqThreadPatch {
  readonly title?: string; readonly model?: string; readonly harness?: string; readonly brief?: string;
  readonly interaction_mode?: string; readonly runtime_mode?: string; readonly pinned?: boolean; readonly archived?: boolean;
  readonly settled?: boolean; readonly snoozed_until_ms?: number; readonly unread?: boolean; readonly tags_json?: string;
  readonly cwd?: string; readonly regenerate_title?: boolean; readonly last_visited_at_ms?: number;
  readonly has_proposed_plan?: boolean; readonly model_options_json?: string; readonly goal_json?: string;
}
export interface FalqSendInput { readonly prompt: string; readonly op_id: string; readonly model?: string; readonly harness?: string; readonly interaction_mode?: string; readonly attachment_ids?: ReadonlyArray<string>; readonly config_overrides?: Readonly<Record<string, string>>; }
export interface FalqQueueInput { readonly content: string; readonly attachments_json: string; readonly model?: string; readonly harness?: string; readonly interaction_mode?: string; readonly runtime_mode?: string; }
export interface FalqQueuePatch { readonly content?: string; readonly attachments_json?: string; readonly model?: string; readonly reorder?: boolean; readonly before_id?: string; }
export interface FalqForkInput { readonly new_id: string; readonly title?: string; readonly side_chat?: boolean; readonly machine_id?: string; readonly cwd?: string; readonly up_to_turn_id?: string; }
export interface FalqConfirmInput { readonly call_id: string; readonly approved: boolean; readonly decision?: "accept" | "accept_for_session" | "accept_always" | "decline" | "cancel"; readonly feedback?: string; }
export interface FalqAnswerInput { readonly call_id: string; readonly answer: string; readonly answers_json?: string; readonly dismissed?: boolean; }
export interface FalqSecretAnswerOptions { readonly values?: Readonly<Record<string, string>>; readonly declined?: boolean; readonly reference?: { readonly provider: string; readonly reference: string }; }
export interface FalqLinkAnswerInput { readonly call_id: string; readonly type: "link" | "use-existing" | "decline"; readonly environment_id?: string; readonly label?: string; readonly urls?: ReadonlyArray<string>; readonly access?: string; readonly pairing_code?: string; readonly declined?: boolean; }
export interface FalqHandoffAnswerInput { readonly call_id: string; readonly status: "accepted" | "declined" | "cancelled"; readonly environment_id?: string; readonly label?: string; readonly project_id?: string; readonly handoff_id?: string; readonly declined?: boolean; }
export interface FalqBtwInput { readonly question: string; readonly topic_id?: string; readonly model?: string; readonly allow_inject?: boolean; readonly async_run?: boolean; }
export interface FalqLimitRecoverySetInput { readonly run_id?: string; readonly reset_at?: string; readonly auto_resume?: boolean; readonly snooze?: boolean; readonly clear?: boolean; }
interface InFolder { readonly cwd?: string | undefined; }

export const FALQ_SNAPSHOT_TAIL = 80;
const INLINE_SYNTAX_CACHE_LIMIT = 64;
const inlineSyntaxCache = new Map<string, Wire.FalqWorkspaceSyntaxTokens>();
const inlineSyntaxKey = (projectId: string, path: string, content: string) => `${projectId}:${path}:${content.length}:${content.slice(0, 64)}`;

export function cacheFalqInlineSyntax(projectId: string, path: string, content: string, syntax: Wire.FalqWorkspaceSyntaxTokens | null | undefined): void {
  if (syntax == null || !syntax.ok || !syntax.supported || syntax.lines.length === 0) return;
  const key = inlineSyntaxKey(projectId, path, content);
  inlineSyntaxCache.delete(key); inlineSyntaxCache.set(key, syntax);
  while (inlineSyntaxCache.size > INLINE_SYNTAX_CACHE_LIMIT) { const o = inlineSyntaxCache.keys().next(); if (o.done) break; inlineSyntaxCache.delete(o.value); }
}
export const getCachedFalqInlineSyntax = (projectId: string, path: string, content: string): Wire.FalqWorkspaceSyntaxTokens | null =>
  inlineSyntaxCache.get(inlineSyntaxKey(projectId, path, content)) ?? null;

const segment = encodeURIComponent;

function describeFailure(status: number, body: string): { code: string; message: string } {
  if (body.length > 0 && body.charCodeAt(0) === 123) {
    try {
      const r = JSON.parse(body) as Record<string, unknown>;
      return {
        code: typeof r.code === "string" ? r.code : `http_${status}`,
        message: typeof r.message === "string" ? r.message : typeof r.detail === "string" ? r.detail : `Falq answered with HTTP ${status}.`,
      };
    } catch { /* non-JSON proxy body */ }
  }
  return { code: `http_${status}`, message: `Falq answered with HTTP ${status}.` };
}

export function makeFalqClient(options: FalqClientOptions = {}) {
  const authorization: Record<string, string> = options.token ? { authorization: `Bearer ${options.token}` } : {};
  const coalescer = resolveCoalescer(options);
  const origin = originOf(options.httpBaseUrl);
  const tokenHash = hashFalqToken(options.token);
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const doFetch = async (path: string, init: RequestOptions = {}, signal?: AbortSignal): Promise<Response> => {
    let response: Response;
    try {
      response = await fetchImpl(falqHttpUrl(options.httpBaseUrl, path, init.query), {
        method: init.method ?? "GET",
        headers: { ...authorization, ...(init.json === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
        ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : init.body !== undefined ? { body: init.body } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (cause) {
      throw new FalqRequestError({ path, status: 0, code: "unreachable", message: "Could not reach the Falq server.", cause });
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new FalqRequestError({ path, status: response.status, ...describeFailure(response.status, body) });
    }
    return response;
  };

  const toReqErr = (path: string) => (cause: unknown) =>
    cause instanceof FalqRequestError ? cause : new FalqRequestError({ path, status: 0, code: "unreachable", message: "Could not reach the Falq server.", cause });

  const send = (path: string, init?: RequestOptions) => Effect.tryPromise({ try: (signal) => doFetch(path, init, signal), catch: toReqErr(path) });

  const request = <T>(parse: Wire.FalqParser<T>, path: string, init?: RequestOptions): Effect.Effect<T, FalqRequestError> =>
    Effect.tryPromise({
      try: async () => {
        const rawJson = await coalescer.execute(
          { origin, tokenHash, method: init?.method ?? "GET", pathname: path, pathWithQuery: falqHttpUrl(undefined, path, init?.query), canonicalBody: init?.json === undefined ? "" : canonicalizeJson(init.json) },
          async () => {
            const response = await doFetch(path, init);
            try { return await response.json(); }
            catch (cause) { throw new FalqRequestError({ path, status: response.status, code: "invalid_response", message: "Falq sent a reply this app cannot read.", cause }); }
          },
        );
        try { return Wire.decodeOrThrow(parse, rawJson); }
        catch (cause) { throw new FalqRequestError({ path, status: 200, code: "invalid_response", message: "Falq sent a reply this app cannot read.", cause }); }
      },
      catch: toReqErr(path),
    });

  const accepted = <T extends { readonly ok: boolean; readonly error: string; readonly reason?: string }>(
    parse: Wire.FalqParser<T>, path: string, init?: RequestOptions,
  ): Effect.Effect<T, FalqRequestError> =>
    request(parse, path, init).pipe(Effect.flatMap((reply) =>
      reply.ok ? Effect.succeed(reply) : Effect.fail(new FalqRequestError({
        path, status: 200, code: "rejected", message: reply.error || "Falq rejected the request.",
        ...(typeof reply.reason === "string" && reply.reason !== "" ? { reason: reply.reason } : {}),
      })),
    ));

  const optional = <A>(feature: string, asked: Effect.Effect<A, FalqRequestError>) =>
    asked.pipe(Effect.catchIf(isMissingRoute, () => Effect.fail(falqUnsupported(feature))));

  const thread = (id: string, rest = "") => `/api/v1/threads/${segment(id)}${rest}`;
  const git = (action: string) => `/api/v1/git/${action}`;
  const projWs = (projectId: string, sub: string) => `/api/v1/projects/${segment(projectId)}/workspace/${sub}`;
  const getJ = (path: string, query?: FalqQuery) => request(rawObj, path, query === undefined ? undefined : { query });
  const postJ = (path: string, json?: unknown, query?: FalqQuery) => request(rawObj, path, { method: "POST", ...(json !== undefined ? { json } : {}), ...(query !== undefined ? { query } : {}) });
  const patchJ = (path: string, json?: unknown) => request(rawObj, path, { method: "PATCH", ...(json !== undefined ? { json } : {}) });
  const putJ = (path: string, json?: unknown) => request(rawObj, path, { method: "PUT", ...(json !== undefined ? { json } : {}) });
  const delJ = (path: string, json?: unknown) => request(rawObj, path, { method: "DELETE", ...(json !== undefined ? { json } : {}) });
  const okPost = (path: string, json?: unknown) => accepted(Wire.parseFalqOk, path, { method: "POST", ...(json !== undefined ? { json } : {}) });
  const okDel = (path: string, json?: unknown) => accepted(Wire.parseFalqOk, path, { method: "DELETE", ...(json !== undefined ? { json } : {}) });
  const gitPost = <T extends { readonly ok: boolean; readonly error: string; readonly reason?: string }>(parse: Wire.FalqParser<T>, action: string, json?: unknown) =>
    accepted(parse, git(action), { method: "POST", ...(json !== undefined ? { json } : {}) });
  const prAcc = <T extends { readonly ok: boolean; readonly error: string; readonly reason?: string }>(parse: Wire.FalqParser<T>, op: string, json: unknown) =>
    accepted(parse, pr(op), { method: "POST", json });
  const wsQ = (path: string, cwd?: string, extra?: FalqQuery): FalqQuery => ({ ...extra, path, ...(cwd ? { cwd } : {}) });
  const route = interpolateFalqPath;
  type ProjectPatch = { readonly name?: string; readonly root_path?: string; readonly default_model?: string; readonly default_harness?: string; readonly ui_meta_json?: string };

  return {
    coalescer, route,
    health: request(Wire.parseFalqHealth, "/api/v1/health"),
    bootstrap: request(Wire.parseFalqBootstrap, "/api/v1/bootstrap"),
    pendingTurns: request(Wire.parseFalqPendingTurns, "/api/v1/turns/pending"),
    refreshModels: request(Wire.parseFalqModelsReply, "/api/v1/models/refresh", { method: "POST" }),
    saveSettings: (settingsJson: string) => optional("saving server settings", accepted(Wire.parseFalqOk, "/api/v1/settings", { method: "PUT", json: { settings_json: settingsJson } })),
    createProject: (row: Wire.FalqProject) => okPost("/api/v1/projects", row),
    updateProject: (id: string, patch: ProjectPatch) => accepted(Wire.parseFalqProjectUpdateReply, `/api/v1/projects/${segment(id)}`, { method: "PATCH", json: patch }),
    patchProject: (id: string, patch: ProjectPatch) => optional("updating project metadata", accepted(Wire.parseFalqProjectUpdateReply, `/api/v1/projects/${segment(id)}`, { method: "PATCH", json: patch })),
    createNewProject: (input: { readonly name: string; readonly parent_dir?: string; readonly machine_id?: string }) => optional("making a new project folder", accepted(Wire.parseFalqProjectReply, "/api/v1/projects/create-new", { method: "POST", json: input })),
    ensureScratch: optional("threads without a project", accepted(Wire.parseFalqProjectReply, "/api/v1/projects/ensure-scratch", { method: "POST" })),
    createProjectFromThread: (thread_id: string) => optional("turning a scratch thread into a project", accepted(Wire.parseFalqProjectReply, "/api/v1/projects/from-thread", { method: "POST", json: { thread_id } })),
    cloneProject: (input: { readonly url: string; readonly parent_dir?: string; readonly name?: string; readonly subdirectory?: string }) => optional("cloning a repository", accepted(Wire.parseFalqCloneReply, "/api/v1/projects/clone", { method: "POST", json: input })),
    cancelClone: (cloneId: string) => optional("cancelling a clone", okPost(`/api/v1/projects/clone/${segment(cloneId)}/cancel`)),
    ignoredFiles: (projectId: string, input: InFolder = {}) => optional("listing ignored files", accepted(Wire.parseFalqIgnoredFiles, projWs(projectId, "ignored-files"), { query: { ...input } })),
    pathMetadata: (projectId: string, input: InFolder & { readonly path: string }) => optional("describing a file", accepted(Wire.parseFalqPathMetadata, projWs(projectId, "metadata"), { query: { ...input } })),
    workspaceMarkdownOutline: (projectId: string, path: string, input: InFolder = {}) => optional("reading a markdown outline", request(Wire.parseFalqWorkspaceMarkdownOutline, projWs(projectId, "markdown-outline"), { query: { ...input, path } })),
    workspaceMarkdownChunks: (projectId: string, path: string, input: InFolder & { readonly target_chars?: number } = {}) => optional("reading markdown chunks", request(Wire.parseFalqMarkdownChunksReply, projWs(projectId, "markdown-chunks"), { query: { ...input, path } })),
    markdownRender: (markdown: string, highlight = true, math = true) => optional("rendering markdown", request(Wire.parseFalqMarkdownRenderReply, "/api/v1/markdown/render", { method: "POST", json: { markdown, highlight, math } })),
    markdownRenderBatch: (items: ReadonlyArray<{ readonly id: string; readonly markdown: string }>, highlight = true, math = true) => optional("batch rendering markdown", request(Wire.parseFalqMarkdownRenderBatchReply, "/api/v1/markdown/render-batch", { method: "POST", json: { items, highlight, math } })),
    workspacePreviewDocument: (projectId: string, path: string, cwd?: string) => optional("previewing a document", request(Wire.parseFalqWorkspacePreviewDocument, projWs(projectId, "preview/document"), { query: wsQ(path, cwd) })),
    workspacePreviewPdfMeta: (projectId: string, path: string, opts: InFolder & { readonly query?: string } = {}) => optional("reading PDF metadata", request(Wire.parseFalqWorkspacePreviewPdfMeta, projWs(projectId, "preview/pdf/meta"), { query: wsQ(path, opts.cwd, opts.query ? { query: opts.query } : undefined) })),
    workspacePreviewPdfPageUrl: (projectId: string, path: string, page: number, cwd?: string) => falqHttpUrl(options.httpBaseUrl, projWs(projectId, `preview/pdf/page/${Math.max(1, Math.floor(page))}`), wsQ(path, cwd)),
    workspacePreviewParquet: (projectId: string, path: string, cwd?: string) => optional("previewing a Parquet file", request(Wire.parseFalqWorkspacePreviewParquet, projWs(projectId, "preview/parquet"), { query: wsQ(path, cwd) })),
    workspacePreviewBinaryInfo: (projectId: string, path: string, cwd?: string) => optional("inspecting a binary file", request(Wire.parseFalqWorkspacePreviewBinaryInfo, projWs(projectId, "preview/binary-info"), { query: wsQ(path, cwd) })),
    workspaceSymbols: (projectId: string, path: string, query?: string, cwd?: string) => {
      const p = path.trim();
      return p === "" ? Effect.succeed<Wire.FalqWorkspaceSymbolsReply>({ ok: false, path: "", symbols: [], truncated: false, error: "path is required" })
        : optional("listing workspace symbols", request(Wire.parseFalqWorkspaceSymbolsReply, projWs(projectId, "symbols"), { query: wsQ(p, cwd, query ? { query } : undefined) }));
    },
    searchDocuments: (input: { readonly query: string; readonly limit?: number; readonly project_id?: string }) => optional("searching documents", request(Wire.parseFalqDocumentSearchReply, "/api/v1/documents/search", { query: { q: input.query, limit: input.limit, project_id: input.project_id } })),
    renderMermaid: (diagram: string, theme: "light" | "dark" = "light") => optional("rendering Mermaid diagrams", request(Wire.parseFalqMermaidReply, "/api/v1/mermaid/render", { method: "POST", json: { diagram, theme } })),
    workspaceArchivePreview: (projectId: string, path: string, limit?: number, cwd?: string) => optional("previewing an archive", request(Wire.parseFalqWorkspaceArchivePreview, projWs(projectId, "preview/archive"), { query: wsQ(path, cwd, limit !== undefined ? { limit } : undefined) })),
    workspaceArchiveEntryPreview: (projectId: string, path: string, entry: string, cwd?: string) => optional("previewing an archive entry", request(Wire.parseFalqWorkspaceArchiveEntryPreview, projWs(projectId, "preview/archive-entry"), { query: wsQ(path, cwd, { entry }) })),
    workspaceCsvPreview: (projectId: string, path: string, offset?: number, limit?: number, cwd?: string) => optional("previewing a CSV file", request(Wire.parseFalqWorkspaceCsvPreview, projWs(projectId, "preview/csv"), { query: wsQ(path, cwd, { ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}) }) })),
    workspaceThumbnailUrl: (projectId: string, path: string, maxDim?: number, cwd?: string) => falqHttpUrl(options.httpBaseUrl, projWs(projectId, "preview/thumbnail"), wsQ(path, cwd, maxDim !== undefined ? { max_dim: maxDim } : undefined)),
    workspaceSyntaxTokens: (projectId: string, input: { readonly path?: string; readonly lang?: string; readonly code: string }) => optional("highlighting syntax", request(Wire.parseFalqWorkspaceSyntaxTokens, projWs(projectId, "syntax"), { method: "POST", json: input })),
    workspaceFile: (projectId: string, input: InFolder & { readonly path: string; readonly start_line?: number; readonly line_count?: number; readonly syntax?: boolean }) =>
      optional("reading a project workspace file", request(Wire.parseFalqWorkspaceFile, projWs(projectId, "file"), { query: wsQ(input.path, input.cwd, { ...(input.start_line !== undefined ? { start_line: input.start_line } : {}), ...(input.line_count !== undefined ? { line_count: input.line_count } : {}), ...(input.syntax === true ? { syntax: "1" } : {}) }) })),
    workspaceFileLines: (projectId: string, input: InFolder & { readonly path: string; readonly start_line?: number; readonly limit?: number; readonly line_count?: number; readonly query?: string; readonly grep?: string }) => {
      const limit = input.limit ?? input.line_count, query = input.query ?? input.grep;
      return optional("streaming file lines", request(Wire.parseFalqWorkspaceFileLinesReply, projWs(projectId, "file-lines"), { query: wsQ(input.path, input.cwd, { ...(input.start_line !== undefined ? { start_line: input.start_line } : {}), ...(limit !== undefined ? { limit } : {}), ...(query ? { query } : {}) }) }));
    },
    pathMetadataBatch: (projectId: string, input: InFolder & { readonly paths: ReadonlyArray<string> }) =>
      input.paths.length === 0 ? Effect.succeed({ ok: true, items: [] as ReadonlyArray<Wire.FalqPathMetadata>, error: "" })
        : accepted(Wire.parseFalqPathMetadataBatch, projWs(projectId, "metadata/batch"), { method: "POST", json: { cwd: input.cwd ?? "", paths: input.paths } }).pipe(
            Effect.catchIf((e) => e.status === 404 || e.status === 405, () =>
              Effect.forEach(input.paths, (path) => optional("describing a file", accepted(Wire.parseFalqPathMetadata, projWs(projectId, "metadata"), { query: { ...(input.cwd === undefined ? {} : { cwd: input.cwd }), path } })), { concurrency: 6 })
                .pipe(Effect.map((items) => ({ ok: true, items, error: "" }))),
            ),
          ),
    openInEditor: (input: { readonly path: string; readonly line?: number; readonly editor?: string }) => optional("opening files in an editor", okPost("/api/v1/shell/open-in-editor", input)),
    storageStats: optional("storage statistics", request(Wire.parseFalqStorageStats, "/api/v1/storage/stats")),
    reclaimStorage: optional("reclaiming storage", request(Wire.parseFalqStorageStats, "/api/v1/storage/reclaim", { method: "POST" })),
    setVaultSecret: (key: string, value: string, opts?: { readonly reference?: string | { readonly provider: string; readonly reference: string } }) => optional("storing secrets", okPost("/api/v1/vault/set", { key, value, ...(opts?.reference !== undefined ? { reference: opts.reference } : {}) })),
    deleteVaultSecret: (key: string) => okDel(`/api/v1/vault/${segment(key)}`),
    deleteProject: (id: string) => okDel(`/api/v1/projects/${segment(id)}`),
    thread: (id: string) => request(Wire.parseFalqThreadReply, thread(id)),
    createThread: (row: Wire.FalqThread) => accepted(Wire.parseFalqCreateThreadReply, "/api/v1/threads", { method: "POST", json: row }),
    updateThread: (id: string, patch: FalqThreadPatch) => accepted(Wire.parseFalqThreadUpdateReply, thread(id), { method: "PATCH", json: patch }),
    deleteThread: (id: string) => okDel(thread(id)),
    timeline: (id: string, after_seq: number, limit: number) => request(Wire.parseFalqTimeline, thread(id, "/timeline"), { query: { after_seq, limit } }),
    threadSnapshot: (id: string, input: { readonly tail?: number; readonly beforeSeq?: number } = {}) => optional("reading a thread at once", request(Wire.parseFalqThreadSnapshot, thread(id, "/snapshot"), { query: { ...(input.tail !== undefined ? { tail: input.tail } : {}), ...(input.beforeSeq !== undefined ? { before_seq: input.beforeSeq } : {}) } })),
    threadHistory: (id: string, opts: { readonly beforeSeq?: number; readonly turns?: number; readonly aroundItemId?: string; readonly deferOlderWork?: boolean } = {}) => optional("reading thread history", request(Wire.parseFalqThreadHistoryReply, thread(id, "/history"), { query: { ...(opts.beforeSeq !== undefined ? { before_seq: opts.beforeSeq } : {}), ...(opts.turns !== undefined ? { turns: opts.turns } : {}), ...(opts.aroundItemId !== undefined ? { around_item_id: opts.aroundItemId } : {}), ...(opts.deferOlderWork !== undefined ? { defer_older_work: opts.deferOlderWork ? "1" : "0" } : {}) } })),
    threadTurnWork: (id: string, turnId: string, opts: { readonly afterSeq?: number } = {}) => optional("reading turn work", request(Wire.parseFalqThreadTurnWorkReply, thread(id, `/turns/${segment(turnId)}/work`), opts.afterSeq !== undefined ? { query: { after_seq: opts.afterSeq } } : undefined)),
    rewindThread: (id: string, keep_through_turn_id: string) => optional("rewinding a conversation", okPost(thread(id, "/rewind"), { keep_through_turn_id })),
    createGuestShare: (id: string, input: { readonly expires_at_ms: number; readonly allow_comments: boolean }) => optional("sharing a thread with a guest", accepted(Wire.parseFalqGuestShareReply, thread(id, "/guest-share"), { method: "POST", json: input })),
    closeGuestShare: (id: string) => optional("closing a guest link", okDel(thread(id, "/guest-share"))),
    redeemGuestShare: (id: string, input: { readonly share_id: string; readonly guest_name: string }) => optional("guests with a name", okPost(thread(id, "/guest-share/redeem"), input)),
    addGuestMessage: (id: string, input: { readonly id: string; readonly share_id: string; readonly author_name: string; readonly content: string; readonly attachment_ids?: ReadonlyArray<string> }) => optional("messages from guests", okPost(thread(id, "/guest-share/messages"), input)),
    dismissGuestMessage: (id: string, messageId: string) => optional("messages from guests", okPost(thread(id, `/guest-share/messages/${segment(messageId)}/dismiss`))),
    todos: (id: string) => request(Wire.parseFalqTodos, thread(id, "/todos")),
    threadFamily: (id: string) => request(Wire.parseFalqFamily, thread(id, "/family")),
    threadUsage: (id: string) => request(Wire.parseFalqThreadUsage, thread(id, "/usage")),
    threadContext: (id: string) => request(Wire.parseFalqThreadContext, thread(id, "/context")),
    compactThread: (id: string, instructions: string) => optional("compacting a thread", accepted(Wire.parseFalqCompactReply, thread(id, "/compact"), { method: "POST", json: { instructions } })),
    overrideCompaction: (id: string) => optional("overriding compaction", accepted(Wire.parseFalqCompactionOverrideReply, thread(id, "/compaction/override"), { method: "POST", json: {} })),
    getLimitRecovery: (id: string) => optional("reading limit recovery", request(Wire.parseFalqLimitRecoveryReply, thread(id, "/limit-recovery"))),
    setLimitRecovery: (id: string, input: FalqLimitRecoverySetInput) => optional("updating limit recovery", accepted(Wire.parseFalqLimitRecoveryReply, thread(id, "/limit-recovery"), { method: "POST", json: input })),
    mergeBack: (id: string, input: { readonly summary: string; readonly apply_patch: boolean }) => accepted(Wire.parseFalqMergeBackReply, thread(id, "/merge-back"), { method: "POST", json: input }),
    btwTopics: (id: string) => request(Wire.parseFalqBtwTopics, thread(id, "/btw")),
    askBtw: (id: string, input: FalqBtwInput) => accepted(Wire.parseFalqBtwReply, thread(id, "/btw"), { method: "POST", json: { async_run: true, ...input } }),
    deleteBtw: (id: string, topicId: string) => okDel(thread(id, `/btw/${segment(topicId)}`)),
    forkThread: (id: string, input: FalqForkInput) => accepted(Wire.parseFalqThreadUpdateReply, thread(id, "/fork"), { method: "POST", json: input }),
    searchThreads: (query: string, limit: number) => request(Wire.parseFalqThreadSearchReply, "/api/v1/threads/search", { method: "POST", json: { query, limit } }),
    searchThreadEvents: (id: string, query: string, limit = 50) => optional("searching thread events", request(Wire.parseFalqThreadEventSearchReply, thread(id, "/search"), { method: "POST", json: { query, limit } })),
    send: (id: string, input: FalqSendInput) => accepted(Wire.parseFalqSendReply, thread(id, "/send"), { method: "POST", json: { ...input, sync: false } }),
    steer: (id: string, input: { readonly prompt: string; readonly op_id: string }) => accepted(Wire.parseFalqSteerReply, thread(id, "/steer"), { method: "POST", json: input }),
    abort: (id: string, input: { readonly hold_queue: boolean }) => okPost(thread(id, "/abort"), input),
    forceStop: (id: string) => optional("force-stopping a thread", okPost(thread(id, "/force-stop"), {})),
    confirm: (id: string, input: FalqConfirmInput) => okPost(thread(id, "/confirm"), input),
    answer: (id: string, input: FalqAnswerInput) => okPost(thread(id, "/answer"), input),
    secret: (id: string, call_id: string, key: string, value: string, opts?: FalqSecretAnswerOptions) => okPost(thread(id, "/secret"), { call_id, key, value, ...(opts?.values !== undefined ? { values: opts.values } : {}), ...(opts?.declined === true ? { declined: true } : {}), ...(opts?.reference !== undefined ? { reference: opts.reference } : {}) }),
    linkAnswer: (id: string, input: FalqLinkAnswerInput) => accepted(Wire.parseFalqLinkAnswerReply, thread(id, "/link-answer"), { method: "POST", json: input }),
    handoffAnswer: (id: string, input: FalqHandoffAnswerInput) => accepted(Wire.parseFalqHandoffAnswerReply, thread(id, "/handoff-answer"), { method: "POST", json: input }),
    startThreadHandoff: (id: string, input: { readonly target_peer_id: string; readonly environment_id?: string; readonly target_cwd?: string; readonly project_id?: string; readonly include_uncommitted?: boolean; readonly continuation_prompt?: string; readonly summary?: string }) =>
      accepted((raw) => {
        const o = rawObj(raw);
        return {
          ok: o.ok !== false, error: typeof o.error === "string" ? o.error : "", handoff_id: typeof o.handoff_id === "string" ? o.handoff_id : "",
          source_thread_id: typeof o.source_thread_id === "string" ? o.source_thread_id : id, target_thread_id: typeof o.target_thread_id === "string" ? o.target_thread_id : "",
          target_peer_id: typeof o.target_peer_id === "string" ? o.target_peer_id : input.target_peer_id,
          target_peer_name: typeof o.target_peer_name === "string" ? o.target_peer_name : "", status: typeof o.status === "string" ? o.status : "moved",
        };
      }, thread(id, "/handoff/start"), { method: "POST", json: input }),
    queue: (id: string) => request(Wire.parseFalqQueue, thread(id, "/queue")),
    enqueue: (id: string, input: FalqQueueInput) => request(Wire.parseFalqQueuedMessage, thread(id, "/queue"), { method: "POST", json: input }),
    updateQueued: (id: string, queueId: string, patch: FalqQueuePatch) => request(Wire.parseFalqQueue, thread(id, `/queue/${segment(queueId)}`), { method: "PATCH", json: patch }),
    deleteQueued: (id: string, queueId: string) => okDel(thread(id, `/queue/${segment(queueId)}`)),
    promoteQueued: (id: string, queueId: string) => accepted(Wire.parseFalqPromoteReply, thread(id, `/queue/${segment(queueId)}/promote`), { method: "POST", json: {} }),
    resumeQueue: (id: string) => request(Wire.parseFalqQueue, thread(id, "/queue/resume"), { method: "POST" }),
    subagents: request(Wire.parseFalqSubagents, "/api/v1/subagents"),
    cancelSubagent: (taskId: string) => okPost(`/api/v1/subagents/${segment(taskId)}/cancel`),
    harnesses: request(Wire.parseFalqHarnesses, "/api/v1/harnesses"),
    upsertHarness: (input: JsonRec) => okPost("/api/v1/harnesses", input),
    deleteHarness: (id: string) => okDel(`/api/v1/harnesses/${segment(id)}`),
    probeHarness: (id: string) => optional("probing an agent", accepted(Wire.parseFalqHarnessProbe, `/api/v1/harnesses/${segment(id)}/probe`, { method: "POST" })),
    harnessStatuses: optional("the state of agents", request(Wire.parseFalqHarnessStatuses, "/api/v1/harnesses/status")),
    harnessCatalog: (input: { readonly cwd?: string; readonly fresh?: boolean } = {}) => optional("the catalog of agents", request(Wire.parseFalqHarnessCatalog, "/api/v1/harnesses/catalog", { query: { ...(input.cwd ? { cwd: input.cwd } : {}), ...(input.fresh === true ? { fresh: "1" } : {}) } })),
    harnessSessions: (id: string, input: InFolder & { readonly thread_id?: string; readonly cursor?: string }) => optional("the conversations of an agent", request(Wire.parseFalqHarnessSessions, `/api/v1/harnesses/${segment(id)}/sessions`, { query: { ...input } })),
    resumeHarnessSession: (id: string, input: { readonly thread_id: string; readonly session_id: string }) => optional("taking over a conversation of an agent", accepted(Wire.parseFalqHarnessSessionReply, `/api/v1/harnesses/${segment(id)}/sessions`, { method: "POST", json: { ...input, action: "resume" } })),
    deleteHarnessSession: (id: string, sessionId: string) => optional("deleting a conversation of an agent", okDel(`/api/v1/harnesses/${segment(id)}/sessions/${segment(sessionId)}`)),
    mcpTools: optional("MCP servers", request(Wire.parseFalqMcpTools, "/api/v1/mcp/tools")),
    mcpGateway: () => optional("MCP gateway", request(Wire.parseFalqMcpGateway, "/api/v1/mcp/gateway")),
    mcpOAuthStart: (server: string) => optional("signing in to an MCP server", accepted(Wire.parseFalqMcpOAuthStart, `/api/v1/mcp/${segment(server)}/oauth/start`, { method: "POST", json: {} })),
    mcpOAuthComplete: (server: string, callbackUrl: string) => optional("completing MCP server sign-in", accepted(Wire.parseFalqMcpOAuthComplete, `/api/v1/mcp/${segment(server)}/oauth/complete`, { method: "POST", json: { callback_url: callbackUrl } })),
    startMcpSignIn: (server: string) => optional("signing in to an MCP server", accepted(Wire.parseFalqMcpOAuthStart, `/api/v1/mcp/${segment(server)}/oauth/start`, { method: "POST", json: {} })),
    finishMcpSignIn: (server: string, input: { readonly code: string; readonly state: string }) => optional("signing in to an MCP server", accepted(Wire.parseFalqOk, `/api/v1/mcp/${segment(server)}/oauth/callback`, { query: input })),
    acpRegistry: optional("the ACP registry", request(Wire.parseFalqAcpRegistry, "/api/v1/acp-registry")),
    installAcpAgent: (id: string) => optional("installing an agent", okPost("/api/v1/acp-registry/install", { id })),
    routines: request(Wire.parseFalqRoutines, "/api/v1/routines"),
    saveRoutine: (row: Wire.FalqRoutine) => okPost("/api/v1/routines", row),
    deleteRoutine: (id: string) => optional("deleting a routine", okDel(`/api/v1/routines/${segment(id)}`)),
    runRoutine: (id: string) => optional("running a routine now", okPost(`/api/v1/routines/${segment(id)}/run`)),
    webhooks: request(Wire.parseFalqWebhooks, "/api/v1/webhooks"),
    saveWebhook: (row: Wire.FalqWebhook) => okPost("/api/v1/webhooks", row),
    deleteWebhook: (id: string) => optional("deleting a webhook", okDel(`/api/v1/webhooks/${segment(id)}`)),
    triggerWebhook: (id: string, payload?: JsonRec) => optional("triggering a webhook", okPost(`/api/v1/webhooks/${segment(id)}/trigger`, payload ?? {})),
    threadDiff: (id: string) => request(Wire.parseFalqDiff, thread(id, "/diff")),
    turnDiff: (turnId: string) => request(Wire.parseFalqDiff, `/api/v1/checkpoints/${segment(turnId)}/diff`),
    undoTurn: (turnId: string) => accepted(Wire.parseFalqUndoReply, `/api/v1/checkpoints/${segment(turnId)}/undo`, { method: "POST" }),
    browse: (path?: string) => request(Wire.parseFalqBrowse, "/api/v1/fs/browse", { query: { path } }),
    workspaceEntries: (project_id: string, input: InFolder & { readonly path?: string; readonly limit?: number; readonly depth?: number } = {}) => request(Wire.parseFalqWorkspaceEntries, "/api/v1/workspace/entries", { query: { project_id, ...input } }),
    workspaceEntriesBatch: (project_id: string, input: InFolder & { readonly paths: ReadonlyArray<string>; readonly limit?: number }) =>
      optional("batch workspace directory listing", request(Wire.parseFalqWorkspaceEntriesBatch, "/api/v1/workspace/entries/batch", { method: "POST", json: { project_id, ...input } })).pipe(
        Effect.flatMap((batch) => batch !== null ? Effect.succeed(batch) : Effect.all(
          input.paths.map((path) => request(Wire.parseFalqWorkspaceEntries, "/api/v1/workspace/entries", { query: { project_id, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}), ...(input.limit !== undefined ? { limit: input.limit } : {}), path } })),
          { concurrency: 6 },
        ).pipe(Effect.map((directories): Wire.FalqWorkspaceEntriesBatch => ({ ok: true, items: directories.map((d) => ({ ...d, ok: true, error: "" })), directories })))),
      ),
    workspaceSearch: (project_id: string, input: InFolder & { readonly q: string; readonly limit?: number }) => request(Wire.parseFalqWorkspaceSearch, "/api/v1/workspace/search", { query: { project_id, ...input } }),
    workspaceGrep: (project_id: string, input: InFolder & { readonly q: string; readonly limit?: number }) => request(Wire.parseFalqWorkspaceGrep, "/api/v1/workspace/grep", { query: { project_id, ...input } }),
    readFile: (project_id: string, input: InFolder & { readonly path: string; readonly start_line?: number; readonly line_count?: number; readonly syntax?: boolean }) =>
      request(Wire.parseFalqWorkspaceFile, "/api/v1/workspace/file", { query: { project_id, path: input.path, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}), ...(input.start_line !== undefined ? { start_line: input.start_line } : {}), ...(input.line_count !== undefined ? { line_count: input.line_count } : {}), ...(input.syntax === true ? { syntax: "1" } : {}) } }),
    writeFile: (project_id: string, input: InFolder & { readonly path: string; readonly content: string; readonly if_revisions?: ReadonlyArray<string> }) => accepted(Wire.parseFalqOk, "/api/v1/workspace/file", { method: "PUT", json: { project_id, ...input } }),
    gitStatus: (dir: string) => request(Wire.parseFalqGitStatus, git("status"), { method: "POST", json: { dir } }),
    gitRefs: (cwd: string) => optional("listing git refs", gitPost(Wire.parseFalqGitRefs, "refs", { cwd })),
    gitBranchCommits: (input: { readonly cwd: string; readonly base_ref?: string; readonly limit?: number }) => optional("listing branch commits", gitPost(Wire.parseFalqGitBranchCommits, "branch-commits", input)),
    gitPrCreate: (input: { readonly cwd: string; readonly title?: string; readonly body?: string; readonly baseRef?: string; readonly base_ref?: string; readonly draft?: boolean }) => {
      const { base_ref, baseRef, ...rest } = input, b = baseRef ?? base_ref;
      return gitPost(Wire.parseFalqGitPrCreateReply, "pr/create", { ...rest, ...(b === undefined ? {} : { baseRef: b }) });
    },
    gitPrResolve: (input: { readonly cwd: string; readonly reference: string }) => gitPost(Wire.parseFalqGitPrResolveReply, "pr/resolve", input),
    gitPrPrepareThread: (input: { readonly cwd: string; readonly reference: string; readonly mode: string }) => gitPost(Wire.parseFalqGitPrPrepareThreadReply, "pr/prepare-thread", input),
    gitBranches: (dir: string) => gitPost(Wire.parseFalqGitBranches, "branches", { dir }),
    gitLog: (dir: string, limit = 20) => gitPost(Wire.parseFalqGitLog, "log", { dir, limit }),
    gitDiff: (dir: string, input: { readonly base_ref?: string; readonly commit_sha?: string; readonly ignore_whitespace?: boolean } = {}) => gitPost(Wire.parseFalqGitDiff, "diff", { dir, ...input }),
    gitDiffFileContents: (input: { readonly cwd: string; readonly path: string; readonly base_ref?: string; readonly head_ref?: string; readonly commit?: string; readonly staged?: boolean }) => optional("reading 1-file diff contents", gitPost(Wire.parseFalqGitDiffFileContentsReply, "diff-file-contents", input)),
    gitFileAtRef: (dir: string, git_ref: string, path: string) => request(Wire.parseFalqGitFile, git("file-at-ref"), { method: "POST", json: { dir, git_ref, path } }),
    gitUpstream: (dir: string) => gitPost(Wire.parseFalqGitUpstream, "upstream", { dir }),
    gitInit: (dir: string) => okPost(git("init"), { dir }),
    gitCreateBranch: (dir: string, input: { readonly branch: string; readonly base_ref?: string; readonly switch_to: boolean }) => okPost(git("branch/create"), { dir, ...input }),
    gitWorktrees: (dir: string) => gitPost(Wire.parseFalqGitWorktrees, "worktrees", { dir }),
    gitStage: (cwd: string, paths: ReadonlyArray<string> | "all") => okPost(git("stage"), paths === "all" ? { cwd, all: true } : { cwd, paths }),
    gitUnstage: (cwd: string, paths: ReadonlyArray<string> | "all") => okPost(git("unstage"), paths === "all" ? { cwd, all: true } : { cwd, paths }),
    gitCommit: (dir: string, message: string, paths: ReadonlyArray<string> = []) => okPost(git("commit"), { dir, message, paths }),
    gitCheckout: (cwd: string, branch: string, create = false) => okPost(git("checkout"), { cwd, branch, create }),
    gitPull: (cwd: string) => okPost(git("pull"), { cwd }),
    gitPush: (cwd: string, input: { readonly remote?: string; readonly branch?: string; readonly set_upstream?: boolean } = {}) => okPost(git("push"), { cwd, ...input }),
    gitCreateWorktree: (input: { readonly repo_dir: string; readonly path: string; readonly branch: string; readonly base_ref?: string; readonly reset_existing?: boolean; readonly machine_id?: string }) => okPost(git("worktree/create"), input),
    gitRemoveWorktree: (repo_dir: string, path: string, force: boolean) => okPost(git("worktree/remove"), { repo_dir, path, branch: "", force }),
    uploadBlob: (file: Blob, input: { readonly name: string; readonly mimeType: string }) => accepted(Wire.parseFalqBlob, FALQ_BLOB_UPLOAD_PATH, { method: "POST", body: file, headers: falqBlobHeaders(input) }),
    blob: (id: string) => request(Wire.parseFalqBlobFile, `/api/v1/blobs/${segment(id)}`),
    deleteBlob: (id: string) => okDel(`/api/v1/blobs/${segment(id)}`),
    blobInfo: (id: string) => send(falqBlobPath(id), { headers: { range: "bytes=0-0" } }).pipe(
      Effect.tap((r) => Effect.promise(async () => r.body?.cancel())),
      Effect.map(({ headers }) => ({ mimeType: headers.get("content-type") ?? "", sizeBytes: Number(/\/(\d+)$/.exec(headers.get("content-range") ?? "")?.[1] ?? headers.get("content-length") ?? 0) })),
      Effect.catchIf((e) => e.status === 404, () => Effect.succeed(null)),
    ),
    reachable: (path: string) => send(path, { headers: { range: "bytes=0-0" } }).pipe(
      Effect.tap((r) => Effect.promise(async () => r.body?.cancel())), Effect.as(true),
      Effect.catch((e) => e.status === 416 ? Effect.succeed(true) : e.status === 404 || e.status === 400 ? Effect.succeed(false) : Effect.fail(e)),
    ),
    textStart: (path: string, limit: number) => send(path, { headers: { range: `bytes=0-${limit - 1}` } }).pipe(
      Effect.flatMap((r) => Effect.promise(() => r.arrayBuffer())),
      Effect.map((bytes) => new TextDecoder().decode(bytes, { stream: true })),
    ),
    bytes: (path: string) => send(path).pipe(Effect.flatMap((r) => Effect.promise(() => r.blob()))),
    terminals: request(Wire.parseFalqTerminals, "/api/v1/terminals"),
    openTerminal: (input: { readonly id: string; readonly cwd: string; readonly rows: number; readonly cols: number; readonly machine_id?: string }) => request(Wire.parseFalqTerminal, "/api/v1/terminals/open", { method: "POST", json: input }),
    clearTerminal: (id: string) => okPost(`/api/v1/terminals/${segment(id)}/clear`),
    closeTerminal: (id: string) => okDel(`/api/v1/terminals/${segment(id)}`),
    machineHarnesses: (machineId: string) => request(Wire.parseFalqHarnesses, `/api/v1/machines/${segment(machineId)}/harnesses`),
    machineGitWorktree: (machineId: string, input: { readonly op: "list" | "create" | "remove"; readonly cwd?: string; readonly path?: string; readonly branch?: string; readonly base_ref?: string; readonly force?: boolean }) => request(Wire.parseFalqMachineWorktreeReply, `/api/v1/machines/${segment(machineId)}/git/worktree`, { method: "POST", json: input }),
    machineFsEntries: (machineId: string, input: { readonly path?: string; readonly limit?: number }) => request(Wire.parseFalqMachineFsEntriesReply, `/api/v1/machines/${segment(machineId)}/fs/entries`, { method: "POST", json: input }),
    localServers: optional("discovering local servers", request(Wire.parseFalqLocalServersReply, "/api/v1/local-servers")),
    stopLocalServer: (input: { readonly pid: number; readonly port: number }) => request(Wire.parseFalqStopLocalServerReply, "/api/v1/local-servers/stop", { method: "POST", json: input }),
    discoverSourceControl: optional("discovering source control", accepted(Wire.parseFalqSourceControlDiscoverReply, "/api/v1/source-control/discover", { method: "POST", json: {} })),
    pullRequestView: (payload: unknown) => optional("reading combined pull request view", prAcc(Wire.parseFalqPrViewReply, "view", payload)),
    prSummary: (payload: unknown) => prAcc(Wire.parseFalqPrSummaryReply, "summary", payload),
    prDetail: (payload: unknown) => prAcc(Wire.parseFalqPrDetailReply, "detail", payload),
    prPreview: (payload: unknown) => prAcc(Wire.parseFalqPrPreviewReply, "preview", payload),
    prChecks: (payload: unknown) => prAcc(Wire.parseFalqPrChecksReply, "checks", payload),
    prActivity: (payload: unknown) => prAcc(Wire.parseFalqPrActivityReply, "activity", payload),
    prThreadComments: (payload: unknown) => prAcc(Wire.parseFalqPrThreadCommentsReply, "thread-comments", payload),
    prDiffFileContents: (payload: unknown) => prAcc(Wire.parseFalqPrDiffFileContentsReply, "diff-file-contents", payload),
    prFilesViewed: (payload: unknown) => prAcc(Wire.parseFalqPrFilesViewedReply, "files-viewed", payload),
    prSetFilesViewed: (payload: unknown) => okPost(pr("set-files-viewed"), payload),
    prChangeBreakdown: (payload: unknown) => prAcc(Wire.parseFalqPrChangeBreakdownReply, "change-breakdown", payload),
    prAction: (payload: unknown) => prAcc(Wire.parseFalqPrSummaryReply, "action", payload),
    prUpdate: (payload: unknown) => okPost(pr("update"), payload),
    prComment: (payload: unknown) => okPost(pr("comment"), payload),
    prUpdateComment: (payload: unknown) => okPost(pr("update-comment"), payload),
    prSubmitReview: (payload: unknown) => okPost(pr("submit-review"), payload),
    prReply: (payload: unknown) => okPost(pr("reply"), payload),
    prResolve: (payload: unknown) => okPost(pr("resolve"), payload),
    prReaction: (payload: unknown) => okPost(pr("reaction"), payload),
    prReviewerCandidates: (payload: unknown) => prAcc(Wire.parseFalqPrCandidatesReply, "reviewer-candidates", payload),
    prRequestReviewers: (payload: unknown) => okPost(pr("request-reviewers"), payload),
    prLabelCandidates: (payload: unknown) => prAcc(Wire.parseFalqPrCandidatesReply, "label-candidates", payload),
    prSetLabels: (payload: unknown) => okPost(pr("set-labels"), payload),
    prLinkedThreads: (payload: unknown) => prAcc(Wire.parseFalqPrLinkedThreadsReply, "linked-threads", payload),
    prInvalidate: (payload: unknown) => okPost(pr("invalidate"), payload),
    linkThreadPr: (id: string, payload: unknown) => accepted(Wire.parseFalqThreadPrLinksReply, thread(id, "/pull-requests/link"), { method: "POST", json: payload }),
    unlinkThreadPr: (id: string, payload: unknown) => accepted(Wire.parseFalqThreadPrLinksReply, thread(id, "/pull-requests/unlink"), { method: "POST", json: payload }),
    syncThreadPr: (id: string, payload: unknown) => accepted(Wire.parseFalqThreadPrLinksReply, thread(id, "/pull-requests/sync"), { method: "POST", json: payload }),
    watchThreadPr: (id: string, payload: unknown) => accepted(Wire.parseFalqThreadPrLinksReply, thread(id, "/pull-requests/watch"), { method: "POST", json: payload }),
    markThreadRead: (id: string, lastReadSeq: number) => request(Wire.parseFalqThreadReadEvent, thread(id, "/read"), { method: "POST", json: { last_read_seq: lastReadSeq } }),
    updatePresence: (payload: { readonly device_id: string; readonly platform?: string; readonly active_thread_id?: string; readonly focused?: boolean }) => request(Wire.parseFalqPresenceReply, "/api/v1/presence", { method: "POST", json: payload }),
    listPresence: () => request(Wire.parseFalqPresenceReply, "/api/v1/presence"),
    createPairingToken: (payload?: { readonly label?: string; readonly server_url?: string; readonly ttl_sec?: number }) => request(Wire.parseFalqPairingTokenReply, "/api/v1/pairing", { method: "POST", json: payload ?? {} }),
    registerPushDevice: (payload: { readonly device_id: string; readonly platform?: string; readonly kind?: string; readonly endpoint: string; readonly label?: string }) => request(Wire.parseFalqPushDevice, "/api/v1/push/register", { method: "POST", json: payload }),
    listPushDevices: () => request(Wire.parseFalqPushDevicesReply, "/api/v1/push/devices"),
    deletePushDevice: (deviceId: string) => okDel(`/api/v1/push/${segment(deviceId)}`),
    getExtensionLuaUi: (extId: string, query?: { readonly surface?: string; readonly thread_id?: string }) => request(Wire.parseFalqLuaUiTree, falqHttpUrl(undefined, `/api/v1/extensions/${segment(extId)}/ui`, query)),
    invokeExtensionLuaUiAction: (extId: string, payload: { readonly surface?: string; readonly action_id: string; readonly payload_json?: string; readonly thread_id?: string }) => request(Wire.parseFalqLuaUiActionReply, `/api/v1/extensions/${segment(extId)}/ui/action`, { method: "POST", json: payload }),
    patchSettings: (patch: JsonRec) => request((raw) => { const o = rawObj(raw); return { ok: o.ok === true, settings_json: typeof o.settings_json === "string" ? o.settings_json : "{}" }; }, "/api/v1/settings", { method: "PATCH", json: patch }),
    getSettingsSchema: () => getJ("/api/v1/settings/schema"),
    usage: () => getJ("/api/v1/usage"),
    systemPressure: () => getJ("/api/v1/system/pressure").pipe(Effect.catchIf(isMissingRoute, () => getJ("/system/pressure"))),
    metricsText: () => send("/metrics").pipe(Effect.flatMap((r) => Effect.promise(() => r.text()))),
    traces: () => getJ("/api/v1/traces").pipe(Effect.catchIf(isMissingRoute, () => getJ("/traces"))),
    logs: (limit?: number) => getJ("/api/v1/logs", limit === undefined ? undefined : { limit }).pipe(Effect.catchIf(isMissingRoute, () => getJ("/logs", limit === undefined ? undefined : { limit }))),
    extensionErrors: (query?: { readonly ext_id?: string; readonly limit?: number }) => getJ("/api/v1/extensions/errors", query),
    uploadBlobJson: (input: { readonly mime_type: string; readonly filename?: string; readonly base64_data: string }) => postJ("/api/v1/blobs", input),
    listGuestShares: (threadId?: string) => getJ(threadId ? thread(threadId, "/guest-shares") : "/api/v1/guest-shares"),
    revokeGuestShare: (shareId: string, threadId?: string) => delJ(threadId ? thread(threadId, `/guest-share/${segment(shareId)}`) : `/api/v1/guest-shares/${segment(shareId)}`),
    mcpResources: () => getJ("/api/v1/mcp/resources"),
    mcpReadResource: (input: { readonly server: string; readonly uri: string }) => postJ("/api/v1/mcp/resources/read", input),
    mcpCallTool: (input: { readonly server?: string; readonly name: string; readonly arguments: Readonly<JsonRec> }) => postJ("/api/v1/mcp/tools/call", input).pipe(Effect.catchIf(isMissingRoute, () => postJ("/api/v1/mcp/tools", input))),
    checkSecretSource: (query: { readonly provider: string; readonly reference: string }) => getJ("/api/v1/secrets/check", query),
    setTheme: (theme: string, appearance?: string) => postJ("/api/v1/theme", appearance === undefined ? { theme } : { theme, appearance }),
    githubIssuesList: (query: FalqQuery) => getJ("/api/v1/github/issues", query),
    githubIssueGet: (number: string, query?: FalqQuery) => getJ(`/api/v1/github/issues/${segment(number)}`, query),
    githubIssueCreate: (input: JsonRec) => postJ("/api/v1/github/issues", input),
    githubIssueUpdate: (number: string, input: JsonRec) => patchJ(`/api/v1/github/issues/${segment(number)}`, input),
    githubIssueComments: (number: string, query?: FalqQuery) => getJ(`/api/v1/github/issues/${segment(number)}/comments`, query),
    githubIssueComment: (number: string, input: JsonRec) => postJ(`/api/v1/github/issues/${segment(number)}/comments`, input),
    githubIssueReact: (number: string, input: JsonRec) => postJ(`/api/v1/github/issues/${segment(number)}/reactions`, input),
    githubIssueSetState: (number: string, input: JsonRec) => patchJ(`/api/v1/github/issues/${segment(number)}`, input),
    githubIssueTemplates: (query?: FalqQuery) => getJ("/api/v1/github/issues/templates", query),
    githubIssueCandidates: (query?: FalqQuery) => getJ("/api/v1/github/issues/candidates", query),
    githubIssueSummaries: (input: JsonRec) => postJ("/api/v1/github/issues/summaries", input),
    githubIssueLinkedThreads: (number: string, query?: FalqQuery) => getJ(`/api/v1/github/issues/${segment(number)}/threads`, query),
    githubPrGuide: (number: number, query?: FalqQuery) => getJ(`/api/v1/github/prs/${segment(String(number))}/guide`, query),
    githubPrGenerateGuide: (number: number, input: JsonRec) => postJ(`/api/v1/github/prs/${segment(String(number))}/guide`, input),
    githubPrArtifacts: (number: number, query?: FalqQuery) => getJ(`/api/v1/github/prs/${segment(String(number))}/artifacts`, query),
    githubPrStack: (number: number, query?: FalqQuery) => getJ(`/api/v1/github/prs/${segment(String(number))}/stack`, query),
    githubRepoLookup: (query: FalqQuery) => getJ("/api/v1/github/repos/lookup", query),
    githubRepoPublish: (input: JsonRec) => postJ("/api/v1/github/repos/publish", input),
    githubRepoStarred: (query: FalqQuery) => getJ("/api/v1/github/repos/star", query),
    githubRepoStar: (input: JsonRec) => postJ("/api/v1/github/repos/star", input),
    workflowsList: () => getJ("/api/v1/workflows"),
    workflowsCounts: () => getJ("/api/v1/workflows/counts"),
    workflowGet: (runId: string) => getJ(`/api/v1/workflows/${segment(runId)}`),
    workflowsAbout: (input: JsonRec) => postJ("/api/v1/workflows/about", input),
    workflowCreate: (input: JsonRec) => postJ("/api/v1/workflows", input),
    workflowStart: (id: string, input?: { readonly payload?: unknown; readonly idempotencyKey?: string; readonly title?: string; readonly steps?: ReadonlyArray<unknown>; readonly definition?: unknown; readonly [key: string]: unknown }) => postJ(`/api/v1/workflows/${segment(id)}/start`, input ?? {}),
    workflowResume: (runId: string) => postJ(`/api/v1/workflows/${segment(runId)}/resume`, {}),
    workflowAnswer: (runId: string, input: JsonRec) => postJ(`/api/v1/workflows/${segment(runId)}/answer`, input),
    workflowCancel: (runId: string, input?: { readonly reason?: string; readonly unsafe?: boolean; readonly [key: string]: unknown }) => postJ(`/api/v1/workflows/${segment(runId)}/cancel`, input ?? {}),
    workflowDelete: (id: string) => delJ(`/api/v1/workflows/${segment(id)}`),
    workflowDefinitions: () => getJ("/api/v1/workflows/definitions"),
    workflowSaveDefinition: (input: { readonly name: string; readonly source: string }) => putJ(`/api/v1/workflows/definitions/${segment(input.name)}`, { name: input.name, source: input.source, content: input.source }),
    workflowDeleteDefinition: (name: string) => delJ(`/api/v1/workflows/definitions/${segment(name)}`),
    homeWidgetsList: () => getJ("/api/v1/home-widgets"),
    homeWidgetsApplyEdits: (input: JsonRec) => postJ("/api/v1/home-widgets", input),
    homeWidgetsDelete: (id: string) => delJ(`/api/v1/home-widgets/${segment(id)}`),
    triage: (query?: FalqQuery) => getJ("/api/v1/triage", query),
    storageCleanupReport: () => getJ("/api/v1/storage/cleanup"),
    storageCleanupRun: () => postJ("/api/v1/storage/cleanup", {}),
    providerUsageLimits: (refresh?: boolean) => getJ("/api/v1/providers/usage-limits", refresh === true ? { refresh: "1" } : undefined),
    refreshProviderUsageLimits: (provider?: string) => postJ("/api/v1/providers/usage-limits/refresh", provider ? { provider } : {}),
    reviewAnnotationsList: (query?: FalqQuery) => getJ("/api/v1/review/annotations", query),
    reviewAnnotationCreate: (input: JsonRec) => postJ("/api/v1/review/annotations", input),
    reviewAnnotationUpdate: (id: string, patch: JsonRec) => patchJ(`/api/v1/review/annotations/${segment(id)}`, patch),
    reviewAnnotationDelete: (id: string) => delJ(`/api/v1/review/annotations/${segment(id)}`),
    reviewAnnotationsReanchor: (input: JsonRec) => postJ("/api/v1/review/annotations/reanchor", input),
    reviewAnnotationsSendBatch: (input: JsonRec) => postJ("/api/v1/review/annotations/send-batch", input),
    reviewAttributionGet: (query?: FalqQuery) => getJ("/api/v1/review/attribution", query),
    reviewAttributionRecord: (input: JsonRec) => postJ("/api/v1/review/attribution", input),
    worktreeCheckpointsList: (query?: FalqQuery) => getJ("/api/v1/worktrees/checkpoints", query),
    worktreeCheckpointUpsert: (input: JsonRec) => postJ("/api/v1/worktrees/checkpoints", input),
    worktreeCleanupPreview: (input?: JsonRec) => postJ("/api/v1/worktrees/cleanup/preview", input ?? {}),
    worktreeCleanupRun: (input?: JsonRec) => postJ("/api/v1/worktrees/cleanup/run", input ?? {}),
    worktreePreservedBranchesList: (query?: FalqQuery) => getJ("/api/v1/worktrees/preserved-branches", query),
    worktreePreservedBranchResolve: (input: JsonRec) => postJ("/api/v1/worktrees/preserved-branches/resolve", input),
    multiRepoScan: (input: JsonRec) => postJ("/api/v1/projects/multi-repo/scan", input),
    multiRepoCreateTaskFolder: (input: JsonRec) => postJ("/api/v1/projects/multi-repo/task-folder", input),
    worktreePortsList: (query?: FalqQuery) => getJ("/api/v1/worktrees/ports", query),
    worktreeConfigGet: (query?: FalqQuery) => getJ("/api/v1/worktrees/config", query),
    approveWorktreeLayout: (input: { readonly cwd: string; readonly commands: ReadonlyArray<JsonRec> }) => okPost("/api/v1/worktrees/layout/approve", input),
    answerFeedback: (threadId: string, input: { readonly request_id: string; readonly rating?: number; readonly comment?: string; readonly answer?: string; readonly dismissed?: boolean; readonly include_conversation?: boolean }) => okPost(thread(threadId, "/feedback-answer"), input),
    adoptHandoff: (threadId: string, input: { readonly handoff_id?: string; readonly target_project_id?: string; readonly target_cwd?: string; readonly model?: string } = {}) => postJ(thread(threadId, "/handoff/adopt"), input),
    updateMcpAppContext: (threadId: string, input: { readonly server: string; readonly uri?: string; readonly context: unknown }) => okPost(thread(threadId, "/mcp-app-context"), input),
    linkThreadIssue: (threadId: string, input: { readonly repository?: string; readonly host?: string; readonly number: number; readonly url?: string; readonly title?: string }) => postJ(thread(threadId, "/issues/link"), input),
    unlinkThreadIssue: (threadId: string, input: { readonly repository?: string; readonly host?: string; readonly number: number }) => postJ(thread(threadId, "/issues/unlink"), input),
    setThreadToolOverrides: (threadId: string, overrides: unknown) => okPost(thread(threadId, "/tool-overrides"), { overrides }),
    autoSettleThread: (threadId: string, input: { readonly reason?: string } = {}) => okPost(thread(threadId, "/auto-settle"), input),
    detachThreadSession: (threadId: string, input: { readonly provider_session_id?: string; readonly reason?: string } = {}) => okPost(thread(threadId, "/session/detach"), input),
    mcpDiscovered: getJ("/api/v1/mcp/discovered"),
    mcpIcons: getJ("/api/v1/mcp/icons"),
    pullRequestsList: (payload: JsonRec) => postJ(pr("list"), payload),
    prListStats: (payload: JsonRec) => postJ(pr("list-stats"), payload),
    prFilterOptions: (payload: JsonRec) => postJ(pr("filter-options"), payload),
    prReportState: (payload: JsonRec) => okPost(pr("report-state"), payload),
    listWebhookDeliveries: (id: string) => getJ(`/api/v1/webhooks/${segment(id)}/deliveries`),
    getWebhookDelivery: (deliveryId: string) => getJ(`/api/v1/webhooks/deliveries/${segment(deliveryId)}`),
    rotateWebhookToken: (id: string) => postJ(`/api/v1/webhooks/${segment(id)}/rotate-token`, {}),
    pluginCatalogsList: () => getJ("/api/v1/plugins/catalogs"),
    pluginCatalogAdd: (input: JsonRec) => postJ("/api/v1/plugins/catalogs", input),
    pluginCatalogRemove: (id: string) => delJ(`/api/v1/plugins/catalogs/${segment(id)}`),
    pluginCatalogsRefresh: (input?: JsonRec) => postJ("/api/v1/plugins/catalogs/refresh", input ?? {}),
    pluginCatalogInstall: (input: JsonRec) => postJ("/api/v1/plugins/catalogs/install", input),
    extensionPanelGet: (id: string, query?: FalqQuery) => getJ(`/api/v1/extensions/${segment(id)}/panel`, query),
    extensionPanelAction: (id: string, input: JsonRec) => postJ(`/api/v1/extensions/${segment(id)}/panel/action`, input),
    extensionPanelCheck: (id: string, input: JsonRec) => postJ(`/api/v1/extensions/${segment(id)}/panel/check`, input),
    themeDerive: (input: JsonRec) => postJ("/api/v1/theme/derive", input),
    hibernationPolicyGet: () => getJ("/api/v1/hibernation/policy"),
    hibernationPolicySet: (input: JsonRec) => postJ("/api/v1/hibernation/policy", input),
    hibernationSweep: (input?: JsonRec) => postJ("/api/v1/hibernation/sweep", input ?? {}),
    diagnosticsHangsList: (query?: FalqQuery) => getJ("/api/v1/diagnostics/hangs", query),
    diagnosticsHangReport: (input: JsonRec) => postJ("/api/v1/diagnostics/hangs/record", input),
    searchSessions: (query?: FalqQuery) => getJ("/api/v1/search/sessions", query),
    hostBoundaryGet: (query?: FalqQuery) => getJ("/api/v1/hosts/boundary", query),
    hostBoundaryCheck: (input: JsonRec) => postJ("/api/v1/hosts/boundary/check", input),
    acpRegistryProvidersList: () => getJ("/api/v1/acp-registry/providers"),
    acpRegistryProviderSave: (input: JsonRec) => postJ("/api/v1/acp-registry/providers", input),
    acpRegistryProviderDelete: (id: string) => delJ(`/api/v1/acp-registry/providers/${segment(id)}`),
    acpRegistryProviderLogout: (id: string) => postJ(`/api/v1/acp-registry/providers/${segment(id)}/logout`, {}),
    acpRegistryProviderAcceptUrlAuth: (id: string, input?: JsonRec) => postJ(`/api/v1/acp-registry/providers/${segment(id)}/accept-url-auth`, input ?? {}),
    providerAuthStart: (input: JsonRec) => postJ("/api/v1/providers/auth/start", input),
    providerAuthRespond: (input: JsonRec) => postJ("/api/v1/providers/auth/respond", input),
    providerAuthComplete: (input: JsonRec) => postJ("/api/v1/providers/auth/complete", input),
    providerAuthCancel: (input: JsonRec) => postJ("/api/v1/providers/auth/cancel", input),
    providerAuthLogout: (input: JsonRec) => postJ("/api/v1/providers/auth/logout", input),
    providerInstallCancel: (input: JsonRec) => postJ("/api/v1/providers/install/cancel", input),
    providerInstallDelete: (id: string) => delJ(`/api/v1/providers/install/${segment(id)}`),
    sourceControlGithubAccess: () => getJ("/api/v1/source-control/github/access"),
    sourceControlGithubSignInStart: (input: JsonRec) => postJ("/api/v1/source-control/github/signin/start", input),
    sourceControlGithubSignInWait: (input: JsonRec) => postJ("/api/v1/source-control/github/signin/wait", input),
    sourceControlGithubSignInCancel: (input: JsonRec) => postJ("/api/v1/source-control/github/signin/cancel", input),
    previewSessionsList: () => getJ("/api/v1/preview/sessions"),
    previewSessionCreate: (input: JsonRec) => postJ("/api/v1/preview/sessions", input),
    previewSessionPatch: (id: string, input: JsonRec) => patchJ(`/api/v1/preview/sessions/${segment(id)}`, input),
    previewSessionDelete: (id: string) => delJ(`/api/v1/preview/sessions/${segment(id)}`),
    previewSessionAction: (id: string, input: JsonRec) => postJ(`/api/v1/preview/sessions/${segment(id)}/action`, input),
    promoteSideChat: (threadId: string, sideId: string) => postJ(thread(threadId, `/side-chats/${segment(sideId)}/promote`), {}),
    previewProfilesClear: (input?: JsonRec) => postJ("/api/v1/preview/profiles/clear", input ?? {}),
    previewStatusReport: (input: JsonRec) => postJ("/api/v1/preview/status", input),
    serverProbe: () => getJ("/api/v1/server/probe"),
    serverClientError: (input: JsonRec) => postJ("/api/v1/server/client-error", input),
    serverProcessesHistory: (query?: FalqQuery) => getJ("/api/v1/server/processes/history", query),
    serverProcessesSignal: (input: JsonRec) => postJ("/api/v1/server/processes/signal", input),
    serverOtlpCheck: (input: JsonRec) => postJ("/api/v1/server/otlp/check", input),
    serverTelemetryTier: (input: JsonRec) => postJ("/api/v1/server/telemetry-tier", input),
    serverRuntimeModeLimits: () => getJ("/api/v1/server/runtime-mode-limits"),
    serverWrappedHistory: () => getJ("/api/v1/server/wrapped-history"),
    listModels: () => getJ("/api/v1/models"),
    mobileLatest: () => getJ("/api/v1/mobile/latest"),
    peerLinksListHttp: () => getJ("/api/v1/peer-links"),
    peerLinksLink: (input: JsonRec) => postJ("/api/v1/peer-links/link", input),
    peerLinksUnlink: (input: JsonRec) => postJ("/api/v1/peer-links/unlink", input),
    peerLinksPairClient: (input: JsonRec) => postJ("/api/v1/peer-links/pair-client", input),
    peerLinksPairLink: (input: JsonRec) => postJ("/api/v1/peer-links/pair-link", input),
    peerLinksThreadHistory: (peerId: string, threadId: string, query?: FalqQuery) => getJ(`/api/v1/peer-links/${segment(peerId)}/threads/${segment(threadId)}/history`, query),
    peerLinksThreadItem: (peerId: string, threadId: string, itemId: string) => getJ(`/api/v1/peer-links/${segment(peerId)}/threads/${segment(threadId)}/items/${segment(itemId)}`),
    devicesList: (query?: FalqQuery) => getJ("/api/v1/devices", query),
    devicesConfigure: (input: JsonRec) => postJ("/api/v1/devices/configure", input),
    devicesTestHost: (input: JsonRec) => postJ("/api/v1/devices/test-host", input),
    deviceOpen: (id: string, input: JsonRec) => postJ(`/api/v1/devices/${segment(id)}/open`, input),
    deviceClose: (id: string, input: JsonRec) => postJ(`/api/v1/devices/${segment(id)}/close`, input),
    deviceShutdown: (id: string, input: JsonRec) => postJ(`/api/v1/devices/${segment(id)}/shutdown`, input),
    deviceAction: (id: string, input: JsonRec) => postJ(`/api/v1/devices/${segment(id)}/action`, input),
    deviceDetail: (id: string, query?: FalqQuery) => getJ(`/api/v1/devices/${segment(id)}/detail`, query),
  };
}

export type FalqClient = ReturnType<typeof makeFalqClient>;
export const FALQ_BLOB_UPLOAD_PATH = "/api/v1/blobs/raw";
export const FALQ_BLOB_MAX_BYTES = 25 * 1024 * 1024;
export const FALQ_CHAT_THUMBNAIL_MAX_EDGE = 1600;

export const falqBlobHeaders = (input: { readonly name: string; readonly mimeType: string }) =>
  ({ "content-type": input.mimeType, "x-filename": encodeURIComponent(input.name) });

export const falqBlobPath = (id: string, options?: { readonly maxEdge?: number }) => {
  const base = `/api/v1/blobs/${segment(id)}/raw`;
  return options?.maxEdge !== undefined && Number.isFinite(options.maxEdge) && options.maxEdge > 0
    ? `${base}?max_edge=${Math.floor(options.maxEdge)}` : base;
};

export function falqBlobThumbnailUrl(url: string, maxEdge: number = FALQ_CHAT_THUMBNAIL_MAX_EDGE): string {
  if (!url || !Number.isFinite(maxEdge) || maxEdge <= 0 || url.startsWith("blob:") || url.startsWith("data:")) return url;
  try {
    const parsed = new URL(url, "http://falq.local");
    if (!/\/api\/v1\/blobs\/[^/]+\/raw$/.test(parsed.pathname) || parsed.searchParams.has("max_edge")) return url;
    parsed.searchParams.set("max_edge", String(Math.floor(maxEdge)));
    return url.startsWith("/") ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString();
  } catch { return url; }
}

export const falqWorkspaceRawPath = (project_id: string, input: InFolder & { readonly path: string }) =>
  falqHttpUrl(undefined, "/api/v1/workspace/raw", { project_id, ...input });

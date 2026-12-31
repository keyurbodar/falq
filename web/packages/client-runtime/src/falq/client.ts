/** Falq's HTTP API (`/api/v1/...`), typed. */
import { makeGeneratedFalqEndpoints } from "./generated/endpoints.generated.ts"; import * as Effect from "effect/Effect";
import { FalqRequestError, falqUnsupported, isMissingRoute } from "./errors.ts"; import { rawObj } from "./coerce.ts";
import { buildFalqRoutePath, interpolateFalqPath } from "./generated/client.generated.ts";
import { falqHttpUrl, type FalqQuery } from "./url.ts"; import * as Wire from "./wire.ts"; export interface FalqPreloadEntry {
readonly promise: Promise<{ readonly status: number; readonly ok: boolean; readonly json: unknown }>; readonly startedAtMs: number; }
export interface FalqPreloadRegistry { readonly tokenHash: string;
readonly consume: (pathWithQuery: string, tokenHash: string) => FalqPreloadEntry | null; }
export function hashFalqToken(token: string | null | undefined): string { let hash = 0x811c9dc5; const input = token ?? "";
for (let i = 0; i < input.length; i += 1) { hash ^= input.charCodeAt(i); hash = Math.imul(hash, 0x01000193); }
return (hash >>> 0).toString(16).padStart(8, "0"); }
function canonicalizeJson(value: unknown): string { if (value === null || typeof value !== "object") return JSON.stringify(value);
if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(",")}]`;
const entries = Object.entries(value as Record<string, unknown>)
.filter(([, v]) => v !== undefined)
.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`).join(",")}}`; }
interface CoalescePolicy { readonly coalesce: boolean; readonly ttlMs: number; readonly negative404TtlMs: number; }
const NO_COALESCE: CoalescePolicy = { coalesce: false, ttlMs: 0, negative404TtlMs: 0 };
const pr = (op: string) => buildFalqRoutePath("POST", "/api/v1/pull-requests/{op}", { op }); type JsonRec = Record<string, unknown>;
const READ_ONLY_GIT_POSTS = new Set(["/api/v1/git/refs", "/api/v1/git/upstream", "/api/v1/git/branches", "/api/v1/git/worktrees"]);
const NON_MUTATING_POST_EXACT = new Set([
"/api/v1/git/status", "/api/v1/git/refs", "/api/v1/git/upstream", "/api/v1/git/branches", "/api/v1/git/worktrees",
"/api/v1/git/log", "/api/v1/git/diff", "/api/v1/git/diff-file-contents", "/api/v1/git/file-at-ref", "/api/v1/git/branch-commits",
"/api/v1/threads/search", "/api/v1/source-control/discover", ...["list", "list-stats", "filter-options", "view", "summary", "detail", "preview", "checks", "activity", "thread-comments", "diff-file-contents", "files-viewed", "change-breakdown", "reviewer-candidates", "label-candidates", "linked-threads"].map(pr),
"/api/v1/mermaid/render", "/api/v1/markdown/render", "/api/v1/markdown/render-batch", ]);
const THREAD_ZERO_TTL_RE = /^\/api\/v1\/threads\/[^/]+\/(?:snapshot|history|turns\/[^/]+\/work)$/;
const THREAD_FAMILY_RE = /^\/api\/v1\/threads\/[^/]+\/family$/;
const PROJECT_FIVE_SEC_RE = /^\/api\/v1\/projects\/[^/]+\/workspace\/(?:metadata|markdown-outline|symbols|preview\/(?:document|pdf\/meta|parquet|binary-info))$/;
const PROJECT_NON_MUTATING_POST_RE = /^\/api\/v1\/projects\/[^/]+\/workspace\/(?:metadata\/batch|syntax)$/;
function readCoalescePolicy(method: string, pathname: string): CoalescePolicy { if (method === "GET") {
if (pathname === "/api/v1/health") return { coalesce: true, ttlMs: 10_000, negative404TtlMs: 0 };
if (pathname === "/api/v1/bootstrap" || THREAD_ZERO_TTL_RE.test(pathname)) return { coalesce: true, ttlMs: 0, negative404TtlMs: 0 };
if (THREAD_FAMILY_RE.test(pathname)) return { coalesce: true, ttlMs: 3_000, negative404TtlMs: 0 };
if (PROJECT_FIVE_SEC_RE.test(pathname)) return { coalesce: true, ttlMs: 5_000, negative404TtlMs: 0 };
if (pathname === "/api/v1/workspace/file") return { coalesce: true, ttlMs: 0, negative404TtlMs: 30_000 }; return NO_COALESCE; }
if (method === "POST") { if (pathname === "/api/v1/git/status") return { coalesce: true, ttlMs: 1_500, negative404TtlMs: 0 };
if (READ_ONLY_GIT_POSTS.has(pathname)) return { coalesce: true, ttlMs: 2_000, negative404TtlMs: 0 }; }
return NO_COALESCE; }
function invalidationPrefixesFor(method: string, pathname: string): ReadonlyArray<string> {
if (method === "GET" || (method === "POST" && (NON_MUTATING_POST_EXACT.has(pathname) || PROJECT_NON_MUTATING_POST_RE.test(pathname)))) return [];
if (pathname.startsWith("/api/v1/git/")) return ["/api/v1/git/"];
if (pathname.startsWith("/api/v1/workspace/file")) return ["/api/v1/workspace/file", "/api/v1/projects/"];
if (pathname.startsWith("/api/v1/threads/")) return ["/api/v1/threads/"];
if (pathname.startsWith("/api/v1/projects/")) return ["/api/v1/projects/", "/api/v1/workspace/file"]; return [pathname]; }
type CoalescerCacheEntry = | { readonly kind: "ok"; readonly path: string; readonly json: unknown; readonly expiresAtMs: number }
| { readonly kind: "error"; readonly path: string; readonly error: FalqRequestError; readonly expiresAtMs: number };
export interface FalqRequestCoalescerOptions { readonly maxEntries?: number; readonly now?: () => number; }
export class FalqRequestCoalescer { readonly #maxEntries: number; readonly #now: () => number;
readonly #cache = new Map<string, CoalescerCacheEntry>();
readonly #inflight = new Map<string, { readonly path: string; readonly promise: Promise<unknown> }>();
constructor(options: FalqRequestCoalescerOptions = {}) { this.#maxEntries = Math.max(1, options.maxEntries ?? 512);
this.#now = options.now ?? Date.now; }
get size(): number { return this.#cache.size; } clear(): void { this.#cache.clear(); this.#inflight.clear(); }
invalidate(prefix: string): void { if (!prefix) return;
for (const [k, e] of this.#cache) if (e.path.startsWith(prefix) || k.includes(prefix)) this.#cache.delete(k);
for (const [k, e] of this.#inflight) if (e.path.startsWith(prefix) || k.includes(prefix)) this.#inflight.delete(k); }
#getCached(key: string): CoalescerCacheEntry | undefined { const entry = this.#cache.get(key); if (entry === undefined) return undefined;
if (this.#now() >= entry.expiresAtMs) { this.#cache.delete(key); return undefined; } this.#cache.delete(key); this.#cache.set(key, entry);
return entry; }
#setCached(key: string, entry: CoalescerCacheEntry): void { if (this.#cache.has(key)) this.#cache.delete(key); this.#cache.set(key, entry);
while (this.#cache.size > this.#maxEntries) { const o = this.#cache.keys().next(); if (o.done) break; this.#cache.delete(o.value); } }
execute(
input: { readonly origin: string; readonly tokenHash: string; readonly method: string; readonly pathname: string; readonly pathWithQuery: string; readonly canonicalBody: string },
runFetch: () => Promise<unknown>, ): Promise<unknown> { const { origin, tokenHash, method, pathname, pathWithQuery, canonicalBody } = input;
const policy = readCoalescePolicy(method, pathname); const key = `${origin}|${tokenHash}|${method}|${pathWithQuery}|${canonicalBody}`;
if (policy.coalesce) { const cached = this.#getCached(key);
if (cached !== undefined) return cached.kind === "ok" ? Promise.resolve(cached.json) : Promise.reject(cached.error);
const existing = this.#inflight.get(key); if (existing !== undefined) return existing.promise; }
const start = (): Promise<unknown> => { if (method === "GET") {
const preloaded = (globalThis as { readonly __falqPreload?: FalqPreloadRegistry }).__falqPreload?.consume(pathWithQuery, tokenHash) ?? null;
if (preloaded !== null) { return preloaded.promise.then( (res) => { if (res.ok) return res.json;
const obj = res.json && typeof res.json === "object" ? (res.json as Record<string, unknown>) : null;
const code = typeof obj?.code === "string" && obj.code ? obj.code : `http_${res.status}`;
const message = (typeof obj?.message === "string" && obj.message) || (typeof obj?.detail === "string" && obj.detail) || `Falq answered with HTTP ${res.status}.`;
throw new FalqRequestError({ path: pathname, status: res.status, code, message }); }, (cause) => {
if (cause instanceof FalqRequestError) throw cause;
throw new FalqRequestError({ path: pathname, status: 0, code: "unreachable", message: "Could not reach the Falq server.", cause }); }, ); }
}
return runFetch(); }; if (!policy.coalesce) { const prefixes = invalidationPrefixesFor(method, pathname);
const inv = () => { for (const p of prefixes) this.invalidate(p); }; inv();
return start().then((r) => { inv(); return r; }, (e) => { inv(); throw e; }); }
const promise = start().then( (json) => { if (this.#inflight.get(key)?.promise === promise) { this.#inflight.delete(key);
if (policy.ttlMs > 0) this.#setCached(key, { kind: "ok", path: pathname, json, expiresAtMs: this.#now() + policy.ttlMs }); }
return json; }, (error) => { if (this.#inflight.get(key)?.promise === promise) { this.#inflight.delete(key);
if (policy.negative404TtlMs > 0 && error instanceof FalqRequestError && error.status === 404) {
this.#setCached(key, { kind: "error", path: pathname, error, expiresAtMs: this.#now() + policy.negative404TtlMs }); }
}
throw error; }, ); this.#inflight.set(key, { path: pathname, promise }); return promise; }
}
export const defaultFalqRequestCoalescer = new FalqRequestCoalescer();
const fetchScopedCoalescers = new WeakMap<typeof globalThis.fetch, FalqRequestCoalescer>();
function resolveCoalescer(options: FalqClientOptions): FalqRequestCoalescer { if (options.coalescer !== undefined) return options.coalescer;
if (options.fetch === undefined || options.fetch === globalThis.fetch) return defaultFalqRequestCoalescer;
let scoped = fetchScopedCoalescers.get(options.fetch);
if (scoped === undefined) fetchScopedCoalescers.set(options.fetch, (scoped = new FalqRequestCoalescer())); return scoped; }
function originOf(httpBaseUrl?: string): string {
if (httpBaseUrl) { try { return new URL(httpBaseUrl).origin; } catch { return httpBaseUrl.replace(/\/+$/, ""); } }
return typeof globalThis.location?.origin === "string" ? globalThis.location.origin : ""; }
export interface FalqClientOptions { readonly httpBaseUrl?: string; readonly token?: string | null; readonly fetch?: typeof globalThis.fetch; readonly coalescer?: FalqRequestCoalescer; }
interface RequestOptions { readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; readonly query?: FalqQuery; readonly json?: unknown; readonly body?: BodyInit; readonly headers?: Readonly<Record<string, string>>; }
export interface FalqThreadPatch { readonly title?: string; readonly model?: string; readonly harness?: string; readonly brief?: string;
readonly interaction_mode?: string; readonly runtime_mode?: string; readonly pinned?: boolean; readonly archived?: boolean;
readonly settled?: boolean; readonly snoozed_until_ms?: number; readonly unread?: boolean; readonly tags_json?: string;
readonly cwd?: string; readonly regenerate_title?: boolean; readonly last_visited_at_ms?: number;
readonly has_proposed_plan?: boolean; readonly model_options_json?: string; readonly goal_json?: string; }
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
export const FALQ_SNAPSHOT_TAIL = 80; const INLINE_SYNTAX_CACHE_LIMIT = 64;
const inlineSyntaxCache = new Map<string, Wire.FalqWorkspaceSyntaxTokens>();
const inlineSyntaxKey = (projectId: string, path: string, content: string) => `${projectId}:${path}:${content.length}:${content.slice(0, 64)}`;
export function cacheFalqInlineSyntax(projectId: string, path: string, content: string, syntax: Wire.FalqWorkspaceSyntaxTokens | null | undefined): void {
if (syntax == null || !syntax.ok || !syntax.supported || syntax.lines.length === 0) return;
const key = inlineSyntaxKey(projectId, path, content); inlineSyntaxCache.delete(key); inlineSyntaxCache.set(key, syntax);
while (inlineSyntaxCache.size > INLINE_SYNTAX_CACHE_LIMIT) { const o = inlineSyntaxCache.keys().next(); if (o.done) break; inlineSyntaxCache.delete(o.value); } }
export const getCachedFalqInlineSyntax = (projectId: string, path: string, content: string): Wire.FalqWorkspaceSyntaxTokens | null =>
inlineSyntaxCache.get(inlineSyntaxKey(projectId, path, content)) ?? null; const segment = encodeURIComponent;
function describeFailure(status: number, body: string): { code: string; message: string } {
if (body.length > 0 && body.charCodeAt(0) === 123) { try { const r = JSON.parse(body) as Record<string, unknown>; return {
code: typeof r.code === "string" ? r.code : `http_${status}`,
message: typeof r.message === "string" ? r.message : typeof r.detail === "string" ? r.detail : `Falq answered with HTTP ${status}.`, }; } catch { /* non-JSON proxy body */ }
}
return { code: `http_${status}`, message: `Falq answered with HTTP ${status}.` }; }
export function makeFalqClient(options: FalqClientOptions = {}) {
const authorization: Record<string, string> = options.token ? { authorization: `Bearer ${options.token}` } : {};
const coalescer = resolveCoalescer(options); const origin = originOf(options.httpBaseUrl); const tokenHash = hashFalqToken(options.token);
const fetchImpl = options.fetch ?? globalThis.fetch;
const doFetch = async (path: string, init: RequestOptions = {}, signal?: AbortSignal): Promise<Response> => { let response: Response; try {
response = await fetchImpl(falqHttpUrl(options.httpBaseUrl, path, init.query), { method: init.method ?? "GET",
headers: { ...authorization, ...(init.json === undefined ? {} : { "content-type": "application/json" }), ...init.headers }, ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : init.body !== undefined ? { body: init.body } : {}), ...(signal !== undefined ? { signal } : {}), }); } catch (cause) {
throw new FalqRequestError({ path, status: 0, code: "unreachable", message: "Could not reach the Falq server.", cause }); }
if (!response.ok) { const body = await response.text().catch(() => "");
throw new FalqRequestError({ path, status: response.status, ...describeFailure(response.status, body) }); }
return response; }; const toReqErr = (path: string) => (cause: unknown) =>
cause instanceof FalqRequestError ? cause : new FalqRequestError({ path, status: 0, code: "unreachable", message: "Could not reach the Falq server.", cause });
const send = (path: string, init?: RequestOptions) => Effect.tryPromise({ try: (signal) => doFetch(path, init, signal), catch: toReqErr(path) });
const request = <T>(parse: Wire.FalqParser<T>, path: string, init?: RequestOptions): Effect.Effect<T, FalqRequestError> =>
Effect.tryPromise({ try: async () => { const rawJson = await coalescer.execute(
{ origin, tokenHash, method: init?.method ?? "GET", pathname: path, pathWithQuery: falqHttpUrl(undefined, path, init?.query), canonicalBody: init?.json === undefined ? "" : canonicalizeJson(init.json) },
async () => { const response = await doFetch(path, init); try { return await response.json(); }
catch (cause) { throw new FalqRequestError({ path, status: response.status, code: "invalid_response", message: "Falq sent a reply this app cannot read.", cause }); } }, );
try { return Wire.decodeOrThrow(parse, rawJson); }
catch (cause) { throw new FalqRequestError({ path, status: 200, code: "invalid_response", message: "Falq sent a reply this app cannot read.", cause }); } },
catch: toReqErr(path), }); const accepted = <T extends { readonly ok: boolean; readonly error: string; readonly reason?: string }>(
parse: Wire.FalqParser<T>, path: string, init?: RequestOptions, ): Effect.Effect<T, FalqRequestError> =>
request(parse, path, init).pipe(Effect.flatMap((reply) =>
reply.ok ? Effect.succeed(reply) : Effect.fail(new FalqRequestError({
path, status: 200, code: "rejected", message: reply.error || "Falq rejected the request.", ...(typeof reply.reason === "string" && reply.reason !== "" ? { reason: reply.reason } : {}), })), ));
const optional = <A>(feature: string, asked: Effect.Effect<A, FalqRequestError>) =>
asked.pipe(Effect.catchIf(isMissingRoute, () => Effect.fail(falqUnsupported(feature))));
const thread = (id: string, rest = "") => `/api/v1/threads/${segment(id)}${rest}`; const git = (action: string) => `/api/v1/git/${action}`;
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
let nextRpcId = 1;
const parseRustHealth = (raw: unknown): Wire.FalqHealth => {
  const obj = rawObj(raw);
  if (obj.ok === true && (typeof obj.service === "string" || typeof obj.version === "string" || typeof obj.epoch === "string")) {
    return {
      status: "ok",
      engine: typeof obj.engine === "string" ? obj.engine : typeof obj.service === "string" ? obj.service : "falq",
      version: typeof obj.version === "string" ? obj.version : "",
      environment_id: typeof obj.environment_id === "string" ? obj.environment_id : "",
      hostname: typeof obj.hostname === "string" ? obj.hostname : "",
      os: typeof obj.os === "string" ? obj.os : "linux",
      ...(typeof obj.tailscale_peer === "boolean" ? { tailscale_peer: obj.tailscale_peer } : {}),
    };
  }
  return Wire.decodeOrThrow(Wire.parseFalqHealth, raw);
};
const health: Effect.Effect<Wire.FalqHealth, FalqRequestError> =
  request(parseRustHealth, "/api/v1/health").pipe(
    Effect.catchIf(isMissingRoute, () => request(parseRustHealth, "/health")),
  );
const probe: Effect.Effect<Record<string, unknown>, FalqRequestError> = request(rawObj, "/api/v1/probe");
const requestWsTicket = (useKind?: string): Effect.Effect<Record<string, unknown>, FalqRequestError> =>
  postJ(useKind ? `/api/auth/websocket-ticket/${segment(useKind)}` : "/api/auth/websocket-ticket");
const rpcCall = (
  method: string,
  params?: unknown,
  id?: number | string,
): Effect.Effect<unknown, FalqRequestError> =>
  request(rawObj, "/api/rpc", {
    method: "POST",
    json: { method, params: params ?? {}, id: id ?? nextRpcId++ },
  }).pipe(
    Effect.flatMap((envelope) => {
      if (envelope.error !== null && typeof envelope.error === "object") {
        const err = envelope.error as Record<string, unknown>;
        const code = typeof err.code === "string" && err.code !== ""
          ? err.code
          : typeof err.code === "number"
            ? `rpc_${err.code}`
            : "rpc_error";
        const message = typeof err.message === "string" && err.message !== ""
          ? err.message
          : typeof err.detail === "string" && err.detail !== ""
            ? err.detail
            : `Falq refused ${method}.`;
        const reason = typeof err.reason === "string" && err.reason !== "" ? err.reason : undefined;
        return Effect.fail(new FalqRequestError({
          path: "/api/rpc",
          status: 200,
          code,
          message,
          ...(reason !== undefined ? { reason } : {}),
        }));
      }
      return Effect.succeed("result" in envelope ? envelope.result : envelope);
    }),
  );
type ProjectPatch = { readonly name?: string; readonly root_path?: string; readonly default_model?: string; readonly default_harness?: string; readonly ui_meta_json?: string };
return { coalescer, route, ...makeGeneratedFalqEndpoints({ httpBaseUrl: options.httpBaseUrl, blobUploadPath: FALQ_BLOB_UPLOAD_PATH, blobHeaders: falqBlobHeaders, blobPath: falqBlobPath, segment, pr, thread, git, projWs, wsQ, send, request, accepted, optional, getJ, postJ, patchJ, putJ, delJ, okPost, okDel, gitPost, prAcc }), health, probe, requestWsTicket, rpcCall, }; }
export type FalqClient = ReturnType<typeof makeFalqClient>; export const FALQ_BLOB_UPLOAD_PATH = "/api/v1/blobs/raw";
export const FALQ_BLOB_MAX_BYTES = 25 * 1024 * 1024; export const FALQ_CHAT_THUMBNAIL_MAX_EDGE = 1600;
export const falqBlobHeaders = (input: { readonly name: string; readonly mimeType: string }) =>
({ "content-type": input.mimeType, "x-filename": encodeURIComponent(input.name) });
export const falqBlobPath = (id: string, options?: { readonly maxEdge?: number }) => { const base = `/api/v1/blobs/${segment(id)}/raw`;
return options?.maxEdge !== undefined && Number.isFinite(options.maxEdge) && options.maxEdge > 0
? `${base}?max_edge=${Math.floor(options.maxEdge)}` : base; };
export function falqBlobThumbnailUrl(url: string, maxEdge: number = FALQ_CHAT_THUMBNAIL_MAX_EDGE): string {
if (!url || !Number.isFinite(maxEdge) || maxEdge <= 0 || url.startsWith("blob:") || url.startsWith("data:")) return url; try {
const parsed = new URL(url, "http://falq.local");
if (!/\/api\/v1\/blobs\/[^/]+\/raw$/.test(parsed.pathname) || parsed.searchParams.has("max_edge")) return url;
parsed.searchParams.set("max_edge", String(Math.floor(maxEdge)));
return url.startsWith("/") ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString(); } catch { return url; }
}
export const falqWorkspaceRawPath = (project_id: string, input: InFolder & { readonly path: string }) =>
falqHttpUrl(undefined, "/api/v1/workspace/raw", { project_id, ...input });

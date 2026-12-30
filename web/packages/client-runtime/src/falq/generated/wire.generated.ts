// AUTO-GENERATED wire schema decoders & types for Falq Blood contracts.
// DO NOT EDIT BY HAND — regenerate with `node scripts/gen_ts_sdk.mjs`.
/**
 * The JSON shapes Falq's Blood server sends (`apps/falq/{types,api_web,ws}.blood` and
 * `pkg/store/store_rows.blood`). Fields that Blood gives a default are optional here, so a client
 * keeps decoding when the server grows or drops one.
 *
 * Pure TypeScript defensive decoders — zero `effect/Schema` overhead on hot WS/HTTP/bootstrap paths.
 */

const FAIL = Symbol("falq.wire.decode.fail");

function fail(): never {
  throw FAIL;
}

export type FalqParser<T> = (raw: unknown) => T;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function obj(raw: unknown): Record<string, unknown> {
  return isObj(raw) ? raw : fail();
}

function reqStr(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  return typeof v === "string" ? v : fail();
}

function reqNum(o: Record<string, unknown>, k: string): number {
  const v = o[k];
  return typeof v === "number" && !Number.isNaN(v) ? v : fail();
}

function reqBool(o: Record<string, unknown>, k: string): boolean {
  const v = o[k];
  return typeof v === "boolean" ? v : fail();
}

function str(o: Record<string, unknown>, k: string, fallback = ""): string {
  const v = o[k];
  if (v === undefined) return fallback;
  return typeof v === "string" ? v : fail();
}

function num(o: Record<string, unknown>, k: string, fallback = 0): number {
  const v = o[k];
  if (v === undefined) return fallback;
  return typeof v === "number" && !Number.isNaN(v) ? v : fail();
}

function flag(o: Record<string, unknown>, k: string, fallback = false): boolean {
  const v = o[k];
  if (v === undefined) return fallback;
  return typeof v === "boolean" ? v : fail();
}

function numOrStr(o: Record<string, unknown>, k: string, fallback: number | string = 0): number | string {
  const v = o[k];
  if (v === undefined) return fallback;
  if (typeof v === "string") return v;
  if (typeof v === "number" && !Number.isNaN(v)) return v;
  fail();
}

function arr<T>(o: Record<string, unknown>, k: string, item: (v: unknown) => T): ReadonlyArray<T> {
  const v = o[k];
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail();
  const out = new Array<T>(v.length);
  for (let i = 0; i < v.length; i += 1) out[i] = item(v[i]);
  return out;
}

function strArr(o: Record<string, unknown>, k: string): ReadonlyArray<string> {
  const v = o[k];
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail();
  for (let i = 0; i < v.length; i += 1) {
    if (typeof v[i] !== "string") fail();
  }
  return v as ReadonlyArray<string>;
}

function numArr(o: Record<string, unknown>, k: string): ReadonlyArray<number> {
  const v = o[k];
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail();
  for (let i = 0; i < v.length; i += 1) {
    if (typeof v[i] !== "number" || Number.isNaN(v[i])) fail();
  }
  return v as ReadonlyArray<number>;
}

function unknownArr(o: Record<string, unknown>, k: string): ReadonlyArray<unknown> {
  const v = o[k];
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail();
  return v;
}

function rec<T>(o: Record<string, unknown>, k: string, val: (v: unknown) => T): Readonly<Record<string, T>> {
  const v = o[k];
  if (v === undefined) return {};
  if (!isObj(v)) fail();
  const out: Record<string, T> = Object.create(null) as Record<string, T>;
  for (const key of Object.keys(v)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    out[key] = val(v[key]);
  }
  return out;
}

function strRec(o: Record<string, unknown>, k: string): Readonly<Record<string, string>> {
  const v = o[k];
  if (v === undefined) return {};
  if (!isObj(v)) fail();
  for (const key of Object.keys(v)) {
    if (typeof v[key] !== "string") fail();
  }
  return v as Readonly<Record<string, string>>;
}

function optNull<T>(o: Record<string, unknown>, k: string, parse: (v: unknown) => T): T | null | undefined {
  if (!(k in o) || o[k] === undefined) return undefined;
  if (o[k] === null) return null;
  return parse(o[k]);
}

export function tryDecode<T>(parse: FalqParser<T>, raw: unknown): T | null {
  try {
    return parse(raw);
  } catch (e) {
    if (e === FAIL) return null;
    throw e;
  }
}

export function decodeOrThrow<T>(parse: FalqParser<T>, raw: unknown): T {
  try {
    return parse(raw);
  } catch (e) {
    if (e === FAIL) throw new Error("Invalid Falq wire payload");
    throw e;
  }
}

const SKIP = Symbol("falq.wire.skip");
interface Field<T, Opt extends boolean = false> {
  readonly __t?: T;
  readonly __opt?: Opt;
  readonly run: (o: Record<string, unknown>, k: string) => unknown;
}
type ReqKeys<M> = { [K in keyof M]: M[K] extends Field<unknown, true> ? never : K }[keyof M];
type OptKeys<M> = { [K in keyof M]: M[K] extends Field<unknown, true> ? K : never }[keyof M];
type FieldT<F> = F extends Field<infer T, boolean> ? T : never;
type StructOut<M> = { readonly [K in ReqKeys<M>]: FieldT<M[K]> } & { readonly [K in OptKeys<M>]?: FieldT<M[K]> };
export type Parsed<P> = P extends FalqParser<infer T> ? T : never;

const fld = <T, Opt extends boolean = false>(run: (o: Record<string, unknown>, k: string) => unknown): Field<T, Opt> => ({ run });
function struct<M extends Record<string, Field<any, any>>>(specFn: () => M): FalqParser<StructOut<M>> {
  let entries: ReadonlyArray<readonly [string, Field<any, any>]> | null = null;
  return (raw: unknown) => {
    if (entries === null) entries = Object.entries(specFn());
    const o = obj(raw);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < entries.length; i += 1) {
      const [k, f] = entries[i]!;
      const v = f.run(o, k);
      if (v !== SKIP) out[k] = v;
    }
    return out as StructOut<M>;
  };
}

const RS = fld<string>((o, k) => reqStr(o, k));
const RN = fld<number>((o, k) => reqNum(o, k));
const RB = fld<boolean>((o, k) => reqBool(o, k));
const S = fld<string>((o, k) => str(o, k));
const Sd = (d: string) => fld<string>((o, k) => str(o, k, d));
const N = fld<number>((o, k) => num(o, k));
const Nd = (d: number) => fld<number>((o, k) => num(o, k, d));
const F = fld<boolean>((o, k) => flag(o, k));
const Fd = (d: boolean) => fld<boolean>((o, k) => flag(o, k, d));
const NS = fld<number | string>((o, k) => numOrStr(o, k));
const NSd = (d: number | string) => fld<number | string>((o, k) => numOrStr(o, k, d));
const SA = fld<ReadonlyArray<string>>((o, k) => strArr(o, k));
const NA = fld<ReadonlyArray<number>>((o, k) => numArr(o, k));
const UA = fld<ReadonlyArray<unknown>>((o, k) => unknownArr(o, k));
const SR = fld<Readonly<Record<string, string>>>((o, k) => strRec(o, k));
const U = fld<unknown>((o, k) => o[k]);
const A = <T>(p: FalqParser<T>) => fld<ReadonlyArray<T>>((o, k) => arr(o, k, p));
const R = <T>(p: FalqParser<T>) => fld<Readonly<Record<string, T>>>((o, k) => rec(o, k, p));
const P = <T>(p: FalqParser<T>) => fld<T>((o, k) => p(o[k]));
const NN = <T>(p: FalqParser<T>) => fld<T | null>((o, k) => optNull(o, k, p) ?? null);
const OS = fld<string, true>((o, k) => { const v = str(o, k); return v !== "" ? v : SKIP; });
const O_RS = fld<string, true>((o, k) => (o[k] !== undefined ? reqStr(o, k) : SKIP));
const O_RN = fld<number, true>((o, k) => (o[k] !== undefined ? reqNum(o, k) : SKIP));
const O_RB = fld<boolean, true>((o, k) => (o[k] !== undefined ? reqBool(o, k) : SKIP));
const O_S = fld<string, true>((o, k) => (o[k] !== undefined ? str(o, k) : SKIP));
const O_Sd = (d: string) => fld<string, true>((o, k) => (o[k] !== undefined ? str(o, k, d) : SKIP));
const O_N = fld<number, true>((o, k) => (o[k] !== undefined ? num(o, k) : SKIP));
const O_F = fld<boolean, true>((o, k) => (o[k] !== undefined ? flag(o, k) : SKIP));
const OSA = fld<ReadonlyArray<string>, true>((o, k) => (o[k] !== undefined ? strArr(o, k) : SKIP));
const OA = <T>(p: FalqParser<T>) => fld<ReadonlyArray<T>, true>((o, k) => (o[k] !== undefined ? arr(o, k, p) : SKIP));
const ON = <T>(p: FalqParser<T>) => fld<T | null, true>((o, k) => { const v = optNull(o, k, p); return v !== undefined ? v : SKIP; });
const FN = <T>(fn: (o: Record<string, unknown>, k: string) => T) => fld<T>((o, k) => fn(o, k));
const OFN = <T>(fn: (o: Record<string, unknown>, k: string) => T | typeof SKIP) => fld<T, true>((o, k) => fn(o, k));

// ---- Core entities ----

export const parseFalqProjectIdentity = struct(() => ({ canonical_key: S, provider: Sd("github"), host: Sd("github.com"), owner: S, name: S, web_url: S }));
export type FalqProjectIdentity = Parsed<typeof parseFalqProjectIdentity>;

export const parseFalqProject = struct(() => ({ id: RS, name: S, cwd: S, machine_id: Sd("local"), setup_script: S, created_at: N, updated_at: N, default_model: S, default_harness: S, repository_identity: ON(parseFalqProjectIdentity), ui_meta_json: OS }));
export type FalqProject = Parsed<typeof parseFalqProject>;

export interface FalqGoal {
  readonly objective: string; readonly status: string;
  readonly tokens_used?: number; readonly token_budget?: number | null; readonly time_used_seconds?: number;
  readonly checks?: number; readonly last_check?: string; readonly resume_on_wake?: boolean;
}
const pickKey = (o: Record<string, unknown>, ...keys: string[]) => { for (const k of keys) if (o[k] !== undefined) return o[k]; return undefined; };
const hasAnyKey = (o: Record<string, unknown>, ...keys: string[]) => keys.some((k) => k in o && o[k] !== undefined);
const optStrictNum = (v: unknown): number | undefined => v == null ? undefined : (typeof v === "number" && !Number.isNaN(v) ? v : fail());
const optStrictStr = (v: unknown): string | undefined => v == null ? undefined : (typeof v === "string" ? v : fail());
const optStrictBool = (v: unknown): boolean | undefined => v == null ? undefined : (typeof v === "boolean" ? v : fail());
export const parseFalqGoal: FalqParser<FalqGoal> = (raw) => {
  const o = obj(raw);
  const tokens_used = optStrictNum(pickKey(o, "tokens_used", "tokensUsed"));
  const tbRaw = hasAnyKey(o, "token_budget", "tokenBudget") ? pickKey(o, "token_budget", "tokenBudget") : undefined;
  const token_budget = tbRaw === undefined ? undefined : tbRaw === null ? null : optStrictNum(tbRaw);
  const time_used_seconds = optStrictNum(pickKey(o, "time_used_seconds", "timeUsedSeconds"));
  const checks = optStrictNum(o.checks);
  const last_check = optStrictStr(pickKey(o, "last_check", "lastCheck"));
  const resume_on_wake = optStrictBool(pickKey(o, "resume_on_wake", "resumeOnWake"));
  return {
    objective: reqStr(o, "objective"), status: str(o, "status", "active"),
    ...(tokens_used !== undefined ? { tokens_used } : {}),
    ...(token_budget !== undefined ? { token_budget } : {}),
    ...(time_used_seconds !== undefined ? { time_used_seconds } : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...(last_check !== undefined ? { last_check } : {}),
    ...(resume_on_wake !== undefined ? { resume_on_wake } : {}),
  };
};

export const parseFalqLimitRecovery = struct(() => ({ thread_id: S, run_id: RS, reset_at: RS, reset_at_ms: N, auto_resume: F, snooze: F, scheduled_routine_id: S, updated_at_ms: N }));
export type FalqLimitRecovery = Parsed<typeof parseFalqLimitRecovery>;

export const parseFalqLimitRecoveryReply = struct(() => ({ ok: Fd(true), thread_id: S, limit_recovery: NN(parseFalqLimitRecovery), error: S }));
export type FalqLimitRecoveryReply = Parsed<typeof parseFalqLimitRecoveryReply>;

export const parseFalqCompactionOverrideReply = struct(() => ({ ok: Fd(true), thread_id: S, overridden: Fd(true), status: Sd("interrupted"), error: S }));
export type FalqCompactionOverrideReply = Parsed<typeof parseFalqCompactionOverrideReply>;

export const parseFalqThread = struct(() => ({ id: RS, title: S, cwd: S, model: S, harness: S, machine_id: Sd("local"), interaction_mode: Sd("default"), runtime_mode: Sd("full-access"), status: S, brief: S, provider_session_ids_json: Sd("{}"), created_at: N, updated_at: N, pinned: F, archived: F, settled: F, snoozed_until_ms: N, unread: F, tags_json: Sd("[]"), last_visited_at_ms: O_RN, last_run_id: O_RS, last_run_status: O_RS, last_run_requested_at_ms: O_RN, last_run_completed_at_ms: O_RN, last_run_error: O_RS, has_proposed_plan: O_RB, model_options_json: O_Sd("{}"), goal_json: OFN((o) => (o.goal_json !== undefined ? o.goal_json === null ? "" : str(o, "goal_json") : SKIP)), last_read_seq: O_N, limit_recovery: ON(parseFalqLimitRecovery) }));
export type FalqThread = Parsed<typeof parseFalqThread>;

export const parseFalqMachine = struct(() => ({ id: RS, name: S, endpoint: S, status: S, enabled: Fd(true), updated_at: N }));
export type FalqMachine = Parsed<typeof parseFalqMachine>;

export const parseFalqModel = struct(() => ({ id: RS, provider: S, display_name: S, owned_by: S, context_length: N, reasoning_efforts: SA, default_effort: OS, current_effort: OS }));
export type FalqModel = Parsed<typeof parseFalqModel>;

export const parseFalqHarness = struct(() => ({ id: RS, driver: S, binary: S, installed: F, path: S }));
export type FalqHarness = Parsed<typeof parseFalqHarness>;

export const parseFalqCommand = struct(() => ({ id: RS, description: S, owner: S, path: OS, scope: OS }));
export type FalqCommand = Parsed<typeof parseFalqCommand>;

export const parseFalqHarnessCommand = struct(() => ({ name: FN((o) => { const n = str(o, "name") || str(o, "id"); return n === "" ? fail() : n; }), description: S, input_hint: OS }));
export type FalqHarnessCommand = Parsed<typeof parseFalqHarnessCommand>;

/** `relationship` is `fork`, `subagent` or empty for a thread that came from no other. */

export const parseFalqLineage = struct(() => ({ thread_id: RS, parent_thread_id: S, root_thread_id: S, relationship: S, is_side_chat: F, forked_from_turn_id: S, worktree_path: S, worktree_branch: S }));
export type FalqLineage = Parsed<typeof parseFalqLineage>;

export const parseFalqThreadPrLink = struct(() => ({ thread_id: S, host: Sd("github.com"), repository: S, number: N, url: S, repository_web_url: S, source: Sd("manual"), review_target: F, linked_at: S, linked_at_ms: N, snapshot: OFN((o) => (o.snapshot !== undefined ? o.snapshot : SKIP)), stack: OFN((o) => (o.stack !== undefined ? o.stack : SKIP)), watch: OFN((o) => (o.watch !== undefined ? o.watch : SKIP)), ended_watch: OFN((o) => (o.ended_watch !== undefined ? o.ended_watch : SKIP)), snapshot_json: O_RS, stack_json: O_RS, watch_json: O_RS, ended_watch_json: O_RS }));
export type FalqThreadPrLink = Parsed<typeof parseFalqThreadPrLink>;

export const parseFalqLocalServer = struct(() => ({ host: Sd("127.0.0.1"), port: N, url: S, process_name: S, pid: N, terminal_id: S, thread_id: S, source: S }));
export type FalqLocalServer = Parsed<typeof parseFalqLocalServer>;

export const parseFalqLocalServersReply = struct(() => ({ servers: A(parseFalqLocalServer), scanned_at_ms: N }));
export type FalqLocalServersReply = Parsed<typeof parseFalqLocalServersReply>;

export const parseFalqStopLocalServerReply = struct(() => ({ ok: RB, reason: S }));
export type FalqStopLocalServerReply = Parsed<typeof parseFalqStopLocalServerReply>;

export interface FalqBootstrapThread extends FalqThread { readonly lineage?: FalqLineage | null; }
export const parseFalqBootstrapThread: FalqParser<FalqBootstrapThread> = (raw) => {
  const o = obj(raw), thread = parseFalqThread(o), lineage = optNull(o, "lineage", parseFalqLineage);
  return lineage !== undefined ? { ...thread, lineage } : thread;
};

export const parseFalqHealth = struct(() => ({ status: S, engine: RS, version: S, environment_id: S, hostname: S, os: Sd("linux"), tailscale_peer: OFN((o) => (typeof o.tailscale_peer === "boolean" ? o.tailscale_peer : SKIP)) }));
export type FalqHealth = Parsed<typeof parseFalqHealth>;

export const parseFalqThreadReply = struct(() => ({ found: RB, thread: ON(parseFalqThread), events: A(struct(() => ({ id: RS, author: S, text: S, created_at: N }))) }));
export type FalqThreadReply = Parsed<typeof parseFalqThreadReply>;

export const parseFalqTurn = struct(() => ({ id: RS, thread_id: RS, op_id: S, phase: RS, prompt: S, pending_call_id: S, error_msg: S, created_at: N, updated_at: N }));
export type FalqTurn = Parsed<typeof parseFalqTurn>;

/** A card that waits for the user. `payload_json` holds what the event that announced it did. */

export const parseFalqPendingCard = struct(() => ({ thread_id: S, turn_id: S, call_id: RS, kind: RS, payload_json: Sd("{}"), created_at: N }));
export type FalqPendingCard = Parsed<typeof parseFalqPendingCard>;

export const parseFalqPendingTurns = struct(() => ({ turns: A(parseFalqTurn), pending_requests: A(parseFalqPendingCard) }));
export type FalqPendingTurns = Parsed<typeof parseFalqPendingTurns>;

/** One row of a turn's transcript. A message from before there was a timeline has no `turn_id`. */

export const parseFalqTurnItem = struct(() => ({ seq: RN, id: RS, thread_id: S, turn_id: S, kind: RS, call_id: S, name: S, content: S, meta_json: Sd("{}"), attachment_ids_json: Sd("[]"), created_at: N }));
export type FalqTurnItem = Parsed<typeof parseFalqTurnItem>;

export const parseFalqTimeline = struct(() => ({ items: A(parseFalqTurnItem), pending_requests: A(parseFalqPendingCard), next_after_seq: N }));
export type FalqTimeline = Parsed<typeof parseFalqTimeline>;

/** A follow-up that waits for the thread's turn to end. `attachments_json` lists blob ids. */

export const parseFalqQueuedMessage = struct(() => ({ id: RS, thread_id: S, position: N, content: S, attachments_json: Sd("[]"), model: S, harness: S, interaction_mode: S, runtime_mode: S, created_at: N, updated_at: N }));
export type FalqQueuedMessage = Parsed<typeof parseFalqQueuedMessage>;

export const parseFalqQueue = struct(() => ({ items: A(parseFalqQueuedMessage), held: F }));
export type FalqQueue = Parsed<typeof parseFalqQueue>;

export const parseFalqTodo = struct(() => ({ id: RS, content: S, status: S, priority: S, updated_at: N }));
export type FalqTodo = Parsed<typeof parseFalqTodo>;

export const parseFalqTodos = struct(() => ({ todos: A(parseFalqTodo) }));
export type FalqTodos = Parsed<typeof parseFalqTodos>;

const parseFalqFileStat = struct(() => ({ path: RS, old_path: S, additions: N, deletions: N, binary: F }));
type FalqFileStat = Parsed<typeof parseFalqFileStat>;

export const parseFalqDeferredTurnWork = struct(() => ({ turn_id: RS, first_seq: N, last_seq: N, tool_count: N, thinking_count: N, started_at: N, ended_at: N }));
export type FalqDeferredTurnWork = Parsed<typeof parseFalqDeferredTurnWork>;

const parseAttachmentRef = struct(() => ({ id: RS, mime_type: S, filename: S, size_bytes: N }));
const parseRecentTurnFile = struct(() => ({ turn_id: RS, ok: Fd(true), files: A(parseFalqFileStat) }));

export const parseFalqThreadSnapshot = struct(() => ({
  thread: ON(parseFalqThread), lineage: ON(parseFalqLineage), items: A(parseFalqTurnItem), has_more: F,
  oldest_seq: N, epoch: S, offset: N, pending_turns: A(parseFalqTurn), pending_requests: A(parseFalqPendingCard),
  queue: FN((o) => (o.queue === undefined ? { items: [], held: false } : parseFalqQueue(o.queue))),
  todos: A(parseFalqTodo), context_tokens: N, attachments: A(parseAttachmentRef), recent_turn_files: A(parseRecentTurnFile),
  deferred_turns: OA(parseFalqDeferredTurnWork), rev: N,
}));
export type FalqThreadSnapshot = Parsed<typeof parseFalqThreadSnapshot>;

export const parseFalqThreadHistoryReply = struct(() => ({
  items: A(parseFalqTurnItem), has_more: F, oldest_seq: N,
  next_cursor: ON((v) => (typeof v === "string" ? v : fail())),
  detached: O_RB, deferred_turns: OA(parseFalqDeferredTurnWork),
  attachments: A(parseAttachmentRef), recent_turn_files: A(parseRecentTurnFile),
}));
export type FalqThreadHistoryReply = Parsed<typeof parseFalqThreadHistoryReply>;

export const parseFalqThreadTurnWorkReply = struct(() => ({ turn_id: S, items: A(parseFalqTurnItem), has_more: F, attachments: A(parseAttachmentRef) }));
export type FalqThreadTurnWorkReply = Parsed<typeof parseFalqThreadTurnWorkReply>;

/** A delegated task; `task_id` is also the id of the thread that works on it. */

export const parseFalqSubagent = struct(() => ({ task_id: RS, parent_thread_id: S, prompt: S, status: Sd("running"), result_text: S, error_msg: S, harness: S, model: S, title: S }));
export type FalqSubagent = Parsed<typeof parseFalqSubagent>;

export const parseFalqSubagents = struct(() => ({ tasks: A(parseFalqSubagent) }));
export type FalqSubagents = Parsed<typeof parseFalqSubagents>;

export const parseFalqFamily = struct(() => ({ threads: A(struct(() => ({ thread: P(parseFalqThread), lineage: P(parseFalqLineage) }))) }));
export type FalqFamily = Parsed<typeof parseFalqFamily>;

const parseUsageTotals = struct(() => ({ input_tokens: N, output_tokens: N, cache_read_tokens: N, cost_usd: Sd("0") }));
type FalqUsageTotals = Parsed<typeof parseUsageTotals>;

export const parseFalqThreadUsage = struct(() => ({ thread_id: S, direct: P(parseUsageTotals), children: P(parseUsageTotals), total: P(parseUsageTotals), child_count: N }));
export type FalqThreadUsage = Parsed<typeof parseFalqThreadUsage>;

/** What fills the model's context window. */

export const parseFalqThreadContext = struct(() => ({ ok: RB, breakdown: OFN((o) => { const v = optNull(o, "breakdown", (bRaw) => { const b = obj(bRaw); return { model: str(b, "model"), context_window: num(b, "context_window"), total_tokens: num(b, "total_tokens"), usage_pct: num(b, "usage_pct"), buckets: unknownArr(b, "buckets"), }; }); return v !== undefined ? v : SKIP; }), error: S }));
export type FalqThreadContext = Parsed<typeof parseFalqThreadContext>;

export const parseFalqCompactReply = struct(() => ({ ok: RB, turn_id: S, error: S }));
export type FalqCompactReply = Parsed<typeof parseFalqCompactReply>;

export const parseFalqMergeBackReply = struct(() => ({ ok: RB, parent_thread_id: S, message: S, patch_applied: F, error: S }));
export type FalqMergeBackReply = Parsed<typeof parseFalqMergeBackReply>;

/** The result payload inside Blood's `BtwReply` (`apps/falq/side_chat.blood`). */

export const parseFalqBtwResult = struct(() => ({ answer: S, inject_text: S, status: S, error: S, input_tokens: N, output_tokens: N, cached_input_tokens: N, tool_calls: N }));
export type FalqBtwResult = Parsed<typeof parseFalqBtwResult>;

export const parseFalqBtwReply = struct(() => ({ ok: RB, topic_id: S, turn_id: S, pending: F, result: ON(parseFalqBtwResult), error: FN((o) => str(o, "error") || (optNull(o, "result", parseFalqBtwResult)?.error ?? "")) }));
export type FalqBtwReply = Parsed<typeof parseFalqBtwReply>;

export const parseFalqBtwTopics = struct(() => ({
  topics: A(struct(() => ({
    topic: P(struct(() => ({ id: RS, thread_id: S, title: S, created_at: N, updated_at: N }))),
    turns: A(struct(() => ({ id: RS, question: S, answer: S, status: S, error: S, inject_text: S }))),
  }))),
}));
export type FalqBtwTopics = Parsed<typeof parseFalqBtwTopics>;

export const parseFalqOk = struct(() => ({ ok: RB, error: S, reason: S }));
export type FalqOk = Parsed<typeof parseFalqOk>;

export interface FalqCreateThreadReply extends FalqOk {
  readonly thread?: FalqThread;
}

export const parseFalqCreateThreadReply: FalqParser<FalqCreateThreadReply> = (raw) => {
  const o = obj(raw);
  const ok = parseFalqOk(o);
  const thread = o.thread != null ? parseFalqThread(o.thread) : undefined;
  return thread === undefined ? ok : { ...ok, thread };
};

export const parseFalqSendReply = struct(() => ({ ok: RB, turn_id: S, deduplicated: F, phase: S, harness: S, error: S }));
export type FalqSendReply = Parsed<typeof parseFalqSendReply>;

/** `mode` is `steered` into the running turn, or `started` as one of its own. */

export const parseFalqPromoteReply = struct(() => ({ ok: RB, mode: S, error: S }));
export type FalqPromoteReply = Parsed<typeof parseFalqPromoteReply>;

export const parseFalqSteerReply = struct(() => ({ ok: RB, steered: F, turn_id: S, error: S }));
export type FalqSteerReply = Parsed<typeof parseFalqSteerReply>;

export const parseFalqThreadUpdateReply = struct(() => ({ ok: RB, thread: ON(parseFalqThread), error: S }));
export type FalqThreadUpdateReply = Parsed<typeof parseFalqThreadUpdateReply>;

export const parseFalqProjectUpdateReply = struct(() => ({ ok: RB, project: ON(parseFalqProject), error: S }));
export type FalqProjectUpdateReply = Parsed<typeof parseFalqProjectUpdateReply>;

/** A project Falq made or found, such as a new one or the scratch folder. */

export const parseFalqProjectReply = struct(() => ({ ok: RB, project: ON(parseFalqProject), scratch_workspace_root: S, error: S }));
export type FalqProjectReply = Parsed<typeof parseFalqProjectReply>;

export const parseFalqCloneReply = struct(() => ({ ok: RB, clone_id: S, path: S, error: S }));
export type FalqCloneReply = Parsed<typeof parseFalqCloneReply>;

/** `paths` start from the project's folder, or the worktree asked about. */

export const parseFalqIgnoredFiles = struct(() => ({ ok: RB, paths: SA, truncated: F, error: S }));
export type FalqIgnoredFiles = Parsed<typeof parseFalqIgnoredFiles>;

export const parseFalqPathMetadata = struct(() => ({ ok: RB, path: S, exists: F, is_dir: F, is_file: F, size_bytes: N, mtime_ms: N, error: S }));
export type FalqPathMetadata = Parsed<typeof parseFalqPathMetadata>;

export const parseFalqPathMetadataBatch = struct(() => ({ ok: RB, items: A(parseFalqPathMetadata), error: S }));
export type FalqPathMetadataBatch = Parsed<typeof parseFalqPathMetadataBatch>;

export const parseFalqStorageStats = struct(() => ({ total_bytes: N, reclaimable_bytes: N }));
export type FalqStorageStats = Parsed<typeof parseFalqStorageStats>;

/** A message a guest left on a shared thread. `status` is `pending`, `sent` or `dismissed`. */

export const parseFalqGuestMessage = struct(() => ({ id: RS, share_id: S, thread_id: S, author_name: S, content: S, status: Sd("pending"), created_at_ms: N }));
export type FalqGuestMessage = Parsed<typeof parseFalqGuestMessage>;

export const parseFalqGuestShare = struct(() => ({ share_id: RS, thread_id: S, label: S, allow_comments: Fd(true), created_at_ms: N, expires_at_ms: N, revoked: F }));
export type FalqGuestShare = Parsed<typeof parseFalqGuestShare>;

/** `token` opens the share; Falq keeps only its hash, so it is told this once. */

export const parseFalqGuestShareReply = struct(() => ({ ok: Fd(true), share: ON(parseFalqGuestShare), messages: A(parseFalqGuestMessage), token: S, url: S, error: S }));
export type FalqGuestShareReply = Parsed<typeof parseFalqGuestShareReply>;

export const parseFalqThreadList = struct(() => ({ threads: A(parseFalqThread) }));
export type FalqThreadList = Parsed<typeof parseFalqThreadList>;

const parseFalqThreadSearchMatch = struct(() => ({
  thread: P(parseFalqThread), matched_event_id: S, snippet: S, rank: N,
  source: OFN((o) => { const s = str(o, "source"); return s === "user" || s === "assistant" ? s : SKIP; }),
  message_created_at: OFN((o) => { const n = num(o, "message_created_at"); return n > 0 ? n : SKIP; }),
}));
export type FalqThreadSearchMatch = Parsed<typeof parseFalqThreadSearchMatch>;
export const parseFalqThreadSearchReply = struct(() => ({
  threads: A(parseFalqThread),
  matches: OFN((o) => (Array.isArray(o.matches) ? arr(o, "matches", parseFalqThreadSearchMatch) : SKIP)),
}));
export type FalqThreadSearchReply = Parsed<typeof parseFalqThreadSearchReply>;

export const parseFalqThreadEventMatch = struct(() => ({ event_id: S, item_id: OS, turn_id: OS, kind: OS, role: S, snippet: S, created_at: N, occurrence_count: OFN((o) => { const v = o.occurrence_count === undefined ? undefined : reqNum(o, "occurrence_count"); return v !== undefined ? v : SKIP; }), offsets: OFN((o) => { const v = o.offsets === undefined ? undefined : numArr(o, "offsets"); return v !== undefined ? v : SKIP; }) }));
export type FalqThreadEventMatch = Parsed<typeof parseFalqThreadEventMatch>;

export const parseFalqThreadEventSearchReply = struct(() => ({ matches: A(parseFalqThreadEventMatch) }));
export type FalqThreadEventSearchReply = Parsed<typeof parseFalqThreadEventSearchReply>;

export const parseFalqModelsReply = struct(() => ({ models: A(parseFalqModel) }));
export type FalqModelsReply = Parsed<typeof parseFalqModelsReply>;

export const parseFalqDiff = struct(() => ({ patch: S }));
export type FalqDiff = Parsed<typeof parseFalqDiff>;

export const parseFalqUndoReply = struct(() => ({ ok: RB, restored_files: N, error: S }));
export type FalqUndoReply = Parsed<typeof parseFalqUndoReply>;

export const parseFalqWorkspaceEntries = struct(() => ({ path: S, entries: A(struct(() => ({ name: S, path: RS, kind: RS, ignored: O_F }))), truncated: F }));
export type FalqWorkspaceEntries = Parsed<typeof parseFalqWorkspaceEntries>;
export interface FalqWorkspaceEntriesBatchItem extends FalqWorkspaceEntries { readonly ok: boolean; readonly error: string; }
export interface FalqWorkspaceEntriesBatch { readonly ok: boolean; readonly items: ReadonlyArray<FalqWorkspaceEntriesBatchItem>; readonly directories: ReadonlyArray<FalqWorkspaceEntries>; }
export const parseFalqWorkspaceEntriesBatch: FalqParser<FalqWorkspaceEntriesBatch> = (raw) => {
  const o = obj(raw), ok = o.ok !== undefined ? flag(o, "ok") : true;
  if (o.items !== undefined) {
    const items = arr(o, "items", (item) => { const io = obj(item); return { ...parseFalqWorkspaceEntries(io), ok: io.ok !== undefined ? flag(io, "ok") : true, error: str(io, "error") }; });
    return { ok, items, directories: items.filter((i) => i.ok) };
  }
  const directories = arr(o, "directories", parseFalqWorkspaceEntries);
  return { ok, items: directories.map((d) => ({ ...d, ok: true, error: "" })), directories };
};

export const parseFalqWorkspaceSearch = struct(() => ({ results: A(struct(() => ({ path: RS, score: N, positions: NA }))), truncated: F }));
export type FalqWorkspaceSearch = Parsed<typeof parseFalqWorkspaceSearch>;

export const parseFalqWorkspaceGrep = struct(() => ({ matches: A(struct(() => ({ path: RS, line: RN, column: Nd(1), snippet: S }))), truncated: F }));
export type FalqWorkspaceGrep = Parsed<typeof parseFalqWorkspaceGrep>;

export const parseFalqWorkspaceFile = struct(() => ({ ok: RB, path: S, content: S, size_bytes: N, is_binary: F, mime_type: S, truncated: F, revision: S, total_lines: N, start_line: N, end_line: N, syntax: ON(parseFalqWorkspaceSyntaxTokens), error: S }));
export type FalqWorkspaceFile = Parsed<typeof parseFalqWorkspaceFile>;

export const parseFalqWorkspaceFileLinesReply = struct(() => ({ ok: Fd(true), path: S, total_lines: N, start_line: N, end_line: N, lines: SA, size_bytes: N, has_more: F, query_matches: OFN((o) => { const v = o.query_matches === undefined ? undefined : numArr(o, "query_matches"); return v !== undefined ? v : SKIP; }), matches: OFN((o) => { const v = o.matches === undefined ? undefined : arr(o, "matches", (item) => { const m = obj(item); return { line: num(m, "line"), text: str(m, "text"), }; }); return v !== undefined ? v : SKIP; }), error: S }));
export type FalqWorkspaceFileLinesReply = Parsed<typeof parseFalqWorkspaceFileLinesReply>;

export const parseFalqMarkdownOutlineHeading = struct(() => ({ level: N, slug: S, text: S, start_line: N, end_line: N, byte_start: N, byte_end: N }));
export type FalqMarkdownOutlineHeading = Parsed<typeof parseFalqMarkdownOutlineHeading>;

export const parseFalqWorkspaceMarkdownOutline = struct(() => ({ path: S, title: S, total_bytes: N, total_lines: N, headings: A(parseFalqMarkdownOutlineHeading), headings_truncated: F }));
export type FalqWorkspaceMarkdownOutline = Parsed<typeof parseFalqWorkspaceMarkdownOutline>;
export const parseFalqMarkdownChunk = struct(() => ({ text: S, start_line: N, end_line: N, byte_start: N, byte_end: N }));
export type FalqMarkdownChunk = Parsed<typeof parseFalqMarkdownChunk>;
export const parseFalqMarkdownChunksReply = struct(() => ({ path: S, title: S, total_bytes: N, total_lines: N, headings: A(parseFalqMarkdownOutlineHeading), headings_truncated: F, frontmatter: S, definitions: S, chunks: A(parseFalqMarkdownChunk) }));
export type FalqMarkdownChunksReply = Parsed<typeof parseFalqMarkdownChunksReply>;
export const parseFalqMarkdownRenderReply = struct(() => ({ ok: FN((o) => (o.ok === undefined ? true : reqBool(o, "ok"))), html: S, title: S, excerpt: S }));
export type FalqMarkdownRenderReply = Parsed<typeof parseFalqMarkdownRenderReply>;
const parseFalqMarkdownRenderBatchItem = struct(() => ({ id: S, ok: Fd(true), html: S, title: S, excerpt: S, error: S }));
export type FalqMarkdownRenderBatchItem = Parsed<typeof parseFalqMarkdownRenderBatchItem>;
export const parseFalqMarkdownRenderBatchReply = struct(() => ({ ok: Fd(true), items: FN((o) => arr(o, Array.isArray(o.items) ? "items" : "results", parseFalqMarkdownRenderBatchItem)) }));
export type FalqMarkdownRenderBatchReply = Parsed<typeof parseFalqMarkdownRenderBatchReply>;
const parseFalqDocumentSearchHit = struct(() => ({ id: S, title: S, path: S, snippet: S, score: N, updated_at: N }));
export type FalqDocumentSearchHit = Parsed<typeof parseFalqDocumentSearchHit>;
export const parseFalqDocumentSearchReply = struct(() => ({ documents: FN((o) => arr(o, Array.isArray(o.documents) ? "documents" : "results", parseFalqDocumentSearchHit)) }));
export type FalqDocumentSearchReply = Parsed<typeof parseFalqDocumentSearchReply>;

// ---- Blood 0.0.23 Server Mermaid & Workspace Previews ----

export const parseFalqMermaidReply = struct(() => ({ ok: Fd(true), svg: S, error: S }));
export type FalqMermaidReply = Parsed<typeof parseFalqMermaidReply>;

const parseStringRows = (o: Record<string, unknown>, k: string) =>
  arr(o, k, (r) => (Array.isArray(r) ? r.map((c) => (typeof c === "string" ? c : String(c ?? ""))) : fail()));
const parseArchiveEntry = struct(() => ({
  name: FN((e) => str(e, "name") || str(e, "path")),
  path: FN((e) => str(e, "name") || str(e, "path")),
  size: N, compressed_size: N, is_dir: F, mtime_ms: N,
}));
export type FalqWorkspaceArchiveEntry = Parsed<typeof parseArchiveEntry>;
export const parseFalqWorkspaceArchivePreview = struct(() => ({ ok: Fd(true), path: S, format: S, entries: A(parseArchiveEntry), total_entries: N, total_uncompressed_bytes: N, truncated: F, error: S }));
export type FalqWorkspaceArchivePreview = Parsed<typeof parseFalqWorkspaceArchivePreview>;
export const parseFalqWorkspaceArchiveEntryPreview = struct(() => ({ ok: Fd(true), path: S, entry: S, mime: S, truncated: F, size_bytes: N, text: FN((o) => (typeof o.text === "string" ? o.text : null)), base64: FN((o) => (typeof o.base64 === "string" ? o.base64 : null)), error: S }));
export type FalqWorkspaceArchiveEntryPreview = Parsed<typeof parseFalqWorkspaceArchiveEntryPreview>;

export const parseFalqWorkspaceCsvPreview = struct(() => ({
  ok: Fd(true), path: S, delimiter: Sd(","), headers: SA,
  rows: FN((o) => parseStringRows(o, "rows")), offset: N,
  returned: FN((o) => num(o, "returned", parseStringRows(o, "rows").length)),
  has_more: FN((o) => flag(o, "has_more", flag(o, "truncated"))), total_bytes: N,
  total_rows: FN((o) => num(o, "total_rows", num(o, "offset") + num(o, "returned", parseStringRows(o, "rows").length))),
  truncated: FN((o) => flag(o, "truncated", flag(o, "has_more", flag(o, "truncated")))), error: S,
}));
export type FalqWorkspaceCsvPreview = Parsed<typeof parseFalqWorkspaceCsvPreview>;

export interface FalqSyntaxToken { readonly kind: string; readonly start: number; readonly end: number; }
export interface FalqWorkspaceSyntaxTokens { readonly ok: boolean; readonly lang: string; readonly supported: boolean; readonly kinds: ReadonlyArray<string>; readonly lines: ReadonlyArray<ReadonlyArray<FalqSyntaxToken>>; readonly error: string; }

const parseDocPage = struct(() => ({ title: S, html: S }));
export type FalqDocumentPreviewPage = Parsed<typeof parseDocPage>;
const parseDocSheet = struct(() => ({ name: S, headers: SA, rows: FN((s) => parseStringRows(s, "rows")), total_rows: FN((s) => num(s, "total_rows", parseStringRows(s, "rows").length)), truncated: F }));
export type FalqDocumentPreviewSheet = Parsed<typeof parseDocSheet>;
const parseDocToc = struct(() => ({ id: S, level: Nd(1), text: S }));
export type FalqDocumentPreviewTocItem = Parsed<typeof parseDocToc>;
export const parseFalqWorkspacePreviewDocument = struct(() => ({ ok: Fd(true), path: S, format: S, title: S, html: S, toc: A(parseDocToc), pages: A(parseDocPage), sheets: A(parseDocSheet), total_bytes: N, truncated: F, error: S }));
export type FalqWorkspacePreviewDocument = Parsed<typeof parseFalqWorkspacePreviewDocument>;

const parsePdfMatch = struct(() => ({ page: N, count: Nd(1), snippet: FN((m) => str(m, "excerpt") || str(m, "snippet")) }));
export type FalqPdfSearchMatch = Parsed<typeof parsePdfMatch>;
export const parseFalqWorkspacePreviewPdfMeta = struct(() => ({ ok: Fd(true), path: S, page_count: N, size_bytes: FN((o) => num(o, "size_bytes", num(o, "total_bytes"))), title: S, author: S, encrypted: F, matches: A(parsePdfMatch), error: S }));
export type FalqWorkspacePreviewPdfMeta = Parsed<typeof parseFalqWorkspacePreviewPdfMeta>;

const optStatStr = (o: Record<string, unknown>, k: string): string | null => o[k] == null ? null : (typeof o[k] === "string" ? o[k] : String(o[k]));
const optStatNum = (o: Record<string, unknown>, k: string): number | null => typeof o[k] === "number" && !Number.isNaN(o[k]) ? o[k] : null;
const parseParquetCol = struct(() => ({ name: S, physical_type: FN((c) => str(c, "physical_type") || str(c, "type")), logical_type: S, nullable: Fd(true), null_count: FN((c) => optStatNum(c, "null_count")), min_value: FN((c) => optStatStr(c, "min_value") ?? optStatStr(c, "min")), max_value: FN((c) => optStatStr(c, "max_value") ?? optStatStr(c, "max")), distinct_count: FN((c) => optStatNum(c, "distinct_count")) }));
export type FalqParquetColumn = Parsed<typeof parseParquetCol>;
const parseParquetRg = struct(() => ({ index: N, row_count: FN((g) => num(g, "row_count", num(g, "num_rows"))), total_byte_size: FN((g) => num(g, "total_byte_size", num(g, "uncompressed_bytes"))), compressed_bytes: N }));
export type FalqParquetRowGroup = Parsed<typeof parseParquetRg>;
export const parseFalqWorkspacePreviewParquet = struct(() => ({
  ok: Fd(true), path: S, row_count: FN((o) => num(o, "row_count", num(o, "num_rows"))),
  row_group_count: FN((o) => num(o, "row_group_count", typeof o.row_groups === "number" && !Number.isNaN(o.row_groups) ? o.row_groups : (Array.isArray(o.row_groups) ? o.row_groups.length : 0))),
  size_bytes: FN((o) => num(o, "size_bytes", num(o, "total_bytes"))), created_by: S, columns: A(parseParquetCol),
  row_groups: FN((o) => (Array.isArray(o.row_groups) ? arr(o, "row_groups", parseParquetRg) : [])), error: S,
}));
export type FalqWorkspacePreviewParquet = Parsed<typeof parseFalqWorkspacePreviewParquet>;

const parseBinSection = struct(() => ({ name: S, size: N, offset: N, address: FN((s) => (typeof s.address === "number" ? `0x${s.address.toString(16)}` : str(s, "address"))), flags: S }));
export type FalqBinarySection = Parsed<typeof parseBinSection>;
export const parseFalqWorkspacePreviewBinaryInfo = struct(() => ({
  ok: Fd(true), path: S, format: S, arch: FN((o) => str(o, "arch") || str(o, "architecture") || str(o, "machine")),
  bits: N, endian: S, file_type: FN((o) => str(o, "file_type") || str(o, "kind")),
  entry_point: FN((o) => (typeof o.entry_point === "number" ? `0x${o.entry_point.toString(16)}` : str(o, "entry_point"))),
  size_bytes: FN((o) => num(o, "size_bytes", num(o, "total_bytes"))), sections: A(parseBinSection),
  libraries: FN((o) => (Array.isArray(o.imports_or_needed) ? strArr(o, "imports_or_needed") : Array.isArray(o.libraries) ? strArr(o, "libraries") : Array.isArray(o.dynamic_libraries) ? strArr(o, "dynamic_libraries") : Array.isArray(o.imports) ? strArr(o, "imports") : [])),
  imports: SA, exports: SA, error: S,
}));
export type FalqWorkspacePreviewBinaryInfo = Parsed<typeof parseFalqWorkspacePreviewBinaryInfo>;

const parseWsSymbol = struct(() => ({ name: S, kind: Sd("symbol"), path: S, line: FN((s) => num(s, "line", num(s, "start_line", 1))), end_line: FN((s) => num(s, "end_line", num(s, "line", num(s, "start_line", 1)))), column: FN((s) => num(s, "col", num(s, "column"))), depth: N, container: S, signature: S }));
export type FalqWorkspaceSymbol = Parsed<typeof parseWsSymbol>;
export const parseFalqWorkspaceSymbolsReply = struct(() => ({ ok: Fd(true), path: S, symbols: A(parseWsSymbol), truncated: F, error: S }));
export type FalqWorkspaceSymbolsReply = Parsed<typeof parseFalqWorkspaceSymbolsReply>;

export const parseFalqWorkspaceSyntaxTokens: FalqParser<FalqWorkspaceSyntaxTokens> = (raw) => {
  const o = obj(raw), kinds = strArr(o, "kinds");
  return {
    ok: flag(o, "ok", true), lang: str(o, "lang"), supported: flag(o, "supported", str(o, "lang").length > 0), kinds,
    lines: arr(o, "lines", (lineRaw) => {
      if (!Array.isArray(lineRaw)) fail();
      return lineRaw.map((t) => Array.isArray(t)
        ? { kind: typeof t[2] === "number" && t[2] >= 0 && t[2] < kinds.length ? (kinds[t[2]] ?? "plain") : "plain", start: typeof t[0] === "number" ? t[0] : 0, end: typeof t[1] === "number" ? t[1] : (typeof t[0] === "number" ? t[0] : 0) }
        : { kind: str(obj(t), "kind"), start: num(obj(t), "start"), end: num(obj(t), "end") });
    }),
    error: str(o, "error"),
  };
};

export const parseFalqBrowse = struct(() => ({ path: S, parent: S, entries: A(struct(() => ({ name: S, path: RS, kind: Sd("dir"), is_git_repo: F }))), truncated: F }));
export type FalqBrowse = Parsed<typeof parseFalqBrowse>;

// ---- Git & PRs ----

export const parseFalqGitFileChange = struct(() => ({ path: RS, insertions: N, deletions: N, staged: F, unstaged: F, untracked: F, conflicted: F }));
export type FalqGitFileChange = Parsed<typeof parseFalqGitFileChange>;

export const parseFalqGitBranchChanges = struct(() => ({ base_ref: S, insertions: N, deletions: N }));
export type FalqGitBranchChanges = Parsed<typeof parseFalqGitBranchChanges>;

export const parseFalqGitPr = struct(() => ({ number: N, title: S, url: S, base_ref: S, head_ref: S, state: Sd("open"), is_draft: F, updated_at: S }));
export type FalqGitPr = Parsed<typeof parseFalqGitPr>;

const parseGitRichFields = struct(() => ({
  cwd: S, repo_root: S, branch: S, detached: F, head_oid: S, is_default_ref: F, has_primary_remote: F,
  provider_kind: S, provider_name: S, provider_base_url: S, upstream_ref: S, has_upstream: F,
  ahead: N, behind: N, ahead_of_default: N, operation_state: S, stash_count: N,
  staged_count: N, unstaged_count: N, untracked_count: N, conflicted_count: N, insertions: N, deletions: N,
  files_digest: S, files: A(parseFalqGitFileChange), branch_changes: ON(parseFalqGitBranchChanges), refs_revision: NSd(0), pr: ON(parseFalqGitPr),
}));
export type FalqGitRichFields = Parsed<typeof parseGitRichFields>;

const parseGitSummary = struct(() => ({ repo_root: S, branch: S, head_oid: S, changed_files: N }));
export type FalqGitStatus = FalqGitRichFields & { readonly ok: boolean; readonly summary?: Parsed<typeof parseGitSummary> | null; readonly rev: number; readonly error: string };
export const parseFalqGitStatus: FalqParser<FalqGitStatus> = (raw) => {
  const o = obj(raw), summary = optNull(o, "summary", parseGitSummary);
  return { ok: reqBool(o, "ok"), ...(summary !== undefined ? { summary } : {}), ...parseGitRichFields(o), rev: num(o, "rev"), error: str(o, "error") };
};

export const parseFalqGitRefs = struct(() => ({ ok: RB, refs: A(struct(() => ({ name: RS, is_current: F, is_remote: F, is_default: F, upstream_ref: S, worktree_path: S, is_at_repo_root: F }))), error: S }));
export type FalqGitRefs = Parsed<typeof parseFalqGitRefs>;

const parseGitCommit = struct(() => ({ hash: RS, author: S, date: S, subject: S }));
export const parseFalqGitBranchCommits = struct(() => ({ ok: RB, merge_base: S, commits: A(parseGitCommit), error: S }));
export type FalqGitBranchCommits = Parsed<typeof parseFalqGitBranchCommits>;

export const parseFalqGitPrCreateReply = struct(() => ({ ok: RB, error: S, number: N, title: S, url: S, base_ref: S, head_ref: S, state: Sd("open"), is_draft: F }));
export type FalqGitPrCreateReply = Parsed<typeof parseFalqGitPrCreateReply>;

const parseResolvedPrInfo = struct(() => ({ number: N, title: S, url: S, base_ref: S, head_ref: S, state: Sd("open"), is_draft: F, host: Sd("github.com"), repository: S }));
type FalqResolvedPrInfo = Parsed<typeof parseResolvedPrInfo>;

export const parseFalqGitPrResolveReply = struct(() => ({ ok: RB, error: S, reason: S, pull_request: ON(parseResolvedPrInfo) }));
export type FalqGitPrResolveReply = Parsed<typeof parseFalqGitPrResolveReply>;

export const parseFalqGitPrPrepareThreadReply = struct(() => ({ ok: RB, error: S, reason: S, branch: S, worktree_path: S, pull_request: ON(parseResolvedPrInfo) }));
export type FalqGitPrPrepareThreadReply = Parsed<typeof parseFalqGitPrPrepareThreadReply>;

export const parseFalqThreadPrLinksReply = struct(() => ({ ok: RB, error: S, reason: S, links: A(parseFalqThreadPrLink) }));
export type FalqThreadPrLinksReply = Parsed<typeof parseFalqThreadPrLinksReply>;

function makePrUnknownReplyParser<K extends string>(
  field: K,
): FalqParser<
  { readonly ok: boolean; readonly error: string; readonly reason: string } & {
    readonly [P in K]?: unknown;
  }
> {
  return (raw) => {
    const o = obj(raw);
    const out: Record<string, unknown> = {
      ok: reqBool(o, "ok"),
      error: str(o, "error"),
      reason: str(o, "reason"),
    };
    if (field in o && o[field] !== undefined) out[field] = o[field];
    return out as { readonly ok: boolean; readonly error: string; readonly reason: string } & {
      readonly [P in K]?: unknown;
    };
  };
}

export const parseFalqPrSummaryReply = makePrUnknownReplyParser("summary");
export const parseFalqPrDetailReply = makePrUnknownReplyParser("detail");
export const parseFalqPrPreviewReply = makePrUnknownReplyParser("preview");
export const parseFalqPrChecksReply = makePrUnknownReplyParser("checks");
export const parseFalqPrActivityReply = makePrUnknownReplyParser("activity");
export const parseFalqPrThreadCommentsReply = makePrUnknownReplyParser("result");
export const parseFalqPrChangeBreakdownReply = makePrUnknownReplyParser("breakdown");

export const parseFalqPrViewReply = struct(() => ({
  ok: RB, error: S, reason: S,
  summary: OFN((o) => (o.summary !== undefined ? o.summary : SKIP)),
  detail: OFN((o) => (o.detail !== undefined ? o.detail : SKIP)),
  preview: OFN((o) => (o.preview !== undefined ? o.preview : SKIP)),
  checks: OFN((o) => (o.checks !== undefined ? o.checks : SKIP)),
  activity: OFN((o) => (o.activity !== undefined ? o.activity : SKIP)),
  files_viewed: OFN((o) => (o.files_viewed === null ? null : o.files_viewed !== undefined ? unknownArr(o, "files_viewed") : SKIP)),
  files_viewed_truncated: O_RB,
}));
export type FalqPrViewReply = Parsed<typeof parseFalqPrViewReply>;

export const parseFalqPrDiffFileContentsReply = struct(() => ({ ok: RB, error: S, reason: S, old_contents: S, new_contents: S }));
export type FalqPrDiffFileContentsReply = Parsed<typeof parseFalqPrDiffFileContentsReply>;
export const parseFalqPrFilesViewedReply = struct(() => ({ ok: RB, error: S, reason: S, files: UA, truncated: F }));
export type FalqPrFilesViewedReply = Parsed<typeof parseFalqPrFilesViewedReply>;
export const parseFalqPrCandidatesReply = struct(() => ({ ok: RB, error: S, reason: S, candidates: UA, truncated: F }));
export type FalqPrCandidatesReply = Parsed<typeof parseFalqPrCandidatesReply>;
export const parseFalqPrLinkedThreadsReply = struct(() => ({ ok: RB, error: S, reason: S, thread_ids: SA }));
export type FalqPrLinkedThreadsReply = Parsed<typeof parseFalqPrLinkedThreadsReply>;
export const parseFalqSourceControlDiscoverReply = struct(() => ({ ok: RB, error: S, reason: S, providers: UA }));
export type FalqSourceControlDiscoverReply = Parsed<typeof parseFalqSourceControlDiscoverReply>;
export const parseFalqGitBranches = struct(() => ({ ok: RB, branches: A(struct(() => ({ name: RS, current: F }))), error: S }));
export type FalqGitBranches = Parsed<typeof parseFalqGitBranches>;
export const parseFalqGitLog = struct(() => ({ ok: RB, commits: A(parseGitCommit), error: S }));
export type FalqGitLog = Parsed<typeof parseFalqGitLog>;
export const parseFalqGitDiffFile = struct(() => ({ path: RS, previous_path: FN((o) => str(o, "previous_path") || str(o, "old_path")), change_type: FN((o) => str(o, "change_type") || str(o, "change") || str(o, "status")), additions: FN((o) => num(o, "additions") || num(o, "insertions")), deletions: N, binary: F }));
export type FalqGitDiffFile = Parsed<typeof parseFalqGitDiffFile>;
export const parseFalqGitDiff = struct(() => ({ ok: RB, patch: S, truncated: F, patch_hash: O_RS, files: OA(parseFalqGitDiffFile), error: S }));
export type FalqGitDiff = Parsed<typeof parseFalqGitDiff>;
const optNullableStr = (o: Record<string, unknown>, k: string): string | null => o[k] == null ? null : typeof o[k] === "string" ? o[k] : fail();
export const parseFalqGitDiffFileContentsReply = struct(() => ({ ok: RB, path: S, old_contents: FN((o) => optNullableStr(o, "old_contents")), new_contents: FN((o) => optNullableStr(o, "new_contents")), binary: F, error: S }));
export type FalqGitDiffFileContentsReply = Parsed<typeof parseFalqGitDiffFileContentsReply>;
export const parseFalqGitFile = struct(() => ({ ok: RB, content: S, error: S }));
export type FalqGitFile = Parsed<typeof parseFalqGitFile>;
export const parseFalqGitUpstream = struct(() => ({ ok: RB, status: ON(struct(() => ({ has_primary_remote: F, has_upstream: F, upstream_ref: S, ahead: N, behind: N }))), remote_branches: SA, error: S }));
export type FalqGitUpstream = Parsed<typeof parseFalqGitUpstream>;
export const parseFalqGitWorktrees = struct(() => ({ ok: RB, worktrees: A(struct(() => ({ path: RS, head: S, branch: S }))), error: S }));
export type FalqGitWorktrees = Parsed<typeof parseFalqGitWorktrees>;

export const parseFalqBlob = struct(() => ({ ok: RB, id: S, sha256: S, mime_type: S, size_bytes: N, url: S, error: S }));
export type FalqBlob = Parsed<typeof parseFalqBlob>;

export const parseFalqBlobFile = struct(() => ({ found: RB, meta: OFN((o) => { const v = optNull(o, "meta", (mRaw) => ({ filename: str(obj(mRaw), "filename") })); return v !== undefined ? v : SKIP; }) }));
export type FalqBlobFile = Parsed<typeof parseFalqBlobFile>;

export const parseFalqTerminal = struct(() => ({ id: RS, cwd: S, rows: Nd(24), cols: Nd(80), pid: N, has_running_subprocess: F, label: S, status: Sd("running"), exit_code: OFN((o) => { const v = optNull(o, "exit_code", (v) => typeof v === "number" && !Number.isNaN(v) ? v : fail(), ); return v !== undefined ? v : SKIP; }), exit_signal: OFN((o) => { const v = optNull(o, "exit_signal", (v) => typeof v === "string" || (typeof v === "number" && !Number.isNaN(v)) ? v : fail(), ); return v !== undefined ? v : SKIP; }) }));
export type FalqTerminal = Parsed<typeof parseFalqTerminal>;

export const parseFalqTerminals = struct(() => ({ terminals: A(parseFalqTerminal) }));
export type FalqTerminals = Parsed<typeof parseFalqTerminals>;

const parseHarnessCommandsRec = (
  o: Record<string, unknown>,
): Readonly<Record<string, ReadonlyArray<FalqHarnessCommand>>> | typeof SKIP =>
  o.harness_commands !== undefined
    ? rec(o, "harness_commands", (list): ReadonlyArray<FalqHarnessCommand> => (Array.isArray(list) ? list.map(parseFalqHarnessCommand) : fail()))
    : SKIP;

export const parseFalqBootstrap = struct(() => ({
  epoch: RS, server_time_ms: N, sequence: RN, hostname: S, os: S, version: S,
  projects: A(parseFalqProject), project_identities: R(parseFalqProjectIdentity),
  threads: A(parseFalqBootstrapThread), child_threads: A(parseFalqBootstrapThread),
  pending_turns: A(parseFalqTurn), pending_requests: A(parseFalqPendingCard),
  subagents: A(parseFalqSubagent), terminals: A(parseFalqTerminal), local_servers: A(parseFalqLocalServer),
  thread_branches: SR, branch_prs: R(parseFalqGitPr), project_t3_json: SR,
  extensions: OFN((o) => (o.extensions !== undefined ? o.extensions : SKIP)),
  thread_pull_requests: A(parseFalqThreadPrLink), waiting_thread_ids: SA,
  machines: A(parseFalqMachine), models: A(parseFalqModel), harnesses: A(parseFalqHarness), commands: A(parseFalqCommand),
  harness_commands: OFN(parseHarnessCommandsRec), scratch_workspace_root: S, projects_dir: S, environment_id: S,
  tailscale_peer: OFN((o) => (typeof o.tailscale_peer === "boolean" ? o.tailscale_peer : SKIP)),
  settings_json: OS,
}));
export type FalqBootstrap = Parsed<typeof parseFalqBootstrap>;

export const parseFalqHarnesses = struct(() => ({ harnesses: A(parseFalqHarness) }));
export type FalqHarnesses = Parsed<typeof parseFalqHarnesses>;
export const parseFalqMachineWorktreeReply = struct(() => ({ ok: F, output: S, path: S, branch: S, error: S }));
export type FalqMachineWorktreeReply = Parsed<typeof parseFalqMachineWorktreeReply>;
const parseMachineFsEntry = struct(() => ({ name: S, path: S, is_dir: F, size: N }));
export type FalqMachineFsEntry = Parsed<typeof parseMachineFsEntry>;
export const parseFalqMachineFsEntriesReply = struct(() => ({ ok: F, path: S, entries: A(parseMachineFsEntry), truncated: F, error: S }));
export type FalqMachineFsEntriesReply = Parsed<typeof parseFalqMachineFsEntriesReply>;
export const parseFalqHarnessProbe = struct(() => ({ ok: RB, version: S, models: A(parseFalqModel), error: S }));
export type FalqHarnessProbe = Parsed<typeof parseFalqHarnessProbe>;
export const parseFalqHarnessStatuses = struct(() => ({ harnesses: A(struct(() => ({ harness_id: RS, ok: F, error: S, probed_at_ms: N, version: S, commands: OA(parseFalqHarnessCommand) }))) }));
export type FalqHarnessStatuses = Parsed<typeof parseFalqHarnessStatuses>;

const parseCatalogEntry = struct(() => ({ harness_id: FN((h) => str(h, "harness_id") || reqStr(h, "id")), commands: A(parseFalqHarnessCommand), skills: A(parseFalqCommand) }));
export type FalqHarnessCatalogEntry = Parsed<typeof parseCatalogEntry>;
export const parseFalqHarnessCatalogSkill = struct(() => ({ name: FN((o) => { const n = str(o, "name") || str(o, "id"); return n === "" ? fail() : n; }), description: S, path: S, scope: S, source: S, kind: S, input_hint: OS }));
export type FalqHarnessCatalogSkill = Parsed<typeof parseFalqHarnessCatalogSkill>;
export const parseFalqHarnessCatalog = struct(() => ({ cwd: S, harnesses: A(parseCatalogEntry), commands: OA(parseFalqCommand), skills: OA(parseFalqHarnessCatalogSkill), harness_commands: OFN(parseHarnessCommandsRec) }));
export type FalqHarnessCatalog = Parsed<typeof parseFalqHarnessCatalog>;

export const parseFalqHarnessSessions = struct(() => ({ sessions: A(struct(() => ({ session_id: RS, cwd: S, title: S, updated_at: S }))), next_cursor: S }));
export type FalqHarnessSessions = Parsed<typeof parseFalqHarnessSessions>;
export const parseFalqHarnessSessionReply = struct(() => ({ ok: RB, session_id: S, thread_id: S, error: S }));
export type FalqHarnessSessionReply = Parsed<typeof parseFalqHarnessSessionReply>;

export interface FalqSecretRequestField {
  readonly name: string;
  readonly label?: string;
  readonly placeholder?: string;
  readonly secret?: boolean;
  readonly optional?: boolean;
}

export function parseFalqSecretRequestFields(
  raw: unknown,
): ReadonlyArray<FalqSecretRequestField> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const fields: Array<FalqSecretRequestField> = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isObj(item)) continue;
    const name = str(item, "name").trim();
    if (name === "") continue;
    const label = str(item, "label").trim();
    const placeholder = str(item, "placeholder");
    fields.push({
      name,
      ...(label !== "" ? { label } : {}),
      ...(placeholder !== "" ? { placeholder } : {}),
      ...(typeof item.secret === "boolean" ? { secret: item.secret } : {}),
      ...(typeof item.optional === "boolean" ? { optional: item.optional } : {}),
    });
  }
  return fields.length > 0 ? fields : undefined;
}

export const parseFalqMcpTools = struct(() => ({ tools: A(struct(() => ({ server: S, name: S }))), exposed_tools: A(struct(() => ({ server: S, name: S }))) }));
export type FalqMcpTools = Parsed<typeof parseFalqMcpTools>;

export type FalqMcpGatewaySignInState = "signed-in" | "signed-out" | "no-sign-in" | "unreachable";
export type FalqMcpGatewayUnavailableReason = "turned-off" | "labs-off" | "runs-locally" | "insecure-address";
const MCP_SIGN_IN = new Set(["signed-in", "signed-out", "no-sign-in", "unreachable"]);
const MCP_UNAVAIL = new Set(["turned-off", "labs-off", "runs-locally", "insecure-address"]);

const parseFalqMcpGatewayServer = struct(() => ({
  name: RS,
  summary: FN((o) => str(o, "summary") || str(o, "url")),
  sign_in: FN((o): FalqMcpGatewaySignInState => { const r = str(o, "sign_in") || str(o, "signIn"); return MCP_SIGN_IN.has(r) ? (r as FalqMcpGatewaySignInState) : o.signed_in === true ? "signed-in" : o.signed_in === false ? "signed-out" : "no-sign-in"; }),
  icon: OS,
  unavailable: OFN((o): FalqMcpGatewayUnavailableReason | typeof SKIP => { const r = str(o, "unavailable"); return MCP_UNAVAIL.has(r) ? (r as FalqMcpGatewayUnavailableReason) : SKIP; }),
  unreachable_reason: OFN((o): "untrusted-certificate" | typeof SKIP => ((str(o, "unreachable_reason") || str(o, "unreachableReason")) === "untrusted-certificate" ? "untrusted-certificate" : SKIP)),
}));
export type FalqMcpGatewayServer = Parsed<typeof parseFalqMcpGatewayServer>;
export const parseFalqMcpGateway = struct(() => ({ enabled: Fd(true), servers: A(parseFalqMcpGatewayServer), project_id: OFN((o) => { const p = str(o, "project_id") || str(o, "projectId"); return p ? p : SKIP; }) }));
export type FalqMcpGateway = Parsed<typeof parseFalqMcpGateway>;

export const parseFalqMcpOAuthStart = struct(() => ({
  ok: FN((o) => (typeof o.ok === "boolean" ? o.ok : (str(o, "authorize_url") || str(o, "authorization_url") || str(o, "authorizationUrl") || str(o, "signed_in_at") || str(o, "signedInAt")) !== "")),
  authorize_url: FN((o) => str(o, "authorize_url") || str(o, "authorization_url") || str(o, "authorizationUrl")),
  signed_in_at: OFN((o) => { const s = str(o, "signed_in_at") || str(o, "signedInAt"); return s ? s : SKIP; }),
  state: S, error: S,
}));
export type FalqMcpOAuthStart = Parsed<typeof parseFalqMcpOAuthStart>;
export const parseFalqMcpOAuthComplete = struct(() => ({ ok: Fd(true), signed_in_at: OFN((o) => { const s = str(o, "signed_in_at") || str(o, "signedInAt"); return s ? s : SKIP; }), error: S }));
export type FalqMcpOAuthComplete = Parsed<typeof parseFalqMcpOAuthComplete>;

export const parseFalqLinkAnswerReply = struct(() => ({ ok: RB, error: S, status: OS, linked_environment_id: OS, linked_label: OS, linked_access: OS, failure: OS }));
export type FalqLinkAnswerReply = Parsed<typeof parseFalqLinkAnswerReply>;
export const parseFalqHandoffAnswerReply = struct(() => ({ ok: RB, error: S, status: OS, accepted_environment_id: OS, accepted_label: OS, accepted_handoff_id: OS, failure: OS }));
export type FalqHandoffAnswerReply = Parsed<typeof parseFalqHandoffAnswerReply>;

export type FalqRegistryDistribution = "binary" | "npx" | "uvx";
export const parseFalqAcpRegistry = struct(() => ({
  agents: A(struct(() => ({
    id: RS, name: S, version: S, description: S, authors: SA, license: S, website: S, repository: S, icon: S,
    distribution: FN((a): FalqRegistryDistribution => a.distribution === undefined ? "npx" : a.distribution === "binary" || a.distribution === "npx" || a.distribution === "uvx" ? a.distribution : fail()),
    installed: F,
  }))),
}));
export type FalqAcpRegistry = Parsed<typeof parseFalqAcpRegistry>;

export interface FalqWebhookFilter { readonly path: string; readonly op: "equals" | "notEquals" | "startsWith" | "in" | "exists"; readonly value?: string | ReadonlyArray<string>; readonly values?: ReadonlyArray<string>; }
export interface FalqWebhookDedupe { readonly replayKey?: string; readonly coalesceKey?: string; readonly coalesceWindowSeconds?: number; }
export interface FalqWebhookSignature { readonly header: string; readonly encoding: "hex" | "base64"; readonly prefix: string; readonly secret?: string; readonly secretRef?: string; }

const parseJsonMaybe = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw;
  if (raw.trim() === "") return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
};
const optFinNum = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;
const optNonEmptyStr = (v: unknown): string | undefined => typeof v === "string" && v !== "" ? v : undefined;
const optBoolVal = (v: unknown): boolean | undefined => typeof v === "boolean" ? v : undefined;
const optOneOf = <T extends string>(v: unknown, allowed: ReadonlySet<string>): T | undefined => typeof v === "string" && allowed.has(v) ? (v as T) : undefined;

function parseWebhookFiltersField(raw: unknown): ReadonlyArray<FalqWebhookFilter> | undefined {
  const src = parseJsonMaybe(raw);
  if (!Array.isArray(src)) return undefined;
  return src.flatMap((item): ReadonlyArray<FalqWebhookFilter> => {
    if (!isObj(item)) return [];
    const path = str(item, "path"), op = str(item, "op");
    if (!path) return [];
    if (op === "exists") return [{ path, op }];
    if (op === "in") {
      const list = (Array.isArray(item.values) ? item.values : Array.isArray(item.value) ? item.value : []).filter((x): x is string => typeof x === "string");
      return [{ path, op, value: list, values: list }];
    }
    return op === "equals" || op === "notEquals" || op === "startsWith" ? [{ path, op, value: typeof item.value === "string" ? item.value : "" }] : [];
  });
}

function parseWebhookDedupeField(raw: unknown): FalqWebhookDedupe | undefined {
  const src = parseJsonMaybe(raw);
  if (!isObj(src)) return undefined;
  const replayKey = optNonEmptyStr(src.replayKey ?? src.replay_key);
  const coalesceKey = optNonEmptyStr(src.coalesceKey ?? src.coalesce_key);
  const coalesceWindowSeconds = optFinNum(src.coalesceWindowSeconds ?? src.coalesce_window_seconds);
  return replayKey === undefined && coalesceKey === undefined && coalesceWindowSeconds === undefined
    ? undefined
    : { ...(replayKey !== undefined ? { replayKey } : {}), ...(coalesceKey !== undefined ? { coalesceKey } : {}), ...(coalesceWindowSeconds !== undefined ? { coalesceWindowSeconds } : {}) };
}

function parseWebhookSignatureField(raw: unknown): FalqWebhookSignature | null | undefined {
  if (raw === undefined || raw === null) return raw;
  const src = parseJsonMaybe(raw);
  if (!isObj(src)) return undefined;
  const header = str(src, "header");
  if (!header) return null;
  const secret = optNonEmptyStr(src.secret), secretRef = optNonEmptyStr(src.secretRef ?? src.secret_ref);
  return { header, encoding: str(src, "encoding", "hex") === "base64" ? "base64" : "hex", prefix: str(src, "prefix"), ...(secret !== undefined ? { secret } : {}), ...(secretRef !== undefined ? { secretRef } : {}) };
}

const SCHED_TYPES = new Set(["interval", "fixed_time", "once", "cron", "webhook"]);
const SESS_MODES = new Set(["fresh", "reuse", "continue"]);
const MISSED_POLICIES = new Set(["skip", "run_once"]);
const NOTIFY_POLICIES = new Set(["always", "on_change", "condition_met"]);

export interface FalqRoutine {
  readonly id: string; readonly name: string; readonly schedule: string; readonly machine_id: string;
  readonly prompt: string; readonly last_hash: string; readonly enabled: boolean; readonly consecutive_failures: number;
  readonly updated_at: number; readonly watch_cmd: string; readonly thread_id: string; readonly timezone_offset_min: number; readonly last_output: string;
  readonly schedule_type?: "interval" | "fixed_time" | "once" | "cron" | "webhook";
  readonly interval_ms?: number; readonly everyMs?: number; readonly time_of_day?: string; readonly timeOfDay?: string;
  readonly weekdays?: ReadonlyArray<number>; readonly one_shot?: boolean; readonly run_at_ms?: number; readonly run_at?: string; readonly runAt?: string;
  readonly session_mode?: "fresh" | "reuse" | "continue"; readonly sessionMode?: "fresh" | "reuse" | "continue";
  readonly guard_command?: string; readonly guardCommand?: string; readonly missed_policy?: "skip" | "run_once"; readonly missedPolicy?: "skip" | "run_once";
  readonly max_failures?: number; readonly maxFailures?: number; readonly consecutiveFailures?: number;
  readonly breaker_open?: boolean; readonly breakerOpen?: boolean; readonly next_run_at?: string | null; readonly nextRunAt?: string | null;
  readonly notify_policy?: "always" | "on_change" | "condition_met"; readonly notifyPolicy?: "always" | "on_change" | "condition_met";
  readonly filters?: ReadonlyArray<FalqWebhookFilter>; readonly dedupe?: FalqWebhookDedupe; readonly maxDeliveryAgeMinutes?: number | null;
  readonly signature?: FalqWebhookSignature | null; readonly webhook_path?: string; readonly webhook_url?: string | null; readonly webhook_has_secret?: boolean;
}

export const parseFalqRoutine: FalqParser<FalqRoutine> = (raw) => {
  const o = obj(raw), wh = isObj(o.webhook) ? o.webhook : null;
  const schedule_type = optOneOf<NonNullable<FalqRoutine["schedule_type"]>>(pickKey(o, "schedule_type", "scheduleType"), SCHED_TYPES);
  const interval_ms = optFinNum(pickKey(o, "interval_ms", "everyMs", "every_ms"));
  const time_of_day = optNonEmptyStr(pickKey(o, "time_of_day", "timeOfDay"));
  const weekdays = Array.isArray(o.weekdays) ? o.weekdays.filter((d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6) : undefined;
  const one_shot = optBoolVal(pickKey(o, "one_shot", "oneShot"));
  const run_at_ms = optFinNum(pickKey(o, "run_at_ms", "runAtMs"));
  const run_at = optNonEmptyStr(pickKey(o, "run_at", "runAt"));
  const session_mode = optOneOf<NonNullable<FalqRoutine["session_mode"]>>(pickKey(o, "session_mode", "sessionMode"), SESS_MODES);
  const guard_command = optNonEmptyStr(pickKey(o, "guard_command", "guardCommand"));
  const missed_policy = optOneOf<NonNullable<FalqRoutine["missed_policy"]>>(pickKey(o, "missed_policy", "missedPolicy"), MISSED_POLICIES);
  const max_failures = optFinNum(pickKey(o, "max_failures", "maxFailures"));
  const breaker_open = optBoolVal(pickKey(o, "breaker_open", "breakerOpen"));
  const rawNext = hasAnyKey(o, "next_run_at", "nextRunAt") ? pickKey(o, "next_run_at", "nextRunAt") : undefined;
  const next_run_at = rawNext === null ? null : typeof rawNext === "string" ? rawNext : undefined;
  const notify_policy = optOneOf<NonNullable<FalqRoutine["notify_policy"]>>(pickKey(o, "notify_policy", "notifyPolicy"), NOTIFY_POLICIES);
  const filters = parseWebhookFiltersField(pickKey(o, "filters", "webhook_filters", "filters_json"));
  const dedupe = parseWebhookDedupeField(pickKey(o, "dedupe", "webhook_dedupe", "dedupe_json"));
  const rawMaxAge = hasAnyKey(o, "maxDeliveryAgeMinutes", "max_delivery_age_minutes", "webhook_max_delivery_age_minutes") ? pickKey(o, "maxDeliveryAgeMinutes", "max_delivery_age_minutes", "webhook_max_delivery_age_minutes") : undefined;
  const maxDeliveryAgeMinutes = rawMaxAge === null ? null : optFinNum(rawMaxAge);
  const signature = parseWebhookSignatureField(pickKey(o, "signature", "webhook_signature", "signature_json"));
  const webhook_path = optNonEmptyStr(pickKey(o, "webhook_path", "webhookPath")) ?? optNonEmptyStr(wh?.path);
  const rawWhUrl = pickKey(o, "webhook_url", "webhookUrl") ?? wh?.url;
  const webhook_url = rawWhUrl === null ? null : typeof rawWhUrl === "string" ? rawWhUrl : undefined;
  const webhook_has_secret = optBoolVal(pickKey(o, "webhook_has_secret", "webhookHasSecret") ?? wh?.hasSecret);
  return {
    id: reqStr(o, "id"), name: str(o, "name"), schedule: str(o, "schedule"), machine_id: str(o, "machine_id", "local"),
    prompt: str(o, "prompt"), last_hash: str(o, "last_hash"), enabled: flag(o, "enabled", true),
    consecutive_failures: optFinNum(pickKey(o, "consecutive_failures", "consecutiveFailures")) ?? 0,
    updated_at: num(o, "updated_at"), watch_cmd: str(o, "watch_cmd"), thread_id: str(o, "thread_id"),
    timezone_offset_min: num(o, "timezone_offset_min"), last_output: str(o, "last_output"),
    ...(schedule_type !== undefined ? { schedule_type } : {}), ...(interval_ms !== undefined ? { interval_ms } : {}),
    ...(time_of_day !== undefined ? { time_of_day } : {}), ...(weekdays !== undefined ? { weekdays } : {}),
    ...(one_shot !== undefined ? { one_shot } : {}), ...(run_at_ms !== undefined ? { run_at_ms } : {}),
    ...(run_at !== undefined ? { run_at } : {}), ...(session_mode !== undefined ? { session_mode } : {}),
    ...(guard_command !== undefined ? { guard_command } : {}), ...(missed_policy !== undefined ? { missed_policy } : {}),
    ...(max_failures !== undefined ? { max_failures } : {}), ...(breaker_open !== undefined ? { breaker_open } : {}),
    ...(next_run_at !== undefined ? { next_run_at } : {}), ...(notify_policy !== undefined ? { notify_policy } : {}),
    ...(filters !== undefined ? { filters } : {}), ...(dedupe !== undefined ? { dedupe } : {}),
    ...(maxDeliveryAgeMinutes !== undefined ? { maxDeliveryAgeMinutes } : {}), ...(signature !== undefined ? { signature } : {}),
    ...(webhook_path !== undefined ? { webhook_path } : {}), ...(webhook_url !== undefined ? { webhook_url } : {}),
    ...(webhook_has_secret !== undefined ? { webhook_has_secret } : {}),
  };
};
export const parseFalqRoutines = struct(() => ({ routines: A(parseFalqRoutine) }));
export type FalqRoutines = Parsed<typeof parseFalqRoutines>;

export const parseFalqWebhook = struct(() => ({
  id: RS, name: S, prompt: S, thread_id: FN((o) => str(o, "thread_id") || str(o, "threadId")), enabled: Fd(true), updated_at: N,
  path: OS,
  url: OFN((o) => (o.url === null ? null : typeof o.url === "string" ? o.url : SKIP)),
  has_secret: OFN((o) => { const v = optBoolVal(pickKey(o, "has_secret", "hasSecret")); return v !== undefined ? v : SKIP; }),
  filters: OFN((o) => parseWebhookFiltersField(pickKey(o, "filters", "webhook_filters", "filters_json")) ?? SKIP),
  dedupe: OFN((o) => parseWebhookDedupeField(pickKey(o, "dedupe", "webhook_dedupe", "dedupe_json")) ?? SKIP),
  maxDeliveryAgeMinutes: OFN((o) => { const r = hasAnyKey(o, "maxDeliveryAgeMinutes", "max_delivery_age_minutes") ? pickKey(o, "maxDeliveryAgeMinutes", "max_delivery_age_minutes") : undefined; return r === null ? null : (optFinNum(r) ?? SKIP); }),
  signature: OFN((o) => { const v = parseWebhookSignatureField(pickKey(o, "signature", "signature_json")); return v !== undefined ? v : SKIP; }),
}));
export type FalqWebhook = Parsed<typeof parseFalqWebhook>;
export const parseFalqWebhooks = struct(() => ({ webhooks: A(parseFalqWebhook) }));
export type FalqWebhooks = Parsed<typeof parseFalqWebhooks>;

// ---- Live WS Events ----

interface FalqUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly cost_micro_usd: number;
}

const NO_USAGE: FalqUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cost_micro_usd: 0,
};

function parseUsage(raw: unknown): FalqUsage {
  if (raw === undefined) return NO_USAGE;
  const o = obj(raw);
  return {
    input_tokens: num(o, "input_tokens"),
    output_tokens: num(o, "output_tokens"),
    cache_read_tokens: num(o, "cache_read_tokens"),
    cost_micro_usd: num(o, "cost_micro_usd"),
  };
}

const eventParsers = {
  // Channel events, sent before anything else a subscription gets.
  epoch_reset: (raw: unknown) => ({ epoch: str(obj(raw), "epoch") }),
  history_gap: struct(() => ({ after: N, resumes_at: N })),
  synchronized: struct(() => ({ offset: N, recovered: F })),
  // `thread:<id>`
  text_delta: (raw: unknown) => ({ text: str(obj(raw), "text") }),
  thinking_delta: (raw: unknown) => ({ text: str(obj(raw), "text") }),
  tool_output_delta: struct(() => ({ call_id: RS, name: S, chunk: S, is_stderr: F })),
  stream_reset: (raw: unknown) => {
    obj(raw);
    return {};
  },
  tool_started: struct(() => ({ call_id: RS, name: S, args_json: S })),
  /** `output` is what the tool answered the agent, absent when Falq could not keep it. */
  tool_finished: struct(() => ({ call_id: RS, name: S, output: S, blocked: F })),
  step_finished: struct(() => ({ step: N, tool_calls: N, usage: P(parseUsage), cumulative: P(parseUsage) })),
  turn_finished: struct(() => ({ steps: N, input_tokens: N, output_tokens: N, cache_read_tokens: N, cost_micro_usd: N })),
  confirm_requested: struct(() => ({ thread_id: OS, turn_id: OS, call_id: RS, tool: S, args_json: S, request_kind: OS })),
  turn_cancelled: (raw: unknown) => ({ steps: num(obj(raw), "steps") }),
  question_requested: struct(() => ({ thread_id: S, turn_id: S, call_id: RS, question: S, options: SA })),
  secret_requested: struct(() => ({ thread_id: S, turn_id: S, call_id: RS, key: S, prompt: S, url: OS, placeholder: OS, delivery: OS, fields: OFN((o) => { const v = parseFalqSecretRequestFields(o.fields); return v !== undefined ? v : SKIP; }) })),
  proposed_plan: struct(() => ({ thread_id: S, turn_id: S, plan_id: S, markdown: S, title: OS, open: Fd(false) })),
  link_requested: struct(() => ({ thread_id: S, turn_id: S, call_id: RS, url: OS, reason: S, environment_id: OS, label: OS, hint: OS, requested_access: OS })),
  handoff_requested: struct(() => ({ thread_id: S, turn_id: S, call_id: RS, environment_id: OS, label: OS, project_id: OS, continuation_prompt: OS })),
  mcp_sign_in_requested: struct(() => ({ thread_id: S, turn_id: S, call_id: S, server: RS, requested: Fd(true) })),
  card_resolved: (raw: unknown) => {
    const o = obj(raw);
    const outcomeRaw = o["outcome"];
    const outcome =
      typeof outcomeRaw === "object" && outcomeRaw !== null && !Array.isArray(outcomeRaw)
        ? (outcomeRaw as Record<string, unknown>)
        : undefined;
    const pick = (key: string) => str(o, key) || (outcome !== undefined ? str(outcome, key) : "");
    const status = pick("status");
    const linked_environment_id = pick("linked_environment_id");
    const linked_label = pick("linked_label");
    const linked_access = pick("linked_access");
    const accepted_environment_id = pick("accepted_environment_id");
    const accepted_label = pick("accepted_label");
    const accepted_handoff_id = pick("accepted_handoff_id");
    const failure = pick("failure");
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      call_id: reqStr(o, "call_id"),
      kind: str(o, "kind"),
      ...(status !== "" ? { status } : {}),
      ...(linked_environment_id !== "" ? { linked_environment_id } : {}),
      ...(linked_label !== "" ? { linked_label } : {}),
      ...(linked_access !== "" ? { linked_access } : {}),
      ...(accepted_environment_id !== "" ? { accepted_environment_id } : {}),
      ...(accepted_label !== "" ? { accepted_label } : {}),
      ...(accepted_handoff_id !== "" ? { accepted_handoff_id } : {}),
      ...(failure !== "" ? { failure } : {}),
    };
  },
  turn_steered: struct(() => ({ thread_id: S, turn_id: S, text: S, created_at: N })),
  compaction_started: struct(() => ({ thread_id: S, turn_id: S })),
  compaction_completed: struct(() => ({ thread_id: S, turn_id: S, summary: S, before_tokens: N, after_tokens: N, status: OS, overridden: O_F })),
  thread_limit_recovery_updated: struct(() => ({ thread_id: RS, limit_recovery: NN(parseFalqLimitRecovery) })),
  goal_updated: struct(() => ({ thread_id: S, goal: NN(parseFalqGoal) })),
  context_handoff: struct(() => ({ thread_id: S, turn_id: S, from_harness: S, from_model: S, to_harness: S, to_model: S, status: Sd("completed"), summary: S })),
  todo_updated: struct(() => ({ thread_id: S, todos: A(parseFalqTodo) })),
  queue_updated: struct(() => ({ thread_id: S, items: A(parseFalqQueuedMessage) })),
  queue_held: struct(() => ({ thread_id: S, held: F })),
  btw_delta: struct(() => ({ thread_id: S, topic_id: S, turn_id: S, delta: S })),
  btw_done: struct(() => ({ thread_id: S, topic_id: S, turn_id: S, status: S, answer: S, inject_text: S, error: S })),
  // `thread:<id>` and `app:events`
  turn_settled: struct(() => ({ turn_id: RS, thread_id: S, phase: RS, text: S, error: S, completed_at: N, has_proposed_plan: F, error_code: OS, reset_at: OS })),
  request_resolved: struct(() => ({ thread_id: S, turn_id: S, call_id: RS, kind: S })),
  // `app:events`
  thread_wait_changed: struct(() => ({ thread_id: RS, waiting: F })),
  thread_updated: struct(() => ({ thread: P(parseFalqThread), lineage: ON(parseFalqLineage), pull_requests: OA(parseFalqThreadPrLink) })),
  thread_removed: (raw: unknown) => ({ thread_id: reqStr(obj(raw), "thread_id") }),
  project_updated: (raw: unknown) => ({ project: parseFalqProject(obj(raw).project) }),
  project_removed: (raw: unknown) => ({ project_id: reqStr(obj(raw), "project_id") }),
  turn_started: struct(() => ({ turn_id: RS, thread_id: S, phase: S, prompt: S, created_at: N })),
  approval_pending: struct(() => ({ thread_id: RS, turn_id: S, call_id: RS, tool: S, request_kind: OS })),
  subagent_started: struct(() => ({ task_id: RS, parent_thread_id: S, prompt: S, harness: S, model: S, title: S })),
  subagent_progress: struct(() => ({ task_id: RS, parent_thread_id: S, progress: S })),
  subagent_finished: struct(() => ({ task_id: RS, parent_thread_id: S, status: Sd("completed"), result_text: S, error: S, harness: S, model: S, title: S })),
  vcs_status_changed: (raw: unknown) => {
    const o = obj(raw);
    return {
      project_id: str(o, "project_id"),
      changed_files: num(o, "changed_files"),
      ...parseGitRichFields(o),
    };
  },
  /** `workspace_id` is the project's id, and `kind` can be `rescan` for a whole folder. */
  workspace_changed: struct(() => ({ workspace_id: S, path: S, kind: S })),
  /** `status` is `started`, `output` with a `chunk`, `completed` or `failed`. */
  worktree_setup: struct(() => ({ project_id: S, path: S, terminal_id: S, thread_id: S, worktree_path: S, status: S, chunk: S, error: S })),
  /** `status` is `queued`, `cloning`, `completed` with a `project_id`, `failed` or `cancelled`. */
  project_clone_progress: struct(() => ({ clone_id: RS, url: S, status: S, path: S, project_id: S, error: S })),
  routine_fired: (raw: unknown) => ({ routine_id: reqStr(obj(raw), "routine_id") }),
  harness_updated: struct(() => ({ harness_id: RS, ok: F, commands: OA(parseFalqHarnessCommand) })),
  terminal_updated: struct(() => ({ terminal_id: RS, kind: S, cwd: S, pid: N, rows: N, cols: N, has_running_subprocess: F, label: S, exit_code: OFN((o) => { const v = optNull(o, "exit_code", (v) => typeof v === "number" && !Number.isNaN(v) ? v : fail(), ); return v !== undefined ? v : SKIP; }), exit_signal: OFN((o) => { const v = optNull(o, "exit_signal", (v) => typeof v === "string" || (typeof v === "number" && !Number.isNaN(v)) ? v : fail(), ); return v !== undefined ? v : SKIP; }) })),
  local_servers_updated: struct(() => ({ servers: A(parseFalqLocalServer), scanned_at_ms: N })),
  pull_request_refreshed: struct(() => ({ host: S, repository: S, number: N, kind: S, thread_ids: SA })),
  pr_checks_updated: struct(() => ({ host: Sd("github.com"), repository: S, number: N, state: S, status: S, conclusion: S, observedAt: OFN((o) => { const v = typeof o.observedAt === "number" && !Number.isNaN(o.observedAt) ? o.observedAt : undefined; return v !== undefined ? v : SKIP; }), workflowApprovalsRequired: OFN((o) => { const v = typeof o.workflowApprovalsRequired === "number" && !Number.isNaN(o.workflowApprovalsRequired) ? o.workflowApprovalsRequired : undefined; return v !== undefined ? v : SKIP; }), checks: OFN((o) => (o.checks !== undefined ? o.checks : SKIP)), thread_ids: SA })),
  machine_status_changed: struct(() => ({ machine_id: RS, status: S })),
  models_updated: parseFalqModelsReply,
  settings_updated: struct(() => ({ settings_json: Sd("{}") })),
  extensions_reloaded: struct(() => ({ epoch: N, reason: S, ext_id: S })),
  marks_updated: struct(() => ({ ext_id: S, kind: S, entity: S, name: S, deleted: F })),
  ext_kv_updated: struct(() => ({ ext_id: S, key: S, deleted: F })),
  thread_read: (raw: unknown) => parseFalqThreadReadEvent(raw),
  ext_ui_updated: (raw: unknown) => {
    const o = obj(raw);
    const decodedTree = o.tree !== undefined && isObj(o.tree) ? tryDecode(parseFalqLuaUiTree, o.tree) : null;
    return {
      ext_id: str(o, "ext_id") || str(o, "extId"),
      surface: str(o, "surface"),
      thread_id: str(o, "thread_id") || str(o, "threadId"),
      tree: decodedTree ?? parseFalqLuaUiTree({}),
      ...(o.document !== undefined
        ? { document: o.document }
        : o.tree !== undefined
          ? { document: o.tree }
          : {}),
    };
  },
  theme_updated: struct(() => ({ theme: FN((o) => str(o, "theme") || str(o, "theme_id") || str(o, "themeId") || str(o, "active_theme")), appearance: FN((o) => str(o, "appearance") || str(o, "mode") || str(o, "color_scheme")), name: O_S, tokens: OFN((o) => (o.tokens !== undefined ? o.tokens : SKIP)), light: OFN((o) => (o.light !== undefined ? o.light : SKIP)), dark: OFN((o) => (o.dark !== undefined ? o.dark : SKIP)) })),
  mode_open: struct(() => ({ mode_id: FN((o) => str(o, "mode_id") || str(o, "modeId") || str(o, "id")), path: S, params: FN((o) => isObj(o.params) ? o.params : {}) })),
  system_pressure_updated: (raw: unknown) => {
    const o = obj(raw);
    return { ...o };
  },
  routine_alert: struct(() => ({ id: FN((o) => str(o, "id") || str(o, "alert_id")), routine_id: FN((o) => str(o, "routine_id") || str(o, "routineId")), thread_id: FN((o) => str(o, "thread_id") || str(o, "threadId")), title: S, message: FN((o) => str(o, "message") || str(o, "body")), severity: Sd("info"), created_at_ms: N })),
  mcp_tools_changed: struct(() => ({ server: S, tools: UA })),
  mcp_reloaded: struct(() => ({ server: S, reason: S })),
  config_reloaded: struct(() => ({ reason: S, settings_json: S })),
  extensions_build_error: struct(() => ({ ext_id: FN((o) => str(o, "ext_id") || str(o, "extId") || str(o, "id")), message: FN((o) => str(o, "message") || str(o, "error")), file: S, line: N, column: N, timestamp_ms: N })),
  thread_issue_linked: struct(() => ({ thread_id: FN((o) => str(o, "thread_id") || str(o, "threadId")), issue_number: FN((o) => num(o, "issue_number") || num(o, "issueNumber") || num(o, "number")), repository: FN((o) => str(o, "repository") || str(o, "repo")), action: Sd("linked") })),
  provider_usage_limits_updated: (raw: unknown) => (isObj(raw) ? raw : {}),
  preview_event: struct(() => ({ action: S, session_id: FN((o) => str(o, "session_id") || str(o, "sessionId") || str(o, "id")), session: FN((o) => isObj(o.session) ? o.session : null), status: FN((o) => isObj(o.status) ? o.status : null), raw: FN((o) => o) })),
  peer_links_updated: struct(() => ({ action: S, peer_id: FN((o) => str(o, "peer_id") || str(o, "peerId") || str(o, "environment_id") || str(o, "environmentId")), thread_id: FN((o) => str(o, "thread_id") || str(o, "threadId")), raw: FN((o) => o) })),
  device_state_updated: struct(() => ({ action: S, device_id: FN((o) => str(o, "device_id") || str(o, "deviceId") || str(o, "id")), host_id: FN((o) => str(o, "host_id") || str(o, "hostId")), revision: Nd(0), raw: FN((o) => o) })),
  bg_task_killed: struct(() => ({ task_id: S, thread_id: S, command: S })),
  bg_task_still_running: struct(() => ({ task_id: S, thread_id: S, command: S, elapsed_ms: N })),
  in_turn_timer_fired: struct(() => ({ timer_id: S, thread_id: S, prompt: S })),
  in_turn_timer_scheduled: struct(() => ({ timer_id: S, thread_id: S, fire_at_ms: N, condition: S })),
  plugin_prefs_updated: struct(() => ({ plugin_id: FN((o) => str(o, "plugin_id") || str(o, "ext_id")), key: S, value_json: S })),
  pr_watch_triggered: struct(() => ({ thread_id: S, repository: S, number: N, state: S, summary: S })),
  schedule_created: struct(() => ({ id: S, thread_id: S, schedule: S, prompt: S })),
  thread_hibernated: struct(() => ({ thread_id: S, reason: S, hibernated_at_ms: N })),
  workflow_runs_changed: (raw: unknown) => {
    const o = obj(raw);
    const closed = arr(o, "closed", (item) => {
      const c = obj(item);
      return {
        runId: str(c, "runId") || str(c, "run_id"),
        name: str(c, "name"),
      };
    });
    const countsRaw = isObj(o.counts) ? o.counts : null;
    const counts =
      countsRaw !== null
        ? {
            needsYou:
              typeof countsRaw.needsYou === "number" && !Number.isNaN(countsRaw.needsYou)
                ? countsRaw.needsYou
                : num(countsRaw, "needs_you", 0),
            active: num(countsRaw, "active", 0),
            total: num(countsRaw, "total", 0),
          }
        : null;
    const unlistedRaw = isObj(o.unlisted) ? o.unlisted : null;
    const unlisted =
      unlistedRaw !== null
        ? {
            runs: num(unlistedRaw, "runs", 0),
            questions: num(unlistedRaw, "questions", 0),
          }
        : undefined;
    return {
      runs: unknownArr(o, "runs"),
      removed: strArr(o, "removed"),
      questions: unknownArr(o, "questions"),
      closed,
      counts,
      ...(unlisted !== undefined ? { unlisted } : {}),
    };
  },
  guest_message_added: struct(() => ({ id: S, share_id: FN((o) => str(o, "share_id") || str(o, "shareId")), thread_id: FN((o) => str(o, "thread_id") || str(o, "threadId")), author_name: FN((o) => str(o, "author_name") || str(o, "authorName")), body: FN((o) => str(o, "body") || str(o, "content")), status: Sd("pending"), created_at_ms: N })),
  ext_push_notice: struct(() => ({ ext_id: FN((o) => str(o, "ext_id") || str(o, "extId")), thread_id: FN((o) => str(o, "thread_id") || str(o, "threadId")), kind: Sd("ext_notice"), title: S, message: FN((o) => str(o, "message") || str(o, "body")), created_at_ms: N })),
  mcp_progress: struct(() => ({ server: S, token: FN((o) => str(o, "token") || str(o, "progressToken")), progress: Nd(0), total: Nd(0), message: S })),
  mcp_notification: struct(() => ({ server: S, method: S, level: Sd("info"), message: S, raw: FN((o) => o) })),
  phone_rpc_request: struct(() => ({ id: FN((o) => str(o, "id") || str(o, "request_id")), device_id: FN((o) => str(o, "device_id") || str(o, "deviceId")), tool: FN((o) => str(o, "tool") || str(o, "method")), args_json: FN((o) => str(o, "args_json") || (isObj(o.args) ? JSON.stringify(o.args) : "{}")), created_at_ms: N })),
  doc_updated: struct(() => ({ id: FN((o) => str(o, "id") || str(o, "doc_id")), title: S, action: Sd("updated"), updated_at_ms: N })),
  memory_updated: struct(() => ({ id: FN((o) => str(o, "id") || str(o, "key")), kind: Sd("memory"), action: Sd("updated"), updated_at_ms: N })),
  live_splice: (raw: unknown) => {
    const o = obj(raw);
    const rawOp = str(o, "op", "update");
    const op: "insert" | "update" | "move" | "remove" | "reset" =
      rawOp === "insert" ||
      rawOp === "update" ||
      rawOp === "move" ||
      rawOp === "remove" ||
      rawOp === "reset"
        ? rawOp
        : "update";
    return {
      view_id: num(o, "view_id", 0),
      epoch: num(o, "epoch", 1),
      seq: num(o, "seq", 0),
      op,
      row_id: str(o, "row_id"),
      index: num(o, "index", 0),
      old_index: num(o, "old_index", -1),
      payload_json: str(o, "payload_json", "{}"),
      total_rows: num(o, "total_rows", 0),
    };
  },
} as const;

type EventParsers = typeof eventParsers;
export type FalqEvent = {
  readonly [Name in keyof EventParsers]: {
    readonly event: Name;
    readonly data: ReturnType<EventParsers[Name]>;
  };
}[keyof EventParsers];

export interface FalqLuaUiNode {
  readonly kind: string;
  readonly id: string;
  readonly text: string;
  readonly label: string;
  readonly value: string;
  readonly tone: string;
  readonly lang: string;
  readonly action_id: string;
  readonly action_payload: string;
  readonly checked: boolean;
  readonly progress: number;
  readonly headers: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly children: ReadonlyArray<FalqLuaUiNode>;
}

export interface FalqLuaUiTree {
  readonly version: number;
  readonly ext_id: string;
  readonly surface: string;
  readonly title: string;
  readonly nodes: ReadonlyArray<FalqLuaUiNode>;
}

export const parseFalqThreadReadEvent = struct(() => ({ thread_id: S, last_read_seq: N, updated_at_ms: N }));
export type FalqThreadReadEvent = Parsed<typeof parseFalqThreadReadEvent>;

export const parseFalqDevicePresence = struct(() => ({ device_id: S, platform: Sd("web"), active_thread_id: S, focused: F, last_seen_ms: N }));
export type FalqDevicePresence = Parsed<typeof parseFalqDevicePresence>;

export const parseFalqPresenceReply = struct(() => ({ ok: Fd(true), devices: A(parseFalqDevicePresence) }));
export type FalqPresenceReply = Parsed<typeof parseFalqPresenceReply>;

export const parseFalqPairingTokenReply = struct(() => ({ ok: Fd(true), token: S, pair_uri: S, expires_at_ms: N }));
export type FalqPairingTokenReply = Parsed<typeof parseFalqPairingTokenReply>;

export const parseFalqPushDevice = struct(() => ({ device_id: S, platform: Sd("android"), kind: Sd("unifiedpush"), endpoint: S, label: S, created_at_ms: N, last_seen_ms: N }));
export type FalqPushDevice = Parsed<typeof parseFalqPushDevice>;

export const parseFalqPushDevicesReply = struct(() => ({ ok: Fd(true), devices: A(parseFalqPushDevice) }));
export type FalqPushDevicesReply = Parsed<typeof parseFalqPushDevicesReply>;

export function parseFalqLuaUiNode(raw: unknown, depth = 0): FalqLuaUiNode {
  const o = obj(raw);
  const rawRows = Array.isArray(o.rows) ? o.rows : [];
  const rows: Array<ReadonlyArray<string>> = rawRows.map((row) =>
    Array.isArray(row) ? row.map((cell) => (typeof cell === "string" ? cell : String(cell ?? ""))) : [],
  );
  const children = depth < 12 ? arr(o, "children", (c) => parseFalqLuaUiNode(c, depth + 1)) : [];
  return {
    kind: str(o, "kind", "empty"),
    id: str(o, "id"),
    text: str(o, "text"),
    label: str(o, "label"),
    value: str(o, "value"),
    tone: str(o, "tone", "neutral"),
    lang: str(o, "lang"),
    action_id: str(o, "action_id"),
    action_payload: str(o, "action_payload"),
    checked: flag(o, "checked"),
    progress: num(o, "progress"),
    headers: strArr(o, "headers"),
    rows,
    children,
  };
}

export function parseFalqLuaUiTree(raw: unknown): FalqLuaUiTree {
  const o = obj(raw);
  return {
    version: num(o, "version", 1),
    ext_id: str(o, "ext_id"),
    surface: str(o, "surface"),
    title: str(o, "title"),
    nodes: arr(o, "nodes", (n) => parseFalqLuaUiNode(n, 0)),
  };
}

export const parseFalqLuaUiActionReply = struct(() => ({ ok: Fd(true), tree: P(parseFalqLuaUiTree), toast: S }));
export type FalqLuaUiActionReply = Parsed<typeof parseFalqLuaUiActionReply>;

export type FalqExtensionEvent = Extract<
  FalqEvent,
  {
    readonly event:
      | "extensions_reloaded"
      | "marks_updated"
      | "ext_kv_updated"
      | "ext_ui_updated"
      | "theme_updated"
      | "mode_open"
      | "extensions_build_error"
      | "ext_push_notice";
  }
>;

export type FalqRoutineAlertEvent = Extract<FalqEvent, { readonly event: "routine_alert" }>["data"];
export type FalqGuestMessageAddedEvent = Extract<
  FalqEvent,
  { readonly event: "guest_message_added" }
>["data"];
export type FalqExtPushNoticeEvent = Extract<
  FalqEvent,
  { readonly event: "ext_push_notice" }
>["data"];
export type FalqWorkflowRunsChangedEvent = Extract<
  FalqEvent,
  { readonly event: "workflow_runs_changed" }
>["data"];
export type FalqExtensionBuildErrorEvent = Extract<
  FalqEvent,
  { readonly event: "extensions_build_error" }
>["data"];
export type FalqThreadIssueLinkEvent = Extract<
  FalqEvent,
  { readonly event: "thread_issue_linked" }
>["data"];
export type FalqLiveSpliceEvent = Extract<
  FalqEvent,
  { readonly event: "live_splice" }
>["data"];

export interface FalqHotSnapshotV1 {
  readonly v: 1;
  readonly savedAtMs: number;
  readonly httpBaseUrl: string;
  readonly environmentId: string;
  readonly epoch: string;
  readonly sequence: number;
  readonly projects: ReadonlyArray<FalqProject>;
  readonly threads: ReadonlyArray<FalqThread>;
  readonly threadBranches: Readonly<Record<string, string>>;
  readonly branchPrs: Readonly<Record<string, FalqGitPr>>;
  readonly activeThread: {
    readonly threadId: string;
    readonly snapshot: FalqThreadSnapshot;
  } | null;
  readonly extensions: unknown | null;
  readonly models?: ReadonlyArray<FalqModel>;
  readonly harnesses?: ReadonlyArray<FalqHarness>;
  readonly pending_turns?: ReadonlyArray<FalqTurn>;
  readonly pending_requests?: ReadonlyArray<FalqPendingCard>;
  readonly thread_pull_requests?: ReadonlyArray<FalqThreadPrLink>;
  readonly waiting_thread_ids?: ReadonlyArray<string>;
  readonly project_t3_json?: Readonly<Record<string, string>>;
}
export type FalqHotSnapshotPayload = FalqHotSnapshotV1;

const eventParserMap = new Map<string, (raw: unknown) => unknown>(Object.entries(eventParsers));

/** The typed event, or null for one this client does not know or cannot read. */
export function decodeFalqEvent(event: string, data: unknown): FalqEvent | null {
  const parse = eventParserMap.get(event);
  if (parse === undefined) return null;
  const decoded = tryDecode(parse, data ?? {});
  return decoded !== null ? ({ event, data: decoded } as FalqEvent) : null;
}

/** The object in a `*_json` field, empty when it holds none. */
export function readJsonRecord(json: string): Readonly<Record<string, unknown>> {
  if (json === "" || json === "{}") return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return isObj(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The texts in a `*_json` field, none when it holds no list of them. */
export function readJsonStrings(json: string): ReadonlyArray<string> {
  if (json === "" || json === "[]") return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    for (let i = 0; i < parsed.length; i += 1) {
      if (typeof parsed[i] !== "string") return [];
    }
    return parsed as ReadonlyArray<string>;
  } catch {
    return [];
  }
}

export const FALQ_APP_CHANNEL = "app:events";
export const falqThreadChannel = (threadId: string) => `thread:${threadId}`;

/**
 * The thread of a turn, for events that name none. Turn ids are `turn:<thread>:<op>` and both parts
 * can hold colons, so only a known thread tells where one ends.
 */
export function threadIdOfTurn(turnId: string, isThread: (id: string) => boolean): string | null {
  const start = "turn:".length;
  if (!turnId.startsWith("turn:")) return null;
  for (let end = turnId.lastIndexOf(":"); end > start; end = turnId.lastIndexOf(":", end - 1)) {
    const id = turnId.slice(start, end);
    if (isThread(id)) return id;
  }
  return null;
}

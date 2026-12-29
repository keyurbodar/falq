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

// ---- Core entities ----

export interface FalqProjectIdentity {
  readonly canonical_key: string;
  readonly provider: string;
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly web_url: string;
}

export const parseFalqProjectIdentity: FalqParser<FalqProjectIdentity> = (raw) => {
  const o = obj(raw);
  return {
    canonical_key: str(o, "canonical_key"),
    provider: str(o, "provider", "github"),
    host: str(o, "host", "github.com"),
    owner: str(o, "owner"),
    name: str(o, "name"),
    web_url: str(o, "web_url"),
  };
};

export interface FalqProject {
  readonly id: string;
  readonly name: string;
  readonly cwd: string;
  readonly machine_id: string;
  readonly setup_script: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly default_model: string;
  /** The agent its new threads start with; empty for Falq's own. */
  readonly default_harness: string;
  readonly repository_identity?: FalqProjectIdentity | null;
  readonly ui_meta_json?: string;
}

export const parseFalqProject: FalqParser<FalqProject> = (raw) => {
  const o = obj(raw);
  const repository_identity = optNull(o, "repository_identity", parseFalqProjectIdentity);
  const ui_meta_json = str(o, "ui_meta_json");
  return {
    id: reqStr(o, "id"),
    name: str(o, "name"),
    cwd: str(o, "cwd"),
    machine_id: str(o, "machine_id", "local"),
    setup_script: str(o, "setup_script"),
    created_at: num(o, "created_at"),
    updated_at: num(o, "updated_at"),
    default_model: str(o, "default_model"),
    default_harness: str(o, "default_harness"),
    ...(repository_identity !== undefined ? { repository_identity } : {}),
    ...(ui_meta_json !== "" ? { ui_meta_json } : {}),
  };
};

export interface FalqGoal {
  readonly objective: string;
  readonly status: string;
  readonly tokens_used?: number;
  readonly token_budget?: number | null;
  readonly time_used_seconds?: number;
  readonly checks?: number;
  readonly last_check?: string;
  readonly resume_on_wake?: boolean;
}

export const parseFalqGoal: FalqParser<FalqGoal> = (raw) => {
  const o = obj(raw);
  const objective = reqStr(o, "objective");
  const status = str(o, "status", "active");
  const readOptNum = (snake: string, camel: string): number | undefined => {
    const v = o[snake] !== undefined ? o[snake] : o[camel];
    if (v === undefined || v === null) return undefined;
    return typeof v === "number" && !Number.isNaN(v) ? v : fail();
  };
  const readOptNullableNum = (snake: string, camel: string): number | null | undefined => {
    const hasSnake = snake in o && o[snake] !== undefined;
    const hasCamel = camel in o && o[camel] !== undefined;
    if (!hasSnake && !hasCamel) return undefined;
    const v = hasSnake ? o[snake] : o[camel];
    if (v === null) return null;
    return typeof v === "number" && !Number.isNaN(v) ? v : fail();
  };
  const readOptStr = (snake: string, camel: string): string | undefined => {
    const v = o[snake] !== undefined ? o[snake] : o[camel];
    if (v === undefined || v === null) return undefined;
    return typeof v === "string" ? v : fail();
  };
  const readOptBool = (snake: string, camel: string): boolean | undefined => {
    const v = o[snake] !== undefined ? o[snake] : o[camel];
    if (v === undefined || v === null) return undefined;
    return typeof v === "boolean" ? v : fail();
  };
  const tokens_used = readOptNum("tokens_used", "tokensUsed");
  const token_budget = readOptNullableNum("token_budget", "tokenBudget");
  const time_used_seconds = readOptNum("time_used_seconds", "timeUsedSeconds");
  const checks = readOptNum("checks", "checks");
  const last_check = readOptStr("last_check", "lastCheck");
  const resume_on_wake = readOptBool("resume_on_wake", "resumeOnWake");
  return {
    objective,
    status,
    ...(tokens_used !== undefined ? { tokens_used } : {}),
    ...(token_budget !== undefined ? { token_budget } : {}),
    ...(time_used_seconds !== undefined ? { time_used_seconds } : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...(last_check !== undefined ? { last_check } : {}),
    ...(resume_on_wake !== undefined ? { resume_on_wake } : {}),
  };
};

export interface FalqThread {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly model: string;
  readonly harness: string;
  readonly machine_id: string;
  readonly interaction_mode: string;
  readonly runtime_mode: string;
  readonly status: string;
  readonly brief: string;
  readonly provider_session_ids_json: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly pinned: boolean;
  readonly archived: boolean;
  readonly settled: boolean;
  readonly snoozed_until_ms: number;
  readonly unread: boolean;
  readonly tags_json: string;
  readonly last_visited_at_ms?: number;
  readonly last_run_id?: string;
  readonly last_run_status?: string;
  readonly last_run_requested_at_ms?: number;
  readonly last_run_completed_at_ms?: number;
  readonly last_run_error?: string;
  readonly has_proposed_plan?: boolean;
  readonly model_options_json?: string;
  readonly goal_json?: string;
  readonly last_read_seq?: number;
  readonly limit_recovery?: FalqLimitRecovery | null;
}

export interface FalqLimitRecovery {
  readonly thread_id: string;
  readonly run_id: string;
  readonly reset_at: string;
  readonly reset_at_ms: number;
  readonly auto_resume: boolean;
  readonly snooze: boolean;
  readonly scheduled_routine_id: string;
  readonly updated_at_ms: number;
}

export const parseFalqLimitRecovery: FalqParser<FalqLimitRecovery> = (raw) => {
  const o = obj(raw);
  return {
    thread_id: str(o, "thread_id"),
    run_id: reqStr(o, "run_id"),
    reset_at: reqStr(o, "reset_at"),
    reset_at_ms: num(o, "reset_at_ms"),
    auto_resume: flag(o, "auto_resume"),
    snooze: flag(o, "snooze"),
    scheduled_routine_id: str(o, "scheduled_routine_id"),
    updated_at_ms: num(o, "updated_at_ms"),
  };
};

export interface FalqLimitRecoveryReply {
  readonly ok: boolean;
  readonly thread_id: string;
  readonly limit_recovery: FalqLimitRecovery | null;
  readonly error: string;
}

export const parseFalqLimitRecoveryReply: FalqParser<FalqLimitRecoveryReply> = (raw) => {
  const o = obj(raw);
  const limit_recovery = optNull(o, "limit_recovery", parseFalqLimitRecovery) ?? null;
  return {
    ok: flag(o, "ok", true),
    thread_id: str(o, "thread_id"),
    limit_recovery,
    error: str(o, "error"),
  };
};

export interface FalqCompactionOverrideReply {
  readonly ok: boolean;
  readonly thread_id: string;
  readonly overridden: boolean;
  readonly status: string;
  readonly error: string;
}

export const parseFalqCompactionOverrideReply: FalqParser<FalqCompactionOverrideReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    thread_id: str(o, "thread_id"),
    overridden: flag(o, "overridden", true),
    status: str(o, "status", "interrupted"),
    error: str(o, "error"),
  };
};

export const parseFalqThread: FalqParser<FalqThread> = (raw) => {
  const o = obj(raw);
  return {
    id: reqStr(o, "id"),
    title: str(o, "title"),
    cwd: str(o, "cwd"),
    model: str(o, "model"),
    harness: str(o, "harness"),
    machine_id: str(o, "machine_id", "local"),
    interaction_mode: str(o, "interaction_mode", "default"),
    runtime_mode: str(o, "runtime_mode", "full-access"),
    status: str(o, "status"),
    brief: str(o, "brief"),
    provider_session_ids_json: str(o, "provider_session_ids_json", "{}"),
    created_at: num(o, "created_at"),
    updated_at: num(o, "updated_at"),
    pinned: flag(o, "pinned"),
    archived: flag(o, "archived"),
    settled: flag(o, "settled"),
    snoozed_until_ms: num(o, "snoozed_until_ms"),
    unread: flag(o, "unread"),
    tags_json: str(o, "tags_json", "[]"),
    ...(o.last_visited_at_ms !== undefined
      ? { last_visited_at_ms: reqNum(o, "last_visited_at_ms") }
      : {}),
    ...(o.last_run_id !== undefined ? { last_run_id: reqStr(o, "last_run_id") } : {}),
    ...(o.last_run_status !== undefined ? { last_run_status: reqStr(o, "last_run_status") } : {}),
    ...(o.last_run_requested_at_ms !== undefined
      ? { last_run_requested_at_ms: reqNum(o, "last_run_requested_at_ms") }
      : {}),
    ...(o.last_run_completed_at_ms !== undefined
      ? { last_run_completed_at_ms: reqNum(o, "last_run_completed_at_ms") }
      : {}),
    ...(o.last_run_error !== undefined ? { last_run_error: reqStr(o, "last_run_error") } : {}),
    ...(o.has_proposed_plan !== undefined
      ? { has_proposed_plan: reqBool(o, "has_proposed_plan") }
      : {}),
    ...(o.model_options_json !== undefined
      ? { model_options_json: str(o, "model_options_json", "{}") }
      : {}),
    ...(o.goal_json !== undefined
      ? { goal_json: o.goal_json === null ? "" : str(o, "goal_json") }
      : {}),
    ...(o.last_read_seq !== undefined ? { last_read_seq: num(o, "last_read_seq") } : {}),
    ...(o.limit_recovery !== undefined
      ? { limit_recovery: optNull(o, "limit_recovery", parseFalqLimitRecovery) ?? null }
      : {}),
  };
};

export interface FalqMachine {
  readonly id: string;
  readonly name: string;
  readonly endpoint: string;
  readonly status: string;
  readonly enabled: boolean;
  readonly updated_at: number;
}

export const parseFalqMachine: FalqParser<FalqMachine> = (raw) => {
  const o = obj(raw);
  return {
    id: reqStr(o, "id"),
    name: str(o, "name"),
    endpoint: str(o, "endpoint"),
    status: str(o, "status"),
    enabled: flag(o, "enabled", true),
    updated_at: num(o, "updated_at"),
  };
};

export interface FalqModel {
  readonly id: string;
  readonly provider: string;
  readonly display_name: string;
  readonly owned_by: string;
  readonly context_length: number;
  /** Reasoning efforts the model takes, lowest first; empty when it has no such setting. */
  readonly reasoning_efforts: ReadonlyArray<string>;
  /** Server-advertised default reasoning effort when available. */
  readonly default_effort?: string;
  /** Server-advertised current reasoning effort when available. */
  readonly current_effort?: string;
}

export const parseFalqModel: FalqParser<FalqModel> = (raw) => {
  const o = obj(raw);
  const default_effort = str(o, "default_effort");
  const current_effort = str(o, "current_effort");
  return {
    id: reqStr(o, "id"),
    provider: str(o, "provider"),
    display_name: str(o, "display_name"),
    owned_by: str(o, "owned_by"),
    context_length: num(o, "context_length"),
    reasoning_efforts: strArr(o, "reasoning_efforts"),
    ...(default_effort !== "" ? { default_effort } : {}),
    ...(current_effort !== "" ? { current_effort } : {}),
  };
};

export interface FalqHarness {
  readonly id: string;
  readonly driver: string;
  readonly binary: string;
  readonly installed: boolean;
  readonly path: string;
}

export const parseFalqHarness: FalqParser<FalqHarness> = (raw) => {
  const o = obj(raw);
  return {
    id: reqStr(o, "id"),
    driver: str(o, "driver"),
    binary: str(o, "binary"),
    installed: flag(o, "installed"),
    path: str(o, "path"),
  };
};

export interface FalqCommand {
  readonly id: string;
  readonly description: string;
  readonly owner: string;
  readonly path?: string;
  readonly scope?: string;
}

export const parseFalqCommand: FalqParser<FalqCommand> = (raw) => {
  const o = obj(raw);
  const path = str(o, "path");
  const scope = str(o, "scope");
  return {
    id: reqStr(o, "id"),
    description: str(o, "description"),
    owner: str(o, "owner"),
    ...(path !== "" ? { path } : {}),
    ...(scope !== "" ? { scope } : {}),
  };
};

export interface FalqHarnessCommand {
  readonly name: string;
  readonly description: string;
  readonly input_hint?: string;
}

export const parseFalqHarnessCommand: FalqParser<FalqHarnessCommand> = (raw) => {
  const o = obj(raw);
  const name = str(o, "name") || str(o, "id");
  if (name === "") fail();
  const inputHint = str(o, "input_hint");
  return {
    name,
    description: str(o, "description"),
    ...(inputHint !== "" ? { input_hint: inputHint } : {}),
  };
};

/** `relationship` is `fork`, `subagent` or empty for a thread that came from no other. */
export interface FalqLineage {
  readonly thread_id: string;
  readonly parent_thread_id: string;
  readonly root_thread_id: string;
  readonly relationship: string;
  readonly is_side_chat: boolean;
  readonly forked_from_turn_id: string;
  /** The worktree Falq made for the thread, and its branch; empty for one it made none for. */
  readonly worktree_path: string;
  readonly worktree_branch: string;
}

export const parseFalqLineage: FalqParser<FalqLineage> = (raw) => {
  const o = obj(raw);
  return {
    thread_id: reqStr(o, "thread_id"),
    parent_thread_id: str(o, "parent_thread_id"),
    root_thread_id: str(o, "root_thread_id"),
    relationship: str(o, "relationship"),
    is_side_chat: flag(o, "is_side_chat"),
    forked_from_turn_id: str(o, "forked_from_turn_id"),
    worktree_path: str(o, "worktree_path"),
    worktree_branch: str(o, "worktree_branch"),
  };
};

export interface FalqThreadPrLink {
  readonly thread_id: string;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly repository_web_url: string;
  readonly source: string;
  readonly review_target: boolean;
  readonly linked_at: string;
  readonly linked_at_ms: number;
  readonly snapshot?: unknown;
  readonly stack?: unknown;
  readonly watch?: unknown;
  readonly ended_watch?: unknown;
  readonly snapshot_json?: string;
  readonly stack_json?: string;
  readonly watch_json?: string;
  readonly ended_watch_json?: string;
}

export const parseFalqThreadPrLink: FalqParser<FalqThreadPrLink> = (raw) => {
  const o = obj(raw);
  return {
    thread_id: str(o, "thread_id"),
    host: str(o, "host", "github.com"),
    repository: str(o, "repository"),
    number: num(o, "number"),
    url: str(o, "url"),
    repository_web_url: str(o, "repository_web_url"),
    source: str(o, "source", "manual"),
    review_target: flag(o, "review_target"),
    linked_at: str(o, "linked_at"),
    linked_at_ms: num(o, "linked_at_ms"),
    ...(o.snapshot !== undefined ? { snapshot: o.snapshot } : {}),
    ...(o.stack !== undefined ? { stack: o.stack } : {}),
    ...(o.watch !== undefined ? { watch: o.watch } : {}),
    ...(o.ended_watch !== undefined ? { ended_watch: o.ended_watch } : {}),
    ...(o.snapshot_json !== undefined ? { snapshot_json: reqStr(o, "snapshot_json") } : {}),
    ...(o.stack_json !== undefined ? { stack_json: reqStr(o, "stack_json") } : {}),
    ...(o.watch_json !== undefined ? { watch_json: reqStr(o, "watch_json") } : {}),
    ...(o.ended_watch_json !== undefined
      ? { ended_watch_json: reqStr(o, "ended_watch_json") }
      : {}),
  };
};

export interface FalqLocalServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly process_name: string;
  readonly pid: number;
  readonly terminal_id: string;
  readonly thread_id: string;
  readonly source: string;
}

export const parseFalqLocalServer: FalqParser<FalqLocalServer> = (raw) => {
  const o = obj(raw);
  return {
    host: str(o, "host", "127.0.0.1"),
    port: num(o, "port"),
    url: str(o, "url"),
    process_name: str(o, "process_name"),
    pid: num(o, "pid"),
    terminal_id: str(o, "terminal_id"),
    thread_id: str(o, "thread_id"),
    source: str(o, "source"),
  };
};

export interface FalqLocalServersReply {
  readonly servers: ReadonlyArray<FalqLocalServer>;
  readonly scanned_at_ms: number;
}

export const parseFalqLocalServersReply: FalqParser<FalqLocalServersReply> = (raw) => {
  const o = obj(raw);
  return {
    servers: arr(o, "servers", parseFalqLocalServer),
    scanned_at_ms: num(o, "scanned_at_ms"),
  };
};

export interface FalqStopLocalServerReply {
  readonly ok: boolean;
  readonly reason: string;
}

export const parseFalqStopLocalServerReply: FalqParser<FalqStopLocalServerReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    reason: str(o, "reason"),
  };
};

/** `lineage` says which thread this one came from. An older server leaves it out. */
export interface FalqBootstrapThread extends FalqThread {
  readonly lineage?: FalqLineage | null;
}

export const parseFalqBootstrapThread: FalqParser<FalqBootstrapThread> = (raw) => {
  const o = obj(raw);
  const thread = parseFalqThread(o);
  const lineage = optNull(o, "lineage", parseFalqLineage);
  return lineage !== undefined ? { ...thread, lineage } : thread;
};

export interface FalqHealth {
  readonly status: string;
  readonly engine: string;
  readonly version: string;
  readonly environment_id: string;
  /** The server's machine, for its name and icon in the app. */
  readonly hostname: string;
  readonly os: string;
  readonly tailscale_peer?: boolean;
}

export const parseFalqHealth: FalqParser<FalqHealth> = (raw) => {
  const o = obj(raw);
  return {
    status: str(o, "status"),
    engine: reqStr(o, "engine"),
    version: str(o, "version"),
    environment_id: str(o, "environment_id"),
    hostname: str(o, "hostname"),
    os: str(o, "os", "linux"),
    ...(typeof o.tailscale_peer === "boolean" ? { tailscale_peer: o.tailscale_peer } : {}),
  };
};

/** The thread's messages alone; its timeline has the rest too. */
export interface FalqThreadReply {
  readonly found: boolean;
  readonly thread?: FalqThread | null;
  readonly events: ReadonlyArray<{
    readonly id: string;
    readonly author: string;
    readonly text: string;
    readonly created_at: number;
  }>;
}

export const parseFalqThreadReply: FalqParser<FalqThreadReply> = (raw) => {
  const o = obj(raw);
  const thread = optNull(o, "thread", parseFalqThread);
  return {
    found: reqBool(o, "found"),
    ...(thread !== undefined ? { thread } : {}),
    events: arr(o, "events", (item) => {
      const e = obj(item);
      return {
        id: reqStr(e, "id"),
        author: str(e, "author"),
        text: str(e, "text"),
        created_at: num(e, "created_at"),
      };
    }),
  };
};

export interface FalqTurn {
  readonly id: string;
  readonly thread_id: string;
  readonly op_id: string;
  readonly phase: string;
  readonly prompt: string;
  readonly pending_call_id: string;
  readonly error_msg: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export const parseFalqTurn: FalqParser<FalqTurn> = (raw) => {
  const o = obj(raw);
  return {
    id: reqStr(o, "id"),
    thread_id: reqStr(o, "thread_id"),
    op_id: str(o, "op_id"),
    phase: reqStr(o, "phase"),
    prompt: str(o, "prompt"),
    pending_call_id: str(o, "pending_call_id"),
    error_msg: str(o, "error_msg"),
    created_at: num(o, "created_at"),
    updated_at: num(o, "updated_at"),
  };
};

/** A card that waits for the user. `payload_json` holds what the event that announced it did. */
export interface FalqPendingCard {
  readonly thread_id: string;
  readonly turn_id: string;
  readonly call_id: string;
  readonly kind: string;
  readonly payload_json: string;
  readonly created_at: number;
}

export const parseFalqPendingCard: FalqParser<FalqPendingCard> = (raw) => {
  const o = obj(raw);
  return {
    thread_id: str(o, "thread_id"),
    turn_id: str(o, "turn_id"),
    call_id: reqStr(o, "call_id"),
    kind: reqStr(o, "kind"),
    payload_json: str(o, "payload_json", "{}"),
    created_at: num(o, "created_at"),
  };
};

export interface FalqPendingTurns {
  readonly turns: ReadonlyArray<FalqTurn>;
  readonly pending_requests: ReadonlyArray<FalqPendingCard>;
}

export const parseFalqPendingTurns: FalqParser<FalqPendingTurns> = (raw) => {
  const o = obj(raw);
  return {
    turns: arr(o, "turns", parseFalqTurn),
    pending_requests: arr(o, "pending_requests", parseFalqPendingCard),
  };
};

/** One row of a turn's transcript. A message from before there was a timeline has no `turn_id`. */
export interface FalqTurnItem {
  readonly seq: number;
  readonly id: string;
  readonly thread_id: string;
  readonly turn_id: string;
  readonly kind: string;
  readonly call_id: string;
  readonly name: string;
  readonly content: string;
  readonly meta_json: string;
  readonly attachment_ids_json: string;
  readonly created_at: number;
}

export const parseFalqTurnItem: FalqParser<FalqTurnItem> = (raw) => {
  const o = obj(raw);
  return {
    seq: reqNum(o, "seq"),
    id: reqStr(o, "id"),
    thread_id: str(o, "thread_id"),
    turn_id: str(o, "turn_id"),
    kind: reqStr(o, "kind"),
    call_id: str(o, "call_id"),
    name: str(o, "name"),
    content: str(o, "content"),
    meta_json: str(o, "meta_json", "{}"),
    attachment_ids_json: str(o, "attachment_ids_json", "[]"),
    created_at: num(o, "created_at"),
  };
};

export interface FalqTimeline {
  readonly items: ReadonlyArray<FalqTurnItem>;
  readonly pending_requests: ReadonlyArray<FalqPendingCard>;
  readonly next_after_seq: number;
}

export const parseFalqTimeline: FalqParser<FalqTimeline> = (raw) => {
  const o = obj(raw);
  return {
    items: arr(o, "items", parseFalqTurnItem),
    pending_requests: arr(o, "pending_requests", parseFalqPendingCard),
    next_after_seq: num(o, "next_after_seq"),
  };
};

/** A follow-up that waits for the thread's turn to end. `attachments_json` lists blob ids. */
export interface FalqQueuedMessage {
  readonly id: string;
  readonly thread_id: string;
  readonly position: number;
  readonly content: string;
  readonly attachments_json: string;
  readonly model: string;
  readonly harness: string;
  readonly interaction_mode: string;
  readonly runtime_mode: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export const parseFalqQueuedMessage: FalqParser<FalqQueuedMessage> = (raw) => {
  const o = obj(raw);
  return {
    id: reqStr(o, "id"),
    thread_id: str(o, "thread_id"),
    position: num(o, "position"),
    content: str(o, "content"),
    attachments_json: str(o, "attachments_json", "[]"),
    model: str(o, "model"),
    harness: str(o, "harness"),
    interaction_mode: str(o, "interaction_mode"),
    runtime_mode: str(o, "runtime_mode"),
    created_at: num(o, "created_at"),
    updated_at: num(o, "updated_at"),
  };
};

export interface FalqQueue {
  readonly items: ReadonlyArray<FalqQueuedMessage>;
  /** Nothing starts by itself until the queue is resumed. */
  readonly held: boolean;
}

export const parseFalqQueue: FalqParser<FalqQueue> = (raw) => {
  const o = obj(raw);
  return {
    items: arr(o, "items", parseFalqQueuedMessage),
    held: flag(o, "held"),
  };
};

export interface FalqTodo {
  readonly id: string;
  readonly content: string;
  readonly status: string;
  readonly priority: string;
  readonly updated_at: number;
}

export const parseFalqTodo: FalqParser<FalqTodo> = (raw) => {
  const o = obj(raw);
  return {
    id: reqStr(o, "id"),
    content: str(o, "content"),
    status: str(o, "status"),
    priority: str(o, "priority"),
    updated_at: num(o, "updated_at"),
  };
};

export interface FalqTodos {
  readonly todos: ReadonlyArray<FalqTodo>;
}

export const parseFalqTodos: FalqParser<FalqTodos> = (raw) => ({
  todos: arr(obj(raw), "todos", parseFalqTodo),
});

interface FalqFileStat {
  readonly path: string;
  readonly old_path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

const parseFalqFileStat: FalqParser<FalqFileStat> = (raw) => {
  const o = obj(raw);
  return {
    path: reqStr(o, "path"),
    old_path: str(o, "old_path"),
    additions: num(o, "additions"),
    deletions: num(o, "deletions"),
    binary: flag(o, "binary"),
  };
};

export interface FalqDeferredTurnWork {
  readonly turn_id: string;
  readonly first_seq: number;
  readonly last_seq: number;
  readonly tool_count: number;
  readonly thinking_count: number;
  readonly started_at: number;
  readonly ended_at: number;
}

export const parseFalqDeferredTurnWork: FalqParser<FalqDeferredTurnWork> = (raw) => {
  const o = obj(raw);
  return {
    turn_id: reqStr(o, "turn_id"),
    first_seq: num(o, "first_seq"),
    last_seq: num(o, "last_seq"),
    tool_count: num(o, "tool_count"),
    thinking_count: num(o, "thinking_count"),
    started_at: num(o, "started_at"),
    ended_at: num(o, "ended_at"),
  };
};

/** The end of a thread with all the app shows around it. An unknown thread has no `thread`. */
export interface FalqThreadSnapshot {
  readonly thread?: FalqThread | null;
  readonly lineage?: FalqLineage | null;
  /** Oldest first. */
  readonly items: ReadonlyArray<FalqTurnItem>;
  /** Whether items come before these, which `before_seq=<oldest_seq>` asks for. */
  readonly has_more: boolean;
  readonly oldest_seq: number;
  readonly epoch: string;
  readonly offset: number;
  readonly pending_turns: ReadonlyArray<FalqTurn>;
  readonly pending_requests: ReadonlyArray<FalqPendingCard>;
  readonly queue: FalqQueue;
  readonly todos: ReadonlyArray<FalqTodo>;
  /** What the thread fills of its model's context window. */
  readonly context_tokens: number;
  readonly attachments: ReadonlyArray<{
    readonly id: string;
    readonly mime_type: string;
    readonly filename: string;
    readonly size_bytes: number;
  }>;
  /** The files the last completed turns changed; `ok` is false once that can no longer be told. */
  readonly recent_turn_files: ReadonlyArray<{
    readonly turn_id: string;
    readonly ok: boolean;
    readonly files: ReadonlyArray<FalqFileStat>;
  }>;
  readonly deferred_turns?: ReadonlyArray<FalqDeferredTurnWork>;
  readonly rev: number;
}

export const parseFalqThreadSnapshot: FalqParser<FalqThreadSnapshot> = (raw) => {
  const o = obj(raw);
  const thread = optNull(o, "thread", parseFalqThread);
  const lineage = optNull(o, "lineage", parseFalqLineage);
  const queue = o.queue === undefined ? { items: [], held: false } : parseFalqQueue(o.queue);
  const deferred_turns =
    o.deferred_turns === undefined ? undefined : arr(o, "deferred_turns", parseFalqDeferredTurnWork);
  return {
    ...(thread !== undefined ? { thread } : {}),
    ...(lineage !== undefined ? { lineage } : {}),
    items: arr(o, "items", parseFalqTurnItem),
    has_more: flag(o, "has_more"),
    oldest_seq: num(o, "oldest_seq"),
    epoch: str(o, "epoch"),
    offset: num(o, "offset"),
    pending_turns: arr(o, "pending_turns", parseFalqTurn),
    pending_requests: arr(o, "pending_requests", parseFalqPendingCard),
    queue,
    todos: arr(o, "todos", parseFalqTodo),
    context_tokens: num(o, "context_tokens"),
    attachments: arr(o, "attachments", (item) => {
      const a = obj(item);
      return {
        id: reqStr(a, "id"),
        mime_type: str(a, "mime_type"),
        filename: str(a, "filename"),
        size_bytes: num(a, "size_bytes"),
      };
    }),
    recent_turn_files: arr(o, "recent_turn_files", (item) => {
      const f = obj(item);
      return {
        turn_id: reqStr(f, "turn_id"),
        ok: flag(f, "ok", true),
        files: arr(f, "files", parseFalqFileStat),
      };
    }),
    ...(deferred_turns !== undefined ? { deferred_turns } : {}),
    rev: num(o, "rev"),
  };
};

/** One page of older thread history from `GET /api/v1/threads/{id}/history`. */
export interface FalqThreadHistoryReply {
  readonly items: ReadonlyArray<FalqTurnItem>;
  readonly has_more: boolean;
  readonly oldest_seq: number;
  readonly next_cursor?: string | null;
  readonly detached?: boolean;
  readonly deferred_turns?: ReadonlyArray<FalqDeferredTurnWork>;
  readonly attachments: ReadonlyArray<{
    readonly id: string;
    readonly mime_type: string;
    readonly filename: string;
    readonly size_bytes: number;
  }>;
  readonly recent_turn_files: ReadonlyArray<{
    readonly turn_id: string;
    readonly ok: boolean;
    readonly files: ReadonlyArray<FalqFileStat>;
  }>;
}

export const parseFalqThreadHistoryReply: FalqParser<FalqThreadHistoryReply> = (raw) => {
  const o = obj(raw);
  const deferred_turns =
    o.deferred_turns === undefined ? undefined : arr(o, "deferred_turns", parseFalqDeferredTurnWork);
  const next_cursor = optNull(o, "next_cursor", (v) => (typeof v === "string" ? v : fail()));
  return {
    items: arr(o, "items", parseFalqTurnItem),
    has_more: flag(o, "has_more"),
    oldest_seq: num(o, "oldest_seq"),
    ...(next_cursor !== undefined ? { next_cursor } : {}),
    ...(o.detached !== undefined ? { detached: reqBool(o, "detached") } : {}),
    ...(deferred_turns !== undefined ? { deferred_turns } : {}),
    attachments: arr(o, "attachments", (item) => {
      const a = obj(item);
      return {
        id: reqStr(a, "id"),
        mime_type: str(a, "mime_type"),
        filename: str(a, "filename"),
        size_bytes: num(a, "size_bytes"),
      };
    }),
    recent_turn_files: arr(o, "recent_turn_files", (item) => {
      const f = obj(item);
      return {
        turn_id: reqStr(f, "turn_id"),
        ok: flag(f, "ok", true),
        files: arr(f, "files", parseFalqFileStat),
      };
    }),
  };
};

/** Full verbatim work items for one turn from `GET /api/v1/threads/{id}/turns/{turn_id}/work`. */
export interface FalqThreadTurnWorkReply {
  readonly turn_id: string;
  readonly items: ReadonlyArray<FalqTurnItem>;
  readonly has_more: boolean;
  readonly attachments: ReadonlyArray<{
    readonly id: string;
    readonly mime_type: string;
    readonly filename: string;
    readonly size_bytes: number;
  }>;
}

export const parseFalqThreadTurnWorkReply: FalqParser<FalqThreadTurnWorkReply> = (raw) => {
  const o = obj(raw);
  return {
    turn_id: str(o, "turn_id"),
    items: arr(o, "items", parseFalqTurnItem),
    has_more: flag(o, "has_more"),
    attachments: arr(o, "attachments", (item) => {
      const a = obj(item);
      return {
        id: reqStr(a, "id"),
        mime_type: str(a, "mime_type"),
        filename: str(a, "filename"),
        size_bytes: num(a, "size_bytes"),
      };
    }),
  };
};

/** A delegated task; `task_id` is also the id of the thread that works on it. */
export interface FalqSubagent {
  readonly task_id: string;
  readonly parent_thread_id: string;
  readonly prompt: string;
  readonly status: string;
  readonly result_text: string;
  readonly error_msg: string;
  readonly harness: string;
  readonly model: string;
  readonly title: string;
}

export const parseFalqSubagent: FalqParser<FalqSubagent> = (raw) => {
  const o = obj(raw);
  return {
    task_id: reqStr(o, "task_id"),
    parent_thread_id: str(o, "parent_thread_id"),
    prompt: str(o, "prompt"),
    status: str(o, "status", "running"),
    result_text: str(o, "result_text"),
    error_msg: str(o, "error_msg"),
    harness: str(o, "harness"),
    model: str(o, "model"),
    title: str(o, "title"),
  };
};

export interface FalqSubagents {
  readonly tasks: ReadonlyArray<FalqSubagent>;
}

export const parseFalqSubagents: FalqParser<FalqSubagents> = (raw) => ({
  tasks: arr(obj(raw), "tasks", parseFalqSubagent),
});

export interface FalqFamily {
  readonly threads: ReadonlyArray<{
    readonly thread: FalqThread;
    readonly lineage: FalqLineage;
  }>;
}

export const parseFalqFamily: FalqParser<FalqFamily> = (raw) => ({
  threads: arr(obj(raw), "threads", (item) => {
    const t = obj(item);
    return { thread: parseFalqThread(t.thread), lineage: parseFalqLineage(t.lineage) };
  }),
});

interface FalqUsageTotals {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly cost_usd: string;
}

const parseUsageTotals: FalqParser<FalqUsageTotals> = (raw) => {
  const o = obj(raw);
  return {
    input_tokens: num(o, "input_tokens"),
    output_tokens: num(o, "output_tokens"),
    cache_read_tokens: num(o, "cache_read_tokens"),
    cost_usd: str(o, "cost_usd", "0"),
  };
};

export interface FalqThreadUsage {
  readonly thread_id: string;
  readonly direct: FalqUsageTotals;
  readonly children: FalqUsageTotals;
  readonly total: FalqUsageTotals;
  readonly child_count: number;
}

export const parseFalqThreadUsage: FalqParser<FalqThreadUsage> = (raw) => {
  const o = obj(raw);
  return {
    thread_id: str(o, "thread_id"),
    direct: parseUsageTotals(o.direct),
    children: parseUsageTotals(o.children),
    total: parseUsageTotals(o.total),
    child_count: num(o, "child_count"),
  };
};

/** What fills the model's context window. */
export interface FalqThreadContext {
  readonly ok: boolean;
  readonly breakdown?: {
    readonly model: string;
    readonly context_window: number;
    readonly total_tokens: number;
    readonly usage_pct: number;
    readonly buckets: ReadonlyArray<unknown>;
  } | null;
  readonly error: string;
}

export const parseFalqThreadContext: FalqParser<FalqThreadContext> = (raw) => {
  const o = obj(raw);
  const breakdown = optNull(o, "breakdown", (bRaw) => {
    const b = obj(bRaw);
    return {
      model: str(b, "model"),
      context_window: num(b, "context_window"),
      total_tokens: num(b, "total_tokens"),
      usage_pct: num(b, "usage_pct"),
      buckets: unknownArr(b, "buckets"),
    };
  });
  return {
    ok: reqBool(o, "ok"),
    ...(breakdown !== undefined ? { breakdown } : {}),
    error: str(o, "error"),
  };
};

export interface FalqCompactReply {
  readonly ok: boolean;
  readonly turn_id: string;
  readonly error: string;
}

export const parseFalqCompactReply: FalqParser<FalqCompactReply> = (raw) => {
  const o = obj(raw);
  return { ok: reqBool(o, "ok"), turn_id: str(o, "turn_id"), error: str(o, "error") };
};

export interface FalqMergeBackReply {
  readonly ok: boolean;
  readonly parent_thread_id: string;
  readonly message: string;
  readonly patch_applied: boolean;
  readonly error: string;
}

export const parseFalqMergeBackReply: FalqParser<FalqMergeBackReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    parent_thread_id: str(o, "parent_thread_id"),
    message: str(o, "message"),
    patch_applied: flag(o, "patch_applied"),
    error: str(o, "error"),
  };
};

/** The result payload inside Blood's `BtwReply` (`apps/falq/side_chat.blood`). */
export interface FalqBtwResult {
  readonly answer: string;
  readonly inject_text: string;
  readonly status: string;
  readonly error: string;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cached_input_tokens: number;
  readonly tool_calls: number;
}

export const parseFalqBtwResult: FalqParser<FalqBtwResult> = (raw) => {
  const o = obj(raw);
  return {
    answer: str(o, "answer"),
    inject_text: str(o, "inject_text"),
    status: str(o, "status"),
    error: str(o, "error"),
    input_tokens: num(o, "input_tokens"),
    output_tokens: num(o, "output_tokens"),
    cached_input_tokens: num(o, "cached_input_tokens"),
    tool_calls: num(o, "tool_calls"),
  };
};

/** An aside asked with `/btw`, answered beside the thread's own turns. */
export interface FalqBtwReply {
  readonly ok: boolean;
  readonly topic_id: string;
  readonly turn_id: string;
  readonly pending: boolean;
  readonly result?: FalqBtwResult | null;
  readonly error: string;
}

export const parseFalqBtwReply: FalqParser<FalqBtwReply> = (raw) => {
  const o = obj(raw);
  const result = optNull(o, "result", parseFalqBtwResult);
  const rawError = str(o, "error");
  return {
    ok: reqBool(o, "ok"),
    topic_id: str(o, "topic_id"),
    turn_id: str(o, "turn_id"),
    pending: flag(o, "pending"),
    ...(result !== undefined ? { result } : {}),
    error: rawError || result?.error || "",
  };
};

export interface FalqBtwTopics {
  readonly topics: ReadonlyArray<{
    readonly topic: {
      readonly id: string;
      readonly thread_id: string;
      readonly title: string;
      readonly created_at: number;
      readonly updated_at: number;
    };
    readonly turns: ReadonlyArray<{
      readonly id: string;
      readonly question: string;
      readonly answer: string;
      readonly status: string;
      readonly error: string;
      readonly inject_text: string;
    }>;
  }>;
}

export const parseFalqBtwTopics: FalqParser<FalqBtwTopics> = (raw) => ({
  topics: arr(obj(raw), "topics", (item) => {
    const t = obj(item);
    const topic = obj(t.topic);
    return {
      topic: {
        id: reqStr(topic, "id"),
        thread_id: str(topic, "thread_id"),
        title: str(topic, "title"),
        created_at: num(topic, "created_at"),
        updated_at: num(topic, "updated_at"),
      },
      turns: arr(t, "turns", (turnRaw) => {
        const turn = obj(turnRaw);
        return {
          id: reqStr(turn, "id"),
          question: str(turn, "question"),
          answer: str(turn, "answer"),
          status: str(turn, "status"),
          error: str(turn, "error"),
          inject_text: str(turn, "inject_text"),
        };
      }),
    };
  }),
});

export interface FalqOk {
  readonly ok: boolean;
  readonly error: string;
  readonly reason: string;
}

export const parseFalqOk: FalqParser<FalqOk> = (raw) => {
  const o = obj(raw);
  return { ok: reqBool(o, "ok"), error: str(o, "error"), reason: str(o, "reason") };
};

export interface FalqCreateThreadReply extends FalqOk {
  readonly thread?: FalqThread;
}

export const parseFalqCreateThreadReply: FalqParser<FalqCreateThreadReply> = (raw) => {
  const o = obj(raw);
  const ok = parseFalqOk(o);
  const thread = o.thread != null ? parseFalqThread(o.thread) : undefined;
  return thread === undefined ? ok : { ...ok, thread };
};

export interface FalqSendReply {
  readonly ok: boolean;
  readonly turn_id: string;
  readonly deduplicated: boolean;
  readonly phase: string;
  readonly harness: string;
  readonly error: string;
}

export const parseFalqSendReply: FalqParser<FalqSendReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    turn_id: str(o, "turn_id"),
    deduplicated: flag(o, "deduplicated"),
    phase: str(o, "phase"),
    harness: str(o, "harness"),
    error: str(o, "error"),
  };
};

/** `mode` is `steered` into the running turn, or `started` as one of its own. */
export interface FalqPromoteReply {
  readonly ok: boolean;
  readonly mode: string;
  readonly error: string;
}

export const parseFalqPromoteReply: FalqParser<FalqPromoteReply> = (raw) => {
  const o = obj(raw);
  return { ok: reqBool(o, "ok"), mode: str(o, "mode"), error: str(o, "error") };
};

export interface FalqSteerReply {
  readonly ok: boolean;
  readonly steered: boolean;
  readonly turn_id: string;
  readonly error: string;
}

export const parseFalqSteerReply: FalqParser<FalqSteerReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    steered: flag(o, "steered"),
    turn_id: str(o, "turn_id"),
    error: str(o, "error"),
  };
};

export interface FalqThreadUpdateReply {
  readonly ok: boolean;
  readonly thread?: FalqThread | null;
  readonly error: string;
}

export const parseFalqThreadUpdateReply: FalqParser<FalqThreadUpdateReply> = (raw) => {
  const o = obj(raw);
  const thread = optNull(o, "thread", parseFalqThread);
  return {
    ok: reqBool(o, "ok"),
    ...(thread !== undefined ? { thread } : {}),
    error: str(o, "error"),
  };
};

export interface FalqProjectUpdateReply {
  readonly ok: boolean;
  readonly project?: FalqProject | null;
  readonly error: string;
}

export const parseFalqProjectUpdateReply: FalqParser<FalqProjectUpdateReply> = (raw) => {
  const o = obj(raw);
  const project = optNull(o, "project", parseFalqProject);
  return {
    ok: reqBool(o, "ok"),
    ...(project !== undefined ? { project } : {}),
    error: str(o, "error"),
  };
};

/** A project Falq made or found, such as a new one or the scratch folder. */
export interface FalqProjectReply {
  readonly ok: boolean;
  readonly project?: FalqProject | null;
  readonly scratch_workspace_root: string;
  readonly error: string;
}

export const parseFalqProjectReply: FalqParser<FalqProjectReply> = (raw) => {
  const o = obj(raw);
  const project = optNull(o, "project", parseFalqProject);
  return {
    ok: reqBool(o, "ok"),
    ...(project !== undefined ? { project } : {}),
    scratch_workspace_root: str(o, "scratch_workspace_root"),
    error: str(o, "error"),
  };
};

export interface FalqCloneReply {
  readonly ok: boolean;
  readonly clone_id: string;
  readonly path: string;
  readonly error: string;
}

export const parseFalqCloneReply: FalqParser<FalqCloneReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    clone_id: str(o, "clone_id"),
    path: str(o, "path"),
    error: str(o, "error"),
  };
};

/** `paths` start from the project's folder, or the worktree asked about. */
export interface FalqIgnoredFiles {
  readonly ok: boolean;
  readonly paths: ReadonlyArray<string>;
  readonly truncated: boolean;
  readonly error: string;
}

export const parseFalqIgnoredFiles: FalqParser<FalqIgnoredFiles> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    paths: strArr(o, "paths"),
    truncated: flag(o, "truncated"),
    error: str(o, "error"),
  };
};

export interface FalqPathMetadata {
  readonly ok: boolean;
  readonly path: string;
  readonly exists: boolean;
  readonly is_dir: boolean;
  readonly is_file: boolean;
  readonly size_bytes: number;
  readonly mtime_ms: number;
  readonly error: string;
}

export const parseFalqPathMetadata: FalqParser<FalqPathMetadata> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    path: str(o, "path"),
    exists: flag(o, "exists"),
    is_dir: flag(o, "is_dir"),
    is_file: flag(o, "is_file"),
    size_bytes: num(o, "size_bytes"),
    mtime_ms: num(o, "mtime_ms"),
    error: str(o, "error"),
  };
};

export interface FalqPathMetadataBatch {
  readonly ok: boolean;
  readonly items: ReadonlyArray<FalqPathMetadata>;
  readonly error: string;
}

export const parseFalqPathMetadataBatch: FalqParser<FalqPathMetadataBatch> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    items: arr(o, "items", parseFalqPathMetadata),
    error: str(o, "error"),
  };
};

export interface FalqStorageStats {
  readonly total_bytes: number;
  readonly reclaimable_bytes: number;
}

export const parseFalqStorageStats: FalqParser<FalqStorageStats> = (raw) => {
  const o = obj(raw);
  return {
    total_bytes: num(o, "total_bytes"),
    reclaimable_bytes: num(o, "reclaimable_bytes"),
  };
};

/** A message a guest left on a shared thread. `status` is `pending`, `sent` or `dismissed`. */
export interface FalqGuestMessage {
  readonly id: string;
  readonly share_id: string;
  readonly thread_id: string;
  readonly author_name: string;
  readonly content: string;
  readonly status: string;
  readonly created_at_ms: number;
}

export const parseFalqGuestMessage: FalqParser<FalqGuestMessage> = (raw) => {
  const o = obj(raw);
  return {
    id: reqStr(o, "id"),
    share_id: str(o, "share_id"),
    thread_id: str(o, "thread_id"),
    author_name: str(o, "author_name"),
    content: str(o, "content"),
    status: str(o, "status", "pending"),
    created_at_ms: num(o, "created_at_ms"),
  };
};

export interface FalqGuestShare {
  readonly share_id: string;
  readonly thread_id: string;
  readonly label: string;
  readonly allow_comments: boolean;
  readonly created_at_ms: number;
  readonly expires_at_ms: number;
  readonly revoked: boolean;
}

export const parseFalqGuestShare: FalqParser<FalqGuestShare> = (raw) => {
  const o = obj(raw);
  return {
    share_id: reqStr(o, "share_id"),
    thread_id: str(o, "thread_id"),
    label: str(o, "label"),
    allow_comments: flag(o, "allow_comments", true),
    created_at_ms: num(o, "created_at_ms"),
    expires_at_ms: num(o, "expires_at_ms"),
    revoked: flag(o, "revoked"),
  };
};

/** `token` opens the share; Falq keeps only its hash, so it is told this once. */
export interface FalqGuestShareReply {
  readonly ok: boolean;
  readonly share?: FalqGuestShare | null;
  readonly messages: ReadonlyArray<FalqGuestMessage>;
  readonly token: string;
  readonly url: string;
  readonly error: string;
}

export const parseFalqGuestShareReply: FalqParser<FalqGuestShareReply> = (raw) => {
  const o = obj(raw);
  const share = optNull(o, "share", parseFalqGuestShare);
  return {
    ok: flag(o, "ok", true),
    ...(share !== undefined ? { share } : {}),
    messages: arr(o, "messages", parseFalqGuestMessage),
    token: str(o, "token"),
    url: str(o, "url"),
    error: str(o, "error"),
  };
};

export interface FalqThreadList {
  readonly threads: ReadonlyArray<FalqThread>;
}

export const parseFalqThreadList: FalqParser<FalqThreadList> = (raw) => ({
  threads: arr(obj(raw), "threads", parseFalqThread),
});

export interface FalqThreadSearchMatch {
  readonly thread: FalqThread;
  readonly matched_event_id: string;
  readonly snippet: string;
  readonly rank: number;
  readonly source?: "user" | "assistant";
  readonly message_created_at?: number;
}

export interface FalqThreadSearchReply extends FalqThreadList {
  readonly matches?: ReadonlyArray<FalqThreadSearchMatch>;
}

const parseFalqThreadSearchMatch: FalqParser<FalqThreadSearchMatch> = (raw) => {
  const o = obj(raw);
  const src = str(o, "source");
  const createdAt = num(o, "message_created_at");
  return {
    thread: parseFalqThread(o.thread),
    matched_event_id: str(o, "matched_event_id"),
    snippet: str(o, "snippet"),
    rank: num(o, "rank"),
    ...(src === "user" || src === "assistant" ? { source: src } : {}),
    ...(createdAt > 0 ? { message_created_at: createdAt } : {}),
  };
};

export const parseFalqThreadSearchReply: FalqParser<FalqThreadSearchReply> = (raw) => {
  const o = obj(raw);
  const threads = arr(o, "threads", parseFalqThread);
  if (!Array.isArray(o.matches)) return { threads };
  return {
    threads,
    matches: arr(o, "matches", parseFalqThreadSearchMatch),
  };
};

export interface FalqThreadEventMatch {
  readonly event_id: string;
  readonly item_id?: string;
  readonly turn_id?: string;
  readonly kind?: string;
  readonly role: string;
  readonly snippet: string;
  readonly created_at: number;
  readonly occurrence_count?: number;
  readonly offsets?: ReadonlyArray<number>;
}

export interface FalqThreadEventSearchReply {
  readonly matches: ReadonlyArray<FalqThreadEventMatch>;
}

export const parseFalqThreadEventMatch: FalqParser<FalqThreadEventMatch> = (raw) => {
  const o = obj(raw);
  const item_id = str(o, "item_id");
  const turn_id = str(o, "turn_id");
  const kind = str(o, "kind");
  const occurrence_count =
    o.occurrence_count === undefined ? undefined : reqNum(o, "occurrence_count");
  const offsets = o.offsets === undefined ? undefined : numArr(o, "offsets");
  return {
    event_id: str(o, "event_id"),
    ...(item_id !== "" ? { item_id } : {}),
    ...(turn_id !== "" ? { turn_id } : {}),
    ...(kind !== "" ? { kind } : {}),
    role: str(o, "role"),
    snippet: str(o, "snippet"),
    created_at: num(o, "created_at"),
    ...(occurrence_count !== undefined ? { occurrence_count } : {}),
    ...(offsets !== undefined ? { offsets } : {}),
  };
};

export const parseFalqThreadEventSearchReply: FalqParser<FalqThreadEventSearchReply> = (raw) => ({
  matches: arr(obj(raw), "matches", parseFalqThreadEventMatch),
});

export interface FalqModelsReply {
  readonly models: ReadonlyArray<FalqModel>;
}

export const parseFalqModelsReply: FalqParser<FalqModelsReply> = (raw) => ({
  models: arr(obj(raw), "models", parseFalqModel),
});

export interface FalqDiff {
  readonly patch: string;
}

export const parseFalqDiff: FalqParser<FalqDiff> = (raw) => ({
  patch: str(obj(raw), "patch"),
});

export interface FalqUndoReply {
  readonly ok: boolean;
  readonly restored_files: number;
  readonly error: string;
}

export const parseFalqUndoReply: FalqParser<FalqUndoReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    restored_files: num(o, "restored_files"),
    error: str(o, "error"),
  };
};

export interface FalqWorkspaceEntries {
  readonly path: string;
  readonly entries: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
    readonly kind: string;
    readonly ignored?: boolean;
  }>;
  readonly truncated: boolean;
}

export const parseFalqWorkspaceEntries: FalqParser<FalqWorkspaceEntries> = (raw) => {
  const o = obj(raw);
  return {
    path: str(o, "path"),
    entries: arr(o, "entries", (item) => {
      const e = obj(item);
      return {
        name: str(e, "name"),
        path: reqStr(e, "path"),
        kind: reqStr(e, "kind"),
        ...(e.ignored !== undefined ? { ignored: flag(e, "ignored") } : {}),
      };
    }),
    truncated: flag(o, "truncated"),
  };
};

export interface FalqWorkspaceEntriesBatchItem extends FalqWorkspaceEntries {
  readonly ok: boolean;
  readonly error: string;
}

export interface FalqWorkspaceEntriesBatch {
  readonly ok: boolean;
  readonly items: ReadonlyArray<FalqWorkspaceEntriesBatchItem>;
  readonly directories: ReadonlyArray<FalqWorkspaceEntries>;
}

export const parseFalqWorkspaceEntriesBatch: FalqParser<FalqWorkspaceEntriesBatch> = (raw) => {
  const o = obj(raw);
  const ok = o.ok !== undefined ? flag(o, "ok") : true;
  if (o.items !== undefined) {
    const items = arr(o, "items", (item) => {
      const itemObj = obj(item);
      const base = parseFalqWorkspaceEntries(itemObj);
      return {
        ...base,
        ok: itemObj.ok !== undefined ? flag(itemObj, "ok") : true,
        error: str(itemObj, "error"),
      };
    });
    return {
      ok,
      items,
      directories: items.filter((item) => item.ok),
    };
  }
  const directories = arr(o, "directories", parseFalqWorkspaceEntries);
  return {
    ok,
    items: directories.map((dir) => ({ ...dir, ok: true, error: "" })),
    directories,
  };
};

export interface FalqWorkspaceSearch {
  readonly results: ReadonlyArray<{
    readonly path: string;
    readonly score: number;
    readonly positions: ReadonlyArray<number>;
  }>;
  readonly truncated: boolean;
}

export const parseFalqWorkspaceSearch: FalqParser<FalqWorkspaceSearch> = (raw) => {
  const o = obj(raw);
  return {
    results: arr(o, "results", (item) => {
      const r = obj(item);
      return {
        path: reqStr(r, "path"),
        score: num(r, "score"),
        positions: numArr(r, "positions"),
      };
    }),
    truncated: flag(o, "truncated"),
  };
};

/** `column` is the 1-based byte the match starts at. */
export interface FalqWorkspaceGrep {
  readonly matches: ReadonlyArray<{
    readonly path: string;
    readonly line: number;
    readonly column: number;
    readonly snippet: string;
  }>;
  readonly truncated: boolean;
}

export const parseFalqWorkspaceGrep: FalqParser<FalqWorkspaceGrep> = (raw) => {
  const o = obj(raw);
  return {
    matches: arr(o, "matches", (item) => {
      const m = obj(item);
      return {
        path: reqStr(m, "path"),
        line: reqNum(m, "line"),
        column: num(m, "column", 1),
        snippet: str(m, "snippet"),
      };
    }),
    truncated: flag(o, "truncated"),
  };
};

export interface FalqWorkspaceFile {
  readonly ok: boolean;
  readonly path: string;
  readonly content: string;
  readonly size_bytes: number;
  readonly is_binary: boolean;
  readonly mime_type: string;
  readonly truncated: boolean;
  /** Names this content for `if_revision`; empty when the server keeps none. */
  readonly revision: string;
  readonly total_lines: number;
  readonly start_line: number;
  readonly end_line: number;
  /** Optional inline Blood syntax tokens when requested with `?syntax=1`. */
  readonly syntax?: FalqWorkspaceSyntaxTokens | null;
  readonly error: string;
}

export const parseFalqWorkspaceFile: FalqParser<FalqWorkspaceFile> = (raw) => {
  const o = obj(raw);
  const syntax = optNull(o, "syntax", parseFalqWorkspaceSyntaxTokens);
  return {
    ok: reqBool(o, "ok"),
    path: str(o, "path"),
    content: str(o, "content"),
    size_bytes: num(o, "size_bytes"),
    is_binary: flag(o, "is_binary"),
    mime_type: str(o, "mime_type"),
    truncated: flag(o, "truncated"),
    revision: str(o, "revision"),
    total_lines: num(o, "total_lines"),
    start_line: num(o, "start_line"),
    end_line: num(o, "end_line"),
    ...(syntax !== undefined ? { syntax } : {}),
    error: str(o, "error"),
  };
};

export interface FalqWorkspaceFileLinesReply {
  readonly ok: boolean;
  readonly path: string;
  readonly total_lines: number;
  readonly start_line: number;
  readonly end_line: number;
  readonly lines: ReadonlyArray<string>;
  readonly size_bytes: number;
  readonly has_more: boolean;
  readonly query_matches?: ReadonlyArray<number>;
  readonly matches?: ReadonlyArray<{ readonly line: number; readonly text: string }>;
  readonly error: string;
}

export const parseFalqWorkspaceFileLinesReply: FalqParser<FalqWorkspaceFileLinesReply> = (raw) => {
  const o = obj(raw);
  const queryMatches =
    o.query_matches === undefined ? undefined : numArr(o, "query_matches");
  const matches =
    o.matches === undefined
      ? undefined
      : arr(o, "matches", (item) => {
          const m = obj(item);
          return {
            line: num(m, "line"),
            text: str(m, "text"),
          };
        });
  return {
    ok: flag(o, "ok", true),
    path: str(o, "path"),
    total_lines: num(o, "total_lines"),
    start_line: num(o, "start_line"),
    end_line: num(o, "end_line"),
    lines: strArr(o, "lines"),
    size_bytes: num(o, "size_bytes"),
    has_more: flag(o, "has_more"),
    ...(queryMatches !== undefined ? { query_matches: queryMatches } : {}),
    ...(matches !== undefined ? { matches } : {}),
    error: str(o, "error"),
  };
};

export interface FalqMarkdownOutlineHeading {
  readonly level: number;
  readonly slug: string;
  readonly text: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly byte_start: number;
  readonly byte_end: number;
}

export const parseFalqMarkdownOutlineHeading: FalqParser<FalqMarkdownOutlineHeading> = (raw) => {
  const o = obj(raw);
  return {
    level: num(o, "level"),
    slug: str(o, "slug"),
    text: str(o, "text"),
    start_line: num(o, "start_line"),
    end_line: num(o, "end_line"),
    byte_start: num(o, "byte_start"),
    byte_end: num(o, "byte_end"),
  };
};

export interface FalqWorkspaceMarkdownOutline {
  readonly path: string;
  readonly title: string;
  readonly total_bytes: number;
  readonly total_lines: number;
  readonly headings: ReadonlyArray<FalqMarkdownOutlineHeading>;
  readonly headings_truncated: boolean;
}

export const parseFalqWorkspaceMarkdownOutline: FalqParser<FalqWorkspaceMarkdownOutline> = (
  raw,
) => {
  const o = obj(raw);
  return {
    path: str(o, "path"),
    title: str(o, "title"),
    total_bytes: num(o, "total_bytes"),
    total_lines: num(o, "total_lines"),
    headings: arr(o, "headings", parseFalqMarkdownOutlineHeading),
    headings_truncated: flag(o, "headings_truncated"),
  };
};

export interface FalqMarkdownChunk {
  readonly text: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly byte_start: number;
  readonly byte_end: number;
}

export const parseFalqMarkdownChunk: FalqParser<FalqMarkdownChunk> = (raw) => {
  const o = obj(raw);
  return {
    text: str(o, "text"),
    start_line: num(o, "start_line"),
    end_line: num(o, "end_line"),
    byte_start: num(o, "byte_start"),
    byte_end: num(o, "byte_end"),
  };
};

export interface FalqMarkdownChunksReply {
  readonly path: string;
  readonly title: string;
  readonly total_bytes: number;
  readonly total_lines: number;
  readonly headings: ReadonlyArray<FalqMarkdownOutlineHeading>;
  readonly headings_truncated: boolean;
  readonly frontmatter: string;
  readonly definitions: string;
  readonly chunks: ReadonlyArray<FalqMarkdownChunk>;
}

export const parseFalqMarkdownChunksReply: FalqParser<FalqMarkdownChunksReply> = (raw) => {
  const o = obj(raw);
  return {
    path: str(o, "path"),
    title: str(o, "title"),
    total_bytes: num(o, "total_bytes"),
    total_lines: num(o, "total_lines"),
    headings: arr(o, "headings", parseFalqMarkdownOutlineHeading),
    headings_truncated: flag(o, "headings_truncated"),
    frontmatter: str(o, "frontmatter"),
    definitions: str(o, "definitions"),
    chunks: arr(o, "chunks", parseFalqMarkdownChunk),
  };
};

export interface FalqMarkdownRenderReply {
  readonly ok: boolean;
  readonly html: string;
  readonly title: string;
  readonly excerpt: string;
}

export const parseFalqMarkdownRenderReply: FalqParser<FalqMarkdownRenderReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: o.ok === undefined ? true : reqBool(o, "ok"),
    html: str(o, "html"),
    title: str(o, "title"),
    excerpt: str(o, "excerpt"),
  };
};

export interface FalqMarkdownRenderBatchItem {
  readonly id: string;
  readonly ok: boolean;
  readonly html: string;
  readonly title: string;
  readonly excerpt: string;
  readonly error: string;
}

export interface FalqMarkdownRenderBatchReply {
  readonly ok: boolean;
  readonly items: ReadonlyArray<FalqMarkdownRenderBatchItem>;
}

const parseFalqMarkdownRenderBatchItem: FalqParser<FalqMarkdownRenderBatchItem> = (raw) => {
  const o = obj(raw);
  return {
    id: str(o, "id"),
    ok: flag(o, "ok", true),
    html: str(o, "html"),
    title: str(o, "title"),
    excerpt: str(o, "excerpt"),
    error: str(o, "error"),
  };
};

export const parseFalqMarkdownRenderBatchReply: FalqParser<FalqMarkdownRenderBatchReply> = (
  raw,
) => {
  const o = obj(raw);
  const key = Array.isArray(o.items) ? "items" : "results";
  return {
    ok: flag(o, "ok", true),
    items: arr(o, key, parseFalqMarkdownRenderBatchItem),
  };
};

export interface FalqDocumentSearchHit {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly snippet: string;
  readonly score: number;
  readonly updated_at: number;
}

const parseFalqDocumentSearchHit: FalqParser<FalqDocumentSearchHit> = (raw) => {
  const o = obj(raw);
  return {
    id: str(o, "id"),
    title: str(o, "title"),
    path: str(o, "path"),
    snippet: str(o, "snippet"),
    score: num(o, "score"),
    updated_at: num(o, "updated_at"),
  };
};

export interface FalqDocumentSearchReply {
  readonly documents: ReadonlyArray<FalqDocumentSearchHit>;
}

export const parseFalqDocumentSearchReply: FalqParser<FalqDocumentSearchReply> = (raw) => {
  const o = obj(raw);
  const key = Array.isArray(o.documents) ? "documents" : "results";
  return {
    documents: arr(o, key, parseFalqDocumentSearchHit),
  };
};

// ---- Blood 0.0.23 Server Mermaid & Workspace Previews ----

export interface FalqMermaidReply {
  readonly ok: boolean;
  readonly svg: string;
  readonly error: string;
}

export const parseFalqMermaidReply: FalqParser<FalqMermaidReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    svg: str(o, "svg"),
    error: str(o, "error"),
  };
};

export interface FalqWorkspaceArchiveEntry {
  readonly name: string;
  readonly path: string;
  readonly size: number;
  readonly compressed_size: number;
  readonly is_dir: boolean;
  readonly mtime_ms: number;
}

export interface FalqWorkspaceArchivePreview {
  readonly ok: boolean;
  readonly path: string;
  readonly format: string;
  readonly entries: ReadonlyArray<FalqWorkspaceArchiveEntry>;
  readonly total_entries: number;
  readonly total_uncompressed_bytes: number;
  readonly truncated: boolean;
  readonly error: string;
}

export const parseFalqWorkspaceArchivePreview: FalqParser<FalqWorkspaceArchivePreview> = (raw) => {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    path: str(o, "path"),
    format: str(o, "format"),
    entries: arr(o, "entries", (item) => {
      const e = obj(item);
      const name = str(e, "name") || str(e, "path");
      return {
        name,
        path: name,
        size: num(e, "size"),
        compressed_size: num(e, "compressed_size"),
        is_dir: flag(e, "is_dir"),
        mtime_ms: num(e, "mtime_ms"),
      };
    }),
    total_entries: num(o, "total_entries"),
    total_uncompressed_bytes: num(o, "total_uncompressed_bytes"),
    truncated: flag(o, "truncated"),
    error: str(o, "error"),
  };
};

export interface FalqWorkspaceArchiveEntryPreview {
  readonly ok: boolean;
  readonly path: string;
  readonly entry: string;
  readonly mime: string;
  readonly truncated: boolean;
  readonly size_bytes: number;
  readonly text: string | null;
  readonly base64: string | null;
  readonly error: string;
}

export const parseFalqWorkspaceArchiveEntryPreview: FalqParser<FalqWorkspaceArchiveEntryPreview> = (
  raw,
) => {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    path: str(o, "path"),
    entry: str(o, "entry"),
    mime: str(o, "mime"),
    truncated: flag(o, "truncated"),
    size_bytes: num(o, "size_bytes"),
    text: typeof o.text === "string" ? o.text : null,
    base64: typeof o.base64 === "string" ? o.base64 : null,
    error: str(o, "error"),
  };
};

export interface FalqWorkspaceCsvPreview {
  readonly ok: boolean;
  readonly path: string;
  readonly delimiter: string;
  readonly headers: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly offset: number;
  readonly returned: number;
  readonly has_more: boolean;
  readonly total_bytes: number;
  readonly total_rows: number;
  readonly truncated: boolean;
  readonly error: string;
}

export const parseFalqWorkspaceCsvPreview: FalqParser<FalqWorkspaceCsvPreview> = (raw) => {
  const o = obj(raw);
  const rows = arr(o, "rows", (rowRaw) => {
    if (!Array.isArray(rowRaw)) fail();
    return rowRaw.map((cell) => (typeof cell === "string" ? cell : String(cell ?? "")));
  });
  const offset = num(o, "offset");
  const returned = num(o, "returned", rows.length);
  const hasMore = flag(o, "has_more", flag(o, "truncated"));
  return {
    ok: flag(o, "ok", true),
    path: str(o, "path"),
    delimiter: str(o, "delimiter", ","),
    headers: strArr(o, "headers"),
    rows,
    offset,
    returned,
    has_more: hasMore,
    total_bytes: num(o, "total_bytes"),
    total_rows: num(o, "total_rows", offset + returned),
    truncated: flag(o, "truncated", hasMore),
    error: str(o, "error"),
  };
};

export interface FalqSyntaxToken {
  readonly kind: string;
  readonly start: number;
  readonly end: number;
}

export interface FalqWorkspaceSyntaxTokens {
  readonly ok: boolean;
  readonly lang: string;
  readonly supported: boolean;
  readonly kinds: ReadonlyArray<string>;
  readonly lines: ReadonlyArray<ReadonlyArray<FalqSyntaxToken>>;
  readonly error: string;
}

// ---- Wave 25B Workspace Previews & Symbols ----

export interface FalqDocumentPreviewPage {
  readonly title: string;
  readonly html: string;
}

export interface FalqDocumentPreviewSheet {
  readonly name: string;
  readonly headers: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly total_rows: number;
  readonly truncated: boolean;
}

export interface FalqDocumentPreviewTocItem {
  readonly id: string;
  readonly level: number;
  readonly text: string;
}

export interface FalqWorkspacePreviewDocument {
  readonly ok: boolean;
  readonly path: string;
  readonly format: string;
  readonly title: string;
  readonly html: string;
  readonly toc: ReadonlyArray<FalqDocumentPreviewTocItem>;
  readonly pages: ReadonlyArray<FalqDocumentPreviewPage>;
  readonly sheets: ReadonlyArray<FalqDocumentPreviewSheet>;
  readonly total_bytes: number;
  readonly truncated: boolean;
  readonly error: string;
}

export const parseFalqWorkspacePreviewDocument: FalqParser<FalqWorkspacePreviewDocument> = (
  raw,
) => {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    path: str(o, "path"),
    format: str(o, "format"),
    title: str(o, "title"),
    html: str(o, "html"),
    toc: arr(o, "toc", (item) => {
      const t = obj(item);
      return {
        id: str(t, "id"),
        level: num(t, "level", 1),
        text: str(t, "text"),
      };
    }),
    pages: arr(o, "pages", (item) => {
      const p = obj(item);
      return { title: str(p, "title"), html: str(p, "html") };
    }),
    sheets: arr(o, "sheets", (item) => {
      const s = obj(item);
      const rows = arr(s, "rows", (rowRaw) => {
        if (!Array.isArray(rowRaw)) fail();
        return rowRaw.map((cell) => (typeof cell === "string" ? cell : String(cell ?? "")));
      });
      return {
        name: str(s, "name"),
        headers: strArr(s, "headers"),
        rows,
        total_rows: num(s, "total_rows", rows.length),
        truncated: flag(s, "truncated"),
      };
    }),
    total_bytes: num(o, "total_bytes"),
    truncated: flag(o, "truncated"),
    error: str(o, "error"),
  };
};

export interface FalqPdfSearchMatch {
  readonly page: number;
  readonly count: number;
  readonly snippet: string;
}

export interface FalqWorkspacePreviewPdfMeta {
  readonly ok: boolean;
  readonly path: string;
  readonly page_count: number;
  readonly size_bytes: number;
  readonly title: string;
  readonly author: string;
  readonly encrypted: boolean;
  readonly matches: ReadonlyArray<FalqPdfSearchMatch>;
  readonly error: string;
}

export const parseFalqWorkspacePreviewPdfMeta: FalqParser<FalqWorkspacePreviewPdfMeta> = (raw) => {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    path: str(o, "path"),
    page_count: num(o, "page_count"),
    size_bytes: num(o, "size_bytes", num(o, "total_bytes")),
    title: str(o, "title"),
    author: str(o, "author"),
    encrypted: flag(o, "encrypted"),
    matches: arr(o, "matches", (item) => {
      const m = obj(item);
      return {
        page: num(m, "page"),
        count: num(m, "count", 1),
        snippet: str(m, "excerpt") || str(m, "snippet"),
      };
    }),
    error: str(o, "error"),
  };
};

export interface FalqParquetColumn {
  readonly name: string;
  readonly physical_type: string;
  readonly logical_type: string;
  readonly nullable: boolean;
  readonly null_count: number | null;
  readonly min_value: string | null;
  readonly max_value: string | null;
  readonly distinct_count: number | null;
}

export interface FalqParquetRowGroup {
  readonly index: number;
  readonly row_count: number;
  readonly total_byte_size: number;
  readonly compressed_bytes: number;
}

export interface FalqWorkspacePreviewParquet {
  readonly ok: boolean;
  readonly path: string;
  readonly row_count: number;
  readonly row_group_count: number;
  readonly size_bytes: number;
  readonly created_by: string;
  readonly columns: ReadonlyArray<FalqParquetColumn>;
  readonly row_groups: ReadonlyArray<FalqParquetRowGroup>;
  readonly error: string;
}

const optStatStr = (o: Record<string, unknown>, k: string): string | null => {
  const v = o[k];
  if (v === undefined || v === null) return null;
  return typeof v === "string" ? v : String(v);
};

const optStatNum = (o: Record<string, unknown>, k: string): number | null => {
  const v = o[k];
  if (v === undefined || v === null) return null;
  return typeof v === "number" && !Number.isNaN(v) ? v : null;
};

export const parseFalqWorkspacePreviewParquet: FalqParser<FalqWorkspacePreviewParquet> = (raw) => {
  const o = obj(raw);
  const rowGroups: ReadonlyArray<FalqParquetRowGroup> = Array.isArray(o.row_groups)
    ? arr(o, "row_groups", (item) => {
        const g = obj(item);
        return {
          index: num(g, "index"),
          row_count: num(g, "row_count", num(g, "num_rows")),
          total_byte_size: num(g, "total_byte_size", num(g, "uncompressed_bytes")),
          compressed_bytes: num(g, "compressed_bytes"),
        };
      })
    : [];
  const rowGroupsNum =
    typeof o.row_groups === "number" && !Number.isNaN(o.row_groups)
      ? o.row_groups
      : rowGroups.length;
  return {
    ok: flag(o, "ok", true),
    path: str(o, "path"),
    row_count: num(o, "row_count", num(o, "num_rows")),
    row_group_count: num(o, "row_group_count", rowGroupsNum),
    size_bytes: num(o, "size_bytes", num(o, "total_bytes")),
    created_by: str(o, "created_by"),
    columns: arr(o, "columns", (item) => {
      const c = obj(item);
      return {
        name: str(c, "name"),
        physical_type: str(c, "physical_type") || str(c, "type"),
        logical_type: str(c, "logical_type"),
        nullable: flag(c, "nullable", true),
        null_count: optStatNum(c, "null_count"),
        min_value: optStatStr(c, "min_value") ?? optStatStr(c, "min"),
        max_value: optStatStr(c, "max_value") ?? optStatStr(c, "max"),
        distinct_count: optStatNum(c, "distinct_count"),
      };
    }),
    row_groups: rowGroups,
    error: str(o, "error"),
  };
};

export interface FalqBinarySection {
  readonly name: string;
  readonly size: number;
  readonly offset: number;
  readonly address: string;
  readonly flags: string;
}

export interface FalqWorkspacePreviewBinaryInfo {
  readonly ok: boolean;
  readonly path: string;
  readonly format: string;
  readonly arch: string;
  readonly bits: number;
  readonly endian: string;
  readonly file_type: string;
  readonly entry_point: string;
  readonly size_bytes: number;
  readonly sections: ReadonlyArray<FalqBinarySection>;
  readonly libraries: ReadonlyArray<string>;
  readonly imports: ReadonlyArray<string>;
  readonly exports: ReadonlyArray<string>;
  readonly error: string;
}

export const parseFalqWorkspacePreviewBinaryInfo: FalqParser<FalqWorkspacePreviewBinaryInfo> = (
  raw,
) => {
  const o = obj(raw);
  const libraries = Array.isArray(o.imports_or_needed)
    ? strArr(o, "imports_or_needed")
    : Array.isArray(o.libraries)
      ? strArr(o, "libraries")
      : Array.isArray(o.dynamic_libraries)
        ? strArr(o, "dynamic_libraries")
        : Array.isArray(o.imports)
          ? strArr(o, "imports")
          : [];
  return {
    ok: flag(o, "ok", true),
    path: str(o, "path"),
    format: str(o, "format"),
    arch: str(o, "arch") || str(o, "architecture") || str(o, "machine"),
    bits: num(o, "bits"),
    endian: str(o, "endian"),
    file_type: str(o, "file_type") || str(o, "kind"),
    entry_point:
      typeof o.entry_point === "number"
        ? `0x${o.entry_point.toString(16)}`
        : str(o, "entry_point"),
    size_bytes: num(o, "size_bytes", num(o, "total_bytes")),
    sections: arr(o, "sections", (item) => {
      const s = obj(item);
      return {
        name: str(s, "name"),
        size: num(s, "size"),
        offset: num(s, "offset"),
        address:
          typeof s.address === "number" ? `0x${s.address.toString(16)}` : str(s, "address"),
        flags: str(s, "flags"),
      };
    }),
    libraries,
    imports: strArr(o, "imports"),
    exports: strArr(o, "exports"),
    error: str(o, "error"),
  };
};

export interface FalqWorkspaceSymbol {
  readonly name: string;
  readonly kind: string;
  readonly path: string;
  readonly line: number;
  readonly end_line: number;
  readonly column: number;
  readonly depth: number;
  readonly container: string;
  readonly signature: string;
}

export interface FalqWorkspaceSymbolsReply {
  readonly ok: boolean;
  readonly path: string;
  readonly symbols: ReadonlyArray<FalqWorkspaceSymbol>;
  readonly truncated: boolean;
  readonly error: string;
}

export const parseFalqWorkspaceSymbolsReply: FalqParser<FalqWorkspaceSymbolsReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    path: str(o, "path"),
    symbols: arr(o, "symbols", (item) => {
      const s = obj(item);
      const line = num(s, "line", num(s, "start_line", 1));
      return {
        name: str(s, "name"),
        kind: str(s, "kind", "symbol"),
        path: str(s, "path"),
        line,
        end_line: num(s, "end_line", line),
        column: num(s, "col", num(s, "column")),
        depth: num(s, "depth", 0),
        container: str(s, "container"),
        signature: str(s, "signature"),
      };
    }),
    truncated: flag(o, "truncated"),
    error: str(o, "error"),
  };
};

export const parseFalqWorkspaceSyntaxTokens: FalqParser<FalqWorkspaceSyntaxTokens> = (raw) => {
  const o = obj(raw);
  const kinds = strArr(o, "kinds");
  return {
    ok: flag(o, "ok", true),
    lang: str(o, "lang"),
    supported: flag(o, "supported", str(o, "lang").length > 0),
    kinds,
    lines: arr(o, "lines", (lineRaw) => {
      if (!Array.isArray(lineRaw)) fail();
      return lineRaw.map((tokRaw) => {
        if (Array.isArray(tokRaw)) {
          const start = typeof tokRaw[0] === "number" ? tokRaw[0] : 0;
          const end = typeof tokRaw[1] === "number" ? tokRaw[1] : start;
          const kindIdx = typeof tokRaw[2] === "number" ? tokRaw[2] : -1;
          return {
            kind: kindIdx >= 0 && kindIdx < kinds.length ? (kinds[kindIdx] ?? "plain") : "plain",
            start,
            end,
          };
        }
        const t = obj(tokRaw);
        return {
          kind: str(t, "kind"),
          start: num(t, "start"),
          end: num(t, "end"),
        };
      });
    }),
    error: str(o, "error"),
  };
};

export interface FalqBrowse {
  readonly path: string;
  readonly parent: string;
  readonly entries: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
    readonly kind: string;
    readonly is_git_repo: boolean;
  }>;
  readonly truncated: boolean;
}

export const parseFalqBrowse: FalqParser<FalqBrowse> = (raw) => {
  const o = obj(raw);
  return {
    path: str(o, "path"),
    parent: str(o, "parent"),
    entries: arr(o, "entries", (item) => {
      const e = obj(item);
      return {
        name: str(e, "name"),
        path: reqStr(e, "path"),
        kind: str(e, "kind", "dir"),
        is_git_repo: flag(e, "is_git_repo"),
      };
    }),
    truncated: flag(o, "truncated"),
  };
};

// ---- Git & PRs ----

export interface FalqGitFileChange {
  readonly path: string;
  readonly insertions: number;
  readonly deletions: number;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untracked: boolean;
  readonly conflicted: boolean;
}

export const parseFalqGitFileChange: FalqParser<FalqGitFileChange> = (raw) => {
  const o = obj(raw);
  return {
    path: reqStr(o, "path"),
    insertions: num(o, "insertions"),
    deletions: num(o, "deletions"),
    staged: flag(o, "staged"),
    unstaged: flag(o, "unstaged"),
    untracked: flag(o, "untracked"),
    conflicted: flag(o, "conflicted"),
  };
};

export interface FalqGitBranchChanges {
  readonly base_ref: string;
  readonly insertions: number;
  readonly deletions: number;
}

export const parseFalqGitBranchChanges: FalqParser<FalqGitBranchChanges> = (raw) => {
  const o = obj(raw);
  return {
    base_ref: str(o, "base_ref"),
    insertions: num(o, "insertions"),
    deletions: num(o, "deletions"),
  };
};

export interface FalqGitPr {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly base_ref: string;
  readonly head_ref: string;
  readonly state: string;
  readonly is_draft: boolean;
  readonly updated_at: string;
}

export const parseFalqGitPr: FalqParser<FalqGitPr> = (raw) => {
  const o = obj(raw);
  return {
    number: num(o, "number"),
    title: str(o, "title"),
    url: str(o, "url"),
    base_ref: str(o, "base_ref"),
    head_ref: str(o, "head_ref"),
    state: str(o, "state", "open"),
    is_draft: flag(o, "is_draft"),
    updated_at: str(o, "updated_at"),
  };
};

export interface FalqGitRichFields {
  readonly cwd: string;
  readonly repo_root: string;
  readonly branch: string;
  readonly detached: boolean;
  readonly head_oid: string;
  readonly is_default_ref: boolean;
  readonly has_primary_remote: boolean;
  readonly provider_kind: string;
  readonly provider_name: string;
  readonly provider_base_url: string;
  readonly upstream_ref: string;
  readonly has_upstream: boolean;
  readonly ahead: number;
  readonly behind: number;
  readonly ahead_of_default: number;
  readonly operation_state: string;
  readonly stash_count: number;
  readonly staged_count: number;
  readonly unstaged_count: number;
  readonly untracked_count: number;
  readonly conflicted_count: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly files_digest: string;
  readonly files: ReadonlyArray<FalqGitFileChange>;
  readonly branch_changes?: FalqGitBranchChanges | null;
  readonly refs_revision: number | string;
  readonly pr?: FalqGitPr | null;
}

function parseGitRichFields(o: Record<string, unknown>): FalqGitRichFields {
  const branch_changes = optNull(o, "branch_changes", parseFalqGitBranchChanges);
  const pr = optNull(o, "pr", parseFalqGitPr);
  return {
    cwd: str(o, "cwd"),
    repo_root: str(o, "repo_root"),
    branch: str(o, "branch"),
    detached: flag(o, "detached"),
    head_oid: str(o, "head_oid"),
    is_default_ref: flag(o, "is_default_ref"),
    has_primary_remote: flag(o, "has_primary_remote"),
    provider_kind: str(o, "provider_kind"),
    provider_name: str(o, "provider_name"),
    provider_base_url: str(o, "provider_base_url"),
    upstream_ref: str(o, "upstream_ref"),
    has_upstream: flag(o, "has_upstream"),
    ahead: num(o, "ahead"),
    behind: num(o, "behind"),
    ahead_of_default: num(o, "ahead_of_default"),
    operation_state: str(o, "operation_state"),
    stash_count: num(o, "stash_count"),
    staged_count: num(o, "staged_count"),
    unstaged_count: num(o, "unstaged_count"),
    untracked_count: num(o, "untracked_count"),
    conflicted_count: num(o, "conflicted_count"),
    insertions: num(o, "insertions"),
    deletions: num(o, "deletions"),
    files_digest: str(o, "files_digest"),
    files: arr(o, "files", parseFalqGitFileChange),
    ...(branch_changes !== undefined ? { branch_changes } : {}),
    refs_revision: numOrStr(o, "refs_revision", 0),
    ...(pr !== undefined ? { pr } : {}),
  };
}

export interface FalqGitStatus extends FalqGitRichFields {
  readonly ok: boolean;
  readonly summary?: {
    readonly repo_root: string;
    readonly branch: string;
    readonly head_oid: string;
    readonly changed_files: number;
  } | null;
  readonly rev: number;
  readonly error: string;
}

export const parseFalqGitStatus: FalqParser<FalqGitStatus> = (raw) => {
  const o = obj(raw);
  const summary = optNull(o, "summary", (sRaw) => {
    const s = obj(sRaw);
    return {
      repo_root: str(s, "repo_root"),
      branch: str(s, "branch"),
      head_oid: str(s, "head_oid"),
      changed_files: num(s, "changed_files"),
    };
  });
  return {
    ok: reqBool(o, "ok"),
    ...(summary !== undefined ? { summary } : {}),
    ...parseGitRichFields(o),
    rev: num(o, "rev"),
    error: str(o, "error"),
  };
};

export interface FalqGitRefs {
  readonly ok: boolean;
  readonly refs: ReadonlyArray<{
    readonly name: string;
    readonly is_current: boolean;
    readonly is_remote: boolean;
    readonly is_default: boolean;
    readonly upstream_ref: string;
    readonly worktree_path: string;
    readonly is_at_repo_root: boolean;
  }>;
  readonly error: string;
}

export const parseFalqGitRefs: FalqParser<FalqGitRefs> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    refs: arr(o, "refs", (item) => {
      const r = obj(item);
      return {
        name: reqStr(r, "name"),
        is_current: flag(r, "is_current"),
        is_remote: flag(r, "is_remote"),
        is_default: flag(r, "is_default"),
        upstream_ref: str(r, "upstream_ref"),
        worktree_path: str(r, "worktree_path"),
        is_at_repo_root: flag(r, "is_at_repo_root"),
      };
    }),
    error: str(o, "error"),
  };
};

export interface FalqGitBranchCommits {
  readonly ok: boolean;
  readonly merge_base: string;
  readonly commits: ReadonlyArray<{
    readonly hash: string;
    readonly author: string;
    readonly date: string;
    readonly subject: string;
  }>;
  readonly error: string;
}

export const parseFalqGitBranchCommits: FalqParser<FalqGitBranchCommits> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    merge_base: str(o, "merge_base"),
    commits: arr(o, "commits", (item) => {
      const c = obj(item);
      return {
        hash: reqStr(c, "hash"),
        author: str(c, "author"),
        date: str(c, "date"),
        subject: str(c, "subject"),
      };
    }),
    error: str(o, "error"),
  };
};

export interface FalqGitPrCreateReply {
  readonly ok: boolean;
  readonly error: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly base_ref: string;
  readonly head_ref: string;
  readonly state: string;
  readonly is_draft: boolean;
}

export const parseFalqGitPrCreateReply: FalqParser<FalqGitPrCreateReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    number: num(o, "number"),
    title: str(o, "title"),
    url: str(o, "url"),
    base_ref: str(o, "base_ref"),
    head_ref: str(o, "head_ref"),
    state: str(o, "state", "open"),
    is_draft: flag(o, "is_draft"),
  };
};

interface FalqResolvedPrInfo {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly base_ref: string;
  readonly head_ref: string;
  readonly state: string;
  readonly is_draft: boolean;
  readonly host: string;
  readonly repository: string;
}

const parseResolvedPrInfo: FalqParser<FalqResolvedPrInfo> = (raw) => {
  const o = obj(raw);
  return {
    number: num(o, "number"),
    title: str(o, "title"),
    url: str(o, "url"),
    base_ref: str(o, "base_ref"),
    head_ref: str(o, "head_ref"),
    state: str(o, "state", "open"),
    is_draft: flag(o, "is_draft"),
    host: str(o, "host", "github.com"),
    repository: str(o, "repository"),
  };
};

export interface FalqGitPrResolveReply {
  readonly ok: boolean;
  readonly error: string;
  readonly reason: string;
  readonly pull_request?: FalqResolvedPrInfo | null;
}

export const parseFalqGitPrResolveReply: FalqParser<FalqGitPrResolveReply> = (raw) => {
  const o = obj(raw);
  const pull_request = optNull(o, "pull_request", parseResolvedPrInfo);
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    reason: str(o, "reason"),
    ...(pull_request !== undefined ? { pull_request } : {}),
  };
};

export interface FalqGitPrPrepareThreadReply {
  readonly ok: boolean;
  readonly error: string;
  readonly reason: string;
  readonly branch: string;
  readonly worktree_path: string;
  readonly pull_request?: FalqResolvedPrInfo | null;
}

export const parseFalqGitPrPrepareThreadReply: FalqParser<FalqGitPrPrepareThreadReply> = (raw) => {
  const o = obj(raw);
  const pull_request = optNull(o, "pull_request", parseResolvedPrInfo);
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    reason: str(o, "reason"),
    branch: str(o, "branch"),
    worktree_path: str(o, "worktree_path"),
    ...(pull_request !== undefined ? { pull_request } : {}),
  };
};

export interface FalqThreadPrLinksReply {
  readonly ok: boolean;
  readonly error: string;
  readonly reason: string;
  readonly links: ReadonlyArray<FalqThreadPrLink>;
}

export const parseFalqThreadPrLinksReply: FalqParser<FalqThreadPrLinksReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    reason: str(o, "reason"),
    links: arr(o, "links", parseFalqThreadPrLink),
  };
};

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

export interface FalqPrViewReply {
  readonly ok: boolean;
  readonly error: string;
  readonly reason: string;
  readonly summary?: unknown;
  readonly detail?: unknown;
  readonly preview?: unknown;
  readonly checks?: unknown;
  readonly activity?: unknown;
  readonly files_viewed?: ReadonlyArray<unknown> | null;
  readonly files_viewed_truncated?: boolean;
}

export const parseFalqPrViewReply: FalqParser<FalqPrViewReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    reason: str(o, "reason"),
    ...(o.summary !== undefined ? { summary: o.summary } : {}),
    ...(o.detail !== undefined ? { detail: o.detail } : {}),
    ...(o.preview !== undefined ? { preview: o.preview } : {}),
    ...(o.checks !== undefined ? { checks: o.checks } : {}),
    ...(o.activity !== undefined ? { activity: o.activity } : {}),
    ...(o.files_viewed === null
      ? { files_viewed: null }
      : o.files_viewed !== undefined
        ? { files_viewed: unknownArr(o, "files_viewed") }
        : {}),
    ...(o.files_viewed_truncated !== undefined
      ? { files_viewed_truncated: reqBool(o, "files_viewed_truncated") }
      : {}),
  };
};

export interface FalqPrDiffFileContentsReply {
  readonly ok: boolean;
  readonly error: string;
  readonly reason: string;
  readonly old_contents: string;
  readonly new_contents: string;
}

export const parseFalqPrDiffFileContentsReply: FalqParser<FalqPrDiffFileContentsReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    reason: str(o, "reason"),
    old_contents: str(o, "old_contents"),
    new_contents: str(o, "new_contents"),
  };
};

export interface FalqPrFilesViewedReply {
  readonly ok: boolean;
  readonly error: string;
  readonly reason: string;
  readonly files: ReadonlyArray<unknown>;
  readonly truncated: boolean;
}

export const parseFalqPrFilesViewedReply: FalqParser<FalqPrFilesViewedReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    reason: str(o, "reason"),
    files: unknownArr(o, "files"),
    truncated: flag(o, "truncated"),
  };
};

export interface FalqPrCandidatesReply {
  readonly ok: boolean;
  readonly error: string;
  readonly reason: string;
  readonly candidates: ReadonlyArray<unknown>;
  readonly truncated: boolean;
}

export const parseFalqPrCandidatesReply: FalqParser<FalqPrCandidatesReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    reason: str(o, "reason"),
    candidates: unknownArr(o, "candidates"),
    truncated: flag(o, "truncated"),
  };
};

export interface FalqPrLinkedThreadsReply {
  readonly ok: boolean;
  readonly error: string;
  readonly reason: string;
  readonly thread_ids: ReadonlyArray<string>;
}

export const parseFalqPrLinkedThreadsReply: FalqParser<FalqPrLinkedThreadsReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    reason: str(o, "reason"),
    thread_ids: strArr(o, "thread_ids"),
  };
};

export interface FalqSourceControlDiscoverReply {
  readonly ok: boolean;
  readonly error: string;
  readonly reason: string;
  readonly providers: ReadonlyArray<unknown>;
}

export const parseFalqSourceControlDiscoverReply: FalqParser<FalqSourceControlDiscoverReply> = (
  raw,
) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    reason: str(o, "reason"),
    providers: unknownArr(o, "providers"),
  };
};

export interface FalqGitBranches {
  readonly ok: boolean;
  readonly branches: ReadonlyArray<{ readonly name: string; readonly current: boolean }>;
  readonly error: string;
}

export const parseFalqGitBranches: FalqParser<FalqGitBranches> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    branches: arr(o, "branches", (item) => {
      const b = obj(item);
      return { name: reqStr(b, "name"), current: flag(b, "current") };
    }),
    error: str(o, "error"),
  };
};

export interface FalqGitLog {
  readonly ok: boolean;
  readonly commits: ReadonlyArray<{
    readonly hash: string;
    readonly author: string;
    readonly date: string;
    readonly subject: string;
  }>;
  readonly error: string;
}

export const parseFalqGitLog: FalqParser<FalqGitLog> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    commits: arr(o, "commits", (item) => {
      const c = obj(item);
      return {
        hash: reqStr(c, "hash"),
        author: str(c, "author"),
        date: str(c, "date"),
        subject: str(c, "subject"),
      };
    }),
    error: str(o, "error"),
  };
};

export interface FalqGitDiffFile {
  readonly path: string;
  readonly previous_path: string;
  readonly change_type: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

export const parseFalqGitDiffFile: FalqParser<FalqGitDiffFile> = (raw) => {
  const o = obj(raw);
  const previousPath = str(o, "previous_path") || str(o, "old_path");
  const changeType = str(o, "change_type") || str(o, "change") || str(o, "status");
  return {
    path: reqStr(o, "path"),
    previous_path: previousPath,
    change_type: changeType,
    additions: num(o, "additions") || num(o, "insertions"),
    deletions: num(o, "deletions"),
    binary: flag(o, "binary"),
  };
};

export interface FalqGitDiff {
  readonly ok: boolean;
  readonly patch: string;
  readonly truncated: boolean;
  readonly patch_hash?: string;
  readonly files?: ReadonlyArray<FalqGitDiffFile>;
  readonly error: string;
}

export const parseFalqGitDiff: FalqParser<FalqGitDiff> = (raw) => {
  const o = obj(raw);
  const files = o.files === undefined ? undefined : arr(o, "files", parseFalqGitDiffFile);
  return {
    ok: reqBool(o, "ok"),
    patch: str(o, "patch"),
    truncated: flag(o, "truncated"),
    ...(o.patch_hash !== undefined ? { patch_hash: reqStr(o, "patch_hash") } : {}),
    ...(files !== undefined ? { files } : {}),
    error: str(o, "error"),
  };
};

export interface FalqGitDiffFileContentsReply {
  readonly ok: boolean;
  readonly path: string;
  readonly old_contents: string | null;
  readonly new_contents: string | null;
  readonly binary: boolean;
  readonly error: string;
}

const optNullableStr = (o: Record<string, unknown>, k: string): string | null => {
  const v = o[k];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") fail();
  return v;
};

export const parseFalqGitDiffFileContentsReply: FalqParser<FalqGitDiffFileContentsReply> = (
  raw,
) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    path: str(o, "path"),
    old_contents: optNullableStr(o, "old_contents"),
    new_contents: optNullableStr(o, "new_contents"),
    binary: flag(o, "binary"),
    error: str(o, "error"),
  };
};

/** Falq answers `ok: false` for a path the ref does not hold. */
export interface FalqGitFile {
  readonly ok: boolean;
  readonly content: string;
  readonly error: string;
}

export const parseFalqGitFile: FalqParser<FalqGitFile> = (raw) => {
  const o = obj(raw);
  return { ok: reqBool(o, "ok"), content: str(o, "content"), error: str(o, "error") };
};

export interface FalqGitUpstream {
  readonly ok: boolean;
  readonly status?: {
    readonly has_primary_remote: boolean;
    readonly has_upstream: boolean;
    readonly upstream_ref: string;
    readonly ahead: number;
    readonly behind: number;
  } | null;
  /** `<remote>/<branch>` names. */
  readonly remote_branches: ReadonlyArray<string>;
  readonly error: string;
}

export const parseFalqGitUpstream: FalqParser<FalqGitUpstream> = (raw) => {
  const o = obj(raw);
  const status = optNull(o, "status", (sRaw) => {
    const s = obj(sRaw);
    return {
      has_primary_remote: flag(s, "has_primary_remote"),
      has_upstream: flag(s, "has_upstream"),
      upstream_ref: str(s, "upstream_ref"),
      ahead: num(s, "ahead"),
      behind: num(s, "behind"),
    };
  });
  return {
    ok: reqBool(o, "ok"),
    ...(status !== undefined ? { status } : {}),
    remote_branches: strArr(o, "remote_branches"),
    error: str(o, "error"),
  };
};

export interface FalqGitWorktrees {
  readonly ok: boolean;
  readonly worktrees: ReadonlyArray<{
    readonly path: string;
    readonly head: string;
    readonly branch: string;
  }>;
  readonly error: string;
}

export const parseFalqGitWorktrees: FalqParser<FalqGitWorktrees> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    worktrees: arr(o, "worktrees", (item) => {
      const w = obj(item);
      return { path: reqStr(w, "path"), head: str(w, "head"), branch: str(w, "branch") };
    }),
    error: str(o, "error"),
  };
};

export interface FalqBlob {
  readonly ok: boolean;
  readonly id: string;
  readonly sha256: string;
  readonly mime_type: string;
  readonly size_bytes: number;
  readonly url: string;
  readonly error: string;
}

export const parseFalqBlob: FalqParser<FalqBlob> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    id: str(o, "id"),
    sha256: str(o, "sha256"),
    mime_type: str(o, "mime_type"),
    size_bytes: num(o, "size_bytes"),
    url: str(o, "url"),
    error: str(o, "error"),
  };
};

export interface FalqBlobFile {
  readonly found: boolean;
  readonly meta?: { readonly filename: string } | null;
}

export const parseFalqBlobFile: FalqParser<FalqBlobFile> = (raw) => {
  const o = obj(raw);
  const meta = optNull(o, "meta", (mRaw) => ({ filename: str(obj(mRaw), "filename") }));
  return {
    found: reqBool(o, "found"),
    ...(meta !== undefined ? { meta } : {}),
  };
};

export interface FalqTerminal {
  readonly id: string;
  readonly cwd: string;
  readonly rows: number;
  readonly cols: number;
  readonly pid: number;
  readonly has_running_subprocess: boolean;
  readonly label: string;
  readonly status: string;
  readonly exit_code?: number | null;
  readonly exit_signal?: number | string | null;
}

export const parseFalqTerminal: FalqParser<FalqTerminal> = (raw) => {
  const o = obj(raw);
  const exit_code = optNull(o, "exit_code", (v) =>
    typeof v === "number" && !Number.isNaN(v) ? v : fail(),
  );
  const exit_signal = optNull(o, "exit_signal", (v) =>
    typeof v === "string" || (typeof v === "number" && !Number.isNaN(v)) ? v : fail(),
  );
  return {
    id: reqStr(o, "id"),
    cwd: str(o, "cwd"),
    rows: num(o, "rows", 24),
    cols: num(o, "cols", 80),
    pid: num(o, "pid"),
    has_running_subprocess: flag(o, "has_running_subprocess"),
    label: str(o, "label"),
    status: str(o, "status", "running"),
    ...(exit_code !== undefined ? { exit_code } : {}),
    ...(exit_signal !== undefined ? { exit_signal } : {}),
  };
};

export interface FalqTerminals {
  readonly terminals: ReadonlyArray<FalqTerminal>;
}

export const parseFalqTerminals: FalqParser<FalqTerminals> = (raw) => ({
  terminals: arr(obj(raw), "terminals", parseFalqTerminal),
});

export interface FalqBootstrap {
  readonly epoch: string;
  readonly server_time_ms: number;
  readonly sequence: number;
  readonly hostname: string;
  readonly os: string;
  readonly version: string;
  readonly projects: ReadonlyArray<FalqProject>;
  readonly project_identities: Readonly<Record<string, FalqProjectIdentity>>;
  readonly threads: ReadonlyArray<FalqBootstrapThread>;
  /** The latest subagents and side chats, which `threads` leaves out. */
  readonly child_threads: ReadonlyArray<FalqBootstrapThread>;
  readonly pending_turns: ReadonlyArray<FalqTurn>;
  readonly pending_requests: ReadonlyArray<FalqPendingCard>;
  readonly subagents: ReadonlyArray<FalqSubagent>;
  readonly terminals: ReadonlyArray<FalqTerminal>;
  readonly local_servers: ReadonlyArray<FalqLocalServer>;
  readonly thread_branches: Readonly<Record<string, string>>;
  readonly branch_prs: Readonly<Record<string, FalqGitPr>>;
  readonly project_t3_json: Readonly<Record<string, string>>;
  readonly extensions?: unknown;
  readonly thread_pull_requests: ReadonlyArray<FalqThreadPrLink>;
  readonly waiting_thread_ids: ReadonlyArray<string>;
  readonly machines: ReadonlyArray<FalqMachine>;
  readonly models: ReadonlyArray<FalqModel>;
  readonly harnesses: ReadonlyArray<FalqHarness>;
  readonly commands: ReadonlyArray<FalqCommand>;
  readonly harness_commands?: Readonly<Record<string, ReadonlyArray<FalqHarnessCommand>>>;
  /** The folder of threads that belong to no project; empty when the server has none. */
  readonly scratch_workspace_root: string;
  /** Where new and cloned projects go. */
  readonly projects_dir: string;
  /** Stable UUID reported by the server for this environment; empty on older servers. */
  readonly environment_id: string;
  /** Server-persisted UI settings JSON; omitted or "{}" on older/fresh servers. */
  readonly settings_json?: string;
  /** True when the server sees this peer directly over Tailscale. */
  readonly tailscale_peer?: boolean;
}

export const parseFalqBootstrap: FalqParser<FalqBootstrap> = (raw) => {
  const o = obj(raw);
  const settings_json = str(o, "settings_json");
  return {
    epoch: reqStr(o, "epoch"),
    server_time_ms: num(o, "server_time_ms"),
    sequence: reqNum(o, "sequence"),
    hostname: str(o, "hostname"),
    os: str(o, "os"),
    version: str(o, "version"),
    projects: arr(o, "projects", parseFalqProject),
    project_identities: rec(o, "project_identities", parseFalqProjectIdentity),
    threads: arr(o, "threads", parseFalqBootstrapThread),
    child_threads: arr(o, "child_threads", parseFalqBootstrapThread),
    pending_turns: arr(o, "pending_turns", parseFalqTurn),
    pending_requests: arr(o, "pending_requests", parseFalqPendingCard),
    subagents: arr(o, "subagents", parseFalqSubagent),
    terminals: arr(o, "terminals", parseFalqTerminal),
    local_servers: arr(o, "local_servers", parseFalqLocalServer),
    thread_branches: strRec(o, "thread_branches"),
    branch_prs: rec(o, "branch_prs", parseFalqGitPr),
    project_t3_json: strRec(o, "project_t3_json"),
    ...(o.extensions !== undefined ? { extensions: o.extensions } : {}),
    thread_pull_requests: arr(o, "thread_pull_requests", parseFalqThreadPrLink),
    waiting_thread_ids: strArr(o, "waiting_thread_ids"),
    machines: arr(o, "machines", parseFalqMachine),
    models: arr(o, "models", parseFalqModel),
    harnesses: arr(o, "harnesses", parseFalqHarness),
    commands: arr(o, "commands", parseFalqCommand),
    ...(o.harness_commands !== undefined
      ? {
          harness_commands: rec(o, "harness_commands", (list) =>
            Array.isArray(list) ? list.map(parseFalqHarnessCommand) : fail(),
          ),
        }
      : {}),
    scratch_workspace_root: str(o, "scratch_workspace_root"),
    projects_dir: str(o, "projects_dir"),
    environment_id: str(o, "environment_id"),
    ...(typeof o.tailscale_peer === "boolean" ? { tailscale_peer: o.tailscale_peer } : {}),
    ...(settings_json !== "" ? { settings_json } : {}),
  };
};

export interface FalqHarnesses {
  readonly harnesses: ReadonlyArray<FalqHarness>;
}

export const parseFalqHarnesses: FalqParser<FalqHarnesses> = (raw) => ({
  harnesses: arr(obj(raw), "harnesses", parseFalqHarness),
});

export interface FalqMachineWorktreeReply {
  readonly ok: boolean;
  readonly output: string;
  readonly path: string;
  readonly branch: string;
  readonly error: string;
}

export const parseFalqMachineWorktreeReply: FalqParser<FalqMachineWorktreeReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: flag(o, "ok"),
    output: str(o, "output"),
    path: str(o, "path"),
    branch: str(o, "branch"),
    error: str(o, "error"),
  };
};

export interface FalqMachineFsEntry {
  readonly name: string;
  readonly path: string;
  readonly is_dir: boolean;
  readonly size: number;
}

export interface FalqMachineFsEntriesReply {
  readonly ok: boolean;
  readonly path: string;
  readonly entries: ReadonlyArray<FalqMachineFsEntry>;
  readonly truncated: boolean;
  readonly error: string;
}

export const parseFalqMachineFsEntriesReply: FalqParser<FalqMachineFsEntriesReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: flag(o, "ok"),
    path: str(o, "path"),
    entries: arr(o, "entries", (item) => {
      const e = obj(item);
      return {
        name: str(e, "name"),
        path: str(e, "path"),
        is_dir: flag(e, "is_dir"),
        size: num(e, "size"),
      };
    }),
    truncated: flag(o, "truncated"),
    error: str(o, "error"),
  };
};

export interface FalqHarnessProbe {
  readonly ok: boolean;
  readonly version: string;
  readonly models: ReadonlyArray<FalqModel>;
  readonly error: string;
}

export const parseFalqHarnessProbe: FalqParser<FalqHarnessProbe> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    version: str(o, "version"),
    models: arr(o, "models", parseFalqModel),
    error: str(o, "error"),
  };
};

/** What Falq last learned of each agent by starting it. */
export interface FalqHarnessStatuses {
  readonly harnesses: ReadonlyArray<{
    readonly harness_id: string;
    readonly ok: boolean;
    readonly error: string;
    readonly probed_at_ms: number;
    readonly version: string;
    readonly commands?: ReadonlyArray<FalqHarnessCommand>;
  }>;
}

export const parseFalqHarnessStatuses: FalqParser<FalqHarnessStatuses> = (raw) => ({
  harnesses: arr(obj(raw), "harnesses", (item) => {
    const h = obj(item);
    return {
      harness_id: reqStr(h, "harness_id"),
      ok: flag(h, "ok"),
      error: str(h, "error"),
      probed_at_ms: num(h, "probed_at_ms"),
      version: str(h, "version"),
      ...(h.commands !== undefined ? { commands: arr(h, "commands", parseFalqHarnessCommand) } : {}),
    };
  }),
});

export interface FalqHarnessCatalogEntry {
  readonly harness_id: string;
  readonly commands: ReadonlyArray<FalqHarnessCommand>;
  readonly skills: ReadonlyArray<FalqCommand>;
}

export interface FalqHarnessCatalogSkill {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly scope: string;
  readonly source: string;
  readonly kind: string;
  readonly input_hint?: string;
}

export const parseFalqHarnessCatalogSkill: FalqParser<FalqHarnessCatalogSkill> = (raw) => {
  const o = obj(raw);
  const name = str(o, "name") || str(o, "id");
  if (name === "") fail();
  const inputHint = str(o, "input_hint");
  return {
    name,
    description: str(o, "description"),
    path: str(o, "path"),
    scope: str(o, "scope"),
    source: str(o, "source"),
    kind: str(o, "kind"),
    ...(inputHint !== "" ? { input_hint: inputHint } : {}),
  };
};

export interface FalqHarnessCatalog {
  readonly cwd: string;
  readonly harnesses: ReadonlyArray<FalqHarnessCatalogEntry>;
  readonly commands?: ReadonlyArray<FalqCommand>;
  readonly skills?: ReadonlyArray<FalqHarnessCatalogSkill>;
  readonly harness_commands?: Readonly<Record<string, ReadonlyArray<FalqHarnessCommand>>>;
}

export const parseFalqHarnessCatalog: FalqParser<FalqHarnessCatalog> = (raw) => {
  const o = obj(raw);
  return {
    cwd: str(o, "cwd"),
    harnesses: arr(o, "harnesses", (item) => {
      const h = obj(item);
      return {
        harness_id: str(h, "harness_id") || reqStr(h, "id"),
        commands: arr(h, "commands", parseFalqHarnessCommand),
        skills: arr(h, "skills", parseFalqCommand),
      };
    }),
    ...(o.commands !== undefined ? { commands: arr(o, "commands", parseFalqCommand) } : {}),
    ...(o.skills !== undefined ? { skills: arr(o, "skills", parseFalqHarnessCatalogSkill) } : {}),
    ...(o.harness_commands !== undefined
      ? {
          harness_commands: rec(o, "harness_commands", (list) =>
            Array.isArray(list) ? list.map(parseFalqHarnessCommand) : fail(),
          ),
        }
      : {}),
  };
};

/** Conversations an agent keeps itself, which a thread can take over. */
export interface FalqHarnessSessions {
  readonly sessions: ReadonlyArray<{
    readonly session_id: string;
    readonly cwd: string;
    readonly title: string;
    readonly updated_at: string;
  }>;
  readonly next_cursor: string;
}

export const parseFalqHarnessSessions: FalqParser<FalqHarnessSessions> = (raw) => {
  const o = obj(raw);
  return {
    sessions: arr(o, "sessions", (item) => {
      const s = obj(item);
      return {
        session_id: reqStr(s, "session_id"),
        cwd: str(s, "cwd"),
        title: str(s, "title"),
        updated_at: str(s, "updated_at"),
      };
    }),
    next_cursor: str(o, "next_cursor"),
  };
};

export interface FalqHarnessSessionReply {
  readonly ok: boolean;
  readonly session_id: string;
  readonly thread_id: string;
  readonly error: string;
}

export const parseFalqHarnessSessionReply: FalqParser<FalqHarnessSessionReply> = (raw) => {
  const o = obj(raw);
  return {
    ok: reqBool(o, "ok"),
    session_id: str(o, "session_id"),
    thread_id: str(o, "thread_id"),
    error: str(o, "error"),
  };
};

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

export interface FalqMcpTools {
  readonly tools: ReadonlyArray<{ readonly server: string; readonly name: string }>;
  readonly exposed_tools: ReadonlyArray<{ readonly server: string; readonly name: string }>;
}

const parseMcpToolItem = (item: unknown) => {
  const t = obj(item);
  return { server: str(t, "server"), name: str(t, "name") };
};

export const parseFalqMcpTools: FalqParser<FalqMcpTools> = (raw) => {
  const o = obj(raw);
  return {
    tools: arr(o, "tools", parseMcpToolItem),
    exposed_tools: arr(o, "exposed_tools", parseMcpToolItem),
  };
};

export type FalqMcpGatewaySignInState = "signed-in" | "signed-out" | "no-sign-in" | "unreachable";
export type FalqMcpGatewayUnavailableReason =
  | "turned-off"
  | "labs-off"
  | "runs-locally"
  | "insecure-address";

export interface FalqMcpGatewayServer {
  readonly name: string;
  readonly summary: string;
  readonly sign_in: FalqMcpGatewaySignInState;
  readonly icon?: string;
  readonly unavailable?: FalqMcpGatewayUnavailableReason;
  readonly unreachable_reason?: "untrusted-certificate";
}

export interface FalqMcpGateway {
  readonly enabled: boolean;
  readonly servers: ReadonlyArray<FalqMcpGatewayServer>;
  readonly project_id?: string;
}

const parseMcpGatewaySignInState = (o: Record<string, unknown>): FalqMcpGatewaySignInState => {
  const raw = str(o, "sign_in") || str(o, "signIn");
  if (
    raw === "signed-in" ||
    raw === "signed-out" ||
    raw === "no-sign-in" ||
    raw === "unreachable"
  ) {
    return raw;
  }
  if (o.signed_in === true) return "signed-in";
  if (o.signed_in === false) return "signed-out";
  return "no-sign-in";
};

const parseMcpGatewayUnavailable = (
  o: Record<string, unknown>,
): FalqMcpGatewayUnavailableReason | undefined => {
  const raw = str(o, "unavailable");
  if (
    raw === "turned-off" ||
    raw === "labs-off" ||
    raw === "runs-locally" ||
    raw === "insecure-address"
  ) {
    return raw;
  }
  return undefined;
};

const parseFalqMcpGatewayServer: FalqParser<FalqMcpGatewayServer> = (raw) => {
  const o = obj(raw);
  const icon = str(o, "icon");
  const unavailable = parseMcpGatewayUnavailable(o);
  const unreachableRaw = str(o, "unreachable_reason") || str(o, "unreachableReason");
  return {
    name: reqStr(o, "name"),
    summary: str(o, "summary") || str(o, "url"),
    sign_in: parseMcpGatewaySignInState(o),
    ...(icon !== "" ? { icon } : {}),
    ...(unavailable !== undefined ? { unavailable } : {}),
    ...(unreachableRaw === "untrusted-certificate"
      ? { unreachable_reason: "untrusted-certificate" as const }
      : {}),
  };
};

export const parseFalqMcpGateway: FalqParser<FalqMcpGateway> = (raw) => {
  const o = obj(raw);
  const project_id = str(o, "project_id") || str(o, "projectId");
  return {
    enabled: flag(o, "enabled", true),
    servers: arr(o, "servers", parseFalqMcpGatewayServer),
    ...(project_id !== "" ? { project_id } : {}),
  };
};

export interface FalqMcpOAuthStart {
  readonly ok: boolean;
  readonly authorize_url: string;
  readonly signed_in_at?: string;
  readonly state: string;
  readonly error: string;
}

export const parseFalqMcpOAuthStart: FalqParser<FalqMcpOAuthStart> = (raw) => {
  const o = obj(raw);
  const authorize_url =
    str(o, "authorize_url") || str(o, "authorization_url") || str(o, "authorizationUrl");
  const signed_in_at = str(o, "signed_in_at") || str(o, "signedInAt");
  return {
    ok: typeof o.ok === "boolean" ? o.ok : authorize_url !== "" || signed_in_at !== "",
    authorize_url,
    ...(signed_in_at !== "" ? { signed_in_at } : {}),
    state: str(o, "state"),
    error: str(o, "error"),
  };
};

export interface FalqMcpOAuthComplete {
  readonly ok: boolean;
  readonly signed_in_at?: string;
  readonly error: string;
}

export const parseFalqMcpOAuthComplete: FalqParser<FalqMcpOAuthComplete> = (raw) => {
  const o = obj(raw);
  const signed_in_at = str(o, "signed_in_at") || str(o, "signedInAt");
  return {
    ok: flag(o, "ok", true),
    ...(signed_in_at !== "" ? { signed_in_at } : {}),
    error: str(o, "error"),
  };
};

export interface FalqLinkAnswerReply {
  readonly ok: boolean;
  readonly error: string;
  readonly status?: string;
  readonly linked_environment_id?: string;
  readonly linked_label?: string;
  readonly linked_access?: string;
  readonly failure?: string;
}

export const parseFalqLinkAnswerReply: FalqParser<FalqLinkAnswerReply> = (raw) => {
  const o = obj(raw);
  const status = str(o, "status");
  const linked_environment_id = str(o, "linked_environment_id");
  const linked_label = str(o, "linked_label");
  const linked_access = str(o, "linked_access");
  const failure = str(o, "failure");
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    ...(status !== "" ? { status } : {}),
    ...(linked_environment_id !== "" ? { linked_environment_id } : {}),
    ...(linked_label !== "" ? { linked_label } : {}),
    ...(linked_access !== "" ? { linked_access } : {}),
    ...(failure !== "" ? { failure } : {}),
  };
};

export interface FalqHandoffAnswerReply {
  readonly ok: boolean;
  readonly error: string;
  readonly status?: string;
  readonly accepted_environment_id?: string;
  readonly accepted_label?: string;
  readonly accepted_handoff_id?: string;
  readonly failure?: string;
}

export const parseFalqHandoffAnswerReply: FalqParser<FalqHandoffAnswerReply> = (raw) => {
  const o = obj(raw);
  const status = str(o, "status");
  const accepted_environment_id = str(o, "accepted_environment_id");
  const accepted_label = str(o, "accepted_label");
  const accepted_handoff_id = str(o, "accepted_handoff_id");
  const failure = str(o, "failure");
  return {
    ok: reqBool(o, "ok"),
    error: str(o, "error"),
    ...(status !== "" ? { status } : {}),
    ...(accepted_environment_id !== "" ? { accepted_environment_id } : {}),
    ...(accepted_label !== "" ? { accepted_label } : {}),
    ...(accepted_handoff_id !== "" ? { accepted_handoff_id } : {}),
    ...(failure !== "" ? { failure } : {}),
  };
};

export type FalqRegistryDistribution = "binary" | "npx" | "uvx";

/** Agents of the ACP registry that Falq can install. */
export interface FalqAcpRegistry {
  readonly agents: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly description: string;
    readonly authors: ReadonlyArray<string>;
    readonly license: string;
    readonly website: string;
    readonly repository: string;
    readonly icon: string;
    readonly distribution: FalqRegistryDistribution;
    readonly installed: boolean;
  }>;
}

export const parseFalqAcpRegistry: FalqParser<FalqAcpRegistry> = (raw) => ({
  agents: arr(obj(raw), "agents", (item) => {
    const a = obj(item);
    const dist = a.distribution;
    let distribution: FalqRegistryDistribution = "npx";
    if (dist !== undefined) {
      if (dist === "binary" || dist === "npx" || dist === "uvx") distribution = dist;
      else fail();
    }
    return {
      id: reqStr(a, "id"),
      name: str(a, "name"),
      version: str(a, "version"),
      description: str(a, "description"),
      authors: strArr(a, "authors"),
      license: str(a, "license"),
      website: str(a, "website"),
      repository: str(a, "repository"),
      icon: str(a, "icon"),
      distribution,
      installed: flag(a, "installed"),
    };
  }),
});

export interface FalqWebhookFilter {
  readonly path: string;
  readonly op: "equals" | "notEquals" | "startsWith" | "in" | "exists";
  readonly value?: string | ReadonlyArray<string>;
  readonly values?: ReadonlyArray<string>;
}

export interface FalqWebhookDedupe {
  readonly replayKey?: string;
  readonly coalesceKey?: string;
  readonly coalesceWindowSeconds?: number;
}

export interface FalqWebhookSignature {
  readonly header: string;
  readonly encoding: "hex" | "base64";
  readonly prefix: string;
  readonly secret?: string;
  readonly secretRef?: string;
}

function parseWebhookFilter(raw: unknown): FalqWebhookFilter | null {
  if (!isObj(raw)) return null;
  const path = str(raw, "path");
  const opRaw = str(raw, "op");
  if (path === "") return null;
  if (opRaw === "exists") {
    return { path, op: "exists" };
  }
  if (opRaw === "in") {
    const rawList = Array.isArray(raw.values)
      ? raw.values
      : Array.isArray(raw.value)
        ? raw.value
        : [];
    const list = rawList.filter((item): item is string => typeof item === "string");
    return { path, op: "in", value: list, values: list };
  }
  if (opRaw === "equals" || opRaw === "notEquals" || opRaw === "startsWith") {
    const value = typeof raw.value === "string" ? raw.value : "";
    return { path, op: opRaw, value };
  }
  return null;
}

function parseWebhookFiltersField(raw: unknown): ReadonlyArray<FalqWebhookFilter> | undefined {
  let source = raw;
  if (typeof source === "string") {
    if (source.trim() === "") return undefined;
    try {
      source = JSON.parse(source);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(source)) return undefined;
  const out: Array<FalqWebhookFilter> = [];
  for (const item of source) {
    const parsed = parseWebhookFilter(item);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

function parseWebhookDedupeField(raw: unknown): FalqWebhookDedupe | undefined {
  let source = raw;
  if (typeof source === "string") {
    if (source.trim() === "") return undefined;
    try {
      source = JSON.parse(source);
    } catch {
      return undefined;
    }
  }
  if (!isObj(source)) return undefined;
  const replayKey =
    typeof source.replayKey === "string" && source.replayKey !== ""
      ? source.replayKey
      : typeof source.replay_key === "string" && source.replay_key !== ""
        ? source.replay_key
        : undefined;
  const coalesceKey =
    typeof source.coalesceKey === "string" && source.coalesceKey !== ""
      ? source.coalesceKey
      : typeof source.coalesce_key === "string" && source.coalesce_key !== ""
        ? source.coalesce_key
        : undefined;
  const rawWindow = source.coalesceWindowSeconds ?? source.coalesce_window_seconds;
  const coalesceWindowSeconds =
    typeof rawWindow === "number" && Number.isFinite(rawWindow) ? rawWindow : undefined;
  if (replayKey === undefined && coalesceKey === undefined && coalesceWindowSeconds === undefined) {
    return undefined;
  }
  return {
    ...(replayKey !== undefined ? { replayKey } : {}),
    ...(coalesceKey !== undefined ? { coalesceKey } : {}),
    ...(coalesceWindowSeconds !== undefined ? { coalesceWindowSeconds } : {}),
  };
}

function parseWebhookSignatureField(raw: unknown): FalqWebhookSignature | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  let source = raw;
  if (typeof source === "string") {
    if (source.trim() === "") return undefined;
    try {
      source = JSON.parse(source);
    } catch {
      return undefined;
    }
  }
  if (!isObj(source)) return undefined;
  const header = str(source, "header");
  if (header === "") return null;
  const encodingRaw = str(source, "encoding", "hex");
  const encoding: "hex" | "base64" = encodingRaw === "base64" ? "base64" : "hex";
  const prefix = str(source, "prefix");
  const secret =
    typeof source.secret === "string" && source.secret !== "" ? source.secret : undefined;
  const secretRef =
    typeof source.secretRef === "string" && source.secretRef !== ""
      ? source.secretRef
      : typeof source.secret_ref === "string" && source.secret_ref !== ""
        ? source.secret_ref
        : undefined;
  return {
    header,
    encoding,
    prefix,
    ...(secret !== undefined ? { secret } : {}),
    ...(secretRef !== undefined ? { secretRef } : {}),
  };
}

export interface FalqRoutine {
  readonly id: string;
  readonly name: string;
  readonly schedule: string;
  readonly machine_id: string;
  readonly prompt: string;
  readonly last_hash: string;
  readonly enabled: boolean;
  readonly consecutive_failures: number;
  readonly updated_at: number;
  readonly watch_cmd: string;
  readonly thread_id: string;
  readonly timezone_offset_min: number;
  readonly last_output: string;
  readonly schedule_type?: "interval" | "fixed_time" | "once" | "cron" | "webhook";
  readonly interval_ms?: number;
  readonly everyMs?: number;
  readonly time_of_day?: string;
  readonly timeOfDay?: string;
  readonly weekdays?: ReadonlyArray<number>;
  readonly one_shot?: boolean;
  readonly run_at_ms?: number;
  readonly run_at?: string;
  readonly runAt?: string;
  readonly session_mode?: "fresh" | "reuse" | "continue";
  readonly sessionMode?: "fresh" | "reuse" | "continue";
  readonly guard_command?: string;
  readonly guardCommand?: string;
  readonly missed_policy?: "skip" | "run_once";
  readonly missedPolicy?: "skip" | "run_once";
  readonly max_failures?: number;
  readonly maxFailures?: number;
  readonly consecutiveFailures?: number;
  readonly breaker_open?: boolean;
  readonly breakerOpen?: boolean;
  readonly next_run_at?: string | null;
  readonly nextRunAt?: string | null;
  readonly notify_policy?: "always" | "on_change" | "condition_met";
  readonly notifyPolicy?: "always" | "on_change" | "condition_met";
  readonly filters?: ReadonlyArray<FalqWebhookFilter>;
  readonly dedupe?: FalqWebhookDedupe;
  readonly maxDeliveryAgeMinutes?: number | null;
  readonly signature?: FalqWebhookSignature | null;
  readonly webhook_path?: string;
  readonly webhook_url?: string | null;
  readonly webhook_has_secret?: boolean;
}

export const parseFalqRoutine: FalqParser<FalqRoutine> = (raw) => {
  const o = obj(raw);
  const rawScheduleType =
    typeof o.schedule_type === "string"
      ? o.schedule_type
      : typeof o.scheduleType === "string"
        ? o.scheduleType
        : undefined;
  const schedule_type =
    rawScheduleType === "interval" ||
    rawScheduleType === "fixed_time" ||
    rawScheduleType === "once" ||
    rawScheduleType === "cron" ||
    rawScheduleType === "webhook"
      ? rawScheduleType
      : undefined;
  const rawInterval = o.interval_ms ?? o.everyMs ?? o.every_ms;
  const interval_ms =
    typeof rawInterval === "number" && Number.isFinite(rawInterval) ? rawInterval : undefined;
  const rawTimeOfDay = o.time_of_day ?? o.timeOfDay;
  const time_of_day =
    typeof rawTimeOfDay === "string" && rawTimeOfDay !== "" ? rawTimeOfDay : undefined;
  const weekdays = Array.isArray(o.weekdays)
    ? o.weekdays.filter(
        (day): day is number =>
          typeof day === "number" && Number.isInteger(day) && day >= 0 && day <= 6,
      )
    : undefined;
  const rawOneShot = o.one_shot ?? o.oneShot;
  const one_shot = typeof rawOneShot === "boolean" ? rawOneShot : undefined;
  const rawRunAtMs = o.run_at_ms ?? o.runAtMs;
  const run_at_ms =
    typeof rawRunAtMs === "number" && Number.isFinite(rawRunAtMs) ? rawRunAtMs : undefined;
  const rawRunAt = o.run_at ?? o.runAt;
  const run_at = typeof rawRunAt === "string" && rawRunAt !== "" ? rawRunAt : undefined;
  const rawSessionMode = o.session_mode ?? o.sessionMode;
  const session_mode =
    rawSessionMode === "fresh" || rawSessionMode === "reuse" || rawSessionMode === "continue"
      ? rawSessionMode
      : undefined;
  const rawGuard = o.guard_command ?? o.guardCommand;
  const guard_command =
    typeof rawGuard === "string" && rawGuard !== "" ? rawGuard : undefined;
  const rawMissed = o.missed_policy ?? o.missedPolicy;
  const missed_policy =
    rawMissed === "skip" || rawMissed === "run_once" ? rawMissed : undefined;
  const rawMaxFailures = o.max_failures ?? o.maxFailures;
  const max_failures =
    typeof rawMaxFailures === "number" && Number.isFinite(rawMaxFailures)
      ? rawMaxFailures
      : undefined;
  const rawConsecutive = o.consecutive_failures ?? o.consecutiveFailures;
  const consecutive_failures =
    typeof rawConsecutive === "number" && Number.isFinite(rawConsecutive) ? rawConsecutive : 0;
  const rawBreakerOpen = o.breaker_open ?? o.breakerOpen;
  const breaker_open = typeof rawBreakerOpen === "boolean" ? rawBreakerOpen : undefined;
  const hasNextRunAt = "next_run_at" in o || "nextRunAt" in o;
  const rawNextRunAt = o.next_run_at !== undefined ? o.next_run_at : o.nextRunAt;
  const next_run_at = hasNextRunAt
    ? rawNextRunAt === null
      ? null
      : typeof rawNextRunAt === "string"
        ? rawNextRunAt
        : undefined
    : undefined;
  const rawNotify = o.notify_policy ?? o.notifyPolicy;
  const notify_policy =
    rawNotify === "always" || rawNotify === "on_change" || rawNotify === "condition_met"
      ? rawNotify
      : undefined;
  const filters = parseWebhookFiltersField(o.filters ?? o.webhook_filters ?? o.filters_json);
  const dedupe = parseWebhookDedupeField(o.dedupe ?? o.webhook_dedupe ?? o.dedupe_json);
  const hasMaxAge =
    "maxDeliveryAgeMinutes" in o ||
    "max_delivery_age_minutes" in o ||
    "webhook_max_delivery_age_minutes" in o;
  const rawMaxAge =
    o.maxDeliveryAgeMinutes !== undefined
      ? o.maxDeliveryAgeMinutes
      : o.max_delivery_age_minutes !== undefined
        ? o.max_delivery_age_minutes
        : o.webhook_max_delivery_age_minutes;
  const maxDeliveryAgeMinutes = hasMaxAge
    ? rawMaxAge === null
      ? null
      : typeof rawMaxAge === "number" && Number.isFinite(rawMaxAge)
        ? rawMaxAge
        : undefined
    : undefined;
  const signature = parseWebhookSignatureField(
    o.signature !== undefined
      ? o.signature
      : o.webhook_signature !== undefined
        ? o.webhook_signature
        : o.signature_json,
  );
  const webhookObj = isObj(o.webhook) ? o.webhook : null;
  const webhook_path =
    typeof o.webhook_path === "string" && o.webhook_path !== ""
      ? o.webhook_path
      : typeof o.webhookPath === "string" && o.webhookPath !== ""
        ? o.webhookPath
        : webhookObj !== null && typeof webhookObj.path === "string" && webhookObj.path !== ""
          ? webhookObj.path
          : undefined;
  const rawWebhookUrl =
    o.webhook_url !== undefined
      ? o.webhook_url
      : o.webhookUrl !== undefined
        ? o.webhookUrl
        : webhookObj?.url;
  const webhook_url =
    rawWebhookUrl === null
      ? null
      : typeof rawWebhookUrl === "string"
        ? rawWebhookUrl
        : undefined;
  const rawHasSecret =
    o.webhook_has_secret !== undefined
      ? o.webhook_has_secret
      : o.webhookHasSecret !== undefined
        ? o.webhookHasSecret
        : webhookObj?.hasSecret;
  const webhook_has_secret = typeof rawHasSecret === "boolean" ? rawHasSecret : undefined;
  return {
    id: reqStr(o, "id"),
    name: str(o, "name"),
    schedule: str(o, "schedule"),
    machine_id: str(o, "machine_id", "local"),
    prompt: str(o, "prompt"),
    last_hash: str(o, "last_hash"),
    enabled: flag(o, "enabled", true),
    consecutive_failures,
    updated_at: num(o, "updated_at"),
    watch_cmd: str(o, "watch_cmd"),
    thread_id: str(o, "thread_id"),
    timezone_offset_min: num(o, "timezone_offset_min"),
    last_output: str(o, "last_output"),
    ...(schedule_type !== undefined ? { schedule_type } : {}),
    ...(interval_ms !== undefined ? { interval_ms } : {}),
    ...(time_of_day !== undefined ? { time_of_day } : {}),
    ...(weekdays !== undefined ? { weekdays } : {}),
    ...(one_shot !== undefined ? { one_shot } : {}),
    ...(run_at_ms !== undefined ? { run_at_ms } : {}),
    ...(run_at !== undefined ? { run_at } : {}),
    ...(session_mode !== undefined ? { session_mode } : {}),
    ...(guard_command !== undefined ? { guard_command } : {}),
    ...(missed_policy !== undefined ? { missed_policy } : {}),
    ...(max_failures !== undefined ? { max_failures } : {}),
    ...(breaker_open !== undefined ? { breaker_open } : {}),
    ...(next_run_at !== undefined ? { next_run_at } : {}),
    ...(notify_policy !== undefined ? { notify_policy } : {}),
    ...(filters !== undefined ? { filters } : {}),
    ...(dedupe !== undefined ? { dedupe } : {}),
    ...(maxDeliveryAgeMinutes !== undefined ? { maxDeliveryAgeMinutes } : {}),
    ...(signature !== undefined ? { signature } : {}),
    ...(webhook_path !== undefined ? { webhook_path } : {}),
    ...(webhook_url !== undefined ? { webhook_url } : {}),
    ...(webhook_has_secret !== undefined ? { webhook_has_secret } : {}),
  };
};

export interface FalqRoutines {
  readonly routines: ReadonlyArray<FalqRoutine>;
}

export const parseFalqRoutines: FalqParser<FalqRoutines> = (raw) => ({
  routines: arr(obj(raw), "routines", parseFalqRoutine),
});

export interface FalqWebhook {
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly thread_id: string;
  readonly enabled: boolean;
  readonly updated_at: number;
  readonly path?: string;
  readonly url?: string | null;
  readonly has_secret?: boolean;
  readonly filters?: ReadonlyArray<FalqWebhookFilter>;
  readonly dedupe?: FalqWebhookDedupe;
  readonly maxDeliveryAgeMinutes?: number | null;
  readonly signature?: FalqWebhookSignature | null;
}

export const parseFalqWebhook: FalqParser<FalqWebhook> = (raw) => {
  const o = obj(raw);
  const filters = parseWebhookFiltersField(o.filters ?? o.webhook_filters ?? o.filters_json);
  const dedupe = parseWebhookDedupeField(o.dedupe ?? o.webhook_dedupe ?? o.dedupe_json);
  const hasMaxAge = "maxDeliveryAgeMinutes" in o || "max_delivery_age_minutes" in o;
  const rawMaxAge =
    o.maxDeliveryAgeMinutes !== undefined ? o.maxDeliveryAgeMinutes : o.max_delivery_age_minutes;
  const maxDeliveryAgeMinutes = hasMaxAge
    ? rawMaxAge === null
      ? null
      : typeof rawMaxAge === "number" && Number.isFinite(rawMaxAge)
        ? rawMaxAge
        : undefined
    : undefined;
  const signature = parseWebhookSignatureField(
    o.signature !== undefined ? o.signature : o.signature_json,
  );
  const path = str(o, "path");
  const url = o.url === null ? null : typeof o.url === "string" ? o.url : undefined;
  const has_secret =
    typeof o.has_secret === "boolean"
      ? o.has_secret
      : typeof o.hasSecret === "boolean"
        ? o.hasSecret
        : undefined;
  return {
    id: reqStr(o, "id"),
    name: str(o, "name"),
    prompt: str(o, "prompt"),
    thread_id: str(o, "thread_id") || str(o, "threadId"),
    enabled: flag(o, "enabled", true),
    updated_at: num(o, "updated_at"),
    ...(path !== "" ? { path } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(has_secret !== undefined ? { has_secret } : {}),
    ...(filters !== undefined ? { filters } : {}),
    ...(dedupe !== undefined ? { dedupe } : {}),
    ...(maxDeliveryAgeMinutes !== undefined ? { maxDeliveryAgeMinutes } : {}),
    ...(signature !== undefined ? { signature } : {}),
  };
};

export interface FalqWebhooks {
  readonly webhooks: ReadonlyArray<FalqWebhook>;
}

export const parseFalqWebhooks: FalqParser<FalqWebhooks> = (raw) => ({
  webhooks: arr(obj(raw), "webhooks", parseFalqWebhook),
});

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
  history_gap: (raw: unknown) => {
    const o = obj(raw);
    return { after: num(o, "after"), resumes_at: num(o, "resumes_at") };
  },
  synchronized: (raw: unknown) => {
    const o = obj(raw);
    return { offset: num(o, "offset"), recovered: flag(o, "recovered") };
  },
  // `thread:<id>`
  text_delta: (raw: unknown) => ({ text: str(obj(raw), "text") }),
  thinking_delta: (raw: unknown) => ({ text: str(obj(raw), "text") }),
  tool_output_delta: (raw: unknown) => {
    const o = obj(raw);
    return {
      call_id: reqStr(o, "call_id"),
      name: str(o, "name"),
      chunk: str(o, "chunk"),
      is_stderr: flag(o, "is_stderr"),
    };
  },
  stream_reset: (raw: unknown) => {
    obj(raw);
    return {};
  },
  tool_started: (raw: unknown) => {
    const o = obj(raw);
    return {
      call_id: reqStr(o, "call_id"),
      name: str(o, "name"),
      args_json: str(o, "args_json"),
    };
  },
  /** `output` is what the tool answered the agent, absent when Falq could not keep it. */
  tool_finished: (raw: unknown) => {
    const o = obj(raw);
    return {
      call_id: reqStr(o, "call_id"),
      name: str(o, "name"),
      output: str(o, "output"),
      blocked: flag(o, "blocked"),
    };
  },
  step_finished: (raw: unknown) => {
    const o = obj(raw);
    return {
      step: num(o, "step"),
      tool_calls: num(o, "tool_calls"),
      usage: parseUsage(o.usage),
      cumulative: parseUsage(o.cumulative),
    };
  },
  turn_finished: (raw: unknown) => {
    const o = obj(raw);
    return {
      steps: num(o, "steps"),
      input_tokens: num(o, "input_tokens"),
      output_tokens: num(o, "output_tokens"),
      cache_read_tokens: num(o, "cache_read_tokens"),
      cost_micro_usd: num(o, "cost_micro_usd"),
    };
  },
  confirm_requested: (raw: unknown) => {
    const o = obj(raw);
    const thread_id = str(o, "thread_id");
    const turn_id = str(o, "turn_id");
    const request_kind = str(o, "request_kind");
    return {
      ...(thread_id !== "" ? { thread_id } : {}),
      ...(turn_id !== "" ? { turn_id } : {}),
      call_id: reqStr(o, "call_id"),
      tool: str(o, "tool"),
      args_json: str(o, "args_json"),
      ...(request_kind !== "" ? { request_kind } : {}),
    };
  },
  turn_cancelled: (raw: unknown) => ({ steps: num(obj(raw), "steps") }),
  question_requested: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      call_id: reqStr(o, "call_id"),
      question: str(o, "question"),
      options: strArr(o, "options"),
    };
  },
  secret_requested: (raw: unknown) => {
    const o = obj(raw);
    const url = str(o, "url");
    const placeholder = str(o, "placeholder");
    const delivery = str(o, "delivery");
    const fields = parseFalqSecretRequestFields(o.fields);
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      call_id: reqStr(o, "call_id"),
      key: str(o, "key"),
      prompt: str(o, "prompt"),
      ...(url !== "" ? { url } : {}),
      ...(placeholder !== "" ? { placeholder } : {}),
      ...(delivery !== "" ? { delivery } : {}),
      ...(fields !== undefined ? { fields } : {}),
    };
  },
  proposed_plan: (raw: unknown) => {
    const o = obj(raw);
    const title = str(o, "title");
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      plan_id: str(o, "plan_id"),
      markdown: str(o, "markdown"),
      ...(title !== "" ? { title } : {}),
      open: flag(o, "open", false),
    };
  },
  link_requested: (raw: unknown) => {
    const o = obj(raw);
    const url = str(o, "url");
    const environment_id = str(o, "environment_id");
    const label = str(o, "label");
    const hint = str(o, "hint");
    const requested_access = str(o, "requested_access");
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      call_id: reqStr(o, "call_id"),
      ...(url !== "" ? { url } : {}),
      reason: str(o, "reason"),
      ...(environment_id !== "" ? { environment_id } : {}),
      ...(label !== "" ? { label } : {}),
      ...(hint !== "" ? { hint } : {}),
      ...(requested_access !== "" ? { requested_access } : {}),
    };
  },
  handoff_requested: (raw: unknown) => {
    const o = obj(raw);
    const environment_id = str(o, "environment_id");
    const label = str(o, "label");
    const project_id = str(o, "project_id");
    const continuation_prompt = str(o, "continuation_prompt");
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      call_id: reqStr(o, "call_id"),
      ...(environment_id !== "" ? { environment_id } : {}),
      ...(label !== "" ? { label } : {}),
      ...(project_id !== "" ? { project_id } : {}),
      ...(continuation_prompt !== "" ? { continuation_prompt } : {}),
    };
  },
  mcp_sign_in_requested: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      call_id: str(o, "call_id"),
      server: reqStr(o, "server"),
      requested: flag(o, "requested", true),
    };
  },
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
  turn_steered: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      text: str(o, "text"),
      created_at: num(o, "created_at"),
    };
  },
  compaction_started: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
    };
  },
  compaction_completed: (raw: unknown) => {
    const o = obj(raw);
    const status = str(o, "status");
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      summary: str(o, "summary"),
      before_tokens: num(o, "before_tokens"),
      after_tokens: num(o, "after_tokens"),
      ...(status !== "" ? { status } : {}),
      ...(o.overridden !== undefined ? { overridden: flag(o, "overridden") } : {}),
    };
  },
  thread_limit_recovery_updated: (raw: unknown) => {
    const o = obj(raw);
    const limit_recovery = optNull(o, "limit_recovery", parseFalqLimitRecovery) ?? null;
    return {
      thread_id: reqStr(o, "thread_id"),
      limit_recovery,
    };
  },
  goal_updated: (raw: unknown) => {
    const o = obj(raw);
    const goal = optNull(o, "goal", parseFalqGoal) ?? null;
    return {
      thread_id: str(o, "thread_id"),
      goal,
    };
  },
  context_handoff: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      from_harness: str(o, "from_harness"),
      from_model: str(o, "from_model"),
      to_harness: str(o, "to_harness"),
      to_model: str(o, "to_model"),
      status: str(o, "status", "completed"),
      summary: str(o, "summary"),
    };
  },
  todo_updated: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      todos: arr(o, "todos", parseFalqTodo),
    };
  },
  queue_updated: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      items: arr(o, "items", parseFalqQueuedMessage),
    };
  },
  queue_held: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      held: flag(o, "held"),
    };
  },
  btw_delta: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      topic_id: str(o, "topic_id"),
      turn_id: str(o, "turn_id"),
      delta: str(o, "delta"),
    };
  },
  btw_done: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      topic_id: str(o, "topic_id"),
      turn_id: str(o, "turn_id"),
      status: str(o, "status"),
      answer: str(o, "answer"),
      inject_text: str(o, "inject_text"),
      error: str(o, "error"),
    };
  },
  // `thread:<id>` and `app:events`
  turn_settled: (raw: unknown) => {
    const o = obj(raw);
    const error_code = str(o, "error_code");
    const reset_at = str(o, "reset_at");
    return {
      turn_id: reqStr(o, "turn_id"),
      thread_id: str(o, "thread_id"),
      phase: reqStr(o, "phase"),
      text: str(o, "text"),
      error: str(o, "error"),
      completed_at: num(o, "completed_at"),
      has_proposed_plan: flag(o, "has_proposed_plan"),
      ...(error_code !== "" ? { error_code } : {}),
      ...(reset_at !== "" ? { reset_at } : {}),
    };
  },
  request_resolved: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      call_id: reqStr(o, "call_id"),
      kind: str(o, "kind"),
    };
  },
  // `app:events`
  thread_wait_changed: (raw: unknown) => {
    const o = obj(raw);
    return { thread_id: reqStr(o, "thread_id"), waiting: flag(o, "waiting") };
  },
  thread_updated: (raw: unknown) => {
    const o = obj(raw);
    const lineage = optNull(o, "lineage", parseFalqLineage);
    const pull_requests =
      o.pull_requests !== undefined ? arr(o, "pull_requests", parseFalqThreadPrLink) : undefined;
    return {
      thread: parseFalqThread(o.thread),
      ...(lineage !== undefined ? { lineage } : {}),
      ...(pull_requests !== undefined ? { pull_requests } : {}),
    };
  },
  thread_removed: (raw: unknown) => ({ thread_id: reqStr(obj(raw), "thread_id") }),
  project_updated: (raw: unknown) => ({ project: parseFalqProject(obj(raw).project) }),
  project_removed: (raw: unknown) => ({ project_id: reqStr(obj(raw), "project_id") }),
  turn_started: (raw: unknown) => {
    const o = obj(raw);
    return {
      turn_id: reqStr(o, "turn_id"),
      thread_id: str(o, "thread_id"),
      phase: str(o, "phase"),
      prompt: str(o, "prompt"),
      created_at: num(o, "created_at"),
    };
  },
  approval_pending: (raw: unknown) => {
    const o = obj(raw);
    const request_kind = str(o, "request_kind");
    return {
      thread_id: reqStr(o, "thread_id"),
      turn_id: str(o, "turn_id"),
      call_id: reqStr(o, "call_id"),
      tool: str(o, "tool"),
      ...(request_kind !== "" ? { request_kind } : {}),
    };
  },
  subagent_started: (raw: unknown) => {
    const o = obj(raw);
    return {
      task_id: reqStr(o, "task_id"),
      parent_thread_id: str(o, "parent_thread_id"),
      prompt: str(o, "prompt"),
      harness: str(o, "harness"),
      model: str(o, "model"),
      title: str(o, "title"),
    };
  },
  subagent_progress: (raw: unknown) => {
    const o = obj(raw);
    return {
      task_id: reqStr(o, "task_id"),
      parent_thread_id: str(o, "parent_thread_id"),
      progress: str(o, "progress"),
    };
  },
  subagent_finished: (raw: unknown) => {
    const o = obj(raw);
    return {
      task_id: reqStr(o, "task_id"),
      parent_thread_id: str(o, "parent_thread_id"),
      status: str(o, "status", "completed"),
      result_text: str(o, "result_text"),
      error: str(o, "error"),
      harness: str(o, "harness"),
      model: str(o, "model"),
      title: str(o, "title"),
    };
  },
  vcs_status_changed: (raw: unknown) => {
    const o = obj(raw);
    return {
      project_id: str(o, "project_id"),
      changed_files: num(o, "changed_files"),
      ...parseGitRichFields(o),
    };
  },
  /** `workspace_id` is the project's id, and `kind` can be `rescan` for a whole folder. */
  workspace_changed: (raw: unknown) => {
    const o = obj(raw);
    return { workspace_id: str(o, "workspace_id"), path: str(o, "path"), kind: str(o, "kind") };
  },
  /** `status` is `started`, `output` with a `chunk`, `completed` or `failed`. */
  worktree_setup: (raw: unknown) => {
    const o = obj(raw);
    return {
      project_id: str(o, "project_id"),
      path: str(o, "path"),
      terminal_id: str(o, "terminal_id"),
      thread_id: str(o, "thread_id"),
      worktree_path: str(o, "worktree_path"),
      status: str(o, "status"),
      chunk: str(o, "chunk"),
      error: str(o, "error"),
    };
  },
  /** `status` is `queued`, `cloning`, `completed` with a `project_id`, `failed` or `cancelled`. */
  project_clone_progress: (raw: unknown) => {
    const o = obj(raw);
    return {
      clone_id: reqStr(o, "clone_id"),
      url: str(o, "url"),
      status: str(o, "status"),
      path: str(o, "path"),
      project_id: str(o, "project_id"),
      error: str(o, "error"),
    };
  },
  routine_fired: (raw: unknown) => ({ routine_id: reqStr(obj(raw), "routine_id") }),
  harness_updated: (raw: unknown) => {
    const o = obj(raw);
    return {
      harness_id: reqStr(o, "harness_id"),
      ok: flag(o, "ok"),
      ...(o.commands !== undefined ? { commands: arr(o, "commands", parseFalqHarnessCommand) } : {}),
    };
  },
  terminal_updated: (raw: unknown) => {
    const o = obj(raw);
    const exit_code = optNull(o, "exit_code", (v) =>
      typeof v === "number" && !Number.isNaN(v) ? v : fail(),
    );
    const exit_signal = optNull(o, "exit_signal", (v) =>
      typeof v === "string" || (typeof v === "number" && !Number.isNaN(v)) ? v : fail(),
    );
    return {
      terminal_id: reqStr(o, "terminal_id"),
      kind: str(o, "kind"),
      cwd: str(o, "cwd"),
      pid: num(o, "pid"),
      rows: num(o, "rows"),
      cols: num(o, "cols"),
      has_running_subprocess: flag(o, "has_running_subprocess"),
      label: str(o, "label"),
      ...(exit_code !== undefined ? { exit_code } : {}),
      ...(exit_signal !== undefined ? { exit_signal } : {}),
    };
  },
  local_servers_updated: (raw: unknown) => {
    const o = obj(raw);
    return {
      servers: arr(o, "servers", parseFalqLocalServer),
      scanned_at_ms: num(o, "scanned_at_ms"),
    };
  },
  pull_request_refreshed: (raw: unknown) => {
    const o = obj(raw);
    return {
      host: str(o, "host"),
      repository: str(o, "repository"),
      number: num(o, "number"),
      kind: str(o, "kind"),
      thread_ids: strArr(o, "thread_ids"),
    };
  },
  pr_checks_updated: (raw: unknown) => {
    const o = obj(raw);
    const observedAt =
      typeof o.observedAt === "number" && !Number.isNaN(o.observedAt) ? o.observedAt : undefined;
    const workflowApprovalsRequired =
      typeof o.workflowApprovalsRequired === "number" &&
      !Number.isNaN(o.workflowApprovalsRequired)
        ? o.workflowApprovalsRequired
        : undefined;
    return {
      host: str(o, "host", "github.com"),
      repository: str(o, "repository"),
      number: num(o, "number"),
      state: str(o, "state"),
      status: str(o, "status"),
      conclusion: str(o, "conclusion"),
      ...(observedAt !== undefined ? { observedAt } : {}),
      ...(workflowApprovalsRequired !== undefined ? { workflowApprovalsRequired } : {}),
      ...(o.checks !== undefined ? { checks: o.checks } : {}),
      thread_ids: strArr(o, "thread_ids"),
    };
  },
  machine_status_changed: (raw: unknown) => {
    const o = obj(raw);
    return { machine_id: reqStr(o, "machine_id"), status: str(o, "status") };
  },
  models_updated: parseFalqModelsReply,
  settings_updated: (raw: unknown) => {
    const o = obj(raw);
    return { settings_json: str(o, "settings_json", "{}") };
  },
  extensions_reloaded: (raw: unknown) => {
    const o = obj(raw);
    return { epoch: num(o, "epoch"), reason: str(o, "reason"), ext_id: str(o, "ext_id") };
  },
  marks_updated: (raw: unknown) => {
    const o = obj(raw);
    return {
      ext_id: str(o, "ext_id"),
      kind: str(o, "kind"),
      entity: str(o, "entity"),
      name: str(o, "name"),
      deleted: flag(o, "deleted"),
    };
  },
  ext_kv_updated: (raw: unknown) => {
    const o = obj(raw);
    return { ext_id: str(o, "ext_id"), key: str(o, "key"), deleted: flag(o, "deleted") };
  },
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
  theme_updated: (raw: unknown) => {
    const o = obj(raw);
    return {
      theme:
        str(o, "theme") ||
        str(o, "theme_id") ||
        str(o, "themeId") ||
        str(o, "active_theme"),
      appearance: str(o, "appearance") || str(o, "mode") || str(o, "color_scheme"),
      ...(o.name !== undefined ? { name: str(o, "name") } : {}),
      ...(o.tokens !== undefined ? { tokens: o.tokens } : {}),
      ...(o.light !== undefined ? { light: o.light } : {}),
      ...(o.dark !== undefined ? { dark: o.dark } : {}),
    };
  },
  mode_open: (raw: unknown) => {
    const o = obj(raw);
    return {
      mode_id: str(o, "mode_id") || str(o, "modeId") || str(o, "id"),
      path: str(o, "path"),
      params: isObj(o.params) ? o.params : {},
    };
  },
  system_pressure_updated: (raw: unknown) => {
    const o = obj(raw);
    return { ...o };
  },
  routine_alert: (raw: unknown) => {
    const o = obj(raw);
    return {
      id: str(o, "id") || str(o, "alert_id"),
      routine_id: str(o, "routine_id") || str(o, "routineId"),
      thread_id: str(o, "thread_id") || str(o, "threadId"),
      title: str(o, "title"),
      message: str(o, "message") || str(o, "body"),
      severity: str(o, "severity", "info"),
      created_at_ms: num(o, "created_at_ms"),
    };
  },
  mcp_tools_changed: (raw: unknown) => {
    const o = obj(raw);
    return {
      server: str(o, "server"),
      tools: unknownArr(o, "tools"),
    };
  },
  mcp_reloaded: (raw: unknown) => {
    const o = obj(raw);
    return {
      server: str(o, "server"),
      reason: str(o, "reason"),
    };
  },
  config_reloaded: (raw: unknown) => {
    const o = obj(raw);
    return {
      reason: str(o, "reason"),
      settings_json: str(o, "settings_json"),
    };
  },
  extensions_build_error: (raw: unknown) => {
    const o = obj(raw);
    return {
      ext_id: str(o, "ext_id") || str(o, "extId") || str(o, "id"),
      message: str(o, "message") || str(o, "error"),
      file: str(o, "file"),
      line: num(o, "line"),
      column: num(o, "column"),
      timestamp_ms: num(o, "timestamp_ms"),
    };
  },
  thread_issue_linked: (raw: unknown) => {
    const o = obj(raw);
    return {
      thread_id: str(o, "thread_id") || str(o, "threadId"),
      issue_number: num(o, "issue_number") || num(o, "issueNumber") || num(o, "number"),
      repository: str(o, "repository") || str(o, "repo"),
      action: str(o, "action", "linked"),
    };
  },
  provider_usage_limits_updated: (raw: unknown) => (isObj(raw) ? raw : {}),
  preview_event: (raw: unknown) => {
    const o = obj(raw);
    return {
      action: str(o, "action"),
      session_id: str(o, "session_id") || str(o, "sessionId") || str(o, "id"),
      session: isObj(o.session) ? o.session : null,
      status: isObj(o.status) ? o.status : null,
      raw: o,
    };
  },
  peer_links_updated: (raw: unknown) => {
    const o = obj(raw);
    return {
      action: str(o, "action"),
      peer_id: str(o, "peer_id") || str(o, "peerId") || str(o, "environment_id") || str(o, "environmentId"),
      thread_id: str(o, "thread_id") || str(o, "threadId"),
      raw: o,
    };
  },
  device_state_updated: (raw: unknown) => {
    const o = obj(raw);
    return {
      action: str(o, "action"),
      device_id: str(o, "device_id") || str(o, "deviceId") || str(o, "id"),
      host_id: str(o, "host_id") || str(o, "hostId"),
      revision: num(o, "revision", 0),
      raw: o,
    };
  },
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
  guest_message_added: (raw: unknown) => {
    const o = obj(raw);
    return {
      id: str(o, "id"),
      share_id: str(o, "share_id") || str(o, "shareId"),
      thread_id: str(o, "thread_id") || str(o, "threadId"),
      author_name: str(o, "author_name") || str(o, "authorName"),
      body: str(o, "body") || str(o, "content"),
      status: str(o, "status", "pending"),
      created_at_ms: num(o, "created_at_ms"),
    };
  },
  ext_push_notice: (raw: unknown) => {
    const o = obj(raw);
    return {
      ext_id: str(o, "ext_id") || str(o, "extId"),
      thread_id: str(o, "thread_id") || str(o, "threadId"),
      kind: str(o, "kind", "ext_notice"),
      title: str(o, "title"),
      message: str(o, "message") || str(o, "body"),
      created_at_ms: num(o, "created_at_ms"),
    };
  },
  mcp_progress: (raw: unknown) => {
    const o = obj(raw);
    return {
      server: str(o, "server"),
      token: str(o, "token") || str(o, "progressToken"),
      progress: num(o, "progress", 0),
      total: num(o, "total", 0),
      message: str(o, "message"),
    };
  },
  mcp_notification: (raw: unknown) => {
    const o = obj(raw);
    return {
      server: str(o, "server"),
      method: str(o, "method"),
      level: str(o, "level", "info"),
      message: str(o, "message"),
      raw: o,
    };
  },
  phone_rpc_request: (raw: unknown) => {
    const o = obj(raw);
    return {
      id: str(o, "id") || str(o, "request_id"),
      device_id: str(o, "device_id") || str(o, "deviceId"),
      tool: str(o, "tool") || str(o, "method"),
      args_json: str(o, "args_json") || (isObj(o.args) ? JSON.stringify(o.args) : "{}"),
      created_at_ms: num(o, "created_at_ms"),
    };
  },
  doc_updated: (raw: unknown) => {
    const o = obj(raw);
    return {
      id: str(o, "id") || str(o, "doc_id"),
      title: str(o, "title"),
      action: str(o, "action", "updated"),
      updated_at_ms: num(o, "updated_at_ms"),
    };
  },
  memory_updated: (raw: unknown) => {
    const o = obj(raw);
    return {
      id: str(o, "id") || str(o, "key"),
      kind: str(o, "kind", "memory"),
      action: str(o, "action", "updated"),
      updated_at_ms: num(o, "updated_at_ms"),
    };
  },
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

export interface FalqThreadReadEvent {
  readonly thread_id: string;
  readonly last_read_seq: number;
  readonly updated_at_ms: number;
}

export interface FalqDevicePresence {
  readonly device_id: string;
  readonly platform: string;
  readonly active_thread_id: string;
  readonly focused: boolean;
  readonly last_seen_ms: number;
}

export interface FalqPresenceReply {
  readonly ok: boolean;
  readonly devices: ReadonlyArray<FalqDevicePresence>;
}

export interface FalqPairingTokenReply {
  readonly ok: boolean;
  readonly token: string;
  readonly pair_uri: string;
  readonly expires_at_ms: number;
}

export interface FalqPushDevice {
  readonly device_id: string;
  readonly platform: string;
  readonly kind: string;
  readonly endpoint: string;
  readonly label: string;
  readonly created_at_ms: number;
  readonly last_seen_ms: number;
}

export interface FalqPushDevicesReply {
  readonly ok: boolean;
  readonly devices: ReadonlyArray<FalqPushDevice>;
}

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

export interface FalqLuaUiActionReply {
  readonly ok: boolean;
  readonly tree: FalqLuaUiTree;
  readonly toast: string;
}

export function parseFalqThreadReadEvent(raw: unknown): FalqThreadReadEvent {
  const o = obj(raw);
  return {
    thread_id: str(o, "thread_id"),
    last_read_seq: num(o, "last_read_seq"),
    updated_at_ms: num(o, "updated_at_ms"),
  };
}

export function parseFalqDevicePresence(raw: unknown): FalqDevicePresence {
  const o = obj(raw);
  return {
    device_id: str(o, "device_id"),
    platform: str(o, "platform", "web"),
    active_thread_id: str(o, "active_thread_id"),
    focused: flag(o, "focused"),
    last_seen_ms: num(o, "last_seen_ms"),
  };
}

export function parseFalqPresenceReply(raw: unknown): FalqPresenceReply {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    devices: arr(o, "devices", parseFalqDevicePresence),
  };
}

export function parseFalqPairingTokenReply(raw: unknown): FalqPairingTokenReply {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    token: str(o, "token"),
    pair_uri: str(o, "pair_uri"),
    expires_at_ms: num(o, "expires_at_ms"),
  };
}

export function parseFalqPushDevice(raw: unknown): FalqPushDevice {
  const o = obj(raw);
  return {
    device_id: str(o, "device_id"),
    platform: str(o, "platform", "android"),
    kind: str(o, "kind", "unifiedpush"),
    endpoint: str(o, "endpoint"),
    label: str(o, "label"),
    created_at_ms: num(o, "created_at_ms"),
    last_seen_ms: num(o, "last_seen_ms"),
  };
}

export function parseFalqPushDevicesReply(raw: unknown): FalqPushDevicesReply {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    devices: arr(o, "devices", parseFalqPushDevice),
  };
}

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

export function parseFalqLuaUiActionReply(raw: unknown): FalqLuaUiActionReply {
  const o = obj(raw);
  return {
    ok: flag(o, "ok", true),
    tree: parseFalqLuaUiTree(o.tree),
    toast: str(o, "toast"),
  };
}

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

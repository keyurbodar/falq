/**
 * The JSON shapes Falq's Blood server sends (`apps/falq/{types,api_web,ws}.blood` and
 * `pkg/store/store_rows.blood`). Fields that Blood gives a default are optional here, so a client
 * keeps decoding when the server grows or drops one.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const text = (fallback = "") =>
  Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(fallback)));
const int = (fallback = 0) =>
  Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(fallback)));
const flag = (fallback = false) =>
  Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(fallback)));
const list = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).pipe(Schema.withDecodingDefault(Effect.succeed([])));

export const FalqProject = Schema.Struct({
  id: Schema.String,
  name: text(),
  cwd: text(),
  machine_id: text("local"),
  setup_script: text(),
  created_at: int(),
  updated_at: int(),
  default_model: text(),
});
export type FalqProject = typeof FalqProject.Type;

export const FalqThread = Schema.Struct({
  id: Schema.String,
  title: text(),
  cwd: text(),
  model: text(),
  harness: text(),
  machine_id: text("local"),
  interaction_mode: text("default"),
  runtime_mode: text("full-access"),
  status: text(),
  brief: text(),
  provider_session_ids_json: text("{}"),
  created_at: int(),
  updated_at: int(),
  pinned: flag(),
  archived: flag(),
  settled: flag(),
  snoozed_until_ms: int(),
  unread: flag(),
  tags_json: text("[]"),
});
export type FalqThread = typeof FalqThread.Type;

export const FalqMachine = Schema.Struct({
  id: Schema.String,
  name: text(),
  endpoint: text(),
  status: text(),
  enabled: flag(true),
  updated_at: int(),
});

export const FalqModel = Schema.Struct({
  id: Schema.String,
  provider: text(),
  display_name: text(),
  owned_by: text(),
  context_length: int(),
});
export type FalqModel = typeof FalqModel.Type;

export const FalqHarness = Schema.Struct({
  id: Schema.String,
  driver: text(),
  binary: text(),
  installed: flag(),
  path: text(),
});
export type FalqHarness = typeof FalqHarness.Type;

export const FalqCommand = Schema.Struct({
  id: Schema.String,
  description: text(),
  owner: text(),
});
export type FalqCommand = typeof FalqCommand.Type;

export const FalqBootstrap = Schema.Struct({
  epoch: Schema.String,
  server_time_ms: int(),
  sequence: Schema.Number,
  projects: list(FalqProject),
  threads: list(FalqThread),
  machines: list(FalqMachine),
  models: list(FalqModel),
  harnesses: list(FalqHarness),
  commands: list(FalqCommand),
});
export type FalqBootstrap = typeof FalqBootstrap.Type;

export const FalqHealth = Schema.Struct({
  status: text(),
  engine: Schema.String,
  version: text(),
});
export type FalqHealth = typeof FalqHealth.Type;

/** One stored message; `id` is `<turn>:u`, `<turn>:s<i>` for a steer, or `<turn>:a`. */
export const FalqStoredEvent = Schema.Struct({
  id: Schema.String,
  thread_id: text(),
  author: Schema.String,
  text: text(),
  created_at: int(),
});
export type FalqStoredEvent = typeof FalqStoredEvent.Type;

export const FalqThreadReply = Schema.Struct({
  found: Schema.Boolean,
  thread: Schema.optionalKey(Schema.NullOr(FalqThread)),
  events: list(FalqStoredEvent),
});
export type FalqThreadReply = typeof FalqThreadReply.Type;

export const FalqTurn = Schema.Struct({
  id: Schema.String,
  thread_id: Schema.String,
  op_id: text(),
  phase: Schema.String,
  prompt: text(),
  pending_call_id: text(),
  error_msg: text(),
  created_at: int(),
  updated_at: int(),
});
export type FalqTurn = typeof FalqTurn.Type;

export const FalqPendingTurns = Schema.Struct({ turns: list(FalqTurn) });

export const FalqOk = Schema.Struct({ ok: Schema.Boolean, error: text() });

export const FalqSendReply = Schema.Struct({
  ok: Schema.Boolean,
  turn_id: text(),
  deduplicated: flag(),
  phase: text(),
  harness: text(),
  error: text(),
});
export type FalqSendReply = typeof FalqSendReply.Type;

export const FalqSteerReply = Schema.Struct({
  ok: Schema.Boolean,
  steered: flag(),
  turn_id: text(),
  error: text(),
});

export const FalqThreadUpdateReply = Schema.Struct({
  ok: Schema.Boolean,
  thread: Schema.optionalKey(Schema.NullOr(FalqThread)),
  error: text(),
});

export const FalqProjectUpdateReply = Schema.Struct({
  ok: Schema.Boolean,
  project: Schema.optionalKey(Schema.NullOr(FalqProject)),
  error: text(),
});

export const FalqThreadList = Schema.Struct({ threads: list(FalqThread) });

export const FalqModelsReply = Schema.Struct({ models: list(FalqModel) });

export const FalqDiff = Schema.Struct({ patch: text() });

export const FalqUndoReply = Schema.Struct({
  ok: Schema.Boolean,
  restored_files: int(),
  error: text(),
});

export const FalqWorkspaceEntries = Schema.Struct({
  path: text(),
  entries: list(Schema.Struct({ name: text(), path: Schema.String, kind: Schema.String })),
  truncated: flag(),
});

export const FalqWorkspaceSearch = Schema.Struct({
  results: list(
    Schema.Struct({ path: Schema.String, score: int(), positions: list(Schema.Number) }),
  ),
  truncated: flag(),
});

/** `column` is the 1-based byte the match starts at. */
export const FalqWorkspaceGrep = Schema.Struct({
  matches: list(
    Schema.Struct({
      path: Schema.String,
      line: Schema.Number,
      column: int(1),
      snippet: text(),
    }),
  ),
  truncated: flag(),
});

export const FalqWorkspaceFile = Schema.Struct({
  ok: Schema.Boolean,
  path: text(),
  content: text(),
  size_bytes: int(),
  is_binary: flag(),
  mime_type: text(),
  error: text(),
});

export const FalqGitStatus = Schema.Struct({
  ok: Schema.Boolean,
  summary: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({ repo_root: text(), branch: text(), head_oid: text(), changed_files: int() }),
    ),
  ),
  error: text(),
});

export const FalqGitBranches = Schema.Struct({
  ok: Schema.Boolean,
  branches: list(Schema.Struct({ name: Schema.String, current: flag() })),
  error: text(),
});

export const FalqGitLog = Schema.Struct({
  ok: Schema.Boolean,
  commits: list(
    Schema.Struct({ hash: Schema.String, author: text(), date: text(), subject: text() }),
  ),
  error: text(),
});

export const FalqGitDiff = Schema.Struct({ ok: Schema.Boolean, patch: text(), error: text() });

export const FalqGitWorktrees = Schema.Struct({
  ok: Schema.Boolean,
  worktrees: list(Schema.Struct({ path: Schema.String, head: text(), branch: text() })),
  error: text(),
});

export const FalqBlob = Schema.Struct({
  ok: Schema.Boolean,
  id: text(),
  sha256: text(),
  mime_type: text(),
  size_bytes: int(),
  url: text(),
  error: text(),
});
export type FalqBlob = typeof FalqBlob.Type;

export const FalqTerminal = Schema.Struct({
  id: Schema.String,
  cwd: text(),
  rows: int(24),
  cols: int(80),
});
export const FalqTerminals = Schema.Struct({ terminals: list(FalqTerminal) });

/** What a live event's `data` holds, by event name. An event absent here is ignored. */
const eventData = {
  // Channel events, sent before anything else a subscription gets.
  epoch_reset: Schema.Struct({ epoch: text() }),
  history_gap: Schema.Struct({ after: int(), resumes_at: int() }),
  synchronized: Schema.Struct({ offset: int(), recovered: flag() }),
  // `thread:<id>`
  text_delta: Schema.Struct({ text: text() }),
  thinking_delta: Schema.Struct({ text: text() }),
  tool_output_delta: Schema.Struct({
    call_id: Schema.String,
    name: text(),
    chunk: text(),
    is_stderr: flag(),
  }),
  stream_reset: Schema.Struct({}),
  tool_started: Schema.Struct({ call_id: Schema.String, name: text(), args_json: text() }),
  tool_finished: Schema.Struct({ call_id: Schema.String, name: text(), blocked: flag() }),
  turn_finished: Schema.Struct({
    steps: int(),
    input_tokens: int(),
    output_tokens: int(),
    cache_read_tokens: int(),
    cost_micro_usd: int(),
  }),
  confirm_requested: Schema.Struct({
    call_id: Schema.String,
    tool: text(),
    args_json: text(),
  }),
  turn_cancelled: Schema.Struct({ steps: int() }),
  question_requested: Schema.Struct({
    thread_id: text(),
    turn_id: text(),
    call_id: Schema.String,
    question: text(),
    options: list(Schema.String),
  }),
  secret_requested: Schema.Struct({
    thread_id: text(),
    turn_id: text(),
    call_id: Schema.String,
    key: text(),
    prompt: text(),
  }),
  turn_settled: Schema.Struct({
    turn_id: Schema.String,
    phase: Schema.String,
    text: text(),
    error: text(),
  }),
  // `app:events`
  thread_updated: Schema.Struct({ thread: FalqThread }),
  project_updated: Schema.Struct({ project: FalqProject }),
  project_removed: Schema.Struct({ project_id: Schema.String }),
  turn_started: Schema.Struct({ turn_id: Schema.String, thread_id: text(), phase: text() }),
  approval_pending: Schema.Struct({
    thread_id: Schema.String,
    turn_id: text(),
    call_id: Schema.String,
    tool: text(),
  }),
  models_updated: FalqModelsReply,
} as const;

type EventData = typeof eventData;
export type FalqEvent = {
  readonly [Name in keyof EventData]: {
    readonly event: Name;
    readonly data: EventData[Name]["Type"];
  };
}[keyof EventData];

const eventDecoders = new Map(
  Object.entries(eventData).map(([name, schema]) => [
    name,
    Schema.decodeUnknownOption(schema as Schema.Codec<unknown, unknown>),
  ]),
);

/** The typed event, or null for one this client does not know or cannot read. */
export function decodeFalqEvent(event: string, data: unknown): FalqEvent | null {
  const decode = eventDecoders.get(event);
  if (decode === undefined) return null;
  const decoded = decode(data ?? {});
  return decoded._tag === "Some" ? ({ event, data: decoded.value } as FalqEvent) : null;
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

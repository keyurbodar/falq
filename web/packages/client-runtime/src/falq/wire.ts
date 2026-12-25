/**
 * The JSON shapes Falq's Blood server sends (`apps/falq/{types,api_web,ws}.blood` and
 * `pkg/store/store_rows.blood`). Fields that Blood gives a default are optional here, so a client
 * keeps decoding when the server grows or drops one.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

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
  /** The agent its new threads start with; empty for Falq's own. */
  default_harness: text(),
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
export type FalqMachine = typeof FalqMachine.Type;

export const FalqModel = Schema.Struct({
  id: Schema.String,
  provider: text(),
  display_name: text(),
  owned_by: text(),
  context_length: int(),
  /** Reasoning efforts the model takes, lowest first; empty when it has no such setting. */
  reasoning_efforts: list(Schema.String),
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

/** `relationship` is `fork`, `subagent` or empty for a thread that came from no other. */
export const FalqLineage = Schema.Struct({
  thread_id: Schema.String,
  parent_thread_id: text(),
  root_thread_id: text(),
  relationship: text(),
  is_side_chat: flag(),
  forked_from_turn_id: text(),
  /** The worktree Falq made for the thread, and its branch; empty for one it made none for. */
  worktree_path: text(),
  worktree_branch: text(),
});
export type FalqLineage = typeof FalqLineage.Type;

/** `lineage` says which thread this one came from. An older server leaves it out. */
export const FalqBootstrapThread = Schema.Struct({
  ...FalqThread.fields,
  lineage: Schema.optionalKey(Schema.NullOr(FalqLineage)),
});

export const FalqBootstrap = Schema.Struct({
  epoch: Schema.String,
  server_time_ms: int(),
  sequence: Schema.Number,
  projects: list(FalqProject),
  threads: list(FalqBootstrapThread),
  /** The latest subagents and side chats, which `threads` leaves out. */
  child_threads: list(FalqBootstrapThread),
  machines: list(FalqMachine),
  models: list(FalqModel),
  harnesses: list(FalqHarness),
  commands: list(FalqCommand),
  /** The folder of threads that belong to no project; empty when the server has none. */
  scratch_workspace_root: text(),
  /** Where new and cloned projects go. */
  projects_dir: text(),
  /** Stable UUID reported by the server for this environment; empty on older servers. */
  environment_id: text(),
});
export type FalqBootstrap = typeof FalqBootstrap.Type;

export const FalqHealth = Schema.Struct({
  status: text(),
  engine: Schema.String,
  version: text(),
  environment_id: text(),
  /** The server's machine, for its name and icon in the app. */
  hostname: text(),
  os: text("linux"),
});
export type FalqHealth = typeof FalqHealth.Type;

/** The thread's messages alone; its timeline has the rest too. */
export const FalqThreadReply = Schema.Struct({
  found: Schema.Boolean,
  thread: Schema.optionalKey(Schema.NullOr(FalqThread)),
  events: list(
    Schema.Struct({ id: Schema.String, author: text(), text: text(), created_at: int() }),
  ),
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

/** A card that waits for the user. `payload_json` holds what the event that announced it did. */
export const FalqPendingCard = Schema.Struct({
  thread_id: text(),
  turn_id: text(),
  call_id: Schema.String,
  kind: Schema.String,
  payload_json: text("{}"),
  created_at: int(),
});
export type FalqPendingCard = typeof FalqPendingCard.Type;

export const FalqPendingTurns = Schema.Struct({
  turns: list(FalqTurn),
  pending_requests: list(FalqPendingCard),
});

/** One row of a turn's transcript. A message from before there was a timeline has no `turn_id`. */
export const FalqTurnItem = Schema.Struct({
  seq: Schema.Number,
  id: Schema.String,
  thread_id: text(),
  turn_id: text(),
  kind: Schema.String,
  call_id: text(),
  name: text(),
  content: text(),
  meta_json: text("{}"),
  attachment_ids_json: text("[]"),
  created_at: int(),
});
export type FalqTurnItem = typeof FalqTurnItem.Type;

export const FalqTimeline = Schema.Struct({
  items: list(FalqTurnItem),
  pending_requests: list(FalqPendingCard),
  next_after_seq: int(),
});

/** A follow-up that waits for the thread's turn to end. `attachments_json` lists blob ids. */
export const FalqQueuedMessage = Schema.Struct({
  id: Schema.String,
  thread_id: text(),
  position: int(),
  content: text(),
  attachments_json: text("[]"),
  model: text(),
  harness: text(),
  interaction_mode: text(),
  runtime_mode: text(),
  created_at: int(),
  updated_at: int(),
});
export type FalqQueuedMessage = typeof FalqQueuedMessage.Type;
export const FalqQueue = Schema.Struct({
  items: list(FalqQueuedMessage),
  /** Nothing starts by itself until the queue is resumed. */
  held: flag(),
});
export type FalqQueue = typeof FalqQueue.Type;

export const FalqTodo = Schema.Struct({
  id: Schema.String,
  content: text(),
  status: text(),
  priority: text(),
  updated_at: int(),
});
export type FalqTodo = typeof FalqTodo.Type;
export const FalqTodos = Schema.Struct({ todos: list(FalqTodo) });

const FalqFileStat = Schema.Struct({
  path: Schema.String,
  old_path: text(),
  additions: int(),
  deletions: int(),
  binary: flag(),
});

/** The end of a thread with all the app shows around it. An unknown thread has no `thread`. */
export const FalqThreadSnapshot = Schema.Struct({
  thread: Schema.optionalKey(Schema.NullOr(FalqThread)),
  lineage: Schema.optionalKey(Schema.NullOr(FalqLineage)),
  /** Oldest first. */
  items: list(FalqTurnItem),
  /** Whether items come before these, which `before_seq=<oldest_seq>` asks for. */
  has_more: flag(),
  oldest_seq: int(),
  pending_turns: list(FalqTurn),
  pending_requests: list(FalqPendingCard),
  queue: FalqQueue.pipe(Schema.withDecodingDefault(Effect.succeed({ items: [], held: false }))),
  todos: list(FalqTodo),
  /** What the thread fills of its model's context window. */
  context_tokens: int(),
  attachments: list(
    Schema.Struct({
      id: Schema.String,
      mime_type: text(),
      filename: text(),
      size_bytes: int(),
    }),
  ),
  /** The files the last completed turns changed; `ok` is false once that can no longer be told. */
  recent_turn_files: list(
    Schema.Struct({ turn_id: Schema.String, ok: flag(true), files: list(FalqFileStat) }),
  ),
});
export type FalqThreadSnapshot = typeof FalqThreadSnapshot.Type;

/** A delegated task; `task_id` is also the id of the thread that works on it. */
export const FalqSubagent = Schema.Struct({
  task_id: Schema.String,
  parent_thread_id: text(),
  prompt: text(),
  status: text("running"),
  result_text: text(),
  error_msg: text(),
  harness: text(),
  model: text(),
  title: text(),
});
export type FalqSubagent = typeof FalqSubagent.Type;
export const FalqSubagents = Schema.Struct({ tasks: list(FalqSubagent) });

export const FalqFamily = Schema.Struct({
  threads: list(Schema.Struct({ thread: FalqThread, lineage: FalqLineage })),
});

const FalqUsageTotals = Schema.Struct({
  input_tokens: int(),
  output_tokens: int(),
  cache_read_tokens: int(),
  cost_usd: text("0"),
});
export const FalqThreadUsage = Schema.Struct({
  thread_id: text(),
  direct: FalqUsageTotals,
  children: FalqUsageTotals,
  total: FalqUsageTotals,
  child_count: int(),
});

/** What fills the model's context window. */
export const FalqThreadContext = Schema.Struct({
  ok: Schema.Boolean,
  breakdown: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        model: text(),
        context_window: int(),
        total_tokens: int(),
        usage_pct: int(),
        buckets: list(Schema.Unknown),
      }),
    ),
  ),
  error: text(),
});

export const FalqCompactReply = Schema.Struct({
  ok: Schema.Boolean,
  turn_id: text(),
  error: text(),
});

export const FalqMergeBackReply = Schema.Struct({
  ok: Schema.Boolean,
  parent_thread_id: text(),
  message: text(),
  patch_applied: flag(),
  error: text(),
});

/** The result payload inside Blood's `BtwReply` (`apps/falq/side_chat.blood`). */
export const FalqBtwResult = Schema.Struct({
  answer: text(),
  inject_text: text(),
  status: text(),
  error: text(),
  input_tokens: int(),
  output_tokens: int(),
  cached_input_tokens: int(),
  tool_calls: int(),
});
export type FalqBtwResult = typeof FalqBtwResult.Type;

const FalqBtwReplyWire = Schema.Struct({
  ok: Schema.Boolean,
  topic_id: text(),
  turn_id: text(),
  pending: flag(),
  result: Schema.optionalKey(Schema.NullOr(FalqBtwResult)),
  error: text(),
});

/** An aside asked with `/btw`, answered beside the thread's own turns. */
export const FalqBtwReply = FalqBtwReplyWire.pipe(
  Schema.decodeTo(Schema.toType(FalqBtwReplyWire), {
    decode: SchemaGetter.transform((reply) => ({
      ...reply,
      error: reply.error || reply.result?.error || "",
    })),
    encode: SchemaGetter.passthrough(),
  }),
);
export type FalqBtwReply = typeof FalqBtwReply.Type;
export const FalqBtwTopics = Schema.Struct({
  topics: list(
    Schema.Struct({
      topic: Schema.Struct({
        id: Schema.String,
        thread_id: text(),
        title: text(),
        created_at: int(),
        updated_at: int(),
      }),
      turns: list(
        Schema.Struct({
          id: Schema.String,
          question: text(),
          answer: text(),
          status: text(),
          error: text(),
          inject_text: text(),
        }),
      ),
    }),
  ),
});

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

/** `mode` is `steered` into the running turn, or `started` as one of its own. */
export const FalqPromoteReply = Schema.Struct({
  ok: Schema.Boolean,
  mode: text(),
  error: text(),
});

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

/** A project Falq made or found, such as a new one or the scratch folder. */
export const FalqProjectReply = Schema.Struct({
  ok: Schema.Boolean,
  project: Schema.optionalKey(Schema.NullOr(FalqProject)),
  scratch_workspace_root: text(),
  error: text(),
});

export const FalqCloneReply = Schema.Struct({
  ok: Schema.Boolean,
  clone_id: text(),
  path: text(),
  error: text(),
});

/** `paths` start from the project's folder, or the worktree asked about. */
export const FalqIgnoredFiles = Schema.Struct({
  ok: Schema.Boolean,
  paths: list(Schema.String),
  truncated: flag(),
  error: text(),
});

export const FalqPathMetadata = Schema.Struct({
  ok: Schema.Boolean,
  path: text(),
  exists: flag(),
  is_dir: flag(),
  is_file: flag(),
  size_bytes: int(),
  mtime_ms: int(),
  error: text(),
});

export const FalqStorageStats = Schema.Struct({
  total_bytes: int(),
  reclaimable_bytes: int(),
});
export type FalqStorageStats = typeof FalqStorageStats.Type;

/** A message a guest left on a shared thread. `status` is `pending`, `sent` or `dismissed`. */
export const FalqGuestMessage = Schema.Struct({
  id: Schema.String,
  share_id: text(),
  thread_id: text(),
  author_name: text(),
  content: text(),
  status: text("pending"),
  created_at_ms: int(),
});
export type FalqGuestMessage = typeof FalqGuestMessage.Type;

export const FalqGuestShare = Schema.Struct({
  share_id: Schema.String,
  thread_id: text(),
  label: text(),
  allow_comments: flag(true),
  created_at_ms: int(),
  expires_at_ms: int(),
  revoked: flag(),
});
export type FalqGuestShare = typeof FalqGuestShare.Type;

/** `token` opens the share; Falq keeps only its hash, so it is told this once. */
export const FalqGuestShareReply = Schema.Struct({
  ok: flag(true),
  share: Schema.optionalKey(Schema.NullOr(FalqGuestShare)),
  messages: list(FalqGuestMessage),
  token: text(),
  url: text(),
  error: text(),
});
export type FalqGuestShareReply = typeof FalqGuestShareReply.Type;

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
  truncated: flag(),
  /** Names this content for `if_revision`; empty when the server keeps none. */
  revision: text(),
  total_lines: int(),
  start_line: int(),
  end_line: int(),
  error: text(),
});

export const FalqBrowse = Schema.Struct({
  path: text(),
  parent: text(),
  entries: list(
    Schema.Struct({ name: text(), path: Schema.String, kind: text("dir"), is_git_repo: flag() }),
  ),
  truncated: flag(),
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

export const FalqGitDiff = Schema.Struct({
  ok: Schema.Boolean,
  patch: text(),
  truncated: flag(),
  error: text(),
});

/** Falq answers `ok: false` for a path the ref does not hold. */
export const FalqGitFile = Schema.Struct({
  ok: Schema.Boolean,
  content: text(),
  error: text(),
});

export const FalqGitUpstream = Schema.Struct({
  ok: Schema.Boolean,
  status: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        has_primary_remote: flag(),
        has_upstream: flag(),
        upstream_ref: text(),
        ahead: int(),
        behind: int(),
      }),
    ),
  ),
  /** `<remote>/<branch>` names. */
  remote_branches: list(Schema.String),
  error: text(),
});
export type FalqGitUpstream = typeof FalqGitUpstream.Type;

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

export const FalqBlobFile = Schema.Struct({
  found: Schema.Boolean,
  meta: Schema.optionalKey(Schema.NullOr(Schema.Struct({ filename: text() }))),
});

export const FalqTerminal = Schema.Struct({
  id: Schema.String,
  cwd: text(),
  rows: int(24),
  cols: int(80),
  pid: int(),
  has_running_subprocess: flag(),
});
export type FalqTerminal = typeof FalqTerminal.Type;
export const FalqTerminals = Schema.Struct({ terminals: list(FalqTerminal) });

export const FalqHarnesses = Schema.Struct({ harnesses: list(FalqHarness) });
export const FalqHarnessProbe = Schema.Struct({
  ok: Schema.Boolean,
  version: text(),
  models: list(FalqModel),
  error: text(),
});

/** What Falq last learned of each agent by starting it. */
export const FalqHarnessStatuses = Schema.Struct({
  harnesses: list(
    Schema.Struct({
      harness_id: Schema.String,
      ok: flag(),
      error: text(),
      probed_at_ms: int(),
      version: text(),
    }),
  ),
});

/** Conversations an agent keeps itself, which a thread can take over. */
export const FalqHarnessSessions = Schema.Struct({
  sessions: list(
    Schema.Struct({ session_id: Schema.String, cwd: text(), title: text(), updated_at: text() }),
  ),
  next_cursor: text(),
});
export const FalqHarnessSessionReply = Schema.Struct({
  ok: Schema.Boolean,
  session_id: text(),
  thread_id: text(),
  error: text(),
});

export const FalqMcpTools = Schema.Struct({
  tools: list(Schema.Struct({ server: text(), name: text() })),
  exposed_tools: list(Schema.Struct({ server: text(), name: text() })),
});
export const FalqMcpOAuthStart = Schema.Struct({
  ok: Schema.Boolean,
  authorize_url: text(),
  state: text(),
  error: text(),
});

const RegistryDistribution = Schema.Literals(["binary", "npx", "uvx"]);
/** Agents of the ACP registry that Falq can install. */
export const FalqAcpRegistry = Schema.Struct({
  agents: list(
    Schema.Struct({
      id: Schema.String,
      name: text(),
      version: text(),
      description: text(),
      authors: list(Schema.String),
      license: text(),
      website: text(),
      repository: text(),
      icon: text(),
      distribution: RegistryDistribution.pipe(
        Schema.withDecodingDefault(Effect.succeed("npx" as const)),
      ),
      installed: flag(),
    }),
  ),
});

export const FalqRoutine = Schema.Struct({
  id: Schema.String,
  name: text(),
  schedule: text(),
  machine_id: text("local"),
  prompt: text(),
  last_hash: text(),
  enabled: flag(true),
  consecutive_failures: int(),
  updated_at: int(),
  watch_cmd: text(),
  thread_id: text(),
  timezone_offset_min: int(),
  last_output: text(),
});
export type FalqRoutine = typeof FalqRoutine.Type;
export const FalqRoutines = Schema.Struct({ routines: list(FalqRoutine) });

const Usage = Schema.Struct({
  input_tokens: int(),
  output_tokens: int(),
  cache_read_tokens: int(),
  cost_micro_usd: int(),
});
const NO_USAGE = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cost_micro_usd: 0 };
const usage = Usage.pipe(Schema.withDecodingDefault(Effect.succeed(NO_USAGE)));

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
  /** `output` is what the tool answered the agent, absent when Falq could not keep it. */
  tool_finished: Schema.Struct({
    call_id: Schema.String,
    name: text(),
    output: text(),
    blocked: flag(),
  }),
  step_finished: Schema.Struct({ step: int(), tool_calls: int(), usage, cumulative: usage }),
  turn_finished: Schema.Struct({ steps: int(), ...Usage.fields }),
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
  turn_steered: Schema.Struct({
    thread_id: text(),
    turn_id: Schema.String,
    text: text(),
    created_at: int(),
  }),
  compaction_completed: Schema.Struct({
    thread_id: text(),
    turn_id: text(),
    summary: text(),
    before_tokens: int(),
    after_tokens: int(),
  }),
  context_handoff: Schema.Struct({
    thread_id: text(),
    turn_id: text(),
    from_harness: text(),
    from_model: text(),
    to_harness: text(),
    to_model: text(),
    status: text("completed"),
    summary: text(),
  }),
  todo_updated: Schema.Struct({ thread_id: text(), ...FalqTodos.fields }),
  queue_updated: Schema.Struct({ thread_id: text(), items: list(FalqQueuedMessage) }),
  queue_held: Schema.Struct({ thread_id: text(), held: flag() }),
  btw_delta: Schema.Struct({
    thread_id: text(),
    topic_id: text(),
    turn_id: text(),
    delta: text(),
  }),
  btw_done: Schema.Struct({
    thread_id: text(),
    topic_id: text(),
    turn_id: text(),
    status: text(),
    answer: text(),
    inject_text: text(),
    error: text(),
  }),
  // `thread:<id>` and `app:events`
  turn_settled: Schema.Struct({
    turn_id: Schema.String,
    thread_id: text(),
    phase: Schema.String,
    text: text(),
    error: text(),
  }),
  // `app:events`
  thread_updated: Schema.Struct({ thread: FalqThread }),
  thread_removed: Schema.Struct({ thread_id: Schema.String }),
  project_updated: Schema.Struct({ project: FalqProject }),
  project_removed: Schema.Struct({ project_id: Schema.String }),
  turn_started: Schema.Struct({
    turn_id: Schema.String,
    thread_id: text(),
    phase: text(),
    prompt: text(),
    created_at: int(),
  }),
  approval_pending: Schema.Struct({
    thread_id: Schema.String,
    turn_id: text(),
    call_id: Schema.String,
    tool: text(),
  }),
  subagent_started: Schema.Struct({
    task_id: Schema.String,
    parent_thread_id: text(),
    prompt: text(),
    harness: text(),
    model: text(),
    title: text(),
  }),
  subagent_progress: Schema.Struct({
    task_id: Schema.String,
    parent_thread_id: text(),
    progress: text(),
  }),
  subagent_finished: Schema.Struct({
    task_id: Schema.String,
    parent_thread_id: text(),
    status: text("completed"),
    result_text: text(),
    error: text(),
    harness: text(),
    model: text(),
    title: text(),
  }),
  vcs_status_changed: Schema.Struct({
    project_id: text(),
    cwd: text(),
    branch: text(),
    head_oid: text(),
    changed_files: int(),
  }),
  /** `workspace_id` is the project's id, and `kind` can be `rescan` for a whole folder. */
  workspace_changed: Schema.Struct({ workspace_id: text(), path: text(), kind: text() }),
  /** `status` is `started`, `output` with a `chunk`, `completed` or `failed`. */
  worktree_setup: Schema.Struct({
    project_id: text(),
    path: text(),
    terminal_id: text(),
    thread_id: text(),
    worktree_path: text(),
    status: text(),
    chunk: text(),
    error: text(),
  }),
  /** `status` is `queued`, `cloning`, `completed` with a `project_id`, `failed` or `cancelled`. */
  project_clone_progress: Schema.Struct({
    clone_id: Schema.String,
    url: text(),
    status: text(),
    path: text(),
    project_id: text(),
    error: text(),
  }),
  routine_fired: Schema.Struct({ routine_id: Schema.String }),
  harness_updated: Schema.Struct({ harness_id: Schema.String, ok: flag() }),
  terminal_updated: Schema.Struct({
    terminal_id: Schema.String,
    kind: text(),
    cwd: text(),
  }),
  machine_status_changed: Schema.Struct({ machine_id: Schema.String, status: text() }),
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

const decodeRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
/** The object in a `*_json` field, empty when it holds none. */
export function readJsonRecord(json: string): Readonly<Record<string, unknown>> {
  const record = decodeRecord(json);
  return record._tag === "Some" ? record.value : {};
}

const decodeStrings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
/** The texts in a `*_json` field, none when it holds no list of them. */
export function readJsonStrings(json: string): ReadonlyArray<string> {
  const strings = decodeStrings(json);
  return strings._tag === "Some" ? strings.value : [];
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

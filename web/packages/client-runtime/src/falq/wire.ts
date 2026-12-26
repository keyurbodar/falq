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

export const FalqProjectIdentity = Schema.Struct({
  canonical_key: text(),
  provider: text("github"),
  host: text("github.com"),
  owner: text(),
  name: text(),
  web_url: text(),
});
export type FalqProjectIdentity = typeof FalqProjectIdentity.Type;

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
  repository_identity: Schema.optionalKey(Schema.NullOr(FalqProjectIdentity)),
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
  last_visited_at_ms: Schema.optionalKey(Schema.Number),
  last_run_id: Schema.optionalKey(Schema.String),
  last_run_status: Schema.optionalKey(Schema.String),
  last_run_requested_at_ms: Schema.optionalKey(Schema.Number),
  last_run_completed_at_ms: Schema.optionalKey(Schema.Number),
  last_run_error: Schema.optionalKey(Schema.String),
  has_proposed_plan: Schema.optionalKey(Schema.Boolean),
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

export const FalqThreadPrLink = Schema.Struct({
  thread_id: text(),
  host: text("github.com"),
  repository: text(),
  number: int(),
  url: text(),
  repository_web_url: text(),
  source: text("manual"),
  review_target: flag(),
  linked_at: text(),
  linked_at_ms: int(),
  snapshot: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  stack: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  watch: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  ended_watch: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  snapshot_json: Schema.optionalKey(Schema.String),
  stack_json: Schema.optionalKey(Schema.String),
  watch_json: Schema.optionalKey(Schema.String),
  ended_watch_json: Schema.optionalKey(Schema.String),
});
export type FalqThreadPrLink = typeof FalqThreadPrLink.Type;

export const FalqLocalServer = Schema.Struct({
  host: text("127.0.0.1"),
  port: int(),
  url: text(),
  process_name: text(),
  pid: int(),
  terminal_id: text(),
  thread_id: text(),
  source: text(),
});
export type FalqLocalServer = typeof FalqLocalServer.Type;

export const FalqLocalServersReply = Schema.Struct({
  servers: list(FalqLocalServer),
  scanned_at_ms: int(),
});
export type FalqLocalServersReply = typeof FalqLocalServersReply.Type;

export const FalqStopLocalServerReply = Schema.Struct({
  ok: Schema.Boolean,
  reason: text(),
});
export type FalqStopLocalServerReply = typeof FalqStopLocalServerReply.Type;

/** `lineage` says which thread this one came from. An older server leaves it out. */
export const FalqBootstrapThread = Schema.Struct({
  ...FalqThread.fields,
  lineage: Schema.optionalKey(Schema.NullOr(FalqLineage)),
});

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
  epoch: text(),
  offset: int(),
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

export const FalqOk = Schema.Struct({ ok: Schema.Boolean, error: text(), reason: text() });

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
export type FalqPathMetadata = typeof FalqPathMetadata.Type;

export const FalqPathMetadataBatch = Schema.Struct({
  ok: Schema.Boolean,
  items: list(FalqPathMetadata),
  error: text(),
});
export type FalqPathMetadataBatch = typeof FalqPathMetadataBatch.Type;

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

export const FalqMarkdownOutlineHeading = Schema.Struct({
  level: int(),
  slug: text(),
  text: text(),
  start_line: int(),
  end_line: int(),
  byte_start: int(),
  byte_end: int(),
});
export type FalqMarkdownOutlineHeading = typeof FalqMarkdownOutlineHeading.Type;

export const FalqWorkspaceMarkdownOutline = Schema.Struct({
  path: text(),
  title: text(),
  total_bytes: int(),
  total_lines: int(),
  headings: list(FalqMarkdownOutlineHeading),
  headings_truncated: flag(),
});
export type FalqWorkspaceMarkdownOutline = typeof FalqWorkspaceMarkdownOutline.Type;

export const FalqBrowse = Schema.Struct({
  path: text(),
  parent: text(),
  entries: list(
    Schema.Struct({ name: text(), path: Schema.String, kind: text("dir"), is_git_repo: flag() }),
  ),
  truncated: flag(),
});

export const FalqGitFileChange = Schema.Struct({
  path: Schema.String,
  insertions: int(),
  deletions: int(),
  staged: flag(),
  unstaged: flag(),
  untracked: flag(),
  conflicted: flag(),
});
export type FalqGitFileChange = typeof FalqGitFileChange.Type;

export const FalqGitBranchChanges = Schema.Struct({
  base_ref: text(),
  insertions: int(),
  deletions: int(),
});
export type FalqGitBranchChanges = typeof FalqGitBranchChanges.Type;

export const FalqGitPr = Schema.Struct({
  number: int(),
  title: text(),
  url: text(),
  base_ref: text(),
  head_ref: text(),
  state: text("open"),
  is_draft: flag(),
  updated_at: text(),
});
export type FalqGitPr = typeof FalqGitPr.Type;

const FalqGitRichFields = {
  cwd: text(),
  repo_root: text(),
  branch: text(),
  detached: flag(),
  head_oid: text(),
  is_default_ref: flag(),
  has_primary_remote: flag(),
  provider_kind: text(),
  provider_name: text(),
  provider_base_url: text(),
  upstream_ref: text(),
  has_upstream: flag(),
  ahead: int(),
  behind: int(),
  ahead_of_default: int(),
  operation_state: text(),
  stash_count: int(),
  staged_count: int(),
  unstaged_count: int(),
  untracked_count: int(),
  conflicted_count: int(),
  insertions: int(),
  deletions: int(),
  files_digest: text(),
  files: list(FalqGitFileChange),
  branch_changes: Schema.optionalKey(Schema.NullOr(FalqGitBranchChanges)),
  refs_revision: Schema.Union([Schema.Number, Schema.String]).pipe(
    Schema.withDecodingDefault(Effect.succeed(0 as number | string)),
  ),
  pr: Schema.optionalKey(Schema.NullOr(FalqGitPr)),
} as const;

export const FalqGitStatus = Schema.Struct({
  ok: Schema.Boolean,
  summary: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({ repo_root: text(), branch: text(), head_oid: text(), changed_files: int() }),
    ),
  ),
  ...FalqGitRichFields,
  error: text(),
});
export type FalqGitStatus = typeof FalqGitStatus.Type;

export const FalqGitRefs = Schema.Struct({
  ok: Schema.Boolean,
  refs: list(
    Schema.Struct({
      name: Schema.String,
      is_current: flag(),
      is_remote: flag(),
      is_default: flag(),
      upstream_ref: text(),
      worktree_path: text(),
      is_at_repo_root: flag(),
    }),
  ),
  error: text(),
});
export type FalqGitRefs = typeof FalqGitRefs.Type;

export const FalqGitBranchCommits = Schema.Struct({
  ok: Schema.Boolean,
  merge_base: text(),
  commits: list(
    Schema.Struct({ hash: Schema.String, author: text(), date: text(), subject: text() }),
  ),
  error: text(),
});
export type FalqGitBranchCommits = typeof FalqGitBranchCommits.Type;

export const FalqGitPrCreateReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  number: int(),
  title: text(),
  url: text(),
  base_ref: text(),
  head_ref: text(),
  state: text("open"),
  is_draft: flag(),
});
export type FalqGitPrCreateReply = typeof FalqGitPrCreateReply.Type;

const FalqResolvedPrInfo = Schema.Struct({
  number: int(),
  title: text(),
  url: text(),
  base_ref: text(),
  head_ref: text(),
  state: text("open"),
  is_draft: flag(),
  host: text("github.com"),
  repository: text(),
});

export const FalqGitPrResolveReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  pull_request: Schema.optionalKey(Schema.NullOr(FalqResolvedPrInfo)),
});
export type FalqGitPrResolveReply = typeof FalqGitPrResolveReply.Type;

export const FalqGitPrPrepareThreadReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  branch: text(),
  worktree_path: text(),
  pull_request: Schema.optionalKey(Schema.NullOr(FalqResolvedPrInfo)),
});
export type FalqGitPrPrepareThreadReply = typeof FalqGitPrPrepareThreadReply.Type;

export const FalqThreadPrLinksReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  links: list(FalqThreadPrLink),
});
export type FalqThreadPrLinksReply = typeof FalqThreadPrLinksReply.Type;

export const FalqPrSummaryReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  summary: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
});
export const FalqPrDetailReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  detail: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
});
export const FalqPrPreviewReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  preview: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
});
export const FalqPrChecksReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  checks: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
});
export const FalqPrActivityReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  activity: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
});
export const FalqPrThreadCommentsReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  result: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
});
export const FalqPrDiffFileContentsReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  old_contents: text(),
  new_contents: text(),
});
export const FalqPrFilesViewedReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  files: list(Schema.Unknown),
  truncated: flag(),
});
export const FalqPrChangeBreakdownReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  breakdown: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
});
export const FalqPrCandidatesReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  candidates: list(Schema.Unknown),
  truncated: flag(),
});
export const FalqPrLinkedThreadsReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  thread_ids: list(Schema.String),
});
export const FalqSourceControlDiscoverReply = Schema.Struct({
  ok: Schema.Boolean,
  error: text(),
  reason: text(),
  providers: list(Schema.Unknown),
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
  label: text(),
  status: text("running"),
  exit_code: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  exit_signal: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
});
export type FalqTerminal = typeof FalqTerminal.Type;
export const FalqTerminals = Schema.Struct({ terminals: list(FalqTerminal) });

export const FalqBootstrap = Schema.Struct({
  epoch: Schema.String,
  server_time_ms: int(),
  sequence: Schema.Number,
  hostname: text(),
  os: text(),
  version: text(),
  projects: list(FalqProject),
  project_identities: Schema.Record(Schema.String, FalqProjectIdentity).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  threads: list(FalqBootstrapThread),
  /** The latest subagents and side chats, which `threads` leaves out. */
  child_threads: list(FalqBootstrapThread),
  pending_turns: list(FalqTurn),
  pending_requests: list(FalqPendingCard),
  subagents: list(FalqSubagent),
  terminals: list(FalqTerminal),
  local_servers: list(FalqLocalServer),
  thread_branches: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  branch_prs: Schema.Record(Schema.String, FalqGitPr).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  project_t3_json: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  extensions: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  thread_pull_requests: list(FalqThreadPrLink),
  waiting_thread_ids: list(Schema.String),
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
    completed_at: int(),
    has_proposed_plan: flag(),
  }),
  request_resolved: Schema.Struct({
    thread_id: text(),
    turn_id: text(),
    call_id: Schema.String,
    kind: text(),
  }),
  // `app:events`
  thread_wait_changed: Schema.Struct({
    thread_id: Schema.String,
    waiting: flag(),
  }),
  thread_updated: Schema.Struct({
    thread: FalqThread,
    lineage: Schema.optionalKey(Schema.NullOr(FalqLineage)),
    pull_requests: Schema.optionalKey(Schema.Array(FalqThreadPrLink)),
  }),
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
    changed_files: int(),
    ...FalqGitRichFields,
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
    pid: int(),
    rows: int(),
    cols: int(),
    has_running_subprocess: flag(),
    label: text(),
    exit_code: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    exit_signal: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  }),
  local_servers_updated: Schema.Struct({
    servers: list(FalqLocalServer),
    scanned_at_ms: int(),
  }),
  pull_request_refreshed: Schema.Struct({
    host: text(),
    repository: text(),
    number: int(),
    kind: text(),
    thread_ids: list(Schema.String),
  }),
  machine_status_changed: Schema.Struct({ machine_id: Schema.String, status: text() }),
  models_updated: FalqModelsReply,
  extensions_reloaded: Schema.Struct({
    epoch: int(),
    reason: text(),
    ext_id: text(),
  }),
  marks_updated: Schema.Struct({
    ext_id: text(),
    kind: text(),
    entity: text(),
    name: text(),
    deleted: flag(),
  }),
  ext_kv_updated: Schema.Struct({
    ext_id: text(),
    key: text(),
    deleted: flag(),
  }),
} as const;

type EventData = typeof eventData;
export type FalqEvent = {
  readonly [Name in keyof EventData]: {
    readonly event: Name;
    readonly data: EventData[Name]["Type"];
  };
}[keyof EventData];

export type FalqExtensionEvent = Extract<
  FalqEvent,
  { readonly event: "extensions_reloaded" | "marks_updated" | "ext_kv_updated" }
>;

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
}
export type FalqHotSnapshotPayload = FalqHotSnapshotV1;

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

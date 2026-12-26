/** How a thread's history is read with one request for its end and the rest behind it. */
import { type ChatAttachment, ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadHistoryPage,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type { PreparedConnection } from "../connection/model.ts";
import { type FalqClient, FALQ_SNAPSHOT_TAIL, makeFalqClient } from "./client.ts";
import { falqDescriptor } from "./mapping.ts";
import { falqEnvironments } from "./registry.ts";
import { FalqStore } from "./store.ts";
import { decodeFalqDeferredWorkCursor } from "./thread.ts";
import type {
  FalqDeferredTurnWork,
  FalqEvent,
  FalqThreadSnapshot,
  FalqTurnItem,
} from "./wire.ts";

/** The most items Falq answers a snapshot with. */
const SNAPSHOT_PAGE = 500;
/** Default number of turns requested per Blood `/history` page. */
const HISTORY_PAGE_TURNS = 20;
/** Max fallback snapshot pages scanned for `around_item_id` or `view=work` on legacy servers. */
const LEGACY_SCAN_MAX_PAGES = 6;

/** A stored file as the app shows it with a message. Null for one that has no bytes. */
export function falqAttachment(
  id: string,
  info: { readonly mimeType: string; readonly name: string; readonly sizeBytes: number },
): ChatAttachment | null {
  if (info.sizeBytes < 1) return null;
  const mimeType = info.mimeType.split(";")[0]?.trim() || "application/octet-stream";
  const image = mimeType.startsWith("image/");
  return {
    type: image ? "image" : "file",
    id: ChatAttachmentId.make(id),
    name: info.name.trim().slice(0, 255) || (image ? "Image" : "File"),
    mimeType,
    sizeBytes: info.sizeBytes,
  };
}

/** Notes what a snapshot says of its files, so that none is asked about on its own. */
export function noteFalqAttachments(
  store: FalqStore,
  { attachments }: Pick<FalqThreadSnapshot, "attachments">,
): void {
  for (const { id, mime_type: mimeType, filename: name, size_bytes: sizeBytes } of attachments) {
    if (store.attachments.has(id)) continue;
    const file = falqAttachment(id, { mimeType, name, sizeBytes });
    if (file !== null) store.attachments.set(id, file);
  }
}

/** Whether `items` begin somewhere within their first turn. */
const beginsMidTurn = (items: ReadonlyArray<FalqTurnItem>, hasMore: boolean) =>
  hasMore && items.length > 0 && items[0]?.kind !== "user";

/** The first turn that `items` tell from its start. */
function firstWholeTurn(items: ReadonlyArray<FalqTurnItem>, hasMore: boolean): string | undefined {
  const [first] = items;
  return beginsMidTurn(items, hasMore)
    ? items.find((item) => item.turn_id !== first?.turn_id)?.turn_id
    : first?.turn_id;
}

/** The end of a thread. `rest` is what comes before it, null when nothing does. */
export interface FalqThreadTail {
  readonly snapshot: FalqThreadSnapshot;
  readonly items: ReadonlyArray<FalqTurnItem>;
  /** The first turn of `items` when they tell it in full. */
  readonly from: string | undefined;
  readonly rest: {
    readonly beforeSeq: number;
    /** What was read of the turn that `beforeSeq` cuts in two. */
    readonly cut: ReadonlyArray<FalqTurnItem>;
  } | null;
}

/**
 * Reads the end of a thread. It goes back past the default size as far as a running turn began,
 * which its events continue from the start, and until it meets `known`, the turns already held.
 */
export const readFalqThreadTail = Effect.fnUntraced(function* (
  client: FalqClient,
  store: FalqStore,
  threadId: string,
  known: ReadonlySet<string>,
) {
  const snapshot = yield* client.threadSnapshot(threadId);
  noteFalqAttachments(store, snapshot);
  const running = new Set(
    snapshot.pending_turns.flatMap(({ id, phase }) => (phase === "queued" ? [] : [id])),
  );
  let items = snapshot.items;
  let hasMore = snapshot.has_more;
  let beforeSeq = snapshot.oldest_seq;
  const isShort = () => {
    if (!hasMore) return false;
    if (beginsMidTurn(items, hasMore) && running.has(items[0]?.turn_id ?? "")) return true;
    if (known.size === 0) return false;
    const whole = firstWholeTurn(items, hasMore);
    return whole === undefined || !known.has(whole);
  };
  while (isShort()) {
    const page = yield* client.threadSnapshot(threadId, { tail: SNAPSHOT_PAGE, beforeSeq });
    if (page.items.length === 0) {
      hasMore = false;
      break;
    }
    noteFalqAttachments(store, page);
    items = [...page.items, ...items];
    hasMore = page.has_more;
    beforeSeq = page.oldest_seq;
  }
  const from = firstWholeTurn(items, hasMore);
  const cut =
    from !== undefined && beginsMidTurn(items, hasMore)
      ? items.slice(
          0,
          items.findIndex((item) => item.turn_id === from),
        )
      : [];
  return {
    snapshot,
    // A turn without its beginning is left out until the rest is there, unless there is no other.
    items: items.slice(cut.length),
    from,
    rest: hasMore ? { beforeSeq, cut: from === undefined ? items : cut } : null,
  } satisfies FalqThreadTail;
});

/** Everything before the tail, with the turn it cut in two whole. */
export const readFalqThreadRest = Effect.fnUntraced(function* (
  client: FalqClient,
  store: FalqStore,
  threadId: string,
  rest: NonNullable<FalqThreadTail["rest"]>,
) {
  let items = rest.cut;
  let { beforeSeq } = rest;
  while (true) {
    const page = yield* client.threadSnapshot(threadId, { tail: SNAPSHOT_PAGE, beforeSeq });
    noteFalqAttachments(store, page);
    items = [...page.items, ...items];
    if (!page.has_more || page.items.length === 0) return items;
    beforeSeq = page.oldest_seq;
  }
});

/** Puts a tail into the store's open thread `threadId`. */
export function loadFalqThreadTail(
  store: FalqStore,
  threadId: string,
  tail: FalqThreadTail,
  events: {
    readonly held: () => ReadonlyArray<FalqEvent>;
    readonly from: number;
  } = { held: () => [], from: 0 },
): void {
  const { snapshot } = tail;
  if (snapshot.lineage != null) store.setLineage([snapshot.lineage]);
  store.updateModel(threadId, (model) => {
    model.load({
      items: tail.items,
      from: tail.from,
      cards: snapshot.pending_requests,
      pending: snapshot.pending_turns,
      queue: snapshot.queue,
      todos: snapshot.todos,
      held: events.held(),
      since: events.held().slice(events.from),
    });
    for (const { turn_id: turnId, ok, files } of snapshot.recent_turn_files) {
      if (!ok) continue;
      model.setFiles(
        turnId,
        files.map((file) => ({
          path: file.path,
          kind: file.old_path !== "" && file.old_path !== file.path ? "renamed" : "modified",
          additions: file.additions,
          deletions: file.deletions,
        })),
      );
    }
    if (snapshot.context_tokens > 0) model.setContextUsage(snapshot.context_tokens);
    if (snapshot.deferred_turns !== undefined && snapshot.deferred_turns.length > 0) {
      model.setDeferredTurns(snapshot.deferred_turns);
    }
    model.setHistoryPagination(
      tail.rest !== null,
      tail.rest === null ? null : String(tail.rest.beforeSeq),
    );
  });
}

/** An open thread as one snapshot for the app's thread state. */
function detailSnapshot(store: FalqStore, threadId: string, epoch: string, sequence: number) {
  const model = store.model(threadId);
  if (model?.loaded !== true) return null;
  return {
    snapshotSequence: sequence,
    eventLogId: epoch,
    projection: model.projection(),
    ...(model.hasMoreHistory
      ? { hasMoreHistory: true, historyCursor: model.historyCursor }
      : {}),
  } satisfies OrchestrationV2ThreadDetailSnapshot;
}

/**
 * A thread of the server behind `prepared`, or null when that does not have it. A connected session
 * opens the thread and keeps it current, so showing it later takes no request. Without one the
 * thread's end is read on its own.
 */
export const readFalqThread = Effect.fnUntraced(function* (
  prepared: PreparedConnection,
  threadId: string,
) {
  const environment = falqEnvironments.get(prepared.environmentId);
  const known = environment?.store;
  if (environment?.openThread != null) {
    const { store, openThread } = environment;
    if (!(yield* openThread(threadId))) return null;
    return detailSnapshot(store, threadId, store.epoch, store.nextSequence());
  }
  const client = makeFalqClient({
    httpBaseUrl: prepared.httpBaseUrl,
    token: prepared.httpAuthorization?._tag === "Bearer" ? prepared.httpAuthorization.token : null,
  });
  // Its history starts without a channel here, so it must not become the connected store's own.
  const store = new FalqStore(
    prepared.descriptor ??
      falqDescriptor(prepared.httpBaseUrl, { status: "", engine: "", version: "" }),
  );
  const isKnown = known !== undefined && known.epoch !== "";
  const [tail, bootstrap] = yield* Effect.all(
    [
      readFalqThreadTail(client, store, threadId, new Set()).pipe(
        Effect.catchIf(
          (error) => error._tag === "FalqRequestError" && error.status === 404,
          () => Effect.succeed(null),
        ),
      ),
      isKnown ? Effect.succeed(null) : client.bootstrap,
    ],
    { concurrency: 2 },
  );
  if (tail === null || tail.snapshot.thread == null) {
    known?.removeThread(threadId);
    return null;
  }
  if (bootstrap !== null) store.applyBootstrap(bootstrap, []);
  else for (const project of known?.projects() ?? []) store.setProject(project);
  store.setThread(tail.snapshot.thread);
  store.openModel(threadId);
  loadFalqThreadTail(store, threadId, tail);
  // Numbered by the store that later tells more of the thread, so none of that seems old.
  return detailSnapshot(
    store,
    threadId,
    isKnown ? known.epoch : store.epoch,
    (known ?? store).nextSequence(),
  );
});

export interface FalqThreadHistoryPageInput {
  readonly threadId: string;
  readonly cursor: string;
  readonly throughEntryId?: string | undefined;
  readonly throughStart?: boolean | undefined;
  readonly view?: "work" | undefined;
  readonly detach?: boolean | undefined;
  readonly deferTurns?: boolean | undefined;
}

function parseBeforeSeq(cursor: string): number | undefined {
  const parsed = Number(cursor);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function makeScratchHistoryStore(
  prepared: PreparedConnection,
  known: FalqStore | undefined,
  threadId: string,
): FalqStore {
  const store = new FalqStore(
    prepared.descriptor ??
      falqDescriptor(prepared.httpBaseUrl, { status: "", engine: "", version: "" }),
  );
  for (const project of known?.projects() ?? []) store.setProject(project);
  const existingThread = known?.thread(threadId);
  if (existingThread !== undefined) {
    store.setThread(existingThread);
  } else {
    const now = Date.now();
    store.setThread({
      id: threadId,
      title: "",
      cwd: "",
      model: "",
      harness: "",
      machine_id: "local",
      interaction_mode: "default",
      runtime_mode: "full-access",
      status: "idle",
      brief: "",
      provider_session_ids_json: "{}",
      created_at: now,
      updated_at: now,
      pinned: false,
      archived: false,
      settled: false,
      snoozed_until_ms: 0,
      unread: false,
      tags_json: "[]",
    });
  }
  if (known !== undefined) {
    for (const [id, file] of known.attachments) store.attachments.set(id, file);
  }
  return store;
}

function projectHistoryItems(input: {
  readonly store: FalqStore;
  readonly threadId: string;
  readonly items: ReadonlyArray<FalqTurnItem>;
  readonly deferredTurns?: ReadonlyArray<FalqDeferredTurnWork> | undefined;
  readonly recentTurnFiles?: FalqThreadSnapshot["recent_turn_files"] | undefined;
  readonly baseOrdinal?: number | undefined;
  readonly forcedBaseSeq?: number | undefined;
  readonly snapshotSequence: number;
  readonly nextCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly deferredTurn?: boolean | undefined;
  readonly detached?: boolean | undefined;
}): OrchestrationV2ThreadHistoryPage {
  const { store, threadId, items } = input;
  store.openModel(threadId);
  store.updateModel(threadId, (model) => {
    model.load({
      items,
      from: undefined,
      cards: [],
      pending: [],
      queue: { items: [], held: false },
      todos: [],
      held: [],
      since: [],
    });
    for (const { turn_id: turnId, ok, files } of input.recentTurnFiles ?? []) {
      if (!ok) continue;
      model.setFiles(
        turnId,
        files.map((file) => ({
          path: file.path,
          kind: file.old_path !== "" && file.old_path !== file.path ? "renamed" : "modified",
          additions: file.additions,
          deletions: file.deletions,
        })),
      );
    }
    if (input.deferredTurns !== undefined && input.deferredTurns.length > 0) {
      model.setDeferredTurns(input.deferredTurns);
    }
    if (input.baseOrdinal !== undefined || input.forcedBaseSeq !== undefined) {
      model.rebaseTurnOrdinals(input.baseOrdinal ?? 1, input.forcedBaseSeq);
    }
  });
  const projection = store.model(threadId)!.projection();
  return {
    snapshotSequence: input.snapshotSequence,
    items: projection.visibleTurnItems,
    nextCursor: input.hasMoreHistory ? input.nextCursor : null,
    hasMoreHistory: input.hasMoreHistory,
    ...(projection.messages.length > 0 ? { messages: projection.messages } : {}),
    ...(projection.subagents.length > 0 ? { subagents: projection.subagents } : {}),
    ...(input.deferredTurn === true ? { deferredTurn: true as const } : {}),
    ...(input.detached === true ? { detached: true as const } : {}),
  };
}

/**
 * Reads one paginated history slice or verbatim turn work for a Falq thread directly from Blood:
 * 1. `view === "work"`: `GET /api/v1/threads/{id}/turns/{turn_id}/work` (fallback to `/snapshot`).
 * 2. `throughEntryId`: `GET /api/v1/threads/{id}/history?around_item_id=...` (fallback to bounded `/snapshot` scan).
 * 3. Upward scroll page: `GET /api/v1/threads/{id}/history?before_seq=...&turns=20&defer_older_work=1`
 *    (gracefully falling back to 1 page of `GET /api/v1/threads/{id}/snapshot?tail=80&before_seq=...`).
 */
export const readFalqThreadHistoryPage = Effect.fnUntraced(function* (
  prepared: PreparedConnection,
  input: FalqThreadHistoryPageInput,
  clientOverride?: FalqClient,
) {
  const environment = falqEnvironments.get(prepared.environmentId);
  const known = environment?.store;
  const client =
    clientOverride ??
    makeFalqClient({
      httpBaseUrl: prepared.httpBaseUrl,
      token:
        prepared.httpAuthorization?._tag === "Bearer" ? prepared.httpAuthorization.token : null,
    });
  const scratch = makeScratchHistoryStore(prepared, known, input.threadId);
  const snapshotSequence = known !== undefined ? known.sequence : 0;

  // Mode 1: Unfold collapsed "Worked for ... >" turn (100% verbatim tool/thinking items).
  if (input.view === "work") {
    const decoded = decodeFalqDeferredWorkCursor(input.cursor);
    const turnId = decoded?.turnId ?? input.cursor;
    const baseOrdinal = decoded?.turnOrdinal ?? 1;
    const isMissingHistoryRoute = (
      error: { readonly _tag: string; readonly status?: number },
    ) =>
      error._tag === "FalqUnsupportedError" ||
      (error._tag === "FalqRequestError" && (error.status === 404 || error.status === 405));
    const workReply = yield* client.threadTurnWork(input.threadId, turnId).pipe(
      Effect.catchIf(isMissingHistoryRoute, () => Effect.succeed(null)),
    );
    let items: ReadonlyArray<FalqTurnItem>;
    if (workReply !== null) {
      noteFalqAttachments(scratch, workReply);
      if (known !== undefined) noteFalqAttachments(known, workReply);
      const collected: Array<FalqTurnItem> = [...workReply.items];
      let page = workReply;
      for (let pageIndex = 1; pageIndex < 50 && page.has_more && page.items.length > 0; pageIndex += 1) {
        const lastSeq = page.items.at(-1)?.seq;
        if (lastSeq === undefined) break;
        const nextPage = yield* client
          .threadTurnWork(input.threadId, turnId, { afterSeq: lastSeq })
          .pipe(Effect.catchIf(isMissingHistoryRoute, () => Effect.succeed(null)));
        if (nextPage === null || nextPage.items.length === 0) break;
        noteFalqAttachments(scratch, nextPage);
        if (known !== undefined) noteFalqAttachments(known, nextPage);
        collected.push(...nextPage.items);
        page = nextPage;
      }
      items = collected;
    } else {
      // Legacy fallback: bounded snapshot scan for this turn's items.
      const collected: Array<FalqTurnItem> = [];
      let beforeSeq: number | undefined = undefined;
      for (let pageIndex = 0; pageIndex < LEGACY_SCAN_MAX_PAGES; pageIndex += 1) {
        const snap: FalqThreadSnapshot = yield* client.threadSnapshot(input.threadId, {
          tail: SNAPSHOT_PAGE,
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
        });
        noteFalqAttachments(scratch, snap);
        const matching = snap.items.filter((item) => item.turn_id === turnId);
        if (matching.length > 0) {
          collected.unshift(...matching);
          if (matching[0]?.kind === "user" || snap.items[0]?.turn_id !== turnId) break;
        }
        if (!snap.has_more || snap.items.length === 0) break;
        beforeSeq = snap.oldest_seq;
      }
      items = collected;
    }
    if (known !== undefined && items.length > 0) {
      known.updateModel(input.threadId, (model) => model.mergeTurnWork(turnId, items));
    }
    return projectHistoryItems({
      store: scratch,
      threadId: input.threadId,
      items,
      baseOrdinal,
      forcedBaseSeq: decoded?.turnBaseSeq,
      snapshotSequence,
      nextCursor: null,
      hasMoreHistory: false,
      deferredTurn: true,
    });
  }

  const deferOlderWork = input.deferTurns !== false;
  const beforeSeq = parseBeforeSeq(input.cursor);

  const isMissingHistoryRoute = (
    error: { readonly _tag: string; readonly status?: number },
  ) =>
    error._tag === "FalqUnsupportedError" ||
    (error._tag === "FalqRequestError" && (error.status === 404 || error.status === 405));

  // Mode 2: Jump to a specific item (Cmd+F / citation) via `around_item_id`.
  if (input.throughEntryId !== undefined && input.throughEntryId !== "") {
    const around = yield* client
      .threadHistory(input.threadId, {
        aroundItemId: input.throughEntryId,
        turns: HISTORY_PAGE_TURNS,
        deferOlderWork,
      })
      .pipe(Effect.catchIf(isMissingHistoryRoute, () => Effect.succeed(null)));
    if (around !== null) {
      noteFalqAttachments(scratch, around);
      if (known !== undefined) noteFalqAttachments(known, around);
      const hasMore = around.has_more && around.items.length > 0 && around.oldest_seq > 0;
      const nextCursor =
        hasMore ? (around.next_cursor ?? String(around.oldest_seq)) : null;
      return projectHistoryItems({
        store: scratch,
        threadId: input.threadId,
        items: around.items,
        deferredTurns: around.deferred_turns,
        recentTurnFiles: around.recent_turn_files,
        snapshotSequence,
        nextCursor,
        hasMoreHistory: hasMore,
        detached: around.detached ?? input.detach === true,
      });
    }
    // Legacy fallback: bounded snapshot page scan toward `throughEntryId`.
    let collected: Array<FalqTurnItem> = [];
    let scanBeforeSeq = beforeSeq;
    let hasMore = false;
    let oldestSeq = 0;
    for (let pageIndex = 0; pageIndex < LEGACY_SCAN_MAX_PAGES; pageIndex += 1) {
      const snap: FalqThreadSnapshot = yield* client.threadSnapshot(input.threadId, {
        tail: SNAPSHOT_PAGE,
        ...(scanBeforeSeq === undefined ? {} : { beforeSeq: scanBeforeSeq }),
      });
      noteFalqAttachments(scratch, snap);
      if (known !== undefined) noteFalqAttachments(known, snap);
      collected = [...snap.items, ...collected];
      hasMore = snap.has_more && snap.items.length > 0;
      oldestSeq = snap.oldest_seq;
      if (snap.items.some((item) => item.id === input.throughEntryId)) break;
      if (!hasMore) break;
      scanBeforeSeq = snap.oldest_seq;
    }
    const nextCursor = hasMore && oldestSeq > 0 ? String(oldestSeq) : null;
    return projectHistoryItems({
      store: scratch,
      threadId: input.threadId,
      items: collected,
      snapshotSequence,
      nextCursor,
      hasMoreHistory: nextCursor !== null,
      detached: input.detach === true,
    });
  }

  // Mode 3: Normal upward scroll page.
  const history = yield* client
    .threadHistory(input.threadId, {
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      turns: HISTORY_PAGE_TURNS,
      deferOlderWork,
    })
    .pipe(Effect.catchIf(isMissingHistoryRoute, () => Effect.succeed(null)));

  if (history !== null) {
    noteFalqAttachments(scratch, history);
    if (known !== undefined) noteFalqAttachments(known, history);
    const hasMore = history.has_more && history.items.length > 0 && history.oldest_seq > 0;
    const nextCursor = hasMore ? (history.next_cursor ?? String(history.oldest_seq)) : null;
    return projectHistoryItems({
      store: scratch,
      threadId: input.threadId,
      items: history.items,
      deferredTurns: history.deferred_turns,
      recentTurnFiles: history.recent_turn_files,
      snapshotSequence,
      nextCursor,
      hasMoreHistory: nextCursor !== null,
    });
  }

  // Legacy fallback: 1 crisp page of `/snapshot?tail=80&before_seq=<cursor>` (never loops to start).
  const snap = yield* client.threadSnapshot(input.threadId, {
    tail: FALQ_SNAPSHOT_TAIL,
    ...(beforeSeq === undefined ? {} : { beforeSeq }),
  });
  noteFalqAttachments(scratch, snap);
  if (known !== undefined) noteFalqAttachments(known, snap);
  const hasMore = snap.has_more && snap.items.length > 0 && snap.oldest_seq > 0;
  const nextCursor = hasMore ? String(snap.oldest_seq) : null;
  return projectHistoryItems({
    store: scratch,
    threadId: input.threadId,
    items: snap.items,
    deferredTurns: snap.deferred_turns,
    recentTurnFiles: snap.recent_turn_files,
    snapshotSequence,
    nextCursor,
    hasMoreHistory: nextCursor !== null,
  });
});

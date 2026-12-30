/** How a thread's history is read with one request for its end and the rest behind it. */
import { type ChatAttachment, ChatAttachmentId } from "@falq/contracts/chatAttachment";
import type { OrchestrationV2ThreadDetailSnapshot, OrchestrationV2ThreadHistoryPage } from "@falq/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type { PreparedConnection } from "../connection/model.ts";
import { type FalqClient, FALQ_SNAPSHOT_TAIL, makeFalqClient } from "./client.ts";
import { isUnsupportedError } from "./errors.ts";
import { falqDescriptor } from "./mapping.ts";
import { falqEnvironments } from "./registry.ts";
import { FalqStore } from "./store.ts";
import { decodeFalqDeferredWorkCursor } from "./thread.ts";
import type { FalqDeferredTurnWork, FalqEvent, FalqThreadSnapshot, FalqTurnItem } from "./wire.ts";

const SNAPSHOT_PAGE = 500;
const HISTORY_PAGE_TURNS = 20;
const LEGACY_SCAN_MAX_PAGES = 6;

const isMissingHistoryRoute = (error: { readonly _tag: string; readonly status?: number; readonly code?: string }) =>
  isUnsupportedError(error) || (error._tag === "FalqRequestError" && (error.status === 404 || error.status === 405));

const clientFor = (prepared: PreparedConnection) => makeFalqClient({
  httpBaseUrl: prepared.httpBaseUrl,
  token: prepared.httpAuthorization?._tag === "Bearer" ? prepared.httpAuthorization.token : null,
});

export function falqAttachment(
  id: string,
  info: { readonly mimeType: string; readonly name: string; readonly sizeBytes: number },
): ChatAttachment | null {
  if (info.sizeBytes < 1) return null;
  const mimeType = info.mimeType.split(";")[0]?.trim() || "application/octet-stream";
  const image = mimeType.startsWith("image/");
  return {
    type: image ? "image" : "file", id: ChatAttachmentId.make(id),
    name: info.name.trim().slice(0, 255) || (image ? "Image" : "File"), mimeType, sizeBytes: info.sizeBytes,
  };
}

export function noteFalqAttachments(store: FalqStore, { attachments }: Pick<FalqThreadSnapshot, "attachments">): void {
  for (const { id, mime_type: mimeType, filename: name, size_bytes: sizeBytes } of attachments) {
    if (store.attachments.has(id)) continue;
    const file = falqAttachment(id, { mimeType, name, sizeBytes });
    if (file !== null) store.attachments.set(id, file);
  }
}

const noteBoth = (a: FalqStore, b: FalqStore | undefined, src: Pick<FalqThreadSnapshot, "attachments">) => {
  noteFalqAttachments(a, src);
  if (b !== undefined) noteFalqAttachments(b, src);
};

const beginsMidTurn = (items: ReadonlyArray<FalqTurnItem>, hasMore: boolean) =>
  hasMore && items.length > 0 && items[0]?.kind !== "user";

function firstWholeTurn(items: ReadonlyArray<FalqTurnItem>, hasMore: boolean): string | undefined {
  const [first] = items;
  return beginsMidTurn(items, hasMore) ? items.find((item) => item.turn_id !== first?.turn_id)?.turn_id : first?.turn_id;
}

export interface FalqThreadTail {
  readonly snapshot: FalqThreadSnapshot;
  readonly items: ReadonlyArray<FalqTurnItem>;
  readonly from: string | undefined;
  readonly rest: { readonly beforeSeq: number; readonly cut: ReadonlyArray<FalqTurnItem> } | null;
}

export const readFalqThreadTail = Effect.fnUntraced(function* (
  client: FalqClient, store: FalqStore, threadId: string, known: ReadonlySet<string>,
) {
  const snapshot = yield* client.threadSnapshot(threadId);
  noteFalqAttachments(store, snapshot);
  const running = new Set(snapshot.pending_turns.flatMap(({ id, phase }) => (phase === "queued" ? [] : [id])));
  let { items, has_more: hasMore, oldest_seq: beforeSeq } = snapshot;
  const isShort = () => {
    if (!hasMore) return false;
    if (beginsMidTurn(items, hasMore) && running.has(items[0]?.turn_id ?? "")) return true;
    if (known.size === 0) return false;
    const whole = firstWholeTurn(items, hasMore);
    return whole === undefined || !known.has(whole);
  };
  while (isShort()) {
    const page = yield* client.threadSnapshot(threadId, { tail: SNAPSHOT_PAGE, beforeSeq });
    if (page.items.length === 0) { hasMore = false; break; }
    noteFalqAttachments(store, page);
    items = [...page.items, ...items];
    hasMore = page.has_more;
    beforeSeq = page.oldest_seq;
  }
  const from = firstWholeTurn(items, hasMore);
  const cut = from !== undefined && beginsMidTurn(items, hasMore)
    ? items.slice(0, items.findIndex((item) => item.turn_id === from)) : [];
  return {
    snapshot, items: items.slice(cut.length), from,
    rest: hasMore ? { beforeSeq, cut: from === undefined ? items : cut } : null,
  } satisfies FalqThreadTail;
});

export const readFalqThreadRest = Effect.fnUntraced(function* (
  client: FalqClient, store: FalqStore, threadId: string, rest: NonNullable<FalqThreadTail["rest"]>,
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

export function loadFalqThreadTail(
  store: FalqStore, threadId: string, tail: FalqThreadTail,
  events: { readonly held: () => ReadonlyArray<FalqEvent>; readonly from: number } = { held: () => [], from: 0 },
): void {
  const { snapshot } = tail;
  if (snapshot.lineage != null) store.setLineage([snapshot.lineage]);
  store.updateModel(threadId, (model) => {
    model.load({
      items: tail.items, from: tail.from, cards: snapshot.pending_requests, pending: snapshot.pending_turns,
      queue: snapshot.queue, todos: snapshot.todos, held: events.held(), since: events.held().slice(events.from),
      recentTurnFiles: snapshot.recent_turn_files, contextTokens: snapshot.context_tokens, deferredTurns: snapshot.deferred_turns,
      hasMoreHistory: tail.rest !== null, historyCursor: tail.rest === null ? null : String(tail.rest.beforeSeq),
    });
  });
}

function detailSnapshot(store: FalqStore, threadId: string, epoch: string, sequence: number) {
  const model = store.model(threadId);
  if (model?.loaded !== true) return null;
  return {
    snapshotSequence: sequence, eventLogId: epoch, projection: model.projection(),
    ...(model.hasMoreHistory ? { hasMoreHistory: true, historyCursor: model.historyCursor } : {}),
  } satisfies OrchestrationV2ThreadDetailSnapshot;
}

export const readFalqThread = Effect.fnUntraced(function* (prepared: PreparedConnection, threadId: string) {
  const environment = falqEnvironments.get(prepared.environmentId);
  const known = environment?.store;
  if (environment?.openThread != null) {
    const { store, openThread } = environment;
    if (!(yield* openThread(threadId))) return null;
    return detailSnapshot(store, threadId, store.epoch, store.nextSequence());
  }
  const client = clientFor(prepared);
  const store = new FalqStore(prepared.descriptor ?? falqDescriptor(prepared.httpBaseUrl, { status: "", engine: "", version: "" }));
  const isKnown = known !== undefined && known.epoch !== "";
  const [tail, bootstrap] = yield* Effect.all([
    readFalqThreadTail(client, store, threadId, new Set()).pipe(
      Effect.catchIf((e) => e._tag === "FalqRequestError" && e.status === 404, () => Effect.succeed(null)),
    ),
    isKnown ? Effect.succeed(null) : client.bootstrap,
  ], { concurrency: 2 });
  if (tail === null || tail.snapshot.thread == null) { known?.removeThread(threadId); return null; }
  if (bootstrap !== null) store.applyBootstrap(bootstrap, []);
  else for (const project of known?.projects() ?? []) store.setProject(project);
  store.setThread(tail.snapshot.thread);
  store.openModel(threadId);
  loadFalqThreadTail(store, threadId, tail);
  return detailSnapshot(store, threadId, isKnown ? known.epoch : store.epoch, (known ?? store).nextSequence());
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

const parseBeforeSeq = (cursor: string) => { const p = Number(cursor); return Number.isSafeInteger(p) && p > 0 ? p : undefined; };

function makeScratchHistoryStore(prepared: PreparedConnection, known: FalqStore | undefined, threadId: string): FalqStore {
  const store = new FalqStore(prepared.descriptor ?? falqDescriptor(prepared.httpBaseUrl, { status: "", engine: "", version: "" }));
  for (const project of known?.projects() ?? []) store.setProject(project);
  const existingThread = known?.thread(threadId);
  if (existingThread !== undefined) store.setThread(existingThread);
  else {
    const now = Date.now();
    store.setThread({
      id: threadId, title: "", cwd: "", model: "", harness: "", machine_id: "local",
      interaction_mode: "default", runtime_mode: "full-access", status: "idle", brief: "",
      provider_session_ids_json: "{}", created_at: now, updated_at: now,
      pinned: false, archived: false, settled: false, snoozed_until_ms: 0, unread: false, tags_json: "[]",
    });
  }
  if (known !== undefined) for (const [id, file] of known.attachments) store.attachments.set(id, file);
  return store;
}

function projectHistoryItems(input: {
  readonly store: FalqStore; readonly threadId: string; readonly items: ReadonlyArray<FalqTurnItem>;
  readonly deferredTurns?: ReadonlyArray<FalqDeferredTurnWork> | undefined;
  readonly recentTurnFiles?: FalqThreadSnapshot["recent_turn_files"] | undefined;
  readonly snapshotSequence: number; readonly nextCursor: string | null; readonly hasMoreHistory: boolean;
  readonly deferredTurn?: boolean | undefined; readonly detached?: boolean | undefined;
}): OrchestrationV2ThreadHistoryPage {
  const { store, threadId, items } = input;
  store.openModel(threadId);
  store.updateModel(threadId, (model) => {
    model.load({
      items, from: undefined, cards: [], pending: [], queue: { items: [], held: false }, todos: [], held: [], since: [],
      recentTurnFiles: input.recentTurnFiles, deferredTurns: input.deferredTurns,
    });
  });
  const projection = store.model(threadId)!.projection();
  const visibleItems = input.deferredTurn === true
    ? projection.visibleTurnItems.filter(({ item }) => item.type !== "run_interrupt_result" && item.type !== "error" && item.type !== "proposed_plan")
    : projection.visibleTurnItems;
  return {
    snapshotSequence: input.snapshotSequence, items: visibleItems,
    nextCursor: input.hasMoreHistory ? input.nextCursor : null, hasMoreHistory: input.hasMoreHistory,
    ...(projection.messages.length > 0 ? { messages: projection.messages } : {}),
    ...(projection.subagents.length > 0 ? { subagents: projection.subagents } : {}),
    ...(input.deferredTurn === true ? { deferredTurn: true as const } : {}),
    ...(input.detached === true ? { detached: true as const } : {}),
  };
}

export const readFalqThreadHistoryPage = Effect.fnUntraced(function* (
  prepared: PreparedConnection, input: FalqThreadHistoryPageInput, clientOverride?: FalqClient,
) {
  const known = falqEnvironments.get(prepared.environmentId)?.store;
  const client = clientOverride ?? clientFor(prepared);
  const scratch = makeScratchHistoryStore(prepared, known, input.threadId);
  const snapshotSequence = known !== undefined ? known.sequence : 0;

  if (input.view === "work") {
    const turnId = decodeFalqDeferredWorkCursor(input.cursor)?.turnId ?? input.cursor;
    const workReply = yield* client.threadTurnWork(input.threadId, turnId).pipe(Effect.catchIf(isMissingHistoryRoute, () => Effect.succeed(null)));
    const collected: Array<FalqTurnItem> = [];
    if (workReply !== null) {
      noteBoth(scratch, known, workReply);
      collected.push(...workReply.items);
      let page = workReply;
      for (let i = 1; i < 50 && page.has_more && page.items.length > 0; i += 1) {
        const lastSeq = page.items.at(-1)?.seq;
        if (lastSeq === undefined) break;
        const nextPage = yield* client.threadTurnWork(input.threadId, turnId, { afterSeq: lastSeq }).pipe(Effect.catchIf(isMissingHistoryRoute, () => Effect.succeed(null)));
        if (nextPage === null || nextPage.items.length === 0) break;
        noteBoth(scratch, known, nextPage);
        collected.push(...nextPage.items);
        page = nextPage;
      }
    } else {
      let beforeSeq: number | undefined = undefined;
      for (let i = 0; i < LEGACY_SCAN_MAX_PAGES; i += 1) {
        const snap: FalqThreadSnapshot = yield* client.threadSnapshot(input.threadId, { tail: SNAPSHOT_PAGE, ...(beforeSeq === undefined ? {} : { beforeSeq }) });
        noteFalqAttachments(scratch, snap);
        const matching = snap.items.filter((item) => item.turn_id === turnId);
        if (matching.length > 0) {
          collected.unshift(...matching);
          if (matching[0]?.kind === "user" || snap.items[0]?.turn_id !== turnId) break;
        }
        if (!snap.has_more || snap.items.length === 0) break;
        beforeSeq = snap.oldest_seq;
      }
    }
    if (known !== undefined && collected.length > 0) known.updateModel(input.threadId, (model) => model.mergeTurnWork(turnId, collected));
    return projectHistoryItems({ store: scratch, threadId: input.threadId, items: collected, snapshotSequence, nextCursor: null, hasMoreHistory: false, deferredTurn: true });
  }

  const deferOlderWork = input.deferTurns !== false;
  const beforeSeq = parseBeforeSeq(input.cursor);

  if (input.throughEntryId !== undefined && input.throughEntryId !== "") {
    const around = yield* client.threadHistory(input.threadId, { aroundItemId: input.throughEntryId, turns: HISTORY_PAGE_TURNS, deferOlderWork })
      .pipe(Effect.catchIf(isMissingHistoryRoute, () => Effect.succeed(null)));
    if (around !== null) {
      noteBoth(scratch, known, around);
      const hasMore = around.has_more && around.items.length > 0 && around.oldest_seq > 0;
      return projectHistoryItems({
        store: scratch, threadId: input.threadId, items: around.items, deferredTurns: around.deferred_turns,
        recentTurnFiles: around.recent_turn_files, snapshotSequence,
        nextCursor: hasMore ? (around.next_cursor ?? String(around.oldest_seq)) : null,
        hasMoreHistory: hasMore, detached: around.detached ?? input.detach === true,
      });
    }
    let collected: Array<FalqTurnItem> = [];
    let scanBeforeSeq = beforeSeq;
    let hasMore = false;
    let oldestSeq = 0;
    for (let i = 0; i < LEGACY_SCAN_MAX_PAGES; i += 1) {
      const snap: FalqThreadSnapshot = yield* client.threadSnapshot(input.threadId, { tail: SNAPSHOT_PAGE, ...(scanBeforeSeq === undefined ? {} : { beforeSeq: scanBeforeSeq }) });
      noteBoth(scratch, known, snap);
      collected = [...snap.items, ...collected];
      hasMore = snap.has_more && snap.items.length > 0;
      oldestSeq = snap.oldest_seq;
      if (snap.items.some((item) => item.id === input.throughEntryId) || !hasMore) break;
      scanBeforeSeq = snap.oldest_seq;
    }
    const nextCursor = hasMore && oldestSeq > 0 ? String(oldestSeq) : null;
    return projectHistoryItems({ store: scratch, threadId: input.threadId, items: collected, snapshotSequence, nextCursor, hasMoreHistory: nextCursor !== null, detached: input.detach === true });
  }

  const history = yield* client.threadHistory(input.threadId, { ...(beforeSeq === undefined ? {} : { beforeSeq }), turns: HISTORY_PAGE_TURNS, deferOlderWork })
    .pipe(Effect.catchIf(isMissingHistoryRoute, () => Effect.succeed(null)));
  if (history !== null) {
    noteBoth(scratch, known, history);
    const hasMore = history.has_more && history.items.length > 0 && history.oldest_seq > 0;
    const nextCursor = hasMore ? (history.next_cursor ?? String(history.oldest_seq)) : null;
    if (known !== undefined && history.items.length > 0) {
      known.updateModel(input.threadId, (model) => model.prepend(history.items, { deferredTurns: history.deferred_turns, hasMoreHistory: nextCursor !== null, historyCursor: nextCursor, silent: true }));
    }
    return projectHistoryItems({
      store: scratch, threadId: input.threadId, items: history.items, deferredTurns: history.deferred_turns,
      recentTurnFiles: history.recent_turn_files, snapshotSequence, nextCursor, hasMoreHistory: nextCursor !== null,
    });
  }

  const snap = yield* client.threadSnapshot(input.threadId, { tail: FALQ_SNAPSHOT_TAIL, ...(beforeSeq === undefined ? {} : { beforeSeq }) });
  noteBoth(scratch, known, snap);
  const hasMore = snap.has_more && snap.items.length > 0 && snap.oldest_seq > 0;
  return projectHistoryItems({
    store: scratch, threadId: input.threadId, items: snap.items, deferredTurns: snap.deferred_turns,
    recentTurnFiles: snap.recent_turn_files, snapshotSequence,
    nextCursor: hasMore ? String(snap.oldest_seq) : null, hasMoreHistory: hasMore,
  });
});

/** How a thread's history is read with one request for its end and the rest behind it. */
import { type ChatAttachment, ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadDetailSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type { PreparedConnection } from "../connection/model.ts";
import { type FalqClient, makeFalqClient } from "./client.ts";
import { falqDescriptor } from "./mapping.ts";
import { falqEnvironments } from "./registry.ts";
import { FalqStore } from "./store.ts";
import type { FalqEvent, FalqThreadSnapshot, FalqTurnItem } from "./wire.ts";

/** The most items Falq answers a snapshot with. */
const SNAPSHOT_PAGE = 500;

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

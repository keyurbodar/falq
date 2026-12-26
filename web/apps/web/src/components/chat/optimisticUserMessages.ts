import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Atom } from "@t3tools/client-runtime/reactive";
import type { SetStateAction } from "react";
import { type ChatMessage, isImageAttachment } from "../../types";
import { collectUserMessageBlobPreviewUrls } from "../ChatView.logic";

/**
 * Messages shown before the server echoes them. An acknowledged message leaves `messages` in the
 * render its ack arrives, so it never reappears even if the server later drops its row. Its blob
 * previews stay in `handoff` until the server's copies load (see useAttachmentPreviewHandoff).
 */
export interface OptimisticUserMessages {
  readonly threadId: ThreadId;
  readonly messages: ChatMessage[];
  /** One slot per image attachment, in order; `null` where the image has no blob preview. */
  readonly handoff: Readonly<Record<string, ReadonlyArray<string | null>>>;
}

export function emptyOptimisticUserMessages(threadId: ThreadId): OptimisticUserMessages {
  return { threadId, messages: [], handoff: {} };
}

/**
 * The view's state for `threadId`: the previous thread's messages are released when the thread
 * changes, and acknowledged messages are moved out of `messages`. Returns `state` when nothing changes.
 */
export function reconcileOptimisticUserMessages(
  state: OptimisticUserMessages,
  threadId: ThreadId,
  acknowledgedIds: ReadonlySet<MessageId>,
): OptimisticUserMessages {
  if (state.threadId !== threadId) return emptyOptimisticUserMessages(threadId);
  if (!state.messages.some((message) => acknowledgedIds.has(message.id))) return state;
  const messages: ChatMessage[] = [];
  const handoff: Record<string, ReadonlyArray<string | null>> = { ...state.handoff };
  for (const message of state.messages) {
    if (!acknowledgedIds.has(message.id)) {
      messages.push(message);
      continue;
    }
    const previewUrls = (message.attachments ?? []).flatMap((attachment) =>
      attachment.type === "image" && isImageAttachment(attachment)
        ? [attachment.previewUrl?.startsWith("blob:") ? attachment.previewUrl : null]
        : [],
    );
    if (previewUrls.some((url) => url !== null)) handoff[message.id] = previewUrls;
  }
  return { ...state, messages, handoff };
}

/** Applies a send-path update. An update for a thread the view has since left is dropped. */
export function applyOptimisticUserMessagesAction(
  state: OptimisticUserMessages,
  threadId: ThreadId,
  action: SetStateAction<ChatMessage[]>,
): OptimisticUserMessages {
  if (state.threadId !== threadId) return state;
  const next = typeof action === "function" ? action(state.messages) : action;
  const unchanged =
    next.length === state.messages.length &&
    next.every((message, index) => message === state.messages[index]);
  return unchanged ? state : { ...state, messages: next };
}

export function dropOptimisticHandoff(
  state: OptimisticUserMessages,
  threadId: ThreadId,
  messageId: MessageId,
): OptimisticUserMessages {
  if (state.threadId !== threadId || !(messageId in state.handoff)) return state;
  const { [messageId]: _released, ...handoff } = state.handoff;
  return { ...state, handoff };
}

/**
 * Blob previews a chat view owns per thread. Revocation cannot run in a state updater, so handlers
 * revoke here and leaving the thread revokes the rest. A handed-off preview still stands in for the
 * server's row, so releasing its message (a send failing after the ack) leaves it to the handoff.
 */
export interface OptimisticBlobPreviews {
  readonly track: (threadId: ThreadId, message: ChatMessage) => void;
  readonly handOff: (state: OptimisticUserMessages) => void;
  readonly revoke: (threadId: ThreadId, previewUrls: ReadonlyArray<string>) => void;
  readonly release: (threadId: ThreadId, message: ChatMessage) => void;
  readonly revokeThread: (threadId: ThreadId) => void;
}

export function createOptimisticBlobPreviews(): OptimisticBlobPreviews {
  const ownedByThread = new Map<ThreadId, Set<string>>();
  const handedOff = new Set<string>();
  const revoke = (threadId: ThreadId, previewUrls: ReadonlyArray<string>) => {
    const owned = ownedByThread.get(threadId);
    for (const previewUrl of previewUrls) {
      owned?.delete(previewUrl);
      handedOff.delete(previewUrl);
      if (typeof URL !== "undefined") URL.revokeObjectURL(previewUrl);
    }
  };
  return {
    track: (threadId, message) => {
      const previewUrls = collectUserMessageBlobPreviewUrls(message);
      if (previewUrls.length === 0) return;
      const owned = ownedByThread.get(threadId) ?? new Set<string>();
      for (const previewUrl of previewUrls) owned.add(previewUrl);
      ownedByThread.set(threadId, owned);
    },
    handOff: (state) => {
      for (const previewUrls of Object.values(state.handoff)) {
        for (const previewUrl of previewUrls) if (previewUrl) handedOff.add(previewUrl);
      }
    },
    revoke,
    release: (threadId, message) =>
      revoke(
        threadId,
        collectUserMessageBlobPreviewUrls(message).filter((url) => !handedOff.has(url)),
      ),
    revokeThread: (threadId) => {
      revoke(threadId, [...(ownedByThread.get(threadId) ?? [])]);
      ownedByThread.delete(threadId);
    },
  };
}

function preloadImage(url: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const image = new Image();
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      image.src = "";
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    image.addEventListener(
      "load",
      () => {
        cleanup();
        resolve();
      },
      { once: true },
    );
    image.addEventListener(
      "error",
      () => {
        cleanup();
        reject(new Error("Image preload failed"));
      },
      { once: true },
    );
    image.src = url;
  });
}

/**
 * Loads one handoff's server previews, keyed by `[serverUrls, blobUrls]`. Once they have all
 * loaded the blobs are no longer shown, so they are revoked here, once per load. A failed load
 * keeps the handoff, and its blobs, until the thread is left.
 */
const handoffPreloadAtom = Atom.family((key: string) => {
  const [serverUrls, blobUrls] = JSON.parse(key) as [string[], string[]];
  return Atom.make<boolean>((get) => {
    if (typeof Image === "undefined") return false;
    const controller = new AbortController();
    get.addFinalizer(() => controller.abort());
    void Promise.all(serverUrls.map((url) => preloadImage(url, controller.signal))).then(
      () => {
        if (controller.signal.aborted) return;
        for (const blobUrl of blobUrls) URL.revokeObjectURL(blobUrl);
        get.setSelf(true);
      },
      () => undefined,
    );
    return false;
  });
});

/**
 * The message ids, among `[messageId, serverUrls, blobUrls]` entries, whose server previews have
 * loaded. Each handoff preloads in its own atom, so a change to the set does not restart the rest.
 */
export const loadedHandoffMessageIdsAtom = Atom.family((key: string) => {
  const preloads = JSON.parse(key) as Array<[MessageId, string[], string[]]>;
  return Atom.make((get) =>
    preloads.flatMap(([messageId, serverUrls, blobUrls]) =>
      get(handoffPreloadAtom(JSON.stringify([serverUrls, blobUrls]))) ? [messageId] : [],
    ),
  );
});

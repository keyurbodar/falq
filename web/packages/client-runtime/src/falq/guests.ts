/** A thread's guest link: one browser without an access key that may watch and propose messages. */
import { GuestMessageId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import { GUEST_SHARE_TTL_MS, type ThreadGuestShare } from "@t3tools/contracts/guestShare";
import * as Effect from "effect/Effect";

import type { FalqClient } from "./client.ts";
import { falqRejection } from "./errors.ts";
import type { FalqStore } from "./store.ts";
import type { FalqGuestShareReply } from "./wire.ts";

const iso = (atMs: number) => new Date(Math.max(0, atMs)).toISOString();

function shareOf(
  { share, messages }: FalqGuestShareReply,
  host: string,
  nowMs: number,
): ThreadGuestShare | null {
  if (share == null || share.revoked) return null;
  return {
    id: GuestShareId.make(share.share_id),
    host,
    createdAt: iso(share.created_at_ms || nowMs),
    expiresAt: iso(share.expires_at_ms || nowMs + GUEST_SHARE_TTL_MS),
    guestName: messages.find((message) => message.author_name.trim() !== "")?.author_name ?? null,
    messages: messages.map((message) => ({
      id: GuestMessageId.make(message.id),
      text: message.content,
      status:
        message.status === "sent" || message.status === "dismissed" ? message.status : "pending",
      submittedAt: iso(message.created_at_ms),
    })),
  };
}

/** Makes a link to the thread, which replaces the one it had. `url` is empty when Falq names none. */
export const openFalqGuestShare = Effect.fnUntraced(function* (
  { client, store }: { readonly client: FalqClient; readonly store: FalqStore },
  threadId: string,
  expiresAtMs = store.now() + GUEST_SHARE_TTL_MS,
) {
  const reply = yield* client.createGuestShare(threadId, {
    expires_at_ms: expiresAtMs,
    allow_comments: true,
  });
  const base = store.httpBaseUrl;
  const link =
    reply.url === "" ? null : base === null ? new URL(reply.url) : new URL(reply.url, base);
  const host = link?.host ?? (base === null ? "falq" : new URL(base).host);
  const share = shareOf(reply, host, store.now());
  if (share === null) return yield* falqRejection("Falq did not share this thread.");
  store.setGuestShare(threadId, share);
  return { url: link?.toString() ?? "", share };
});

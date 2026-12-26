import * as Schema from "effect/Schema";

import { CommandId, IsoDateTime } from "./baseSchemas.ts";

export const ThreadTitleRegeneration = /* @__PURE__ */ Schema.Struct({
  requestId: CommandId,
  startedAt: IsoDateTime,
});
export type ThreadTitleRegeneration = typeof ThreadTitleRegeneration.Type;

export const ThreadTitleRegenerationStatus = /* @__PURE__ */ Schema.Literals([
  "renamed",
  "unchanged",
  "failed",
]);
export type ThreadTitleRegenerationStatus = typeof ThreadTitleRegenerationStatus.Type;

export const ThreadTitleRegenerationOutcome = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: ThreadTitleRegenerationStatus,
    message: Schema.optional(Schema.String),
  }))();
export type ThreadTitleRegenerationOutcome = typeof ThreadTitleRegenerationOutcome.Type;

export const LastThreadTitleRegeneration = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...ThreadTitleRegenerationOutcome.fields,
    requestId: CommandId,
    completedAt: IsoDateTime,
  }))();
export type LastThreadTitleRegeneration = typeof LastThreadTitleRegeneration.Type;

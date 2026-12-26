import * as Schema from "effect/Schema";
import { ScheduledTaskId } from "./baseSchemas.ts";

export class ScheduledTaskError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ScheduledTaskError>()("ScheduledTaskError", {
      message: Schema.String,
      taskId: Schema.optional(ScheduledTaskId),
      cause: Schema.optional(Schema.Defect()),
    }))() {}

import { MarkedText } from "../errors/translatable.ts";
import * as Schema from "effect/Schema";

export class OutdatedHostUpdateError extends Schema.TaggedError<OutdatedHostUpdateError>()(
  "OutdatedHostUpdateError",
  {
    environmentId: Schema.String,
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
  },
) {}

export type OutdatedHostUpdateStage = "downloading" | "installing" | "resuming";

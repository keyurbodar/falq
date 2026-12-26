import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const text = (fallback = "") =>
  Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(fallback)));
const int = (fallback = 0) =>
  Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(fallback)));

/** Kept as an Effect Schema solely for legacy external consumers (`attachmentUploadQueue.ts`). */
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

import * as Schema from "effect/Schema";

/** Falq answered with an error, or did not answer (`status` 0). */
export class FalqRequestError extends Schema.TaggedError<FalqRequestError>()("FalqRequestError", {
  path: Schema.String,
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** The app asked for something Falq's server has no endpoint for. */
export class FalqUnsupportedError extends Schema.TaggedError<FalqUnsupportedError>()(
  "FalqUnsupportedError",
  { method: Schema.String },
) {
  override get message(): string {
    return `Falq does not support ${this.method}.`;
  }
}

/** The `/ws` socket closed or never opened; `code` is the WebSocket close code. */
export class FalqSocketClosedError extends Schema.TaggedError<FalqSocketClosedError>()(
  "FalqSocketClosedError",
  { code: Schema.Number, reason: Schema.String },
) {
  override get message(): string {
    return this.reason === ""
      ? `The Falq connection closed (${this.code}).`
      : `The Falq connection closed (${this.code}): ${this.reason}`;
  }
}

/** Falq refused one JSON-RPC call; the connection is fine. */
export class FalqRpcError extends Schema.TaggedError<FalqRpcError>()("FalqRpcError", {
  method: Schema.String,
  code: Schema.Number,
  message: Schema.String,
}) {}

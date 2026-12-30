import * as Schema from "effect/Schema";

/** Falq answered with an error, or did not answer (`status` 0). */
export class FalqRequestError extends Schema.TaggedError<FalqRequestError>()("FalqRequestError", {
  path: Schema.String,
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Whether this version of Falq has no such endpoint. Its handlers name the `code` of their own 404s. */
export const isMissingRoute = ({ code }: FalqRequestError) =>
  code === "http_404" || code === "http_405";

/** A request this client turns down itself, knowing that Falq would. */
export const falqRejection = (message: string) =>
  new FalqRequestError({ path: "", status: 0, code: "rejected", message });

/** A request for an endpoint or capability not available on this Falq server. */
export const falqUnsupported = (method: string) =>
  new FalqRequestError({ path: "", status: 404, code: "unsupported", message: `Falq does not support ${method}.` });

/** Whether an error indicates a missing/unsupported route on this Falq server. */
export const isUnsupportedError = (error: { readonly _tag?: string; readonly code?: string }): boolean =>
  error._tag === "FalqUnsupportedError" || (error._tag === "FalqRequestError" && error.code === "unsupported");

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

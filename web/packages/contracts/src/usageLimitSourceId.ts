import * as Schema from "effect/Schema";

// Separate module avoids an import cycle between settings and usage-limit contracts.
export const UsageLimitSourceId = /* @__PURE__ */ (() =>
  Schema.String.pipe(Schema.brand("UsageLimitSourceId")))();
export type UsageLimitSourceId = typeof UsageLimitSourceId.Type;

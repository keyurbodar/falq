import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import * as Schema from "effect/Schema";

/** Accept unknown hosts so clients can fall back to generic presentation. */
export const SourceControlProviderKind = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-z][a-z0-9-]*$/)).pipe(
    Schema.brand("SourceControlProviderKind"),
  ))();
export type SourceControlProviderKind = typeof SourceControlProviderKind.Type;

/** Why a host refused or could not serve a call, where the provider can tell. Reported in analytics. */
export const SourceControlFailureReason = /* @__PURE__ */ Schema.Literals([
  "missing-tool",
  "unauthenticated",
  "forbidden",
  "rate-limited",
  "not-found",
  "unreachable",
  "invalid",
]);
export type SourceControlFailureReason = typeof SourceControlFailureReason.Type;

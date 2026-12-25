import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import { msg, type Msg } from "gt-react";

import type { Unresolved } from "~/i18n/messages";

import type { PendingApproval } from "../../session-logic";

// What an approval is called and how it can be answered, in the chat and in the sealed prompt.

export const APPROVAL_PRESENTATION = {
  command: {
    label: msg("Command approval"),
    detailLabel: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": { label: msg("File change approval"), detailLabel: msg("File change") },
  "file-read": { label: msg("File read approval"), detailLabel: msg("File to read") },
  permission: { label: msg("App permission approval"), detailLabel: msg("Permission request") },
  "mcp-elicitation": { label: msg("App access approval"), detailLabel: msg("App access request") },
} satisfies Record<PendingApproval["requestKind"], { label: string; detailLabel: string | Msg }>;

export const DEFAULT_APPROVAL_OPTIONS = [
  {
    decision: "cancel",
    label: msg({ context: "verb, response to an approval request" })`Cancel`,
  },
  {
    decision: "decline",
    label: msg({ context: "verb, response to an approval request" })`Decline`,
  },
  { decision: "acceptForSession", label: msg("Always allow this session") },
  {
    decision: "accept",
    label: msg({ context: "verb, response to an approval request" })`Approve`,
  },
] satisfies ReadonlyArray<Unresolved<ProviderApprovalOption>>;

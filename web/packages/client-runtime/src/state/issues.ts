import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  IssueListResult,
  type IssueAssigneeCandidate,
  type IssueCommentAudience,
  type IssueLabelCandidate,
  type IssueCandidatesInput,
} from "@t3tools/contracts/issue";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { persistQuery, type QueryPersistence } from "./queryPersistence.ts";

const savedList = persistQuery(IssueListResult);

/** A cold start shows this until the trackers answer, so it must not continue from an old cursor. */
export const issueListPersistence: QueryPersistence<IssueListResult> = {
  load: (environmentId, key) =>
    Effect.map(
      savedList.load(environmentId, key),
      Option.map((list) => ({ ...list, saved: true })),
    ),
  save: (environmentId, key, value) =>
    savedList.save(environmentId, key, { ...value, errors: [], nextCursors: {} }),
};

type IssueCommentDraft = {
  readonly body: string;
  readonly audience: IssueCommentAudience;
  readonly posting: boolean;
};
const commentDrafts = Atom.make(new Map<string, IssueCommentDraft>()).pipe(Atom.keepAlive);

function commentDraftEnvironmentPrefix(environmentId: EnvironmentId) {
  return `${JSON.stringify(environmentId)}:`;
}

export function clearIssueCommentDraftsEnvironment(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) {
  const prefix = commentDraftEnvironmentPrefix(environmentId);
  const drafts = registry.get(commentDrafts);
  const remaining = new Map([...drafts].filter(([key]) => !key.startsWith(prefix)));
  if (remaining.size !== drafts.size) registry.set(commentDrafts, remaining);
}

export interface IssueCandidatesTarget {
  readonly environmentId: EnvironmentId;
  readonly input: IssueCandidatesInput;
}

/** What a list filter can offer: the labels and people of every scope asked, each named once. */
export interface MergedIssueCandidates {
  readonly labels: ReadonlyArray<IssueLabelCandidate>;
  readonly assignees: ReadonlyArray<IssueAssigneeCandidate>;
  readonly failure: Cause.Cause<unknown> | null;
  readonly isPending: boolean;
  readonly truncated: boolean;
  /** The scopes whose tracker can search people past the listed ones, such as by email. */
  readonly assigneeSearch: ReadonlyArray<IssueCandidatesTarget>;
}

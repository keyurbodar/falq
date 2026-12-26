import type { WorkflowRunsSnapshot, WorkflowRunsUpdate } from "./workflowRpc.ts";
import { IssueRef } from "./issue.ts";
import { PullRequestRef } from "./pullRequest.ts";

/** The list once `update` is applied, in the order the server lists runs: newest first. */
export function applyWorkflowRunsUpdate(
  snapshot: WorkflowRunsSnapshot | undefined,
  update: WorkflowRunsUpdate,
): WorkflowRunsSnapshot {
  if (!("_tag" in update)) return update;
  const { unlisted: _, ...base } = snapshot ?? { workflows: [], runs: [], questions: [] };
  // Stable sorts, so entries of the same moment keep the order they were sent in.
  const runs = merged(base.runs, update.runs, update.removed, (run) => run.runId).sort(
    (left, right) =>
      left.startedAt === right.startedAt ? 0 : left.startedAt < right.startedAt ? 1 : -1,
  );
  const questions = merged(
    base.questions,
    update.questions,
    update.closed.map(workflowQuestionKey),
    workflowQuestionKey,
  ).sort(
    (left, right) =>
      // As the server orders them, so a question added later sits where a whole list puts it.
      byText(left.askedAt, right.askedAt) ||
      byText(left.runId, right.runId) ||
      byText(left.name, right.name),
  );
  return {
    ...base,
    runs,
    questions,
    ...(update.unlisted === undefined ? {} : { unlisted: update.unlisted }),
  };
}

const byText = (left: string, right: string) => (left === right ? 0 : left < right ? -1 : 1);

/** What names an open question: one run asks one question of a name at a time. */
export const workflowQuestionKey = (question: { readonly runId: string; readonly name: string }) =>
  JSON.stringify([question.runId, question.name]);

/** `held` with `changed` put in place of their earlier versions and `gone` left out. */
function merged<A>(
  held: ReadonlyArray<A>,
  changed: ReadonlyArray<A>,
  gone: ReadonlyArray<string>,
  key: (entry: A) => string,
): Array<A> {
  const fresh = new Map(changed.map((entry) => [key(entry), entry]));
  const left = new Set(gone);
  const kept = held.flatMap((entry) => {
    const id = key(entry);
    if (left.has(id)) return [];
    const next = fresh.get(id);
    fresh.delete(id);
    return [next ?? entry];
  });
  return [...fresh.values(), ...kept];
}

/**
 * The kinds of reference runs record today. `address` is an `IssueRef`, a `PullRequestRef`,
 * `{ threadId }` or `{ url }`.
 */
export const WorkflowReferenceKind = {
  issue: "issue",
  pullRequest: "pullRequest",
  thread: "thread",
  url: "url",
} as const;
export const WorkflowIssueAddress = IssueRef;
export const WorkflowPullRequestAddress = PullRequestRef;

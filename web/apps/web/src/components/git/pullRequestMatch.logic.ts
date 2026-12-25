import { pullRequestMergeReadinessTier } from "~/components/pullRequest/compat/thread-pull-requests";

import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type PullRequestListEntry,
  type PullRequestListResult,
} from "@t3tools/contracts/pullRequest";

import {
  compareUpdateTimestamps,
  type EnvironmentPullRequestEntry,
} from "~/components/pullRequest/compat/pull-request-list-merge";
import { toSortableTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";

export type PullRequestGroupKey = "reviewRequested" | "authored" | "others";

export type PullRequestViewers = PullRequestListResult["viewers"];

export interface PullRequestStatsTarget {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly refs: ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    }>;
  };
}

export interface PullRequestStatsBatch extends PullRequestStatsTarget {
  readonly keys: ReadonlySet<string>;
}

const MAX_PULL_REQUEST_STATS_REFS = 500;

export function pullRequestStatsKeysToRequest(
  entriesByKey: ReadonlyMap<string, EnvironmentPullRequestEntry>,
  enteredKeys: ReadonlySet<string>,
  batches: ReadonlyArray<PullRequestStatsBatch>,
  statsByRow: ReadonlyMap<string, unknown>,
): ReadonlySet<string> {
  const requested = new Set(batches.flatMap((batch) => [...batch.keys]));
  return new Set(
    [...enteredKeys].filter((key) => {
      const entry = entriesByKey.get(key);
      return (
        entry !== undefined &&
        entry.additions === 0 &&
        entry.deletions === 0 &&
        !requested.has(key) &&
        readPullRequestDiffStat(statsByRow, entry) === undefined
      );
    }),
  );
}

export function pullRequestStatsBatches(
  entriesByKey: ReadonlyMap<string, EnvironmentPullRequestEntry>,
  keys: ReadonlySet<string>,
): ReadonlyArray<PullRequestStatsBatch> {
  const byEnvironment = new Map<
    EnvironmentId,
    Array<{
      readonly key: string;
      readonly ref: PullRequestStatsTarget["input"]["refs"][number];
    }>
  >();
  for (const key of keys) {
    const entry = entriesByKey.get(key);
    if (entry === undefined) continue;
    const rows = byEnvironment.get(entry.environmentId) ?? [];
    rows.push({
      key,
      ref: {
        projectId: entry.projectId,
        host: entry.host,
        repository: entry.repository,
        number: entry.number,
      },
    });
    byEnvironment.set(entry.environmentId, rows);
  }
  return [...byEnvironment].flatMap(([environmentId, rows]) => {
    const batches: PullRequestStatsBatch[] = [];
    for (let index = 0; index < rows.length; index += MAX_PULL_REQUEST_STATS_REFS) {
      const batch = rows.slice(index, index + MAX_PULL_REQUEST_STATS_REFS);
      batches.push({
        environmentId,
        input: { refs: batch.map((row) => row.ref) },
        keys: new Set(batch.map((row) => row.key)),
      });
    }
    return batches;
  });
}

export const pullRequestDiffStatKey = (row: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly host?: string | undefined;
  readonly repository: string;
  readonly number: number;
}) =>
  `${row.environmentId} ${row.projectId} ${row.host?.toLowerCase() ?? ""} ${row.repository.toLowerCase()} ${row.number}`;

/** Older servers send counts without a host; those stand for the repository on any host. */
export const readPullRequestDiffStat = <Stat>(
  statsByRow: ReadonlyMap<string, Stat>,
  row: Parameters<typeof pullRequestDiffStatKey>[0],
) =>
  statsByRow.get(pullRequestDiffStatKey(row)) ??
  statsByRow.get(pullRequestDiffStatKey({ ...row, host: undefined }));

/** Host search also matches bodies and commits absent from visible row fields. */
export function scorePullRequestMatch(entry: PullRequestListEntry, query: string): number {
  const needle = foldPullRequestCompletionSearch(query.trim());
  if (needle.length === 0) return 0;
  const number = needle.replace(/^#/u, "");
  if (String(entry.number) === number) return 100;

  const title = foldPullRequestCompletionSearch(entry.title);
  const terms = needle.split(/\s+/u).filter((term) => term.length > 0);
  if (title === needle) return 90;
  if (title.includes(needle)) return 80;
  if (terms.length > 1 && terms.every((term) => title.includes(term))) return 70;
  if (foldPullRequestCompletionSearch(entry.headBranch).includes(needle)) return 60;
  if (foldPullRequestCompletionSearch(entry.author?.login ?? "").includes(needle)) return 50;
  if (foldPullRequestCompletionSearch(entry.repository).includes(needle)) return 40;
  if (terms.some((term) => title.includes(term))) return 30;
  return 10;
}

export function rankPullRequestMatches<Entry extends PullRequestListEntry>(
  entries: ReadonlyArray<Entry>,
  query: string,
): ReadonlyArray<Entry> {
  if (query.trim().length === 0) return entries;
  return entries
    .map((entry) => ({
      entry,
      score: scorePullRequestMatch(entry, query),
      updated: toSortableTimestamp(entry.updatedAt),
    }))
    .sort((a, b) => b.score - a.score || compareUpdateTimestamps(a.updated, b.updated))
    .map(({ entry }) => entry);
}

export function rankPullRequestsByMergeReadiness<Entry extends PullRequestListEntry>(
  entries: ReadonlyArray<Entry>,
  hasMeasuredSize: (entry: Entry) => boolean = (entry) => entry.additions + entry.deletions > 0,
): ReadonlyArray<Entry> {
  return entries
    .map((entry) => ({
      entry,
      tier: pullRequestMergeReadinessTier(entry),
      measured: Number(hasMeasuredSize(entry)),
      size: entry.additions + entry.deletions,
      updated: toSortableTimestamp(entry.updatedAt),
    }))
    .sort(
      (left, right) =>
        left.tier - right.tier ||
        right.measured - left.measured ||
        left.size - right.size ||
        compareUpdateTimestamps(left.updated, right.updated),
    )
    .map(({ entry }) => entry);
}

export type PullRequestQuickAction = "close" | "merge" | "ready" | "reopen";

export const UNDATED_PULL_REQUEST_UPDATED_AT = "1970-01-01T00:00:00.000Z";

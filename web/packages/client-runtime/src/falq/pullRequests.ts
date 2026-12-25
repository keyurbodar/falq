/** Full GitHub PR RPC handlers over Falq's pure-Blood `/api/v1/pull-requests/*` & `/api/v1/git/pr/*` routes. */
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  GitPreparePullRequestThreadResult,
  GitResolvePullRequestResult,
  GitResolvedPullRequest,
} from "@t3tools/contracts/git";
import {
  type PullRequestActivity,
  type PullRequestChangeBreakdown,
  type PullRequestChecks,
  type PullRequestDetail,
  type PullRequestFileViewed,
  type PullRequestLabelCandidate,
  PullRequestOperationError,
  type PullRequestPreview,
  type PullRequestRefreshSignal,
  type PullRequestReviewerCandidate,
  type PullRequestSummary,
  type PullRequestThreadCommentsResult,
} from "@t3tools/contracts/pullRequest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type SourceControlDiscoveryResult,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { FalqClient } from "./client.ts";
import { falqRejection } from "./errors.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";
import { projectIdOf } from "./store.ts";

const GITHUB_PROVIDER = SourceControlProviderKind.make("github");

const prOpError =
  (operation: string) => (error: { readonly message: string; readonly reason?: string }) =>
    new PullRequestOperationError({
      operation,
      detail: error.message.trim() || `Pull request ${operation} failed.`,
      ...(error.reason === "not-found" ? { reason: "not-found" as const } : {}),
      cause: error,
    });

const prStateOf = (state: string): "open" | "closed" | "merged" =>
  state === "merged" ? "merged" : state === "closed" ? "closed" : "open";

function mapResolvedPr(raw: {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly base_ref: string;
  readonly head_ref: string;
  readonly state: string;
}): GitResolvedPullRequest {
  return {
    number: raw.number,
    title: raw.title.trim() || `PR #${raw.number}`,
    url: raw.url,
    baseBranch: raw.base_ref || "main",
    headBranch: raw.head_ref || "HEAD",
    state: prStateOf(raw.state),
  };
}

export function pullRequestHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
}): Handlers {
  const { client, store } = context;

  /** Resolves the project's `cwd` so Blood can locate repo/host context alongside `projectId`. */
  const withCwd = <T extends { readonly projectId: ProjectId }>(input: T) => {
    const cwd = store.project(input.projectId)?.cwd;
    return cwd === undefined ? input : { ...input, cwd };
  };

  let refreshRevision = 0;
  let linkedRefreshRevision = 0;

  return {
    // ---- list / filter fallbacks ----
    [WS_METHODS.pullRequestsList]: () =>
      Effect.succeed({
        viewers: {},
        providers: [],
        entries: [],
        errors: [],
        truncated: false,
        nextCursors: {},
      }),
    [WS_METHODS.pullRequestsListStats]: () => Effect.succeed({ stats: [] }),
    [WS_METHODS.pullRequestsFilterOptions]: () =>
      Effect.succeed({ labels: [], authors: [], references: [], truncated: false }),

    // ---- routing & stack ----
    [WS_METHODS.pullRequestsRouting]: (input) =>
      Effect.sync(() => {
        const project = store.project(input.projectId);
        const identity = store.projectIdentity(input.projectId);
        return {
          accountId: "github",
          host: input.host ?? (identity?.host || "github.com"),
          provider: GITHUB_PROVIDER,
          viewer: "viewer",
          projectTitle: project?.name.trim() || project?.cwd || input.projectId,
          workspaceRoot: project?.cwd || ".",
        };
      }),
    [WS_METHODS.pullRequestsRoutingIdentity]: (input) =>
      Effect.succeed({
        accountId: "github",
        host: input.host,
        provider: GITHUB_PROVIDER,
        viewer: "viewer",
      }),
    [WS_METHODS.pullRequestsStack]: () => Effect.succeed(null),

    // ---- reads ----
    [WS_METHODS.pullRequestsSummary]: (input) =>
      client.prSummary(withCwd(input)).pipe(
        Effect.flatMap(({ summary }) =>
          summary == null
            ? Effect.fail(prOpError("summary")({ message: "Pull request summary unavailable." }))
            : Effect.succeed(summary as PullRequestSummary),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("summary")(error),
        ),
      ),
    [WS_METHODS.pullRequestsDetail]: (input) =>
      client.prDetail(withCwd(input)).pipe(
        Effect.flatMap(({ detail }) =>
          detail == null
            ? Effect.fail(prOpError("detail")({ message: "Pull request detail unavailable." }))
            : Effect.succeed(detail as PullRequestDetail),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("detail")(error),
        ),
      ),
    [WS_METHODS.pullRequestsPreview]: (input) =>
      client.prPreview(withCwd(input)).pipe(
        Effect.flatMap(({ preview }) =>
          preview == null
            ? Effect.fail(prOpError("preview")({ message: "Pull request preview unavailable." }))
            : Effect.succeed(preview as PullRequestPreview),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("preview")(error),
        ),
      ),
    [WS_METHODS.pullRequestsChecks]: (input) =>
      client.prChecks(withCwd(input)).pipe(
        Effect.map(({ checks }) => (checks ?? null) as PullRequestChecks | null),
        Effect.mapError(prOpError("checks")),
      ),
    [WS_METHODS.pullRequestsActivity]: (input) =>
      client.prActivity(withCwd(input)).pipe(
        Effect.flatMap(({ activity }) =>
          activity == null
            ? Effect.fail(prOpError("activity")({ message: "Pull request activity unavailable." }))
            : Effect.succeed(activity as PullRequestActivity),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("activity")(error),
        ),
      ),
    [WS_METHODS.pullRequestsThreadComments]: (input) =>
      client.prThreadComments(withCwd(input)).pipe(
        Effect.map(
          ({ result }) =>
            (result ?? { comments: [], nextCursor: null }) as PullRequestThreadCommentsResult,
        ),
        Effect.mapError(prOpError("threadComments")),
      ),
    [WS_METHODS.pullRequestsDiffFileContents]: (input) =>
      client.prDiffFileContents(withCwd(input)).pipe(
        Effect.map(({ old_contents, new_contents }) => ({
          oldContents: old_contents,
          newContents: new_contents,
        })),
        Effect.mapError(prOpError("diffFileContents")),
      ),
    [WS_METHODS.pullRequestsFilesViewed]: (input) =>
      client.prFilesViewed(withCwd(input)).pipe(
        Effect.map(({ files, truncated }) => ({
          files: files.flatMap((entry): Array<PullRequestFileViewed> => {
            if (typeof entry !== "object" || entry === null) return [];
            const item = entry as Record<string, unknown>;
            const path = typeof item.path === "string" ? item.path : "";
            if (path === "") return [];
            const rawState = typeof item.state === "string" ? item.state.toLowerCase() : "";
            const state: PullRequestFileViewed["state"] =
              rawState === "viewed"
                ? "viewed"
                : rawState === "dismissed"
                  ? "dismissed"
                  : "unviewed";
            return [{ path, state }];
          }),
          truncated,
        })),
        Effect.mapError(prOpError("filesViewed")),
      ),
    [WS_METHODS.pullRequestsChangeBreakdown]: (input) =>
      client.prChangeBreakdown(withCwd(input)).pipe(
        Effect.map(({ breakdown }) => (breakdown ?? null) as PullRequestChangeBreakdown),
        Effect.mapError(prOpError("changeBreakdown")),
      ),
    [WS_METHODS.pullRequestsReviewerCandidates]: (input) =>
      client.prReviewerCandidates(withCwd(input)).pipe(
        Effect.map(({ candidates, truncated }) => ({
          candidates: candidates as ReadonlyArray<PullRequestReviewerCandidate>,
          truncated,
        })),
        Effect.mapError(prOpError("reviewerCandidates")),
      ),
    [WS_METHODS.pullRequestsLabelCandidates]: (input) =>
      client.prLabelCandidates(withCwd(input)).pipe(
        Effect.map(({ candidates, truncated }) => ({
          candidates: candidates as ReadonlyArray<PullRequestLabelCandidate>,
          truncated,
        })),
        Effect.mapError(prOpError("labelCandidates")),
      ),
    [WS_METHODS.pullRequestsLinkedThreads]: (input) =>
      client.prLinkedThreads(withCwd(input)).pipe(
        Effect.map(({ thread_ids }) => {
          const ids = new Set<string>(thread_ids);
          // Also include any locally known threads linked to this PR.
          for (const row of store.threads()) {
            const links = store.threadPullRequests(row.id);
            if (
              links.some(
                (link) => link.repository === input.repository && link.number === input.number,
              )
            ) {
              ids.add(row.id);
            }
          }
          return {
            threads: [...ids].flatMap((id) => {
              const row = store.thread(id);
              if (row === undefined) return [];
              return [
                {
                  id: ThreadId.make(row.id),
                  projectId: projectIdOf(store.projectOf(row)),
                  title: row.title.trim() || "New thread",
                  archivedAt: row.archived
                    ? DateTime.formatIso(DateTime.makeUnsafe(row.updated_at))
                    : null,
                  settled: row.settled,
                },
              ];
            }),
          };
        }),
        Effect.mapError(prOpError("linkedThreads")),
      ),

    // ---- mutations ----
    [WS_METHODS.pullRequestsSetFilesViewed]: (input) =>
      client.prSetFilesViewed(withCwd(input)).pipe(
        Effect.asVoid,
        Effect.mapError(prOpError("setFilesViewed")),
      ),
    [WS_METHODS.pullRequestsRunAction]: (input) =>
      client.prAction(withCwd(input)).pipe(
        Effect.map(({ summary }) =>
          input.replyWithSummary === true && summary != null
            ? (summary as PullRequestSummary)
            : undefined,
        ),
        Effect.mapError(prOpError("runAction")),
      ),
    [WS_METHODS.pullRequestsUpdate]: (input) =>
      client.prUpdate(withCwd(input)).pipe(Effect.asVoid, Effect.mapError(prOpError("update"))),
    [WS_METHODS.pullRequestsComment]: (input) =>
      client.prComment(withCwd(input)).pipe(Effect.asVoid, Effect.mapError(prOpError("comment"))),
    [WS_METHODS.pullRequestsUpdateComment]: (input) =>
      client
        .prUpdateComment(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("updateComment"))),
    [WS_METHODS.pullRequestsSubmitReview]: (input) =>
      client
        .prSubmitReview(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("submitReview"))),
    [WS_METHODS.pullRequestsReplyToThread]: (input) =>
      client
        .prReply(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("replyToThread"))),
    [WS_METHODS.pullRequestsSetThreadResolution]: (input) =>
      client
        .prResolve(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("setThreadResolution"))),
    [WS_METHODS.pullRequestsSetReaction]: (input) =>
      client
        .prReaction(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("setReaction"))),
    [WS_METHODS.pullRequestsRequestReviewers]: (input) =>
      client
        .prRequestReviewers(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("requestReviewers"))),
    [WS_METHODS.pullRequestsSetLabels]: (input) =>
      client
        .prSetLabels(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("setLabels"))),
    [WS_METHODS.pullRequestsInvalidate]: (input) =>
      client
        .prInvalidate(input.reference === undefined ? input : { ...input, reference: withCwd(input.reference) })
        .pipe(Effect.asVoid, Effect.mapError(prOpError("invalidate"))),
    [WS_METHODS.pullRequestsReportState]: () => Effect.void,

    // ---- live refresh streams ----
    [WS_METHODS.pullRequestsSubscribeRefreshes]: (input) =>
      listening<PullRequestRefreshSignal>((emit) => {
        const scoped = input.scoped === true;
        return store.listenEvents((event) => {
          if (event.event !== "pull_request_refreshed") return;
          refreshRevision += 1;
          if (!scoped) {
            emit(refreshRevision);
            return;
          }
          const host = event.data.host.trim() || "github.com";
          const repository = event.data.repository.trim();
          const matchingProjects = store
            .projects()
            .filter((project) => {
              const id = store.projectIdentity(project.id);
              return (
                id !== undefined &&
                `${id.owner}/${id.name}`.toLowerCase() === repository.toLowerCase()
              );
            })
            .map((project) => ProjectId.make(project.id));
          const projectId = matchingProjects[0];
          emit({
            revision: refreshRevision,
            streamId: store.epoch || "falq",
            reason:
              event.data.kind === "invalidate"
                ? "invalidate"
                : event.data.kind === "checks-rerun"
                  ? "checks-rerun"
                  : "mutation",
            scope: {
              ...(projectId === undefined ? {} : { projectId }),
              ...(matchingProjects.length > 0 ? { projectIds: matchingProjects } : {}),
              ...(repository !== "" ? { repositories: [{ host, repository }] } : {}),
              ...(projectId !== undefined && repository !== "" && event.data.number > 0
                ? {
                    reference: {
                      projectId,
                      host,
                      repository,
                      number: event.data.number,
                    },
                  }
                : {}),
            },
          });
        });
      }),
    [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: () =>
      listening<number>((emit) =>
        store.listenEvents((event) => {
          if (
            event.event === "pull_request_refreshed" ||
            (event.event === "thread_updated" && event.data.pull_requests !== undefined)
          ) {
            linkedRefreshRevision += 1;
            emit(linkedRefreshRevision);
          }
        }),
      ),

    // ---- git PR helpers & source control discovery ----
    [WS_METHODS.gitResolvePullRequest]: Effect.fnUntraced(function* (input) {
      const reply = yield* client.gitPrResolve({ cwd: input.cwd, reference: input.reference });
      if (reply.pull_request == null) {
        return yield* falqRejection(reply.error || "Could not resolve pull request.");
      }
      return {
        pullRequest: mapResolvedPr(reply.pull_request),
      } satisfies GitResolvePullRequestResult;
    }),
    [WS_METHODS.gitPreparePullRequestThread]: Effect.fnUntraced(function* (input) {
      const reply = yield* client.gitPrPrepareThread({
        cwd: input.cwd,
        reference: input.reference,
        mode: input.mode,
      });
      if (reply.pull_request == null) {
        return yield* falqRejection(reply.error || "Could not prepare pull request thread.");
      }
      const worktreePath = reply.worktree_path.trim() === "" ? null : reply.worktree_path.trim();
      const branch = reply.branch.trim() || reply.pull_request.head_ref || "HEAD";
      store.setBranch(worktreePath ?? input.cwd, branch);
      return {
        pullRequest: mapResolvedPr(reply.pull_request),
        branch,
        worktreePath,
        isOnPullRequestHead: true,
      } satisfies GitPreparePullRequestThreadResult;
    }),
    [WS_METHODS.serverDiscoverSourceControl]: () =>
      client.discoverSourceControl.pipe(
        Effect.map(({ providers }): SourceControlDiscoveryResult => {
          const parsed = providers.flatMap((raw) => {
            if (typeof raw !== "object" || raw === null) return [];
            const item = raw as Record<string, unknown>;
            const kind = typeof item.kind === "string" ? item.kind : "github";
            const status = item.status === "missing" ? ("missing" as const) : ("available" as const);
            const authObj =
              typeof item.auth === "object" && item.auth !== null
                ? (item.auth as Record<string, unknown>)
                : {};
            const authStatus: "authenticated" | "unauthenticated" | "unknown" =
              authObj.status === "authenticated"
                ? "authenticated"
                : authObj.status === "unauthenticated"
                  ? "unauthenticated"
                  : "unknown";
            return [
              {
                kind: SourceControlProviderKind.make(kind),
                label: typeof item.label === "string" && item.label.trim() !== "" ? item.label : "GitHub",
                ...(typeof item.executable === "string" && item.executable.trim() !== ""
                  ? { executable: item.executable }
                  : {}),
                status,
                version:
                  typeof item.version === "string" && item.version.trim() !== ""
                    ? Option.some(item.version)
                    : Option.none(),
                installHint: (() => {
                  const hint =
                    typeof item.install_hint === "string" && item.install_hint.trim() !== ""
                      ? item.install_hint
                      : typeof item.installHint === "string" && item.installHint.trim() !== ""
                        ? item.installHint
                        : "";
                  return hint !== "" ? hint : "Install GitHub CLI (gh) and run `gh auth login`.";
                })(),
                detail:
                  typeof item.detail === "string" && item.detail.trim() !== ""
                    ? Option.some(item.detail)
                    : Option.none(),
                auth: {
                  status: authStatus,
                  account:
                    typeof authObj.account === "string" && authObj.account.trim() !== ""
                      ? Option.some(authObj.account)
                      : Option.none(),
                  host:
                    typeof authObj.host === "string" && authObj.host.trim() !== ""
                      ? Option.some(authObj.host)
                      : Option.none(),
                  detail:
                    typeof authObj.detail === "string" && authObj.detail.trim() !== ""
                      ? Option.some(authObj.detail)
                      : Option.none(),
                },
              },
            ];
          });
          return {
            versionControlSystems: [
              {
                kind: "git",
                implemented: true,
                label: "Git",
                executable: "git",
                status: "available",
                version: Option.none(),
                installHint: "Install Git.",
                detail: Option.none(),
              },
            ],
            sourceControlProviders: parsed,
          };
        }),
        Effect.catchTag("FalqUnsupportedError", () =>
          Effect.succeed<SourceControlDiscoveryResult>({
            versionControlSystems: [
              {
                kind: "git",
                implemented: true,
                label: "Git",
                executable: "git",
                status: "available",
                version: Option.none(),
                installHint: "Install Git.",
                detail: Option.none(),
              },
            ],
            sourceControlProviders: [],
          }),
        ),
      ),
  };
}

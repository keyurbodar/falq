/** Full GitHub PR RPC handlers over Falq's pure-Blood `/api/v1/pull-requests/*` & `/api/v1/git/pr/*` routes. */
import { GitRefName, ProjectId, ThreadId } from "@falq/contracts/baseSchemas";
import type {
  GitPreparePullRequestThreadResult,
  GitResolvePullRequestResult,
  GitResolvedPullRequest,
} from "@falq/contracts/git";
import {
  type PullRequestActivity,
  type PullRequestArtifacts,
  type PullRequestChangeBreakdown,
  type PullRequestChecks,
  type PullRequestDetail,
  type PullRequestFileViewed,
  type PullRequestLabelCandidate,
  PullRequestOperationError,
  type PullRequestPreview,
  type PullRequestRefreshSignal,
  type PullRequestReviewerCandidate,
  type PullRequestStack,
  type PullRequestSummary,
  type PullRequestThreadCommentsResult,
} from "@falq/contracts/pullRequest";
import type { PullRequestReviewGuideResult } from "@falq/contracts/pullRequestReviewGuide";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  type SourceControlDiscoveryResult,
  SourceControlProviderKind,
} from "@falq/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { FalqClient } from "./client.ts";
import { falqRejection } from "./errors.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";
import { projectIdOf } from "./store.ts";
import type { FalqPrViewReply } from "./wire.ts";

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
  const discoveredViewers = new Map<string, string>();
  let defaultViewer: string | null = null;
  const resolveViewer = (host: string): string =>
    discoveredViewers.get(host.toLowerCase()) ?? defaultViewer ?? "viewer";

  const PR_VIEW_TTL_MS = 2_000;
  const prViewInflight = new Map<string, Promise<FalqPrViewReply | null>>();
  const prViewCache = new Map<
    string,
    { readonly reply: FalqPrViewReply; readonly expiresAtMs: number }
  >();
  let prViewUnsupported = false;

  const prViewKeyOf = (input: {
    readonly projectId: ProjectId;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }) =>
    `${input.projectId}:${(input.host?.trim() || "github.com").toLowerCase()}:${input.repository.trim().toLowerCase()}:${input.number}`;

  const invalidatePrViewCache = () => {
    prViewCache.clear();
    prViewInflight.clear();
  };

  store.listenEvents((event) => {
    if (event.event === "pull_request_refreshed" || event.event === "pr_checks_updated") {
      invalidatePrViewCache();
    }
  });

  /**
   * 1-RTT combined PR view (`POST /api/v1/pull-requests/view`), coalesced across concurrent
   * `summary`/`detail`/`preview`/`checks`/`activity`/`filesViewed` reads when opening a PR,
   * with automatic fallback to individual calls on HTTP 404/405.
   */
  const fetchPrView = (input: {
    readonly projectId: ProjectId;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }): Effect.Effect<FalqPrViewReply | null> => {
    if (prViewUnsupported) return Effect.succeed(null);
    const key = prViewKeyOf(input);
    const cached = prViewCache.get(key);
    if (cached !== undefined && Date.now() < cached.expiresAtMs) {
      return Effect.succeed(cached.reply);
    }
    const existing = prViewInflight.get(key);
    if (existing !== undefined) {
      return Effect.promise(() => existing);
    }
    const payload = withCwd({
      projectId: input.projectId,
      ...(input.host !== undefined ? { host: input.host } : {}),
      repository: input.repository,
      number: input.number,
    });
    const promise = Effect.runPromise(
      client.pullRequestView(payload).pipe(
        Effect.tap((reply) =>
          Effect.sync(() => {
            prViewCache.set(key, { reply, expiresAtMs: Date.now() + PR_VIEW_TTL_MS });
            if (reply.checks !== undefined) {
              store.setPrChecks(
                input.host ?? "github.com",
                input.repository,
                input.number,
                reply.checks,
              );
            }
          }),
        ),
        Effect.catchTag("FalqUnsupportedError", () =>
          Effect.sync(() => {
            prViewUnsupported = true;
            return null;
          }),
        ),
        Effect.catch(() => Effect.succeed(null)),
      ),
    ).finally(() => {
      if (prViewInflight.get(key) === promise) prViewInflight.delete(key);
    });
    prViewInflight.set(key, promise);
    return Effect.promise(() => promise);
  };

  const mapFilesViewed = (
    files: ReadonlyArray<unknown>,
    truncated: boolean,
  ): { readonly files: Array<PullRequestFileViewed>; readonly truncated: boolean } => ({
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
  });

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
    [WS_METHODS.pullRequestsListStats]: (input) => {
      const first = input.refs[0];
      const cwd = first !== undefined ? store.project(first.projectId)?.cwd : undefined;
      return client
        .prListStats({
          refs: input.refs,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(first !== undefined ? { repository: first.repository } : {}),
          ...(first?.host !== undefined ? { host: first.host } : {}),
        })
        .pipe(
          Effect.map((raw) => ({
            stats: (Array.isArray(raw.stats) ? raw.stats : []) as Array<
              import("@falq/contracts/pullRequest").PullRequestDiffStat
            >,
          })),
          Effect.catch(() => Effect.succeed({ stats: [] })),
        );
    },
    [WS_METHODS.pullRequestsFilterOptions]: (input) => {
      const projectId = input.projectId ?? input.projectIds?.[0];
      const cwd = projectId !== undefined ? store.project(projectId)?.cwd : undefined;
      return client
        .prFilterOptions({
          kind: input.kind,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(input.host !== undefined ? { host: input.host } : {}),
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.sigil !== undefined ? { sigil: input.sigil } : {}),
        })
        .pipe(
          Effect.map((raw) => ({
            labels: (Array.isArray(raw.labels) ? raw.labels : []) as Array<
              import("@falq/contracts/pullRequest").PullRequestLabel
            >,
            authors: (Array.isArray(raw.authors) ? raw.authors : []) as Array<
              import("@falq/contracts/pullRequest").PullRequestActor
            >,
            references: (Array.isArray(raw.references) ? raw.references : []) as Array<
              import("@falq/contracts/pullRequest").PullRequestReferenceCandidate
            >,
            truncated: raw.truncated === true,
          })),
          Effect.catch(() =>
            Effect.succeed({ labels: [], authors: [], references: [], truncated: false }),
          ),
        );
    },
    [WS_METHODS.pullRequestsReviewGuide]: (input) =>
      client
        .githubPrGuide(input.number, {
          projectId: input.projectId,
          repository: input.repository,
          ...(input.host ? { host: input.host } : {}),
          ...(store.project(input.projectId)?.cwd
            ? { cwd: store.project(input.projectId)?.cwd }
            : {}),
        })
        .pipe(
          Effect.map((raw): PullRequestReviewGuideResult => ({
            guide: (raw.guide ?? null) as PullRequestReviewGuideResult["guide"],
            run: (raw.run ?? null) as PullRequestReviewGuideResult["run"],
            currentHeadSha:
              typeof (raw.currentHeadSha ?? raw.current_head_sha) === "string"
                ? String(raw.currentHeadSha ?? raw.current_head_sha)
                : null,
          })),
          Effect.catchIf(
            (error) => error.status === 404,
            () =>
              Effect.succeed<PullRequestReviewGuideResult>({
                guide: null,
                run: null,
                currentHeadSha: null,
              }),
          ),
          Effect.mapError(prOpError("reviewGuide")),
        ),
    [WS_METHODS.pullRequestsGenerateReviewGuide]: (input) =>
      client.githubPrGenerateGuide(input.number, withCwd(input)).pipe(
        Effect.map((raw): PullRequestReviewGuideResult => ({
          guide: (raw.guide ?? null) as PullRequestReviewGuideResult["guide"],
          run: (raw.run ?? null) as PullRequestReviewGuideResult["run"],
          currentHeadSha:
            typeof (raw.currentHeadSha ?? raw.current_head_sha) === "string"
              ? String(raw.currentHeadSha ?? raw.current_head_sha)
              : null,
        })),
        Effect.mapError(prOpError("generateReviewGuide")),
      ),
    [WS_METHODS.pullRequestsArtifacts]: (input) =>
      client
        .githubPrArtifacts(input.number, {
          projectId: input.projectId,
          repository: input.repository,
          page: input.page,
          ...(input.host ? { host: input.host } : {}),
          ...(input.headSha ? { headSha: input.headSha } : {}),
          ...(store.project(input.projectId)?.cwd
            ? { cwd: store.project(input.projectId)?.cwd }
            : {}),
        })
        .pipe(
          Effect.map((raw): PullRequestArtifacts => {
            const rawItems = Array.isArray(raw.items ?? raw.artifacts)
              ? ((raw.items ?? raw.artifacts) as ReadonlyArray<unknown>)
              : [];
            return {
              items: rawItems.map((entry, idx) => {
                const rec =
                  entry !== null && typeof entry === "object"
                    ? (entry as Record<string, unknown>)
                    : {};
                return {
                  number:
                    typeof rec.number === "number" && rec.number >= 1
                      ? Math.floor(rec.number)
                      : idx + 1,
                  name: typeof rec.name === "string" ? rec.name : `artifact-${idx + 1}`,
                  author: typeof rec.author === "string" ? rec.author : null,
                  commitSha:
                    typeof (rec.commitSha ?? rec.commit_sha) === "string"
                      ? String(rec.commitSha ?? rec.commit_sha)
                      : null,
                  markdown: typeof rec.markdown === "string" ? rec.markdown : null,
                  ...(typeof (rec.htmlUpdatedAt ?? rec.html_updated_at) === "string"
                    ? { htmlUpdatedAt: String(rec.htmlUpdatedAt ?? rec.html_updated_at) }
                    : {}),
                };
              }),
              hasNextPage: raw.hasNextPage === true || raw.has_next_page === true,
              ...(typeof raw.html === "string" ? { html: raw.html } : {}),
            };
          }),
          Effect.mapError(prOpError("artifacts")),
        ),

    // ---- routing & stack ----
    [WS_METHODS.pullRequestsRouting]: (input) =>
      Effect.sync(() => {
        const project = store.project(input.projectId);
        const identity = store.projectIdentity(input.projectId);
        const host = input.host ?? (identity?.host || "github.com");
        return {
          accountId: "github",
          host,
          provider: GITHUB_PROVIDER,
          viewer: resolveViewer(host),
          projectTitle: project?.name.trim() || project?.cwd || input.projectId,
          workspaceRoot: project?.cwd || ".",
        };
      }),
    [WS_METHODS.pullRequestsRoutingIdentity]: (input) =>
      Effect.sync(() => ({
        accountId: "github",
        host: input.host,
        provider: GITHUB_PROVIDER,
        viewer: resolveViewer(input.host),
      })),
    [WS_METHODS.pullRequestsStack]: (input) =>
      client
        .githubPrStack(input.number, {
          projectId: input.projectId,
          repository: input.repository,
          ...(input.host ? { host: input.host } : {}),
          ...(store.project(input.projectId)?.cwd
            ? { cwd: store.project(input.projectId)?.cwd }
            : {}),
        })
        .pipe(
          Effect.map((raw): PullRequestStack | null => {
            const stackRec =
              raw.stack === null
                ? null
                : raw.stack && typeof raw.stack === "object"
                  ? (raw.stack as Record<string, unknown>)
                  : Array.isArray(raw.layers)
                    ? raw
                    : null;
            if (stackRec === null) return null;
            const layersRaw = Array.isArray(stackRec.layers) ? stackRec.layers : [];
            return {
              id: typeof stackRec.id === "string" && stackRec.id.trim() !== ""
                ? stackRec.id
                : `stack-${input.number}`,
              number:
                typeof stackRec.number === "number" && stackRec.number >= 1
                  ? Math.floor(stackRec.number)
                  : input.number,
              url:
                typeof stackRec.url === "string" && stackRec.url.trim() !== ""
                  ? stackRec.url
                  : `https://${input.host ?? "github.com"}/${input.repository}/pull/${input.number}`,
              base: GitRefName.make(
                typeof stackRec.base === "string" && stackRec.base.trim() !== ""
                  ? stackRec.base
                  : "main",
              ),
              layers: layersRaw.map((item) => {
                const layer =
                  item !== null && typeof item === "object"
                    ? (item as Record<string, unknown>)
                    : {};
                return {
                  number:
                    typeof layer.number === "number" && layer.number >= 1
                      ? Math.floor(layer.number)
                      : input.number,
                  ...(typeof layer.title === "string" ? { title: layer.title } : {}),
                  ...(typeof layer.isDraft === "boolean" ? { isDraft: layer.isDraft } : {}),
                  ...(typeof (layer.headSha ?? layer.head_sha) === "string"
                    ? { headSha: String(layer.headSha ?? layer.head_sha) }
                    : {}),
                  headBranch: GitRefName.make(
                    typeof (layer.headBranch ?? layer.head_branch) === "string" &&
                      String(layer.headBranch ?? layer.head_branch).trim() !== ""
                      ? String(layer.headBranch ?? layer.head_branch)
                      : "HEAD",
                  ),
                  state: prStateOf(typeof layer.state === "string" ? layer.state : "open"),
                };
              }),
            };
          }),
          Effect.mapError(prOpError("stack")),
        ),

    // ---- reads ----
    [WS_METHODS.pullRequestsSummary]: (input) =>
      fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.summary != null
            ? Effect.succeed(view.summary as PullRequestSummary)
            : client.prSummary(withCwd(input)).pipe(
                Effect.flatMap(({ summary }) =>
                  summary == null
                    ? Effect.fail(prOpError("summary")({ message: "Pull request summary unavailable." }))
                    : Effect.succeed(summary as PullRequestSummary),
                ),
              ),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("summary")(error),
        ),
      ),
    [WS_METHODS.pullRequestsDetail]: (input) =>
      fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.detail != null
            ? Effect.succeed(view.detail as PullRequestDetail)
            : client.prDetail(withCwd(input)).pipe(
                Effect.flatMap(({ detail }) =>
                  detail == null
                    ? Effect.fail(prOpError("detail")({ message: "Pull request detail unavailable." }))
                    : Effect.succeed(detail as PullRequestDetail),
                ),
              ),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("detail")(error),
        ),
      ),
    [WS_METHODS.pullRequestsPreview]: (input) =>
      fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.preview != null
            ? Effect.succeed(view.preview as PullRequestPreview)
            : client.prPreview(withCwd(input)).pipe(
                Effect.flatMap(({ preview }) =>
                  preview == null
                    ? Effect.fail(prOpError("preview")({ message: "Pull request preview unavailable." }))
                    : Effect.succeed(preview as PullRequestPreview),
                ),
              ),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("preview")(error),
        ),
      ),
    [WS_METHODS.pullRequestsChecks]: (input) => {
      const pushed = store.prChecks(input.host, input.repository, input.number);
      if (pushed !== undefined) {
        return Effect.succeed(pushed as PullRequestChecks | null);
      }
      return fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.checks !== undefined
            ? Effect.succeed((view.checks ?? null) as PullRequestChecks | null)
            : client.prChecks(withCwd(input)).pipe(
                Effect.map(({ checks }) => (checks ?? null) as PullRequestChecks | null),
              ),
        ),
        Effect.mapError(prOpError("checks")),
      );
    },
    [WS_METHODS.pullRequestsActivity]: (input) =>
      fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.activity != null
            ? Effect.succeed(view.activity as PullRequestActivity)
            : client.prActivity(withCwd(input)).pipe(
                Effect.flatMap(({ activity }) =>
                  activity == null
                    ? Effect.fail(prOpError("activity")({ message: "Pull request activity unavailable." }))
                    : Effect.succeed(activity as PullRequestActivity),
                ),
              ),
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
      fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.files_viewed != null
            ? Effect.succeed(mapFilesViewed(view.files_viewed, view.files_viewed_truncated ?? false))
            : client
                .prFilesViewed(withCwd(input))
                .pipe(Effect.map(({ files, truncated }) => mapFilesViewed(files, truncated))),
        ),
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
    [WS_METHODS.pullRequestsInvalidate]: (input) => {
      invalidatePrViewCache();
      return client
        .prInvalidate(input.reference === undefined ? input : { ...input, reference: withCwd(input.reference) })
        .pipe(Effect.asVoid, Effect.mapError(prOpError("invalidate")));
    },
    [WS_METHODS.pullRequestsReportState]: (input) =>
      client
        .prReportState({
          state: input.state,
          reference: withCwd(input.reference),
          ...(input.isDraft !== undefined ? { isDraft: input.isDraft } : {}),
        })
        .pipe(
          Effect.asVoid,
          Effect.catch(() => Effect.void),
        ),

    // ---- live refresh streams ----
    [WS_METHODS.pullRequestsSubscribeRefreshes]: (input) =>
      listening<PullRequestRefreshSignal>((emit) => {
        const scoped = input.scoped === true;
        const REFRESH_COALESCE_MS = 50;
        const timers = new Map<string, ReturnType<typeof setTimeout>>();
        const stop = store.listenEvents((event) => {
          if (event.event !== "pull_request_refreshed" && event.event !== "pr_checks_updated") return;
          const host = event.data.host.trim() || "github.com";
          const repository = event.data.repository.trim();
          const number = event.data.number;
          const kind = event.event === "pr_checks_updated" ? "checks-rerun" : event.data.kind;
          const key = scoped ? `${host.toLowerCase()}:${repository.toLowerCase()}:${number}` : "*";
          const existing = timers.get(key);
          if (existing !== undefined) clearTimeout(existing);
          timers.set(
            key,
            setTimeout(() => {
              timers.delete(key);
              refreshRevision += 1;
              if (!scoped) {
                emit(refreshRevision);
                return;
              }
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
                  kind === "invalidate"
                    ? "invalidate"
                    : kind === "checks-rerun"
                      ? "checks-rerun"
                      : "mutation",
                scope: {
                  ...(projectId === undefined ? {} : { projectId }),
                  ...(matchingProjects.length > 0 ? { projectIds: matchingProjects } : {}),
                  ...(repository !== "" ? { repositories: [{ host, repository }] } : {}),
                  ...(projectId !== undefined && repository !== "" && number > 0
                    ? {
                        reference: {
                          projectId,
                          host,
                          repository,
                          number,
                        },
                      }
                    : {}),
                },
              });
            }, REFRESH_COALESCE_MS),
          );
        });
        return () => {
          for (const timer of timers.values()) clearTimeout(timer);
          timers.clear();
          stop();
        };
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
            const account =
              typeof authObj.account === "string" && authObj.account.trim() !== ""
                ? authObj.account.trim()
                : null;
            const authHost =
              typeof authObj.host === "string" && authObj.host.trim() !== ""
                ? authObj.host.trim()
                : null;
            if (authStatus === "authenticated" && account !== null) {
              const normalizedHost = (authHost ?? "github.com").toLowerCase();
              discoveredViewers.set(normalizedHost, account);
              if (defaultViewer === null) defaultViewer = account;
            }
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
                  account: account !== null ? Option.some(account) : Option.none(),
                  host: authHost !== null ? Option.some(authHost) : Option.none(),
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

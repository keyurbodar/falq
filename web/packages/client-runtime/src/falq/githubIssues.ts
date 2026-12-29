/**
 * Pure Full GitHub Issues & Repo Operations RPC handlers over `/api/v1/github/*`.
 */
import { GitRefName, ProjectId, ThreadId } from "@falq/contracts/baseSchemas";
import {
  type IssueActor,
  type IssueCapabilities,
  type IssueCandidates,
  type IssueComment,
  type IssueCommentsPage,
  type IssueCreateResult,
  type IssueDetail,
  type IssueLabel,
  type IssueLinkedThreadsResult,
  type IssueListEntry,
  type IssueListResult,
  IssueOperationError,
  type IssueState,
  type IssueSummary,
  type IssueTemplateList,
  IssueTrackerKind,
} from "@falq/contracts/issue";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  SourceControlProviderKind,
  type SourceControlPublishRepositoryResult,
  SourceControlRepositoryError,
  type SourceControlRepositoryInfo,
} from "@falq/contracts/sourceControl";
import * as Effect from "effect/Effect";

import type { FalqClient } from "./client.ts";
import type { Handlers } from "./rpc.ts";
import type { FalqStore } from "./store.ts";

const GITHUB_TRACKER = IssueTrackerKind.make("github");
const GITHUB_PROVIDER = SourceControlProviderKind.make("github");

const DEFAULT_CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: true,
  linkedPullRequests: true,
  events: true,
  search: true,
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asNonNegInt = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;

const issueOpError =
  (operation: string) =>
  (cause: { readonly message?: string; readonly status?: number }): IssueOperationError =>
    new IssueOperationError({
      operation,
      detail: cause.message?.trim() || `GitHub issue ${operation} failed.`,
      ...(cause.status === 404
        ? { reason: "not-found" as const }
        : cause.status === 429
          ? { reason: "rate-limited" as const }
          : {}),
      cause,
    });

const repoOpError =
  (provider: SourceControlProviderKind, operation: string) =>
  (cause: { readonly message?: string }): SourceControlRepositoryError =>
    new SourceControlRepositoryError({
      provider,
      operation,
      detail: cause.message?.trim() || `GitHub repository ${operation} failed.`,
      cause,
    });

function mapActor(raw: unknown): IssueActor | null {
  if (typeof raw === "string" && raw.trim() !== "") {
    return { login: raw.trim(), name: null, avatarUrl: null };
  }
  const rec = asRecord(raw);
  const login = asString(rec.login ?? rec.username).trim();
  if (!login) return null;
  const name = asString(rec.name ?? rec.displayName).trim() || null;
  const avatarUrl = asString(rec.avatarUrl ?? rec.avatar_url).trim() || null;
  return { login, name, avatarUrl };
}

function mapLabel(raw: unknown): IssueLabel | null {
  if (typeof raw === "string" && raw.trim() !== "") {
    return { name: raw.trim(), color: null };
  }
  const rec = asRecord(raw);
  const name = asString(rec.name).trim();
  if (!name) return null;
  const color = asString(rec.color).trim() || null;
  return { name, color };
}

function mapIssueState(raw: unknown): IssueState {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    return {
      category: lower === "closed" ? "closed" : "open",
      name: raw.trim() || "open",
    };
  }
  const rec = asRecord(raw);
  const category = asString(rec.category, "open") === "closed" ? "closed" : "open";
  const name = asString(rec.name, category).trim() || category;
  const closeReason = asString(rec.closeReason ?? rec.close_reason).trim();
  return {
    category,
    name,
    ...(closeReason ? { closeReason } : {}),
  };
}

function mapIssueSummary(
  raw: unknown,
  fallback: {
    readonly host: string;
    readonly scope: string;
    readonly nowIso: string;
  },
): IssueSummary {
  const rec = asRecord(raw);
  const key = String(rec.key ?? rec.number ?? "0");
  const displayKey = asString(rec.displayKey ?? rec.display_key, `#${key}`).trim() || `#${key}`;
  return {
    tracker: GITHUB_TRACKER,
    host: asString(rec.host, fallback.host).trim() || fallback.host,
    scope: asString(rec.scope ?? rec.repository ?? rec.repo, fallback.scope).trim() || fallback.scope,
    key,
    displayKey,
    title: asString(rec.title, `Issue ${displayKey}`).trim() || `Issue ${displayKey}`,
    url: asString(rec.url ?? rec.html_url, `https://${fallback.host}/${fallback.scope}/issues/${key}`),
    author: mapActor(rec.author ?? rec.user),
    state: mapIssueState(rec.state),
    createdAt: asString(rec.createdAt ?? rec.created_at, fallback.nowIso),
    updatedAt: asString(rec.updatedAt ?? rec.updated_at, fallback.nowIso),
    closedAt:
      typeof (rec.closedAt ?? rec.closed_at) === "string"
        ? String(rec.closedAt ?? rec.closed_at)
        : null,
    assignees: asArray(rec.assignees)
      .map(mapActor)
      .filter((a): a is IssueActor => a !== null),
    labels: asArray(rec.labels)
      .map(mapLabel)
      .filter((l): l is IssueLabel => l !== null),
    commentCount: asNonNegInt(rec.commentCount ?? rec.comments_count ?? rec.comments, 0),
  };
}

function mapComment(raw: unknown, nowIso: string): IssueComment {
  const rec = asRecord(raw);
  return {
    id: String(rec.id ?? "0"),
    author: mapActor(rec.author ?? rec.user),
    body: asString(rec.body),
    createdAt: asString(rec.createdAt ?? rec.created_at, nowIso),
    url: typeof (rec.url ?? rec.html_url) === "string" ? String(rec.url ?? rec.html_url) : null,
  };
}

export function githubIssueHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
}): Handlers {
  const { client, store } = context;

  const resolveProjectTitle = (projectId: ProjectId): string => {
    const project = store.project(projectId);
    return project?.name.trim() || project?.cwd || projectId;
  };

  const resolveCwd = (projectId: ProjectId | undefined): string | undefined =>
    projectId === undefined ? undefined : store.project(projectId)?.cwd;

  return {
    [WS_METHODS.issuesList]: (input) =>
      client
        .githubIssuesList({
          state: input.state,
          ...(input.involvement ? { involvement: input.involvement } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
          ...(input.host ? { host: input.host } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.query ? { query: input.query } : {}),
          ...(input.assignee ? { assignee: input.assignee } : {}),
          ...(input.sort ? { sort: input.sort } : {}),
          ...(input.labels && input.labels.length > 0 ? { labels: input.labels.join(",") } : {}),
        })
        .pipe(
          Effect.map((raw): IssueListResult => {
            const nowIso = new Date(store.now()).toISOString();
            const fallbackProjectId = input.projectId ?? ProjectId.make("default");
            const fallbackHost = input.host ?? "github.com";
            const rawEntries = asArray(raw.entries ?? raw.issues);
            const entries: Array<IssueListEntry> = rawEntries.map((item) => {
              const rec = asRecord(item);
              const pid = asString(rec.projectId ?? rec.project_id)
                ? ProjectId.make(asString(rec.projectId ?? rec.project_id))
                : fallbackProjectId;
              const summary = mapIssueSummary(rec, {
                host: fallbackHost,
                scope: asString(rec.scope ?? rec.repository ?? raw.repository, "owner/repo"),
                nowIso,
              });
              return {
                ...summary,
                projectId: pid,
                projectTitle: asString(rec.projectTitle, resolveProjectTitle(pid)),
              };
            });
            const viewersRec = asRecord(raw.viewers);
            const viewers: Record<string, string> = {};
            for (const [k, v] of Object.entries(viewersRec)) {
              if (typeof v === "string" && v.trim() !== "") viewers[k] = v.trim();
            }
            const nextCursorsRec = asRecord(raw.nextCursors ?? raw.next_cursors);
            const nextCursors: Record<string, string> = {};
            for (const [k, v] of Object.entries(nextCursorsRec)) {
              if (typeof v === "string" && v.trim() !== "") nextCursors[k] = v.trim();
            }
            return {
              viewers,
              trackers: [
                {
                  tracker: GITHUB_TRACKER,
                  host: fallbackHost,
                  projectCount: Math.max(1, store.projects().length),
                  capabilities: DEFAULT_CAPABILITIES,
                  configured: true,
                  detail: null,
                },
              ],
              entries,
              errors: [],
              nextCursors,
            };
          }),
          Effect.mapError(issueOpError("list")),
        ),

    [WS_METHODS.issuesDetail]: (input) =>
      client
        .githubIssueGet(input.key, {
          projectId: input.projectId,
          scope: input.scope,
          ...(input.host ? { host: input.host } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
          ...(input.refresh ? { refresh: "1" } : {}),
        })
        .pipe(
          Effect.map((raw): IssueDetail => {
            const nowIso = new Date(store.now()).toISOString();
            const issueRec = raw.issue && typeof raw.issue === "object" ? asRecord(raw.issue) : raw;
            const summary = mapIssueSummary(issueRec, {
              host: input.host ?? "github.com",
              scope: input.scope,
              nowIso,
            });
            return {
              ...summary,
              projectId: input.projectId,
              projectTitle: resolveProjectTitle(input.projectId),
              writable: issueRec.writable !== false,
              capabilities: DEFAULT_CAPABILITIES,
              viewerPermissions: {
                setState: true,
                comment: true,
                edit: true,
                labels: true,
                assignees: true,
              },
              states: [
                { category: "open", name: "open" },
                { category: "closed", name: "closed" },
              ],
              viewer: asString(issueRec.viewer ?? raw.viewer).trim() || null,
              body: asString(issueRec.body),
              comments: asArray(issueRec.comments ?? raw.comments).map((c) => mapComment(c, nowIso)),
              commentsCursor:
                typeof (issueRec.commentsCursor ?? raw.comments_cursor) === "string"
                  ? String(issueRec.commentsCursor ?? raw.comments_cursor)
                  : null,
              events: [],
              linkedPullRequests: [],
            };
          }),
          Effect.mapError(issueOpError("detail")),
        ),

    [WS_METHODS.issuesSummaries]: (input) =>
      client
        .githubIssueSummaries({
          projectId: input.projectId,
          scope: input.scope,
          ...(input.host ? { host: input.host } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
          keys: input.keys,
        })
        .pipe(
          Effect.map((raw): ReadonlyArray<IssueSummary> => {
            const nowIso = new Date(store.now()).toISOString();
            return asArray(raw.summaries ?? raw.issues).map((item) =>
              mapIssueSummary(item, {
                host: input.host ?? "github.com",
                scope: input.scope,
                nowIso,
              }),
            );
          }),
          Effect.mapError(issueOpError("summaries")),
        ),

    [WS_METHODS.issuesComments]: (input) =>
      client
        .githubIssueComments(input.key, {
          projectId: input.projectId,
          scope: input.scope,
          cursor: input.cursor,
          ...(input.host ? { host: input.host } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
        })
        .pipe(
          Effect.map((raw): IssueCommentsPage => {
            const nowIso = new Date(store.now()).toISOString();
            return {
              comments: asArray(raw.comments).map((c) => mapComment(c, nowIso)),
              nextCursor:
                typeof (raw.nextCursor ?? raw.next_cursor) === "string"
                  ? String(raw.nextCursor ?? raw.next_cursor)
                  : null,
            };
          }),
          Effect.mapError(issueOpError("comments")),
        ),

    [WS_METHODS.issuesTemplates]: (input) =>
      client
        .githubIssueTemplates({
          projectId: input.projectId,
          scope: input.scope,
          ...(input.host ? { host: input.host } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
        })
        .pipe(
          Effect.map((raw): IssueTemplateList => ({
            templates: asArray(raw.templates).map((item) => {
              const rec = asRecord(item);
              const name = asString(rec.name, "Template").trim() || "Template";
              return {
                key: asString(rec.key, name).trim() || name,
                name,
                about: asString(rec.about),
                title: asString(rec.title),
                body: asString(rec.body),
                labels: asArray(rec.labels)
                  .map((v) => asString(v).trim())
                  .filter((v) => v.length > 0),
                assignees: asArray(rec.assignees)
                  .map((v) => asString(v).trim())
                  .filter((v) => v.length > 0),
              };
            }),
            blankIssuesEnabled: raw.blankIssuesEnabled !== false && raw.blank_issues_enabled !== false,
          })),
          Effect.mapError(issueOpError("templates")),
        ),

    [WS_METHODS.issuesCandidates]: (input) =>
      client
        .githubIssueCandidates({
          projectId: input.projectId,
          scope: input.scope,
          ...(input.host ? { host: input.host } : {}),
          ...(input.query ? { query: input.query } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
        })
        .pipe(
          Effect.map((raw): IssueCandidates => ({
            labels: asArray(raw.labels).flatMap((item) => {
              const label = mapLabel(item);
              if (label === null) return [];
              const rec = asRecord(item);
              return [
                {
                  ...label,
                  description: typeof rec.description === "string" ? rec.description : null,
                },
              ];
            }),
            assignees: asArray(raw.assignees).flatMap((item) => {
              const actor = mapActor(item);
              if (actor === null) return [];
              const rec = asRecord(item);
              return [{ ...actor, id: asString(rec.id, actor.login).trim() || actor.login }];
            }),
            truncated: raw.truncated === true,
          })),
          Effect.mapError(issueOpError("candidates")),
        ),

    [WS_METHODS.issuesCreate]: (input) =>
      client
        .githubIssueCreate({
          projectId: input.projectId,
          scope: input.scope,
          ...(input.host ? { host: input.host } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
          title: input.title,
          body: input.body,
          labels: input.labels,
          assignees: input.assignees,
        })
        .pipe(
          Effect.map((raw): IssueCreateResult => {
            const key = String(raw.key ?? raw.number ?? "1");
            return {
              key,
              displayKey: asString(raw.displayKey ?? raw.display_key, `#${key}`).trim() || `#${key}`,
              url: asString(
                raw.url ?? raw.html_url,
                `https://${input.host ?? "github.com"}/${input.scope}/issues/${key}`,
              ),
            };
          }),
          Effect.mapError(issueOpError("create")),
        ),

    [WS_METHODS.issuesComment]: (input) =>
      client
        .githubIssueComment(input.key, {
          projectId: input.projectId,
          scope: input.scope,
          ...(input.host ? { host: input.host } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
          body: input.body,
        })
        .pipe(Effect.asVoid, Effect.mapError(issueOpError("comment"))),

    [WS_METHODS.issuesUpdate]: (input) =>
      client
        .githubIssueUpdate(input.key, {
          projectId: input.projectId,
          scope: input.scope,
          ...(input.host ? { host: input.host } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.labels !== undefined ? { labels: input.labels } : {}),
          ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
        })
        .pipe(Effect.asVoid, Effect.mapError(issueOpError("update"))),

    [WS_METHODS.issuesSetState]: (input) =>
      client
        .githubIssueSetState(input.key, {
          projectId: input.projectId,
          scope: input.scope,
          ...(input.host ? { host: input.host } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
          state: input.state,
        })
        .pipe(Effect.asVoid, Effect.mapError(issueOpError("setState"))),

    [WS_METHODS.issuesReact]: (input) =>
      client
        .githubIssueReact(input.key, {
          projectId: input.projectId,
          scope: input.scope,
          ...(input.host ? { host: input.host } : {}),
          ...(resolveCwd(input.projectId) ? { cwd: resolveCwd(input.projectId) } : {}),
          ...(input.subjectId ? { subjectId: input.subjectId } : {}),
          content: input.content,
          reacted: input.reacted,
        })
        .pipe(Effect.asVoid, Effect.mapError(issueOpError("react"))),

    [WS_METHODS.issuesLinkedThreads]: (input) =>
      client
        .githubIssueLinkedThreads(input.key, {
          tracker: input.tracker,
          host: input.host,
          scope: input.scope,
        })
        .pipe(
          Effect.map((raw): IssueLinkedThreadsResult => ({
            threads: asArray(raw.threads).map((item) => {
              const rec = asRecord(item);
              return {
                id: ThreadId.make(asString(rec.id, "thread")),
                projectId: ProjectId.make(asString(rec.projectId ?? rec.project_id, "project")),
                title: asString(rec.title),
                archivedAt:
                  typeof (rec.archivedAt ?? rec.archived_at) === "string"
                    ? String(rec.archivedAt ?? rec.archived_at)
                    : null,
                settled: rec.settled === true,
              };
            }),
          })),
          Effect.mapError(issueOpError("linkedThreads")),
        ),

    // ---- GitHub Repository Operations (/api/v1/github/repos/*) ----
    [WS_METHODS.sourceControlLookupRepository]: (input) =>
      client
        .githubRepoLookup({
          provider: input.provider,
          repository: input.repository,
          query: input.repository,
          ...(input.cwd ? { cwd: input.cwd } : {}),
        })
        .pipe(
          Effect.map((raw): SourceControlRepositoryInfo => {
            const repos = asArray(raw.repos);
            const targetLower = input.repository.trim().toLowerCase();
            const picked =
              repos.length > 0
                ? asRecord(
                    repos.find((entry) => {
                      const rec = asRecord(entry);
                      const fullName = asString(rec.full_name ?? rec.nameWithOwner)
                        .trim()
                        .toLowerCase();
                      return fullName === targetLower;
                    }) ?? repos[0],
                  )
                : raw;
            const nameWithOwner =
              asString(picked.nameWithOwner ?? picked.full_name, input.repository).trim() ||
              input.repository;
            return {
              provider: GITHUB_PROVIDER,
              nameWithOwner,
              url: asString(picked.url ?? picked.html_url, `https://github.com/${nameWithOwner}`),
              sshUrl: asString(
                picked.sshUrl ?? picked.ssh_url,
                `git@github.com:${nameWithOwner}.git`,
              ),
            };
          }),
          Effect.mapError(repoOpError(input.provider, "lookup")),
        ),

    [WS_METHODS.sourceControlPublishRepository]: (input) => {
      const repoTrimmed = input.repository.trim();
      const slashIdx = repoTrimmed.indexOf("/");
      const owner = slashIdx > 0 ? repoTrimmed.slice(0, slashIdx).trim() : "";
      const repoName = slashIdx > 0 ? repoTrimmed.slice(slashIdx + 1).trim() : repoTrimmed;
      return client
        .githubRepoPublish({
          cwd: input.cwd,
          provider: input.provider,
          repository: input.repository,
          name: repoName || input.repository,
          ...(owner !== "" ? { owner } : {}),
          visibility: input.visibility,
          ...(input.expectedHost ? { expectedHost: input.expectedHost } : {}),
          ...(input.remoteName ? { remoteName: input.remoteName } : {}),
          ...(input.protocol ? { protocol: input.protocol } : {}),
        })
        .pipe(
          Effect.map((raw): SourceControlPublishRepositoryResult => {
            const repoRec = asRecord(raw.repository);
            const nameWithOwner =
              asString(repoRec.nameWithOwner ?? raw.full_name, input.repository).trim() ||
              input.repository;
            const url = asString(
              repoRec.url ?? raw.url ?? raw.html_url,
              `https://github.com/${nameWithOwner}`,
            );
            const sshUrl = asString(
              repoRec.sshUrl ?? raw.sshUrl ?? raw.ssh_url,
              `git@github.com:${nameWithOwner}.git`,
            );
            return {
              repository: {
                provider: GITHUB_PROVIDER,
                nameWithOwner,
                url,
                sshUrl,
              },
              remoteName: GitRefName.make(
                asString(raw.remoteName ?? raw.remote_name, input.remoteName ?? "origin"),
              ),
              remoteUrl: asString(raw.remoteUrl ?? raw.remote_url, url),
              branch: GitRefName.make(asString(raw.branch, "main")),
              status: raw.status === "remote_added" ? "remote_added" : "pushed",
            };
          }),
          Effect.mapError(repoOpError(input.provider, "publish")),
        );
    },

    [WS_METHODS.sourceControlStarred]: (input) =>
      client
        .githubRepoStarred({
          provider: input.provider,
          host: input.host,
          repository: input.repository,
        })
        .pipe(
          Effect.map((raw) => raw.starred === true),
          Effect.orElseSucceed(() => false),
        ),

    [WS_METHODS.sourceControlStar]: (input) => {
      const repoTrimmed = input.repository.trim();
      const slashIdx = repoTrimmed.indexOf("/");
      const owner = slashIdx > 0 ? repoTrimmed.slice(0, slashIdx).trim() : "";
      const repo = slashIdx > 0 ? repoTrimmed.slice(slashIdx + 1).trim() : "";
      return client
        .githubRepoStar({
          provider: input.provider,
          host: input.host,
          repository: input.repository,
          ...(owner !== "" && repo !== "" ? { owner, repo } : {}),
          starred: true,
        })
        .pipe(
          Effect.map((raw) => raw.starred === true || raw.ok === true),
          Effect.orElseSucceed(() => false),
        );
    },
  };
}

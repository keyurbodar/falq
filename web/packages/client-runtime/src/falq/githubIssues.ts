/** GitHub Issues & Repo Operations RPC handlers over `/api/v1/github/*`. */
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
import { asArray, asNonNegInt, asRecord, asString, stringRecord } from "./coerce.ts";
import type { Handlers } from "./rpc.ts";
import type { FalqStore } from "./store.ts";

const GITHUB_TRACKER = IssueTrackerKind.make("github");
const GITHUB_PROVIDER = SourceControlProviderKind.make("github");
const DEFAULT_CAPABILITIES: IssueCapabilities = {
  create: true, edit: true, comment: true, labels: true, assignees: true,
  reactions: true, templates: true, linkedPullRequests: true, events: true, search: true,
};

const issueOpError = (operation: string) => (cause: { readonly message?: string; readonly status?: number }) =>
  new IssueOperationError({
    operation,
    detail: cause.message?.trim() || `GitHub issue ${operation} failed.`,
    ...(cause.status === 404 ? { reason: "not-found" as const } : cause.status === 429 ? { reason: "rate-limited" as const } : {}),
    cause,
  });

const repoOpError = (provider: SourceControlProviderKind, operation: string) => (cause: { readonly message?: string }) =>
  new SourceControlRepositoryError({ provider, operation, detail: cause.message?.trim() || `GitHub repository ${operation} failed.`, cause });

function mapActor(raw: unknown): IssueActor | null {
  if (typeof raw === "string") return raw.trim() ? { login: raw.trim(), name: null, avatarUrl: null } : null;
  const r = asRecord(raw);
  const login = asString(r.login ?? r.username).trim();
  return login ? { login, name: asString(r.name ?? r.displayName).trim() || null, avatarUrl: asString(r.avatarUrl ?? r.avatar_url).trim() || null } : null;
}

function mapLabel(raw: unknown): IssueLabel | null {
  if (typeof raw === "string") return raw.trim() ? { name: raw.trim(), color: null } : null;
  const r = asRecord(raw);
  const name = asString(r.name).trim();
  return name ? { name, color: asString(r.color).trim() || null } : null;
}

function mapIssueState(raw: unknown): IssueState {
  if (typeof raw === "string") {
    return { category: raw.trim().toLowerCase() === "closed" ? "closed" : "open", name: raw.trim() || "open" };
  }
  const r = asRecord(raw);
  const category = asString(r.category, "open") === "closed" ? "closed" : "open";
  const closeReason = asString(r.closeReason ?? r.close_reason).trim();
  return { category, name: asString(r.name, category).trim() || category, ...(closeReason ? { closeReason } : {}) };
}

function mapIssueSummary(raw: unknown, fb: { readonly host: string; readonly scope: string; readonly nowIso: string }): IssueSummary {
  const r = asRecord(raw);
  const key = String(r.key ?? r.number ?? "0");
  const displayKey = asString(r.displayKey ?? r.display_key, `#${key}`).trim() || `#${key}`;
  const closedAt = r.closedAt ?? r.closed_at;
  return {
    tracker: GITHUB_TRACKER,
    host: asString(r.host, fb.host).trim() || fb.host,
    scope: asString(r.scope ?? r.repository ?? r.repo, fb.scope).trim() || fb.scope,
    key, displayKey,
    title: asString(r.title, `Issue ${displayKey}`).trim() || `Issue ${displayKey}`,
    url: asString(r.url ?? r.html_url, `https://${fb.host}/${fb.scope}/issues/${key}`),
    author: mapActor(r.author ?? r.user),
    state: mapIssueState(r.state),
    createdAt: asString(r.createdAt ?? r.created_at, fb.nowIso),
    updatedAt: asString(r.updatedAt ?? r.updated_at, fb.nowIso),
    closedAt: typeof closedAt === "string" ? closedAt : null,
    assignees: asArray(r.assignees).map(mapActor).filter((a): a is IssueActor => a !== null),
    labels: asArray(r.labels).map(mapLabel).filter((l): l is IssueLabel => l !== null),
    commentCount: asNonNegInt(r.commentCount ?? r.comments_count ?? r.comments, 0),
  };
}

const mapComment = (raw: unknown, nowIso: string): IssueComment => {
  const r = asRecord(raw);
  const url = r.url ?? r.html_url;
  return { id: String(r.id ?? "0"), author: mapActor(r.author ?? r.user), body: asString(r.body), createdAt: asString(r.createdAt ?? r.created_at, nowIso), url: typeof url === "string" ? url : null };
};

const splitRepo = (repo: string) => {
  const t = repo.trim();
  const i = t.indexOf("/");
  return i > 0 ? { owner: t.slice(0, i).trim(), repo: t.slice(i + 1).trim() } : { owner: "", repo: t };
};

export function githubIssueHandlers({ client, store }: { readonly client: FalqClient; readonly store: FalqStore }): Handlers {
  const nowIso = () => new Date(store.now()).toISOString();
  const projectTitle = (id: ProjectId) => { const p = store.project(id); return p?.name.trim() || p?.cwd || id; };
  const cwdOf = (id: ProjectId | undefined) => (id === undefined ? undefined : store.project(id)?.cwd);
  const scopeBase = (input: { readonly projectId: ProjectId; readonly scope: string; readonly host?: string | undefined }) => ({
    projectId: input.projectId, scope: input.scope,
    ...(input.host ? { host: input.host } : {}),
    ...(cwdOf(input.projectId) ? { cwd: cwdOf(input.projectId) } : {}),
  });
  const trimList = (v: unknown) => asArray(v).map((x) => asString(x).trim()).filter(Boolean);

  return {
    [WS_METHODS.issuesList]: (input) =>
      client.githubIssuesList({
        state: input.state,
        ...(input.involvement ? { involvement: input.involvement } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(cwdOf(input.projectId) ? { cwd: cwdOf(input.projectId) } : {}),
        ...(input.host ? { host: input.host } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.query ? { query: input.query } : {}),
        ...(input.assignee ? { assignee: input.assignee } : {}),
        ...(input.sort ? { sort: input.sort } : {}),
        ...(input.labels?.length ? { labels: input.labels.join(",") } : {}),
      }).pipe(
        Effect.map((raw): IssueListResult => {
          const iso = nowIso();
          const fbPid = input.projectId ?? ProjectId.make("default");
          const fbHost = input.host ?? "github.com";
          const entries: Array<IssueListEntry> = asArray(raw.entries ?? raw.issues).map((item) => {
            const r = asRecord(item);
            const pidStr = asString(r.projectId ?? r.project_id);
            const pid = pidStr ? ProjectId.make(pidStr) : fbPid;
            return {
              ...mapIssueSummary(r, { host: fbHost, scope: asString(r.scope ?? r.repository ?? raw.repository, "owner/repo"), nowIso: iso }),
              projectId: pid,
              projectTitle: asString(r.projectTitle, projectTitle(pid)),
            };
          });
          return {
            viewers: stringRecord(raw.viewers),
            trackers: [{ tracker: GITHUB_TRACKER, host: fbHost, projectCount: Math.max(1, store.projects().length), capabilities: DEFAULT_CAPABILITIES, configured: true, detail: null }],
            entries, errors: [],
            nextCursors: stringRecord(raw.nextCursors ?? raw.next_cursors),
          };
        }),
        Effect.mapError(issueOpError("list")),
      ),

    [WS_METHODS.issuesDetail]: (input) =>
      client.githubIssueGet(input.key, { ...scopeBase(input), ...(input.refresh ? { refresh: "1" } : {}) }).pipe(
        Effect.map((raw): IssueDetail => {
          const iso = nowIso();
          const rec = raw.issue && typeof raw.issue === "object" ? asRecord(raw.issue) : raw;
          const cursor = rec.commentsCursor ?? raw.comments_cursor;
          return {
            ...mapIssueSummary(rec, { host: input.host ?? "github.com", scope: input.scope, nowIso: iso }),
            projectId: input.projectId, projectTitle: projectTitle(input.projectId),
            writable: rec.writable !== false, capabilities: DEFAULT_CAPABILITIES,
            viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
            states: [{ category: "open", name: "open" }, { category: "closed", name: "closed" }],
            viewer: asString(rec.viewer ?? raw.viewer).trim() || null,
            body: asString(rec.body),
            comments: asArray(rec.comments ?? raw.comments).map((c) => mapComment(c, iso)),
            commentsCursor: typeof cursor === "string" ? cursor : null,
            events: [], linkedPullRequests: [],
          };
        }),
        Effect.mapError(issueOpError("detail")),
      ),

    [WS_METHODS.issuesSummaries]: (input) =>
      client.githubIssueSummaries({ ...scopeBase(input), keys: input.keys }).pipe(
        Effect.map((raw): ReadonlyArray<IssueSummary> => {
          const fb = { host: input.host ?? "github.com", scope: input.scope, nowIso: nowIso() };
          return asArray(raw.summaries ?? raw.issues).map((item) => mapIssueSummary(item, fb));
        }),
        Effect.mapError(issueOpError("summaries")),
      ),

    [WS_METHODS.issuesComments]: (input) =>
      client.githubIssueComments(input.key, { ...scopeBase(input), cursor: input.cursor }).pipe(
        Effect.map((raw): IssueCommentsPage => {
          const iso = nowIso();
          const nc = raw.nextCursor ?? raw.next_cursor;
          return { comments: asArray(raw.comments).map((c) => mapComment(c, iso)), nextCursor: typeof nc === "string" ? nc : null };
        }),
        Effect.mapError(issueOpError("comments")),
      ),

    [WS_METHODS.issuesTemplates]: (input) =>
      client.githubIssueTemplates(scopeBase(input)).pipe(
        Effect.map((raw): IssueTemplateList => ({
          templates: asArray(raw.templates).map((item) => {
            const r = asRecord(item);
            const name = asString(r.name, "Template").trim() || "Template";
            return { key: asString(r.key, name).trim() || name, name, about: asString(r.about), title: asString(r.title), body: asString(r.body), labels: trimList(r.labels), assignees: trimList(r.assignees) };
          }),
          blankIssuesEnabled: raw.blankIssuesEnabled !== false && raw.blank_issues_enabled !== false,
        })),
        Effect.mapError(issueOpError("templates")),
      ),

    [WS_METHODS.issuesCandidates]: (input) =>
      client.githubIssueCandidates({ ...scopeBase(input), ...(input.query ? { query: input.query } : {}) }).pipe(
        Effect.map((raw): IssueCandidates => ({
          labels: asArray(raw.labels).flatMap((item) => {
            const l = mapLabel(item);
            if (!l) return [];
            const r = asRecord(item);
            return [{ ...l, description: typeof r.description === "string" ? r.description : null }];
          }),
          assignees: asArray(raw.assignees).flatMap((item) => {
            const a = mapActor(item);
            if (!a) return [];
            return [{ ...a, id: asString(asRecord(item).id, a.login).trim() || a.login }];
          }),
          truncated: raw.truncated === true,
        })),
        Effect.mapError(issueOpError("candidates")),
      ),

    [WS_METHODS.issuesCreate]: (input) =>
      client.githubIssueCreate({ ...scopeBase(input), title: input.title, body: input.body, labels: input.labels, assignees: input.assignees }).pipe(
        Effect.map((raw): IssueCreateResult => {
          const key = String(raw.key ?? raw.number ?? "1");
          return {
            key,
            displayKey: asString(raw.displayKey ?? raw.display_key, `#${key}`).trim() || `#${key}`,
            url: asString(raw.url ?? raw.html_url, `https://${input.host ?? "github.com"}/${input.scope}/issues/${key}`),
          };
        }),
        Effect.mapError(issueOpError("create")),
      ),

    [WS_METHODS.issuesComment]: (input) =>
      client.githubIssueComment(input.key, { ...scopeBase(input), body: input.body }).pipe(Effect.asVoid, Effect.mapError(issueOpError("comment"))),

    [WS_METHODS.issuesUpdate]: (input) =>
      client.githubIssueUpdate(input.key, {
        ...scopeBase(input),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.labels !== undefined ? { labels: input.labels } : {}),
        ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
      }).pipe(Effect.asVoid, Effect.mapError(issueOpError("update"))),

    [WS_METHODS.issuesSetState]: (input) =>
      client.githubIssueSetState(input.key, { ...scopeBase(input), state: input.state }).pipe(Effect.asVoid, Effect.mapError(issueOpError("setState"))),

    [WS_METHODS.issuesReact]: (input) =>
      client.githubIssueReact(input.key, { ...scopeBase(input), ...(input.subjectId ? { subjectId: input.subjectId } : {}), content: input.content, reacted: input.reacted }).pipe(Effect.asVoid, Effect.mapError(issueOpError("react"))),

    [WS_METHODS.issuesLinkedThreads]: (input) =>
      client.githubIssueLinkedThreads(input.key, { tracker: input.tracker, host: input.host, scope: input.scope }).pipe(
        Effect.map((raw): IssueLinkedThreadsResult => ({
          threads: asArray(raw.threads).map((item) => {
            const r = asRecord(item);
            const arch = r.archivedAt ?? r.archived_at;
            return { id: ThreadId.make(asString(r.id, "thread")), projectId: ProjectId.make(asString(r.projectId ?? r.project_id, "project")), title: asString(r.title), archivedAt: typeof arch === "string" ? arch : null, settled: r.settled === true };
          }),
        })),
        Effect.mapError(issueOpError("linkedThreads")),
      ),

    [WS_METHODS.sourceControlLookupRepository]: (input) =>
      client.githubRepoLookup({ provider: input.provider, repository: input.repository, query: input.repository, ...(input.cwd ? { cwd: input.cwd } : {}) }).pipe(
        Effect.map((raw): SourceControlRepositoryInfo => {
          const repos = asArray(raw.repos);
          const target = input.repository.trim().toLowerCase();
          const picked = repos.length > 0
            ? asRecord(repos.find((e) => asString(asRecord(e).full_name ?? asRecord(e).nameWithOwner).trim().toLowerCase() === target) ?? repos[0])
            : raw;
          const nameWithOwner = asString(picked.nameWithOwner ?? picked.full_name, input.repository).trim() || input.repository;
          return {
            provider: GITHUB_PROVIDER, nameWithOwner,
            url: asString(picked.url ?? picked.html_url, `https://github.com/${nameWithOwner}`),
            sshUrl: asString(picked.sshUrl ?? picked.ssh_url, `git@github.com:${nameWithOwner}.git`),
          };
        }),
        Effect.mapError(repoOpError(input.provider, "lookup")),
      ),

    [WS_METHODS.sourceControlPublishRepository]: (input) => {
      const { owner, repo } = splitRepo(input.repository);
      return client.githubRepoPublish({
        cwd: input.cwd, provider: input.provider, repository: input.repository, name: repo || input.repository,
        ...(owner ? { owner } : {}), visibility: input.visibility,
        ...(input.expectedHost ? { expectedHost: input.expectedHost } : {}),
        ...(input.remoteName ? { remoteName: input.remoteName } : {}),
        ...(input.protocol ? { protocol: input.protocol } : {}),
      }).pipe(
        Effect.map((raw): SourceControlPublishRepositoryResult => {
          const r = asRecord(raw.repository);
          const nameWithOwner = asString(r.nameWithOwner ?? raw.full_name, input.repository).trim() || input.repository;
          const url = asString(r.url ?? raw.url ?? raw.html_url, `https://github.com/${nameWithOwner}`);
          const sshUrl = asString(r.sshUrl ?? raw.sshUrl ?? raw.ssh_url, `git@github.com:${nameWithOwner}.git`);
          return {
            repository: { provider: GITHUB_PROVIDER, nameWithOwner, url, sshUrl },
            remoteName: GitRefName.make(asString(raw.remoteName ?? raw.remote_name, input.remoteName ?? "origin")),
            remoteUrl: asString(raw.remoteUrl ?? raw.remote_url, url),
            branch: GitRefName.make(asString(raw.branch, "main")),
            status: raw.status === "remote_added" ? "remote_added" : "pushed",
          };
        }),
        Effect.mapError(repoOpError(input.provider, "publish")),
      );
    },

    [WS_METHODS.sourceControlStarred]: (input) =>
      client.githubRepoStarred({ provider: input.provider, host: input.host, repository: input.repository }).pipe(
        Effect.map((raw) => raw.starred === true),
        Effect.orElseSucceed(() => false),
      ),

    [WS_METHODS.sourceControlStar]: (input) => {
      const { owner, repo } = splitRepo(input.repository);
      return client.githubRepoStar({
        provider: input.provider, host: input.host, repository: input.repository,
        ...(owner && repo ? { owner, repo } : {}), starred: true,
      }).pipe(Effect.map((raw) => raw.starred === true || raw.ok === true), Effect.orElseSucceed(() => false));
    },
  };
}

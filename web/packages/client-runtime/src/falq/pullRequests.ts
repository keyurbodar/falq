/** Full GitHub PR RPC handlers over Falq's `/api/v1/pull-requests/*` & `/api/v1/git/pr/*` routes. */
import { GitRefName, ProjectId, ThreadId } from "@falq/contracts/baseSchemas";
import type { GitPreparePullRequestThreadResult, GitResolvePullRequestResult, GitResolvedPullRequest } from "@falq/contracts/git";
import { ProviderInstanceId } from "@falq/contracts/providerInstance";
import {
  type PullRequestActivity,
  type PullRequestActor,
  type PullRequestArtifacts,
  type PullRequestChangeBreakdown,
  type PullRequestChecks,
  type PullRequestChecksState,
  type PullRequestDetail,
  type PullRequestDiffStat,
  type PullRequestFileViewed,
  type PullRequestFilterOptions,
  type PullRequestLabel,
  type PullRequestLabelCandidate,
  type PullRequestListEntry,
  type PullRequestListProjectError,
  type PullRequestListResult,
  type PullRequestMergeability,
  PullRequestOperationError,
  type PullRequestPreview,
  type PullRequestProviderSummary,
  type PullRequestReferenceCandidate,
  type PullRequestRefreshSignal,
  type PullRequestReviewDecision,
  type PullRequestReviewerCandidate,
  type PullRequestStack,
  type PullRequestStackMembership,
  type PullRequestSummary,
  type PullRequestThreadCommentsResult,
  type PullRequestVisibility,
} from "@falq/contracts/pullRequest";
import type {
  PullRequestReviewGuide,
  PullRequestReviewGuideAttention,
  PullRequestReviewGuideResult,
  PullRequestReviewGuideRun,
  PullRequestReviewGuideStop,
} from "@falq/contracts/pullRequestReviewGuide";
import { WS_METHODS } from "@falq/contracts/rpc";
import { type SourceControlDiscoveryResult, SourceControlProviderKind } from "@falq/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { FalqClient } from "./client.ts";
import { asArray, asNonNegInt, asPositiveInt, asRecord, asString, stringRecord } from "./coerce.ts";
import { falqRejection, isUnsupportedError } from "./errors.ts";
import { FALQ_BUILTIN_HARNESS, FALQ_DEFAULT_MODEL } from "./mapping.ts";
import { type Handlers, listening } from "./rpc.ts";
import { type FalqStore, projectIdOf } from "./store.ts";
import type { FalqPrViewReply } from "./wire.ts";

const GITHUB_PROVIDER = SourceControlProviderKind.make("github");
const GIT_VCS = [{ kind: "git" as const, implemented: true, label: "Git", executable: "git", status: "available" as const, version: Option.none(), installHint: "Install Git.", detail: Option.none() }];

const prStateOf = (s: string): "open" | "closed" | "merged" => {
  const n = s.trim().toLowerCase();
  return n === "merged" ? "merged" : n === "closed" ? "closed" : "open";
};
const mapMergeability = (raw: unknown): PullRequestMergeability => {
  const s = asString(raw).trim().toLowerCase();
  return s === "mergeable" || s === "conflicting" ? s : "unknown";
};
const mapReviewDecision = (raw: unknown): PullRequestReviewDecision | undefined => {
  const s = asString(raw).trim().toLowerCase().replace(/_/g, "-");
  return s === "approved" || s === "changes-requested" || s === "review-required" ? s : undefined;
};
const mapChecksState = (raw: unknown): PullRequestChecksState | undefined => {
  const s = asString(raw).trim().toLowerCase();
  return s === "passing" || s === "failing" || s === "pending" ? s : undefined;
};
const mapVisibility = (raw: unknown): PullRequestVisibility | undefined => {
  const s = asString(raw).trim().toLowerCase();
  return s === "public" || s === "private" ? s : undefined;
};

function mapPrActor(raw: unknown): PullRequestActor | null {
  if (typeof raw === "string") return raw.trim() ? { login: raw.trim(), name: null, avatarUrl: null } : null;
  const r = asRecord(raw);
  const login = asString(r.login ?? r.username).trim();
  if (!login) return null;
  const isBotRaw = r.isBot ?? r.is_bot;
  return {
    login, name: asString(r.name ?? r.displayName).trim() || null,
    avatarUrl: asString(r.avatarUrl ?? r.avatar_url).trim() || null,
    ...(typeof isBotRaw === "boolean" ? { isBot: isBotRaw } : {}),
  };
}

function mapPrLabel(raw: unknown): PullRequestLabel | null {
  if (typeof raw === "string") return raw.trim() ? { name: raw.trim(), color: null } : null;
  const r = asRecord(raw);
  const name = asString(r.name).trim();
  return name ? { name, color: asString(r.color).trim() || null, ...(typeof r.description === "string" ? { description: r.description } : {}) } : null;
}

function mapPrReferenceCandidate(raw: unknown): PullRequestReferenceCandidate | null {
  if (typeof raw === "string") {
    const t = raw.trim();
    const m = t.match(/([#!])(\d+)$/);
    const num = m ? Number.parseInt(m[2] ?? "0", 10) : 0;
    return m && num >= 1 ? { reference: `${m[1]}${num}`, kind: "change-request", number: num, title: t, state: "open" } : null;
  }
  const r = asRecord(raw);
  const num = asPositiveInt(r.number);
  const reference = asString(r.reference, num !== null ? `#${num}` : "").trim();
  return reference && num !== null ? { reference, kind: r.kind === "issue" ? "issue" : "change-request", number: num, title: asString(r.title, reference), state: prStateOf(asString(r.state, "open")) } : null;
}

function mapStackMembership(raw: unknown): PullRequestStackMembership | undefined {
  const r = asRecord(raw);
  const number = asPositiveInt(r.number), position = asPositiveInt(r.position), size = asPositiveInt(r.size);
  const base = asString(r.base).trim();
  return number !== null && position !== null && size !== null && base ? { number, position, size, base: GitRefName.make(base) } : undefined;
}

function mapReviewGuideAttention(raw: unknown): PullRequestReviewGuideAttention | null {
  const r = asRecord(raw), note = asString(r.note).trim();
  if (!note) return null;
  const k = asString(r.kind).trim();
  return { kind: k === "tradeoff" || k === "contract" || k === "product" || k === "accessibility" ? k : "risk", note };
}

function decodeReviewGuideRun(raw: unknown): PullRequestReviewGuideRun | null {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = asRecord(raw), headSha = asString(r.headSha ?? r.head_sha).trim();
  if (!headSha) return null;
  if (r._tag === "Running") {
    const startedAt = asString(r.startedAt ?? r.started_at).trim();
    return startedAt ? { _tag: "Running", headSha, startedAt } : null;
  }
  if (r._tag === "Failed") {
    const failedAt = asString(r.failedAt ?? r.failed_at).trim();
    return failedAt ? { _tag: "Failed", headSha, failedAt, detail: asString(r.detail).trim() || "Review guide generation failed." } : null;
  }
  return null;
}

export function decodePullRequestReviewGuideResult(raw: Record<string, unknown>, nowIso: string): PullRequestReviewGuideResult {
  const currentHeadSha = asString(raw.currentHeadSha ?? raw.current_head_sha ?? raw.headSha ?? raw.head_sha).trim() || null;
  const run = decodeReviewGuideRun(raw.run);

  if (raw.guide !== null && raw.guide !== undefined && typeof raw.guide === "object") {
    const g = asRecord(raw.guide);
    const guideHeadSha = asString(g.headSha ?? g.head_sha, currentHeadSha ?? "HEAD").trim() || "HEAD";
    const ms = asRecord(g.modelSelection ?? g.model_selection);
    const stops: Array<PullRequestReviewGuideStop> = asArray(g.stops).flatMap((entry) => {
      const s = asRecord(entry), title = asString(s.title).trim();
      if (!title) return [];
      const files = asArray(s.files).flatMap((f) => { const fr = asRecord(f), path = asString(fr.path); return path ? [{ path, ...(typeof fr.note === "string" ? { note: fr.note } : {}) }] : []; });
      const excerpts = asArray(s.excerpts).flatMap((ex) => {
        const er = asRecord(ex), path = asString(er.path), start = asPositiveInt(er.start), end = asPositiveInt(er.end);
        return path && start !== null && end !== null ? [{ path, side: er.side === "old" ? ("old" as const) : ("new" as const), start, end, caption: asString(er.caption) }] : [];
      });
      const notes = asArray(s.notes).flatMap((n) => {
        const nr = asRecord(n), path = asString(nr.path), line = asPositiveInt(nr.line), noteTitle = asString(nr.title).trim();
        return path && line !== null && noteTitle ? [{ path, line, title: noteTitle, body: asString(nr.body) }] : [];
      });
      return [{ title, summary: asString(s.summary), attention: mapReviewGuideAttention(s.attention), excerpts, files, notes, questions: asArray(s.questions).map((q) => asString(q).trim()).filter(Boolean) }];
    });
    const guide: PullRequestReviewGuide = {
      headSha: guideHeadSha, generatedAt: asString(g.generatedAt ?? g.generated_at, nowIso).trim() || nowIso,
      modelSelection: { instanceId: ProviderInstanceId.make(asString(ms.instanceId ?? ms.instance_id, FALQ_BUILTIN_HARNESS).trim() || FALQ_BUILTIN_HARNESS), model: asString(ms.model, FALQ_DEFAULT_MODEL).trim() || FALQ_DEFAULT_MODEL },
      stops,
    };
    return { guide, run, currentHeadSha: currentHeadSha ?? guideHeadSha };
  }

  const summary = asString(raw.summary).trim();
  const riskAreas = asArray(raw.risk_areas).map((r) => asString(r).trim()).filter(Boolean);
  const files = asArray(raw.files).flatMap((f) => {
    const fr = asRecord(f), path = asString(fr.path);
    if (!path) return [];
    const add = asNonNegInt(fr.additions, 0), del = asNonNegInt(fr.deletions, 0), group = asString(fr.group).trim();
    const note = group ? `+${add}/-${del} (${group})` : add > 0 || del > 0 ? `+${add}/-${del}` : undefined;
    return [{ path, ...(note !== undefined ? { note } : {}) }];
  });
  if (summary || riskAreas.length > 0 || files.length > 0) {
    return {
      guide: {
        headSha: currentHeadSha ?? "HEAD", generatedAt: nowIso,
        modelSelection: { instanceId: ProviderInstanceId.make(FALQ_BUILTIN_HARNESS), model: FALQ_DEFAULT_MODEL },
        stops: [{ title: "Review overview", summary: summary || "Pull request review guide", attention: riskAreas[0] ? { kind: "risk", note: riskAreas[0] } : null, excerpts: [], files, notes: [], questions: riskAreas.slice(1) }],
      },
      run, currentHeadSha,
    };
  }
  return { guide: null, run, currentHeadSha };
}

export function decodePullRequestArtifacts(raw: Record<string, unknown>, fallbackHeadSha?: string): PullRequestArtifacts {
  const nativeItems = raw.items ?? raw.artifacts;
  const common = { hasNextPage: raw.hasNextPage === true || raw.has_next_page === true, ...(typeof raw.html === "string" ? { html: raw.html } : {}) };
  if (Array.isArray(nativeItems)) {
    return {
      ...common,
      items: nativeItems.map((entry, idx) => {
        const r = asRecord(entry), sha = r.commitSha ?? r.commit_sha, htmlUp = r.htmlUpdatedAt ?? r.html_updated_at;
        return {
          number: asPositiveInt(r.number) ?? idx + 1, name: asString(r.name, `artifact-${idx + 1}`),
          author: typeof r.author === "string" ? r.author : null,
          commitSha: typeof sha === "string" ? sha : null,
          markdown: typeof r.markdown === "string" ? r.markdown : null,
          ...(typeof htmlUp === "string" ? { htmlUpdatedAt: htmlUp } : {}),
        };
      }),
    };
  }
  const items: Array<PullRequestArtifacts["items"][number]> = [];
  let seq = 1;
  for (const entry of asArray(raw.failed_logs)) {
    const r = asRecord(entry), runId = asString(r.run_id ?? r.runId, String(seq)).trim() || String(seq), log = asString(r.log);
    items.push({ number: seq++, name: `Failed CI log (run ${runId})`, author: "github-actions", commitSha: fallbackHeadSha ?? null, markdown: log ? `\`\`\`text\n${log}\n\`\`\`` : null });
  }
  for (const entry of asArray(raw.checks)) {
    const r = asRecord(entry), name = asString(r.name, `check-${seq}`).trim() || `check-${seq}`;
    const desc = asString(r.description).trim(), link = asString(r.link).trim(), up = asString(r.completed_at ?? r.started_at).trim();
    items.push({
      number: seq++, name, author: asString(r.workflow).trim() || null, commitSha: fallbackHeadSha ?? null,
      markdown: [`**Status:** ${asString(r.state).trim() || asString(r.bucket).trim() || "unknown"}`, ...(desc ? [desc] : []), ...(link ? [`[View check](${link})`] : [])].join("\n\n"),
      ...(up ? { htmlUpdatedAt: up } : {}),
    });
  }
  return { ...common, items };
}

export function decodePullRequestStack(raw: Record<string, unknown>, fb: { readonly host?: string; readonly repository: string; readonly number: number }): PullRequestStack | null {
  const defaultUrl = `https://${fb.host ?? "github.com"}/${fb.repository}/pull/${fb.number}`;
  const mapLayer = (item: unknown): PullRequestStack["layers"][number] => {
    const l = asRecord(item), draft = l.isDraft ?? l.is_draft, headSha = asString(l.headSha ?? l.head_sha ?? l.headRefOid).trim();
    return {
      number: asPositiveInt(l.number) ?? fb.number,
      ...(typeof l.title === "string" ? { title: l.title } : {}),
      ...(typeof draft === "boolean" ? { isDraft: draft } : {}),
      ...(headSha ? { headSha } : {}),
      headBranch: GitRefName.make(asString(l.headBranch ?? l.head_branch ?? l.headRefName ?? l.head_ref, "HEAD").trim() || "HEAD"),
      state: prStateOf(asString(l.state, "open")),
    };
  };
  if (Array.isArray(raw.stack)) {
    if (raw.stack.length === 0) return null;
    const first = asRecord(raw.stack[0]);
    const current = asRecord(raw.stack.find((i) => { const r = asRecord(i); return r.is_current === true || asPositiveInt(r.number) === fb.number; }) ?? raw.stack[0]);
    return {
      id: `stack-${fb.number}`, number: asPositiveInt(raw.number) ?? fb.number,
      url: asString(current.url, defaultUrl).trim() || defaultUrl,
      base: GitRefName.make(asString(first.baseRefName ?? first.base_ref ?? first.baseBranch ?? first.base_branch, "main").trim() || "main"),
      layers: raw.stack.map(mapLayer),
    };
  }
  const st = raw.stack === null ? null : raw.stack && typeof raw.stack === "object" ? asRecord(raw.stack) : Array.isArray(raw.layers) ? raw : null;
  if (!st) return null;
  return {
    id: asString(st.id, `stack-${fb.number}`).trim() || `stack-${fb.number}`,
    number: asPositiveInt(st.number) ?? fb.number,
    url: asString(st.url, defaultUrl).trim() || defaultUrl,
    base: GitRefName.make(asString(st.base, "main").trim() || "main"),
    layers: asArray(st.layers).map(mapLayer),
  };
}

export function decodePullRequestListStats(
  raw: Record<string, unknown>,
  refs: ReadonlyArray<{ readonly projectId: ProjectId; readonly host?: string | undefined; readonly repository: string; readonly number: number }>,
): { readonly stats: Array<PullRequestDiffStat> } {
  const byRepoNum = new Map(refs.map((r) => [`${r.repository.toLowerCase()}#${r.number}`, r] as const));
  const fb = refs[0], stats: Array<PullRequestDiffStat> = [];
  for (const entry of asArray(raw.stats)) {
    const r = asRecord(entry), num = asPositiveInt(r.number);
    const repository = asString(r.repository ?? r.repo, fb?.repository ?? "").trim();
    if (num === null || !repository) continue;
    const matched = byRepoNum.get(`${repository.toLowerCase()}#${num}`);
    const pidRaw = asString(r.projectId ?? r.project_id).trim();
    const projectId = pidRaw ? ProjectId.make(pidRaw) : (matched?.projectId ?? fb?.projectId);
    if (projectId === undefined) continue;
    const host = asString(r.host, matched?.host ?? fb?.host ?? "").trim();
    stats.push({ projectId, ...(host ? { host } : {}), repository, number: num, additions: asNonNegInt(r.additions, 0), deletions: asNonNegInt(r.deletions, 0) });
  }
  return { stats };
}

export const decodePullRequestFilterOptions = (raw: Record<string, unknown>): PullRequestFilterOptions => ({
  labels: asArray(raw.labels).map(mapPrLabel).filter((x): x is PullRequestLabel => x !== null),
  authors: asArray(raw.authors).map(mapPrActor).filter((x): x is PullRequestActor => x !== null),
  references: asArray(raw.references).map(mapPrReferenceCandidate).filter((x): x is PullRequestReferenceCandidate => x !== null),
  truncated: raw.truncated === true,
});

const prOpError = (operation: string) => (error: { readonly message: string; readonly reason?: string | undefined }) =>
  new PullRequestOperationError({ operation, detail: error.message.trim() || `Pull request ${operation} failed.`, ...(error.reason === "not-found" ? { reason: "not-found" as const } : {}), cause: error });

const mapResolvedPr = (raw: { readonly number: number; readonly title: string; readonly url: string; readonly base_ref: string; readonly head_ref: string; readonly state: string }): GitResolvedPullRequest => ({
  number: raw.number, title: raw.title.trim() || `PR #${raw.number}`, url: raw.url,
  baseBranch: raw.base_ref || "main", headBranch: raw.head_ref || "HEAD", state: prStateOf(raw.state),
});

export function pullRequestHandlers({ client, store }: { readonly client: FalqClient; readonly store: FalqStore }): Handlers {
  const withCwd = <T extends { readonly projectId: ProjectId }>(input: T) => {
    const cwd = store.project(input.projectId)?.cwd;
    return cwd === undefined ? input : { ...input, cwd };
  };
  let refreshRev = 0, linkedRefreshRev = 0, defaultViewer: string | null = null, prViewUnsupported = false;
  const discoveredViewers = new Map<string, string>();
  const resolveViewer = (host: string) => discoveredViewers.get(host.toLowerCase()) ?? defaultViewer ?? "viewer";
  const prViewInflight = new Map<string, Promise<FalqPrViewReply | null>>();
  const prViewCache = new Map<string, { readonly reply: FalqPrViewReply; readonly expiresAtMs: number }>();

  const invalidatePrViewCache = () => { prViewCache.clear(); prViewInflight.clear(); };
  store.listenEvents((ev) => { if (ev.event === "pull_request_refreshed" || ev.event === "pr_checks_updated") invalidatePrViewCache(); });

  const fetchPrView = (input: { readonly projectId: ProjectId; readonly host?: string | undefined; readonly repository: string; readonly number: number }): Effect.Effect<FalqPrViewReply | null> => {
    if (prViewUnsupported) return Effect.succeed(null);
    const key = `${input.projectId}:${(input.host?.trim() || "github.com").toLowerCase()}:${input.repository.trim().toLowerCase()}:${input.number}`;
    const cached = prViewCache.get(key);
    if (cached && Date.now() < cached.expiresAtMs) return Effect.succeed(cached.reply);
    const existing = prViewInflight.get(key);
    if (existing) return Effect.promise(() => existing);
    const promise = Effect.runPromise(
      client.pullRequestView(withCwd({ projectId: input.projectId, ...(input.host !== undefined ? { host: input.host } : {}), repository: input.repository, number: input.number })).pipe(
        Effect.tap((reply) => Effect.sync(() => {
          prViewCache.set(key, { reply, expiresAtMs: Date.now() + 2_000 });
          if (reply.checks !== undefined) store.setPrChecks(input.host ?? "github.com", input.repository, input.number, reply.checks);
        })),
        Effect.catchIf(isUnsupportedError, () => Effect.sync(() => { prViewUnsupported = true; return null; })),
        Effect.catch(() => Effect.succeed(null)),
      ),
    ).finally(() => { if (prViewInflight.get(key) === promise) prViewInflight.delete(key); });
    prViewInflight.set(key, promise);
    return Effect.promise(() => promise);
  };

  const mapFilesViewed = (files: ReadonlyArray<unknown>, truncated: boolean): { readonly files: Array<PullRequestFileViewed>; readonly truncated: boolean } => ({
    files: files.flatMap((entry): Array<PullRequestFileViewed> => {
      const r = asRecord(entry), path = asString(r.path);
      if (!path) return [];
      const s = asString(r.state).toLowerCase();
      return [{ path, state: s === "viewed" || s === "dismissed" ? s : "unviewed" }];
    }),
    truncated,
  });

  const viewOrFetch = <T, K extends "summary" | "detail" | "preview" | "activity">(
    op: K,
    input: { readonly projectId: ProjectId; readonly host?: string | undefined; readonly repository: string; readonly number: number },
    fallback: () => Effect.Effect<{ readonly [P in K]?: unknown }, { readonly message: string; readonly reason?: string | undefined }>,
  ): Effect.Effect<T, PullRequestOperationError> =>
    fetchPrView(input).pipe(
      Effect.flatMap((view) =>
        view?.[op] != null
          ? Effect.succeed(view[op] as T)
          : fallback().pipe(Effect.flatMap((r) => (r[op] == null ? Effect.fail(prOpError(op)({ message: `Pull request ${op} unavailable.` })) : Effect.succeed(r[op] as T)))),
      ),
      Effect.mapError((e) => (e instanceof PullRequestOperationError ? e : prOpError(op)(e))),
    );

  const prMutation = <I extends { readonly projectId: ProjectId }>(
    op: string,
    fn: (payload: I & { readonly cwd?: string }) => Effect.Effect<unknown, { readonly message: string; readonly reason?: string | undefined }>,
  ) => (input: I) => fn(withCwd(input)).pipe(Effect.asVoid, Effect.mapError(prOpError(op)));

  const prQuery = (input: { readonly projectId: ProjectId; readonly repository: string; readonly host?: string | undefined }) => ({
    projectId: input.projectId, repository: input.repository,
    ...(input.host ? { host: input.host } : {}),
    ...(store.project(input.projectId)?.cwd ? { cwd: store.project(input.projectId)?.cwd } : {}),
  });

  return {
    [WS_METHODS.pullRequestsList]: (input) => {
      const reqIds = input.projectId !== undefined ? new Set<string>([input.projectId]) : input.projectIds?.length ? new Set<string>(input.projectIds) : null;
      const activeProjects = store.projects().filter((p) => reqIds === null || reqIds.has(p.id));
      const repositories = activeProjects.flatMap((p) => {
        const id = store.projectIdentity(p.id), owner = id?.owner.trim() ?? "", name = id?.name.trim() ?? "";
        return owner && name ? [{ projectId: p.id, cwd: p.cwd, host: id?.host.trim() || "github.com", repository: `${owner}/${name}` }] : [];
      });
      return client.pullRequestsList({
        state: input.state,
        ...(input.involvement !== undefined ? { involvement: input.involvement } : {}),
        ...(input.filters !== undefined ? { filters: input.filters } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.projectIds !== undefined ? { projectIds: input.projectIds } : {}),
        ...(input.host !== undefined ? { host: input.host } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursors !== undefined ? { cursors: input.cursors } : {}),
        ...(input.query !== undefined ? { query: input.query } : {}),
        projects: activeProjects.map((p) => ({ projectId: p.id, cwd: p.cwd, title: p.name.trim() || p.cwd })),
        repositories,
      }).pipe(
        Effect.map((raw): PullRequestListResult => {
          const nowIso = new Date(store.now()).toISOString();
          const fbPid = input.projectId ?? (activeProjects[0] ? ProjectId.make(activeProjects[0].id) : ProjectId.make("default"));
          const providers: Array<PullRequestProviderSummary> = asArray(raw.providers).flatMap((item) => {
            const r = asRecord(item), host = asString(r.host).trim();
            if (!host) return [];
            const pids = asArray(r.projectIds ?? r.project_ids).map((x) => asString(x).trim()).filter(Boolean).map((x) => ProjectId.make(x));
            return [{ host, kind: SourceControlProviderKind.make(asString(r.kind, "github").trim() || "github"), searchesOnHost: r.searchesOnHost === true || r.searches_on_host === true, projectCount: asPositiveInt(r.projectCount ?? r.project_count) ?? 1, ...(pids.length > 0 ? { projectIds: pids } : {}), configured: r.configured !== false, detail: asString(r.detail).trim() || null }];
          });
          const entries: Array<PullRequestListEntry> = asArray(raw.entries ?? raw.pullRequests ?? raw.pull_requests ?? raw.prs).flatMap((item) => {
            const r = asRecord(item), number = asPositiveInt(r.number);
            const repository = asString(r.repository ?? r.repo, repositories[0]?.repository ?? "").trim();
            if (number === null || !repository) return [];
            const host = asString(r.host, input.host ?? "github.com").trim() || "github.com";
            const pidStr = asString(r.projectId ?? r.project_id).trim();
            const matchedRepo = repositories.find((x) => x.repository.toLowerCase() === repository.toLowerCase());
            const projectId = pidStr ? ProjectId.make(pidStr) : matchedRepo ? ProjectId.make(matchedRepo.projectId) : fbPid;
            const proj = store.project(projectId);
            const stack = mapStackMembership(r.stack), viewer = asString(r.viewer).trim();
            const reviewDecision = mapReviewDecision(r.reviewDecision ?? r.review_decision);
            const checksState = mapChecksState(r.checksState ?? r.checks_state);
            const visibility = mapVisibility(r.visibility);
            const rebase = r.rebaseRequired ?? r.rebase_required, obs = r.observedAt ?? r.observed_at;
            return [{
              ...(stack !== undefined ? { stack } : {}), ...(viewer ? { viewer } : {}),
              provider: SourceControlProviderKind.make(asString(r.provider, "github").trim() || "github"),
              host, projectId, projectTitle: asString(r.projectTitle ?? r.project_title, proj?.name.trim() || proj?.cwd || projectId).trim() || projectId,
              repository, number,
              title: asString(r.title, `PR #${number}`).trim() || `PR #${number}`,
              url: asString(r.url ?? r.html_url, `https://${host}/${repository}/pull/${number}`).trim() || `https://${host}/${repository}/pull/${number}`,
              author: mapPrActor(r.author ?? r.user),
              headBranch: GitRefName.make(asString(r.headBranch ?? r.head_branch ?? r.headRefName ?? r.head_ref, "HEAD").trim() || "HEAD"),
              baseBranch: GitRefName.make(asString(r.baseBranch ?? r.base_branch ?? r.baseRefName ?? r.base_ref, "main").trim() || "main"),
              state: prStateOf(asString(r.state, "open")),
              isDraft: r.isDraft === true || r.is_draft === true || r.draft === true,
              mergeability: mapMergeability(r.mergeability),
              ...(typeof rebase === "boolean" ? { rebaseRequired: rebase } : {}),
              additions: asNonNegInt(r.additions, 0), deletions: asNonNegInt(r.deletions, 0),
              createdAt: asString(r.createdAt ?? r.created_at, nowIso) || nowIso,
              updatedAt: asString(r.updatedAt ?? r.updated_at, nowIso) || nowIso,
              ...(typeof obs === "number" && Number.isFinite(obs) ? { observedAt: obs } : {}),
              viewerReviewRequested: r.viewerReviewRequested === true || r.viewer_review_requested === true,
              labels: asArray(r.labels).map(mapPrLabel).filter((l): l is PullRequestLabel => l !== null),
              ...(reviewDecision !== undefined ? { reviewDecision } : {}),
              ...(checksState !== undefined ? { checksState } : {}),
              ...(visibility !== undefined ? { visibility } : {}),
            }];
          });
          const errors: Array<PullRequestListProjectError> = asArray(raw.errors).flatMap((item) => {
            const r = asRecord(item), message = asString(r.message).trim();
            if (!message) return [];
            const pid = asString(r.projectId ?? r.project_id).trim() ? ProjectId.make(asString(r.projectId ?? r.project_id).trim()) : fbPid;
            const proj = store.project(pid);
            return [{ projectId: pid, projectTitle: asString(r.projectTitle ?? r.project_title, proj?.name.trim() || proj?.cwd || pid).trim() || pid, message }];
          });
          return { viewers: stringRecord(raw.viewers), providers, entries, errors, truncated: raw.truncated === true, nextCursors: stringRecord(raw.nextCursors ?? raw.next_cursors) };
        }),
        Effect.catch(() => Effect.succeed<PullRequestListResult>({ viewers: {}, providers: [], entries: [], errors: [], truncated: false, nextCursors: {} })),
      );
    },
    [WS_METHODS.pullRequestsListStats]: (input) => {
      const first = input.refs[0], cwd = first ? store.project(first.projectId)?.cwd : undefined;
      return client.prListStats({ refs: input.refs, ...(cwd !== undefined ? { cwd } : {}), ...(first ? { repository: first.repository } : {}), ...(first?.host !== undefined ? { host: first.host } : {}) }).pipe(
        Effect.map((raw) => decodePullRequestListStats(raw, input.refs)), Effect.catch(() => Effect.succeed({ stats: [] })),
      );
    },
    [WS_METHODS.pullRequestsFilterOptions]: (input) => {
      const pid = input.projectId ?? input.projectIds?.[0], cwd = pid ? store.project(pid)?.cwd : undefined;
      return client.prFilterOptions({ kind: input.kind, ...(cwd !== undefined ? { cwd } : {}), ...(input.host !== undefined ? { host: input.host } : {}), ...(input.query !== undefined ? { query: input.query } : {}), ...(input.sigil !== undefined ? { sigil: input.sigil } : {}) }).pipe(
        Effect.map(decodePullRequestFilterOptions), Effect.catch(() => Effect.succeed<PullRequestFilterOptions>({ labels: [], authors: [], references: [], truncated: false })),
      );
    },
    [WS_METHODS.pullRequestsReviewGuide]: (input) =>
      client.githubPrGuide(input.number, prQuery(input)).pipe(
        Effect.map((raw): PullRequestReviewGuideResult => decodePullRequestReviewGuideResult(raw, new Date(store.now()).toISOString())),
        Effect.catchIf((e) => e.status === 404, () => Effect.succeed<PullRequestReviewGuideResult>({ guide: null, run: null, currentHeadSha: null })),
        Effect.mapError(prOpError("reviewGuide")),
      ),
    [WS_METHODS.pullRequestsGenerateReviewGuide]: (input) =>
      client.githubPrGenerateGuide(input.number, withCwd(input)).pipe(
        Effect.map((raw): PullRequestReviewGuideResult => decodePullRequestReviewGuideResult(raw, new Date(store.now()).toISOString())),
        Effect.mapError(prOpError("generateReviewGuide")),
      ),
    [WS_METHODS.pullRequestsArtifacts]: (input) =>
      client.githubPrArtifacts(input.number, { ...prQuery(input), page: input.page, ...(input.headSha ? { headSha: input.headSha } : {}) }).pipe(
        Effect.map((raw): PullRequestArtifacts => decodePullRequestArtifacts(raw, input.headSha)), Effect.mapError(prOpError("artifacts")),
      ),
    [WS_METHODS.pullRequestsRouting]: (input) =>
      Effect.sync(() => {
        const project = store.project(input.projectId), host = input.host ?? (store.projectIdentity(input.projectId)?.host || "github.com");
        return { accountId: "github", host, provider: GITHUB_PROVIDER, viewer: resolveViewer(host), projectTitle: project?.name.trim() || project?.cwd || input.projectId, workspaceRoot: project?.cwd || "." };
      }),
    [WS_METHODS.pullRequestsRoutingIdentity]: ({ host }) =>
      Effect.sync(() => ({ accountId: "github", host, provider: GITHUB_PROVIDER, viewer: resolveViewer(host) })),
    [WS_METHODS.pullRequestsStack]: (input) =>
      client.githubPrStack(input.number, prQuery(input)).pipe(
        Effect.map((raw): PullRequestStack | null => decodePullRequestStack(raw, { ...(input.host !== undefined ? { host: input.host } : {}), repository: input.repository, number: input.number })),
        Effect.mapError(prOpError("stack")),
      ),
    [WS_METHODS.pullRequestsSummary]: (input) => viewOrFetch<PullRequestSummary, "summary">("summary", input, () => client.prSummary(withCwd(input))),
    [WS_METHODS.pullRequestsDetail]: (input) => viewOrFetch<PullRequestDetail, "detail">("detail", input, () => client.prDetail(withCwd(input))),
    [WS_METHODS.pullRequestsPreview]: (input) => viewOrFetch<PullRequestPreview, "preview">("preview", input, () => client.prPreview(withCwd(input))),
    [WS_METHODS.pullRequestsActivity]: (input) => viewOrFetch<PullRequestActivity, "activity">("activity", input, () => client.prActivity(withCwd(input))),
    [WS_METHODS.pullRequestsChecks]: (input) => {
      const pushed = store.prChecks(input.host, input.repository, input.number);
      if (pushed !== undefined) return Effect.succeed(pushed as PullRequestChecks | null);
      return fetchPrView(input).pipe(
        Effect.flatMap((v) => v?.checks !== undefined ? Effect.succeed((v.checks ?? null) as PullRequestChecks | null) : client.prChecks(withCwd(input)).pipe(Effect.map(({ checks }) => (checks ?? null) as PullRequestChecks | null))),
        Effect.mapError(prOpError("checks")),
      );
    },
    [WS_METHODS.pullRequestsThreadComments]: (input) =>
      client.prThreadComments(withCwd(input)).pipe(Effect.map(({ result }) => (result ?? { comments: [], nextCursor: null }) as PullRequestThreadCommentsResult), Effect.mapError(prOpError("threadComments"))),
    [WS_METHODS.pullRequestsDiffFileContents]: (input) =>
      client.prDiffFileContents(withCwd(input)).pipe(Effect.map(({ old_contents, new_contents }) => ({ oldContents: old_contents, newContents: new_contents })), Effect.mapError(prOpError("diffFileContents"))),
    [WS_METHODS.pullRequestsFilesViewed]: (input) =>
      fetchPrView(input).pipe(
        Effect.flatMap((v) => v?.files_viewed != null ? Effect.succeed(mapFilesViewed(v.files_viewed, v.files_viewed_truncated ?? false)) : client.prFilesViewed(withCwd(input)).pipe(Effect.map(({ files, truncated }) => mapFilesViewed(files, truncated)))),
        Effect.mapError(prOpError("filesViewed")),
      ),
    [WS_METHODS.pullRequestsChangeBreakdown]: (input) =>
      client.prChangeBreakdown(withCwd(input)).pipe(Effect.map(({ breakdown }) => (breakdown ?? null) as PullRequestChangeBreakdown), Effect.mapError(prOpError("changeBreakdown"))),
    [WS_METHODS.pullRequestsReviewerCandidates]: (input) =>
      client.prReviewerCandidates(withCwd(input)).pipe(Effect.map(({ candidates, truncated }) => ({ candidates: candidates as ReadonlyArray<PullRequestReviewerCandidate>, truncated })), Effect.mapError(prOpError("reviewerCandidates"))),
    [WS_METHODS.pullRequestsLabelCandidates]: (input) =>
      client.prLabelCandidates(withCwd(input)).pipe(Effect.map(({ candidates, truncated }) => ({ candidates: candidates as ReadonlyArray<PullRequestLabelCandidate>, truncated })), Effect.mapError(prOpError("labelCandidates"))),
    [WS_METHODS.pullRequestsLinkedThreads]: (input) =>
      client.prLinkedThreads(withCwd(input)).pipe(
        Effect.map(({ thread_ids }) => {
          const ids = new Set<string>(thread_ids);
          for (const row of store.threads()) {
            if (store.threadPullRequests(row.id).some((l) => l.repository === input.repository && l.number === input.number)) ids.add(row.id);
          }
          return {
            threads: [...ids].flatMap((id) => {
              const row = store.thread(id);
              return row ? [{ id: ThreadId.make(row.id), projectId: projectIdOf(store.projectOf(row)), title: row.title.trim() || "New thread", archivedAt: row.archived ? DateTime.formatIso(DateTime.makeUnsafe(row.updated_at)) : null, settled: row.settled }] : [];
            }),
          };
        }),
        Effect.mapError(prOpError("linkedThreads")),
      ),
    [WS_METHODS.pullRequestsRunAction]: (input) =>
      client.prAction(withCwd(input)).pipe(Effect.map(({ summary }) => (input.replyWithSummary === true && summary != null ? (summary as PullRequestSummary) : undefined)), Effect.mapError(prOpError("runAction"))),
    [WS_METHODS.pullRequestsSetFilesViewed]: prMutation("setFilesViewed", (p) => client.prSetFilesViewed(p)),
    [WS_METHODS.pullRequestsUpdate]: prMutation("update", (p) => client.prUpdate(p)),
    [WS_METHODS.pullRequestsComment]: prMutation("comment", (p) => client.prComment(p)),
    [WS_METHODS.pullRequestsUpdateComment]: prMutation("updateComment", (p) => client.prUpdateComment(p)),
    [WS_METHODS.pullRequestsSubmitReview]: prMutation("submitReview", (p) => client.prSubmitReview(p)),
    [WS_METHODS.pullRequestsReplyToThread]: prMutation("replyToThread", (p) => client.prReply(p)),
    [WS_METHODS.pullRequestsSetThreadResolution]: prMutation("setThreadResolution", (p) => client.prResolve(p)),
    [WS_METHODS.pullRequestsSetReaction]: prMutation("setReaction", (p) => client.prReaction(p)),
    [WS_METHODS.pullRequestsRequestReviewers]: prMutation("requestReviewers", (p) => client.prRequestReviewers(p)),
    [WS_METHODS.pullRequestsSetLabels]: prMutation("setLabels", (p) => client.prSetLabels(p)),
    [WS_METHODS.pullRequestsInvalidate]: (input) => {
      invalidatePrViewCache();
      return client.prInvalidate(input.reference === undefined ? input : { ...input, reference: withCwd(input.reference) }).pipe(Effect.asVoid, Effect.mapError(prOpError("invalidate")));
    },
    [WS_METHODS.pullRequestsReportState]: (input) =>
      client.prReportState({ state: input.state, reference: withCwd(input.reference), ...(input.isDraft !== undefined ? { isDraft: input.isDraft } : {}) }).pipe(Effect.asVoid, Effect.catch(() => Effect.void)),
    [WS_METHODS.pullRequestsSubscribeRefreshes]: (input) =>
      listening<PullRequestRefreshSignal>((emit) => {
        const scoped = input.scoped === true, timers = new Map<string, ReturnType<typeof setTimeout>>();
        const stop = store.listenEvents((ev) => {
          if (ev.event !== "pull_request_refreshed" && ev.event !== "pr_checks_updated") return;
          const host = ev.data.host.trim() || "github.com", repository = ev.data.repository.trim(), number = ev.data.number;
          const kind = ev.event === "pr_checks_updated" ? "checks-rerun" : ev.data.kind;
          const key = scoped ? `${host.toLowerCase()}:${repository.toLowerCase()}:${number}` : "*";
          const prev = timers.get(key);
          if (prev !== undefined) clearTimeout(prev);
          timers.set(key, setTimeout(() => {
            timers.delete(key);
            refreshRev += 1;
            if (!scoped) { emit(refreshRev); return; }
            const matching = store.projects().filter((p) => { const id = store.projectIdentity(p.id); return id !== undefined && `${id.owner}/${id.name}`.toLowerCase() === repository.toLowerCase(); }).map((p) => ProjectId.make(p.id));
            const projectId = matching[0];
            emit({
              revision: refreshRev, streamId: store.epoch || "falq",
              reason: kind === "invalidate" ? "invalidate" : kind === "checks-rerun" ? "checks-rerun" : "mutation",
              scope: {
                ...(projectId === undefined ? {} : { projectId }),
                ...(matching.length > 0 ? { projectIds: matching } : {}),
                ...(repository ? { repositories: [{ host, repository }] } : {}),
                ...(projectId !== undefined && repository && number > 0 ? { reference: { projectId, host, repository, number } } : {}),
              },
            });
          }, 50));
        });
        return () => { for (const t of timers.values()) clearTimeout(t); timers.clear(); stop(); };
      }),
    [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: () =>
      listening<number>((emit) => store.listenEvents((ev) => {
        if (ev.event === "pull_request_refreshed" || (ev.event === "thread_updated" && ev.data.pull_requests !== undefined)) emit((linkedRefreshRev += 1));
      })),
    [WS_METHODS.gitResolvePullRequest]: Effect.fnUntraced(function* ({ cwd, reference }) {
      const reply = yield* client.gitPrResolve({ cwd, reference });
      if (reply.pull_request == null) return yield* falqRejection(reply.error || "Could not resolve pull request.");
      return { pullRequest: mapResolvedPr(reply.pull_request) } satisfies GitResolvePullRequestResult;
    }),
    [WS_METHODS.gitPreparePullRequestThread]: Effect.fnUntraced(function* ({ cwd, reference, mode }) {
      const reply = yield* client.gitPrPrepareThread({ cwd, reference, mode });
      if (reply.pull_request == null) return yield* falqRejection(reply.error || "Could not prepare pull request thread.");
      const worktreePath = reply.worktree_path.trim() || null;
      const branch = reply.branch.trim() || reply.pull_request.head_ref || "HEAD";
      store.setBranch(worktreePath ?? cwd, branch);
      return { pullRequest: mapResolvedPr(reply.pull_request), branch, worktreePath, isOnPullRequestHead: true } satisfies GitPreparePullRequestThreadResult;
    }),
    [WS_METHODS.serverDiscoverSourceControl]: () =>
      client.discoverSourceControl.pipe(
        Effect.map(({ providers }): SourceControlDiscoveryResult => ({
          versionControlSystems: GIT_VCS,
          sourceControlProviders: providers.flatMap((raw) => {
            if (typeof raw !== "object" || raw === null) return [];
            const item = raw as Record<string, unknown>, authObj = asRecord(item.auth);
            const authStatus = authObj.status === "authenticated" || authObj.status === "unauthenticated" ? authObj.status : ("unknown" as const);
            const account = asString(authObj.account).trim() || null, authHost = asString(authObj.host).trim() || null;
            if (authStatus === "authenticated" && account) {
              discoveredViewers.set((authHost ?? "github.com").toLowerCase(), account);
              if (defaultViewer === null) defaultViewer = account;
            }
            const opt = (v: unknown) => { const s = asString(v).trim(); return s ? Option.some(s) : Option.none(); };
            return [{
              kind: SourceControlProviderKind.make(asString(item.kind, "github")),
              label: asString(item.label).trim() || "GitHub",
              ...(asString(item.executable).trim() ? { executable: asString(item.executable) } : {}),
              status: item.status === "missing" ? ("missing" as const) : ("available" as const),
              version: opt(item.version),
              installHint: asString(item.install_hint ?? item.installHint).trim() || "Install GitHub CLI (gh) and run `gh auth login`.",
              detail: opt(item.detail),
              auth: { status: authStatus, account: account ? Option.some(account) : Option.none(), host: authHost ? Option.some(authHost) : Option.none(), detail: opt(authObj.detail) },
            }];
          }),
        })),
        Effect.catchIf(isUnsupportedError, () => Effect.succeed<SourceControlDiscoveryResult>({ versionControlSystems: GIT_VCS, sourceControlProviders: [] })),
      ),
  };
}

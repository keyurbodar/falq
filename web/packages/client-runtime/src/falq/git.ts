/** Falq's git answers as the status, branch and review shapes the app renders. */
import type { VcsRef, VcsStatusLocalResult, VcsStatusRemoteResult } from "@t3tools/contracts/git";
import type {
  ReviewDiffFileContentsInput,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { FalqClient } from "./client.ts";
import { falqRejection, type FalqRequestError } from "./errors.ts";
import { type FalqPatchFile, falqFilePatch, readFalqPatch, revertFalqPatch } from "./patch.ts";
import type {
  FalqGitBranchChanges,
  FalqGitDiffFile,
  FalqGitFileChange,
  FalqGitPr,
  FalqGitStatus,
  FalqGitUpstream,
} from "./wire.ts";

const isProviderKind = Schema.is(SourceControlProviderKind);

export const isDefaultBranch = (name: string) => name === "main" || name === "master";

export interface FalqVcsStatus {
  readonly local: VcsStatusLocalResult;
  /** Null outside a repository. */
  readonly remote: VcsStatusRemoteResult | null;
}

const NOT_A_REPOSITORY: FalqVcsStatus = {
  local: {
    isRepo: false,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: null,
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
  },
  remote: null,
};

const NO_UPSTREAM: Pick<FalqGitUpstream, "status" | "remote_branches"> = {
  status: null,
  remote_branches: [],
};

/** What the folder's remotes hold, as of the last fetch. A repository can have none. */
export const readFalqUpstream = (client: FalqClient, cwd: string) =>
  client.gitUpstream(cwd).pipe(Effect.catch(() => Effect.succeed(NO_UPSTREAM)));

export interface FalqGitRichPayload {
  readonly cwd: string;
  readonly repo_root: string;
  readonly branch: string;
  readonly detached: boolean;
  readonly head_oid: string;
  readonly is_default_ref: boolean;
  readonly has_primary_remote: boolean;
  readonly provider_kind: string;
  readonly provider_name: string;
  readonly provider_base_url: string;
  readonly upstream_ref: string;
  readonly has_upstream: boolean;
  readonly ahead: number;
  readonly behind: number;
  readonly ahead_of_default: number;
  readonly staged_count: number;
  readonly unstaged_count: number;
  readonly untracked_count: number;
  readonly conflicted_count: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly files_digest: string;
  readonly files: ReadonlyArray<FalqGitFileChange>;
  readonly branch_changes?: FalqGitBranchChanges | null | undefined;
  readonly refs_revision: number | string;
  readonly pr?: FalqGitPr | null | undefined;
}

export function hasRichGitFields(
  data: Pick<
    FalqGitRichPayload,
    | "branch"
    | "detached"
    | "is_default_ref"
    | "has_primary_remote"
    | "provider_kind"
    | "has_upstream"
    | "files_digest"
    | "files"
    | "refs_revision"
    | "branch_changes"
    | "pr"
  >,
): boolean {
  return (
    data.files_digest !== "" ||
    data.files.length > 0 ||
    data.provider_kind !== "" ||
    parseRefsRevision(data.refs_revision) > 0 ||
    data.detached ||
    data.is_default_ref ||
    data.has_primary_remote ||
    data.has_upstream ||
    data.branch_changes != null ||
    data.pr != null
  );
}

/** Converts Blood's rich `GitRichStatus` or inline `vcs_status_changed` directly with 0 HTTP calls. */
export function falqVcsStatusFromRich(
  data: FalqGitRichPayload,
  fallbackSummary?: { readonly repo_root: string; readonly branch: string; readonly head_oid: string; readonly changed_files: number } | null,
): FalqVcsStatus {
  const rawBranch = data.branch || fallbackSummary?.branch || "";
  const branch = data.detached || rawBranch === "" || rawBranch === "HEAD" ? null : rawBranch;
  const headSha = data.head_oid || fallbackSummary?.head_oid || "";
  const rootPath = data.repo_root || fallbackSummary?.repo_root || "";
  const files = data.files.map(({ path, insertions, deletions }) => ({
    path,
    insertions,
    deletions,
  }));
  const countFromStats =
    data.staged_count + data.unstaged_count + data.untracked_count + data.conflicted_count;
  const fileCount = Math.max(files.length, countFromStats, fallbackSummary?.changed_files ?? 0);
  const providerKind = data.provider_kind.trim();
  const pr =
    data.pr != null && data.pr.number > 0
      ? {
          number: data.pr.number,
          title: data.pr.title.trim() || `PR #${data.pr.number}`,
          url: data.pr.url,
          baseRef: data.pr.base_ref || "main",
          headRef: data.pr.head_ref || branch || "HEAD",
          state:
            data.pr.state === "merged"
              ? ("merged" as const)
              : data.pr.state === "closed"
                ? ("closed" as const)
                : ("open" as const),
          isDraft: data.pr.is_draft,
          ...(data.pr.updated_at !== "" ? { updatedAt: data.pr.updated_at } : {}),
        }
      : null;
  return {
    local: {
      isRepo: true,
      ...(isProviderKind(providerKind)
        ? {
            sourceControlProvider: {
              kind: providerKind,
              name: data.provider_name.trim() || providerKind,
              baseUrl: data.provider_base_url,
            },
          }
        : {}),
      hasPrimaryRemote: data.has_primary_remote,
      isDefaultRef: data.is_default_ref || (branch !== null && isDefaultBranch(branch)),
      refName: branch,
      ...(headSha === "" ? {} : { headSha }),
      hasWorkingTreeChanges: fileCount > 0 || data.insertions > 0 || data.deletions > 0,
      workingTree: {
        ...(rootPath === "" ? {} : { rootPath }),
        files,
        fileCount,
        ...(data.files_digest === "" ? {} : { filesDigest: data.files_digest }),
        insertions:
          data.insertions > 0
            ? data.insertions
            : files.reduce((total, file) => total + file.insertions, 0),
        deletions:
          data.deletions > 0
            ? data.deletions
            : files.reduce((total, file) => total + file.deletions, 0),
      },
      ...(data.branch_changes != null
        ? {
            branchChanges: {
              baseRef: data.branch_changes.base_ref || null,
              insertions: data.branch_changes.insertions,
              deletions: data.branch_changes.deletions,
            },
          }
        : {}),
    },
    remote: {
      hasUpstream: data.has_upstream,
      aheadCount: data.ahead,
      behindCount: data.behind,
      ...(data.ahead_of_default > 0 ? { aheadOfDefaultCount: data.ahead_of_default } : {}),
      pr,
      ...(() => {
        const rev = parseRefsRevision(data.refs_revision);
        return rev > 0 ? { refsRevision: rev } : {};
      })(),
    },
  };
}

function parseRefsRevision(raw: number | string | undefined): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }
  if (typeof raw !== "string") return 0;
  const trimmed = raw.trim();
  if (trimmed === "") return 0;
  if (/^\d+$/.test(trimmed)) {
    try {
      // Mask to 53-bit safe positive integer so any 64-bit hash stays an exact NonNegativeInt.
      const n = Number(BigInt(trimmed) & 0x1fffffffffffffn);
      return n > 0 ? n : 1;
    } catch {
      // Fall through to FNV-1a below.
    }
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < trimmed.length; i += 1) {
    h ^= trimmed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h > 0 ? h : 1;
}

export const readFalqVcsStatus = Effect.fnUntraced(function* (
  client: FalqClient,
  cwd: string,
): Effect.fn.Return<FalqVcsStatus, FalqRequestError> {
  const reply: FalqGitStatus = yield* client.gitStatus(cwd);
  if (!reply.ok) return NOT_A_REPOSITORY;
  if (hasRichGitFields(reply)) {
    return falqVcsStatusFromRich(reply, reply.summary);
  }
  const { summary } = reply;
  if (summary == null) return NOT_A_REPOSITORY;
  const [patch, { status }] = yield* Effect.all(
    [
      // The count can leave out files git does not track yet, which the patch has.
      client.gitDiff(cwd).pipe(
        Effect.map((diff) => diff.patch),
        Effect.catch((error) =>
          summary.changed_files === 0 ? Effect.succeed("") : Effect.fail(error),
        ),
      ),
      readFalqUpstream(client, cwd),
    ],
    { concurrency: 2 },
  );
  const files = readFalqPatch(patch).map((file) => ({
    path: file.path,
    insertions: file.additions,
    deletions: file.deletions,
  }));
  const branch = summary.branch === "" || summary.branch === "HEAD" ? null : summary.branch;
  return {
    local: {
      isRepo: true,
      hasPrimaryRemote: status?.has_primary_remote ?? false,
      isDefaultRef: branch !== null && isDefaultBranch(branch),
      refName: branch,
      ...(summary.head_oid === "" ? {} : { headSha: summary.head_oid }),
      hasWorkingTreeChanges: summary.changed_files > 0 || files.length > 0,
      workingTree: {
        ...(summary.repo_root === "" ? {} : { rootPath: summary.repo_root }),
        files,
        fileCount: Math.max(summary.changed_files, files.length),
        insertions: files.reduce((total, file) => total + file.insertions, 0),
        deletions: files.reduce((total, file) => total + file.deletions, 0),
      },
    },
    remote: {
      hasUpstream: status?.has_upstream ?? false,
      aheadCount: status?.ahead ?? 0,
      behindCount: status?.behind ?? 0,
      pr: null,
    },
  };
});

/** `<remote>/<branch>` in two. Falq names no remotes apart from their branches. */
export function splitRemoteBranch(name: string): {
  readonly remote: string;
  readonly branch: string;
} {
  const split = name.indexOf("/");
  return { remote: name.slice(0, Math.max(0, split)), branch: name.slice(split + 1) };
}

/** The folder's branches, local ones first. Uses single-call `POST /api/v1/git/refs` when available. */
export const readFalqRefs = Effect.fnUntraced(function* (client: FalqClient, cwd: string) {
  const fast = yield* client.gitRefs(cwd).pipe(
    Effect.catchTag("FalqUnsupportedError", () => Effect.succeed(null)),
  );
  if (fast !== null) {
    const local: Array<VcsRef> = [];
    const remote: Array<VcsRef> = [];
    let isAtRepositoryRoot = true;
    for (const ref of fast.refs) {
      if (!ref.is_at_repo_root) isAtRepositoryRoot = false;
      if (ref.is_remote) {
        const parts = splitRemoteBranch(ref.name);
        if (parts.remote === "" || parts.branch === "HEAD") continue;
        remote.push({
          name: ref.name,
          isRemote: true,
          remoteName: parts.remote,
          current: false,
          isDefault: ref.is_default || isDefaultBranch(parts.branch),
          worktreePath: null,
        });
      } else {
        local.push({
          name: ref.name,
          current: ref.is_current,
          isDefault: ref.is_default || isDefaultBranch(ref.name),
          ...(ref.upstream_ref !== "" ? { upstreamRef: ref.upstream_ref } : {}),
          worktreePath: ref.worktree_path !== "" ? ref.worktree_path : null,
        });
      }
    }
    return {
      local,
      remote,
      hasPrimaryRemote: remote.length > 0 || local.some((ref) => ref.upstreamRef !== undefined),
      isAtRepositoryRoot,
    };
  }
  const [{ branches }, { worktrees }, upstream] = yield* Effect.all(
    [client.gitBranches(cwd), client.gitWorktrees(cwd), readFalqUpstream(client, cwd)],
    { concurrency: 3 },
  );
  const tracked = upstream.status?.upstream_ref ?? "";
  const local = branches.map(({ name, current }): VcsRef => ({
    name,
    current,
    isDefault: isDefaultBranch(name),
    ...(current && tracked !== "" ? { upstreamRef: tracked } : {}),
    worktreePath:
      worktrees.find(({ branch }) => branch === name || branch === `refs/heads/${name}`)?.path ??
      null,
  }));
  const remote = upstream.remote_branches.flatMap((name): ReadonlyArray<VcsRef> => {
    const parts = splitRemoteBranch(name);
    // `<remote>/HEAD` only points at another of them.
    if (parts.remote === "" || parts.branch === "HEAD") return [];
    return [
      {
        name,
        isRemote: true,
        remoteName: parts.remote,
        current: false,
        isDefault: isDefaultBranch(parts.branch),
        worktreePath: null,
      },
    ];
  });
  return {
    local,
    remote,
    hasPrimaryRemote: upstream.status?.has_primary_remote ?? false,
    isAtRepositoryRoot: true,
  };
});

// ---- review ----

/** Where the checked-out branch most likely left from. Undefined on the default branch itself. */
const defaultBase = Effect.fnUntraced(function* (client: FalqClient, cwd: string) {
  const { local, remote } = yield* readFalqRefs(client, cwd);
  if (local.some((ref) => ref.current && ref.isDefault)) return undefined;
  return (remote.find((ref) => ref.isDefault) ?? local.find((ref) => ref.isDefault))?.name;
});

function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return `${text.length.toString(36)}-${(hash >>> 0).toString(36)}`;
}

const CHANGE_TYPES = {
  added: "new",
  deleted: "deleted",
  renamed: "rename-changed",
  modified: "change",
} as const satisfies Record<FalqPatchFile["change"], string>;

function mapWireChangeType(
  raw: string,
): "new" | "deleted" | "rename-changed" | "change" {
  switch (raw) {
    case "new":
    case "added":
    case "A":
      return "new";
    case "deleted":
    case "D":
      return "deleted";
    case "renamed":
    case "rename-changed":
    case "rename-pure":
    case "R":
      return "rename-changed";
    default:
      return "change";
  }
}

function diffSource(
  source: Pick<ReviewDiffPreviewSource, "id" | "kind" | "title" | "baseRef" | "headRef"> & {
    readonly commitSubject?: string;
  },
  reply: {
    readonly patch: string;
    readonly truncated: boolean;
    readonly patch_hash?: string;
    readonly files?: ReadonlyArray<FalqGitDiffFile>;
  },
  wanted: ReadonlySet<string> | null,
): ReviewDiffPreviewSource {
  const diff = wanted === null ? reply.patch : falqFilePatch(reply.patch, wanted);
  const diffHash =
    wanted === null && reply.patch_hash !== undefined && reply.patch_hash !== ""
      ? reply.patch_hash
      : hashText(diff);
  const wireFiles =
    reply.files !== undefined && reply.files.length > 0
      ? wanted === null
        ? reply.files
        : reply.files.filter((file) => wanted.has(file.path))
      : null;
  const patchFilesByPath =
    wireFiles !== null && wireFiles.some((file) => file.change_type === "")
      ? new Map(readFalqPatch(diff).map((file) => [file.path, file] as const))
      : null;
  const files =
    wireFiles !== null
      ? wireFiles.map((file) => {
          const previousPath = file.previous_path !== "" ? file.previous_path : null;
          let changeType: "new" | "deleted" | "rename-changed" | "change";
          if (file.change_type !== "") {
            changeType = mapWireChangeType(file.change_type);
          } else if (previousPath !== null && previousPath !== file.path) {
            changeType = "rename-changed";
          } else {
            const patchFile = patchFilesByPath?.get(file.path);
            changeType = patchFile !== undefined ? CHANGE_TYPES[patchFile.change] : "change";
          }
          return {
            path: file.path,
            previousPath,
            changeType,
            additions: file.additions,
            deletions: file.deletions,
          };
        })
      : readFalqPatch(diff).map((file) => ({
          path: file.path,
          previousPath: file.previousPath,
          changeType: CHANGE_TYPES[file.change],
          additions: file.additions,
          deletions: file.deletions,
        }));
  return {
    ...source,
    diff,
    diffHash,
    truncated: reply.truncated,
    files,
  };
}

/** One commit, or else what is not committed and what the branch added since its base. */
export const readFalqDiffSources = Effect.fnUntraced(function* (
  client: FalqClient,
  input: ReviewDiffPreviewInput,
) {
  const { cwd, commitSha } = input;
  const ignoreWhitespace =
    input.ignoreWhitespace === true ? { ignore_whitespace: true as const } : {};
  const asked = [...(input.files ?? []), ...(input.file === undefined ? [] : [input.file])];
  const wanted = asked.length === 0 ? null : new Set(asked.map(({ path }) => path));
  if (commitSha !== undefined) {
    const [reply, { commits }] = yield* Effect.all(
      [
        client.gitDiff(cwd, { commit_sha: commitSha, ...ignoreWhitespace }),
        client.gitLog(cwd, COMMITS_LISTED),
      ],
      { concurrency: 2 },
    );
    const subject = commits.find(({ hash }) => hash.startsWith(commitSha))?.subject.trim() ?? "";
    return [
      diffSource(
        {
          id: `commit:${commitSha}`,
          kind: "commit",
          title: `Commit ${commitSha.slice(0, 7)}`,
          baseRef: `${commitSha}^`,
          headRef: commitSha,
          ...(subject === "" ? {} : { commitSubject: subject }),
        },
        reply,
        wanted,
      ),
    ];
  }
  const kind = input.sourceKind ?? asked[0]?.sourceKind;
  const workingTree =
    kind !== undefined && kind !== "working-tree"
      ? []
      : [
          diffSource(
            {
              id: "working-tree",
              kind: "working-tree",
              title: "Working tree",
              baseRef: "HEAD",
              headRef: null,
            },
            yield* client.gitDiff(cwd, ignoreWhitespace),
            wanted,
          ),
        ];
  if (kind !== undefined && kind !== "branch-range") return workingTree;
  const base = input.baseRef ?? (yield* defaultBase(client, cwd));
  if (base === undefined || base === "HEAD") return workingTree;
  return [
    ...workingTree,
    diffSource(
      {
        id: `branch-range:${base}`,
        kind: "branch-range",
        title: `Changes since ${base}`,
        baseRef: base,
        headRef: "HEAD",
      },
      yield* client.gitDiff(cwd, { base_ref: base, ...ignoreWhitespace }),
      wanted,
    ),
  ];
});

const COMMITS_LISTED = 100;
/** Fallback cap when Falq cannot resolve `baseRef` to a known commit or upstream count. */
const UNBOUNDED_COMMITS_CAP = 20;

const isCommitHashRef = (ref: string) => /^[0-9a-f]{7,40}$/i.test(ref);

const matchesCommitHash = (commitHash: string, target: string): boolean => {
  const lower = commitHash.toLowerCase();
  const wanted = target.toLowerCase();
  return (
    lower === wanted ||
    (wanted.length >= 7 && lower.startsWith(wanted)) ||
    (lower.length >= 7 && wanted.startsWith(lower))
  );
};

/**
 * The branch's own commits, newest first. Bounds against `upstream_ref` when tracked,
 * otherwise against `baseRef`'s commit hash (from a matching worktree head or SHA ref) or
 * an empty diff, and caps the fallback so unrelated base-branch history is not dumped in full.
 */
export const readFalqBranchCommits = Effect.fnUntraced(function* (
  client: FalqClient,
  cwd: string,
  baseRef: string | undefined,
) {
  const fast = yield* client
    .gitBranchCommits({
      cwd,
      ...(baseRef === undefined ? {} : { base_ref: baseRef }),
      limit: COMMITS_LISTED,
    })
    .pipe(Effect.catchTag("FalqUnsupportedError", () => Effect.succeed(null)));
  if (fast !== null) {
    return {
      commits: fast.commits.map(({ hash, subject, date }) => ({
        sha: hash,
        subject,
        committedAt: date,
      })),
      truncated: fast.commits.length >= COMMITS_LISTED,
    };
  }
  const [{ commits }, { status }] = yield* Effect.all(
    [client.gitLog(cwd, COMMITS_LISTED), readFalqUpstream(client, cwd)],
    { concurrency: 2 },
  );
  const base = baseRef ?? (yield* defaultBase(client, cwd)) ?? status?.upstream_ref;
  const toItem = ({ hash, subject, date }: (typeof commits)[number]) => ({
    sha: hash,
    subject,
    committedAt: date,
  });
  if (status?.has_upstream === true && status.upstream_ref === base) {
    return {
      commits: commits.slice(0, status.ahead).map(toItem),
      truncated: status.ahead > commits.length,
    };
  }
  if (base !== undefined) {
    let baseSha: string | undefined = isCommitHashRef(base) ? base : undefined;
    if (baseSha === undefined) {
      const { worktrees } = yield* client
        .gitWorktrees(cwd)
        .pipe(Effect.orElseSucceed(() => ({ ok: false, worktrees: [], error: "" })));
      const match = worktrees.find(
        ({ branch }) => branch === base || branch === `refs/heads/${base}`,
      );
      if (match !== undefined && match.head !== "") baseSha = match.head;
    }
    if (baseSha !== undefined) {
      const baseIndex = commits.findIndex(({ hash }) => matchesCommitHash(hash, baseSha));
      if (baseIndex >= 0) {
        return {
          commits: commits.slice(0, baseIndex).map(toItem),
          truncated: false,
        };
      }
    }
    const diff = yield* client
      .gitDiff(cwd, { base_ref: base })
      .pipe(Effect.orElseSucceed(() => null));
    if (diff !== null && diff.patch.trim() === "") {
      return { commits: [], truncated: false };
    }
  }
  return {
    commits: commits.slice(0, UNBOUNDED_COMMITS_CAP).map(toItem),
    truncated: true,
  };
});

/**
 * Both versions of a changed file. The older one is the newer with its patch taken back, since a
 * branch's base has moved on from where the branch left it. `readWorkingFile` takes a path from
 * the root of the repository.
 */
export const readFalqDiffContents = Effect.fnUntraced(function* <E>(
  client: FalqClient,
  input: ReviewDiffFileContentsInput,
  readWorkingFile: (path: string) => Effect.Effect<string, E>,
) {
  const { cwd, sourceKind, changeType, oldPath, newPath } = input;
  const targetPath = changeType === "deleted" ? oldPath : newPath;
  const refOpts = {
    ...(sourceKind === "commit" && input.headRef != null && input.headRef !== ""
      ? { commit: input.headRef }
      : {}),
    ...(sourceKind === "branch-range" && input.baseRef != null && input.baseRef !== ""
      ? { base_ref: input.baseRef }
      : {}),
    ...(sourceKind === "branch-range" && input.headRef != null && input.headRef !== ""
      ? { head_ref: input.headRef }
      : {}),
  };
  const fast = yield* client
    .gitDiffFileContents({
      cwd,
      path: targetPath,
      ...refOpts,
    })
    .pipe(Effect.catchTag("FalqUnsupportedError", () => Effect.succeed(null)));
  if (fast !== null) {
    let oldContents = fast.old_contents;
    if (
      !fast.binary &&
      oldContents === null &&
      oldPath !== "" &&
      oldPath !== targetPath &&
      changeType !== "new"
    ) {
      const oldSide = yield* client
        .gitDiffFileContents({
          cwd,
          path: oldPath,
          ...refOpts,
        })
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (oldSide !== null && oldSide.old_contents !== null) {
        oldContents = oldSide.old_contents;
      }
    }
    return { oldContents: oldContents ?? "", newContents: fast.new_contents ?? "" };
  }
  const atRef = Effect.fnUntraced(function* (ref: string, path: string) {
    const file = yield* client.gitFileAtRef(cwd, ref, path);
    if (file.ok) return file.content;
    return yield* falqRejection(file.error === "" ? `'${ref}' has no '${path}'.` : file.error);
  });
  if (changeType === "deleted") {
    const ref = sourceKind === "working-tree" ? "HEAD" : (input.baseRef ?? "HEAD");
    return { oldContents: yield* atRef(ref, oldPath), newContents: "" };
  }
  const newContents =
    sourceKind === "working-tree"
      ? yield* readWorkingFile(newPath)
      : yield* atRef(input.headRef ?? "HEAD", newPath);
  if (changeType === "new") return { oldContents: "", newContents };
  if (sourceKind === "working-tree") {
    return { oldContents: yield* atRef("HEAD", oldPath), newContents };
  }
  const { patch } = yield* client.gitDiff(
    cwd,
    sourceKind === "commit"
      ? { commit_sha: input.headRef ?? "HEAD" }
      : { base_ref: input.baseRef ?? "HEAD" },
  );
  return {
    oldContents: revertFalqPatch(falqFilePatch(patch, new Set([newPath])), newContents),
    newContents,
  };
});

/** Falq's git answers as the status, branch and review shapes the app renders. */
import type { VcsRef, VcsStatusLocalResult, VcsStatusRemoteResult } from "@t3tools/contracts/git";
import type {
  ReviewDiffFileContentsInput,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import * as Effect from "effect/Effect";

import type { FalqClient } from "./client.ts";
import { falqRejection, type FalqRequestError } from "./errors.ts";
import { type FalqPatchFile, falqFilePatch, readFalqPatch, revertFalqPatch } from "./patch.ts";
import type { FalqGitUpstream } from "./wire.ts";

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

export const readFalqVcsStatus = Effect.fnUntraced(function* (
  client: FalqClient,
  cwd: string,
): Effect.fn.Return<FalqVcsStatus, FalqRequestError> {
  const { ok, summary } = yield* client.gitStatus(cwd);
  if (!ok || summary == null) return NOT_A_REPOSITORY;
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

/** The folder's branches, local ones first. A remote one that is also local is told by the local. */
export const readFalqRefs = Effect.fnUntraced(function* (client: FalqClient, cwd: string) {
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
  return { local, remote, hasPrimaryRemote: upstream.status?.has_primary_remote ?? false };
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

function diffSource(
  source: Pick<ReviewDiffPreviewSource, "id" | "kind" | "title" | "baseRef" | "headRef"> & {
    readonly commitSubject?: string;
  },
  reply: { readonly patch: string; readonly truncated: boolean },
  wanted: ReadonlySet<string> | null,
): ReviewDiffPreviewSource {
  const diff = wanted === null ? reply.patch : falqFilePatch(reply.patch, wanted);
  return {
    ...source,
    diff,
    diffHash: hashText(diff),
    truncated: reply.truncated,
    files: readFalqPatch(diff).map((file) => ({
      path: file.path,
      previousPath: file.previousPath,
      changeType: CHANGE_TYPES[file.change],
      additions: file.additions,
      deletions: file.deletions,
    })),
  };
}

/** One commit, or else what is not committed and what the branch added since its base. */
export const readFalqDiffSources = Effect.fnUntraced(function* (
  client: FalqClient,
  input: ReviewDiffPreviewInput,
) {
  const { cwd, commitSha } = input;
  const asked = [...(input.files ?? []), ...(input.file === undefined ? [] : [input.file])];
  const wanted = asked.length === 0 ? null : new Set(asked.map(({ path }) => path));
  if (commitSha !== undefined) {
    const [reply, { commits }] = yield* Effect.all(
      [client.gitDiff(cwd, { commit_sha: commitSha }), client.gitLog(cwd, COMMITS_LISTED)],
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
            yield* client.gitDiff(cwd),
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
      yield* client.gitDiff(cwd, { base_ref: base }),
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

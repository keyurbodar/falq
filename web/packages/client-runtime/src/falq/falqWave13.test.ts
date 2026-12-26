import { afterEach, describe, expect, it } from "@effect/vitest";
import { ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { falqDescriptor, falqThreadWorktreePath } from "./mapping.ts";
import { falqEnvironments } from "./registry.ts";
import { FalqStore } from "./store.ts";
import {
  FalqTestServer,
  projectRow,
  threadRow,
  turnEnd,
  turnItem,
} from "./falqTestServer.ts";
import {
  connect,
  dispatch,
  driverLayer,
  eventually,
  followShell,
  followThread,
  T1,
  turnRow,
} from "./falqTestSession.ts";
import type {
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";

function shellRow(
  items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
  id: string,
): OrchestrationV2ThreadShell | undefined {
  let found: OrchestrationV2ThreadShell | undefined;
  for (const item of items) {
    if (item.kind === "snapshot") {
      found = item.snapshot.threads.find((t) => t.id === id);
    } else if (item.kind === "thread.updated" && item.thread.id === id) {
      found = item.thread;
    } else if (item.kind === "thread.removed" && item.threadId === id) {
      found = undefined;
    }
  }
  return found;
}

function shellProjects(
  items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
): ReadonlyArray<OrchestrationProjectShell> {
  let projects: ReadonlyArray<OrchestrationProjectShell> = [];
  for (const item of items) {
    if (item.kind === "snapshot") projects = item.snapshot.projects;
  }
  return projects;
}

afterEach(() => {
  falqEnvironments.clear();
});

const P1 = ProjectId.make("p1");

describe("Wave 13 state-transition & badge fixes", () => {
  it.live("does not resurrect Done or jump sidebar when loading historical turns of a read thread", () => {
    const server = new FalqTestServer();
    server.threads = [
      threadRow("t1", {
        unread: false,
        updated_at: 10_000,
        last_visited_at_ms: 10_500,
        last_run_id: "turn:t1:old",
        last_run_status: "completed",
        last_run_requested_at_ms: 9_000,
        last_run_completed_at_ms: 10_000,
      }),
    ];
    server.timeline.set("t1", [
      turnItem("turn:t1:old", "user", "hello", { created_at: 9_000 }),
      turnEnd("turn:t1:old", "world", "done", { created_at: 10_000 }),
    ]);
    return Effect.gen(function* () {
      const { session } = yield* connect;
      yield* session.ready;
      const shell = yield* followShell(session);
      yield* eventually(() => {
        const before = shellRow(shell.items, "t1");
        expect(before?.status).toBe("completed");
        expect(DateTime.toEpochMillis(before!.lastVisitedAt!)).toBeGreaterThanOrEqual(10_500);
      });

      // Opening the thread loads its historical turn — must NOT backdate lastVisitedAt!
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.runs()).toEqual(["completed"]));
      const after = shellRow(shell.items, "t1");
      expect(DateTime.toEpochMillis(after!.lastVisitedAt!)).toBeGreaterThanOrEqual(10_500);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("persists last_visited_at_ms and clears expired snooze on thread.visit even when already read", () => {
    const server = new FalqTestServer();
    server.threads = [
      threadRow("t1", {
        unread: false,
        snoozed_until_ms: 5_000,
        updated_at: 4_000,
      }),
    ];
    const patches: Array<Record<string, unknown>> = [];
    server.on("PATCH /api/v1/threads/t1", ({ body }) => {
      patches.push(body as Record<string, unknown>);
      server.threads[0] = { ...server.threads[0]!, ...(body as object) };
      return { ok: true, thread: server.threads[0] };
    });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      yield* dispatch(session, {
        type: "thread.visit",
        threadId: T1,
        visitedAt: new Date(12_000).toISOString(),
      });
      expect(patches).toEqual([
        {
          last_visited_at_ms: 12_000,
          unread: false,
          snoozed_until_ms: 0,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("hydrates pending approval and user_input (userOnly) from bootstrap and clears on request_resolved even when closed", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1"), threadRow("t2")];
    server.pending = [
      turnRow("turn:t1:a", { thread_id: "t1", pending_call_id: "call-approve" }),
      turnRow("turn:t2:q", { thread_id: "t2", pending_call_id: "call-ask" }),
    ];
    server.cards = [
      {
        thread_id: "t1",
        turn_id: "turn:t1:a",
        call_id: "call-approve",
        kind: "approval",
        payload_json: JSON.stringify({ tool: "bash", args_json: "{}" }),
        created_at: 3_000,
      } as never,
      {
        thread_id: "t2",
        turn_id: "turn:t2:q",
        call_id: "call-ask",
        kind: "question",
        payload_json: JSON.stringify({ question: "Which?", options: ["A", "B"] }),
        created_at: 3_100,
      } as never,
    ];
    return Effect.gen(function* () {
      const { session } = yield* connect;
      yield* session.ready;
      const shell = yield* followShell(session);
      yield* eventually(() => {
        expect(shellRow(shell.items, "t1")?.status).toBe("waiting");
        expect(shellRow(shell.items, "t1")?.pendingRuntimeRequest).toMatchObject({
          id: "call-approve",
          kind: "command",
        });
        expect(shellRow(shell.items, "t2")?.status).toBe("waiting");
        expect(shellRow(shell.items, "t2")?.pendingRuntimeRequest).toMatchObject({
          id: "call-ask",
          kind: "user_input",
          userOnly: true,
        });
      });

      // Resolve via WS while model is closed -> clears pendingRuntimeRequest & resumes running.
      server.publish("app:events", "request_resolved", {
        thread_id: "t1",
        turn_id: "turn:t1:a",
        call_id: "call-approve",
        kind: "approval",
      });
      yield* eventually(() => {
        expect(shellRow(shell.items, "t1")?.pendingRuntimeRequest).toBeNull();
        expect(shellRow(shell.items, "t1")?.status).toBe("running");
      });

      // Respond via command while model is closed -> also clears pendingRuntimeRequest!
      server.on("POST /api/v1/threads/t2/answer", () => ({ ok: true }));
      yield* dispatch(session, {
        type: "runtime-request.respond",
        threadId: ThreadId.make("t2"),
        requestId: RuntimeRequestId.make("call-ask"),
        answers: { answer: "A" },
      });
      yield* eventually(() => {
        expect(shellRow(shell.items, "t2")?.pendingRuntimeRequest).toBeNull();
        expect(shellRow(shell.items, "t2")?.status).toBe("running");
      });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("wires turn_finished -> turnEnded, server completed_at, and proposed_plan", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1", { interaction_mode: "plan" })];
    server.pending = [turnRow("turn:t1:plan1", { thread_id: "t1", prompt: "plan it" })];
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const shell = yield* followShell(session);
      const thread = yield* followThread(session);
      yield* eventually(() => expect(thread.runs()).toEqual(["running"]));

      server.publish("thread:t1", "text_delta", { text: "## Plan\n1. Ship it" });
      server.publish("thread:t1", "turn_finished", { steps: 1, input_tokens: 10, output_tokens: 5 });
      yield* eventually(() => {
        expect(thread.projection()?.providerTurns.at(-1)?.status).toBe("completed");
      });

      server.publish("thread:t1", "turn_settled", {
        turn_id: "turn:t1:plan1",
        thread_id: "t1",
        phase: "done",
        text: "## Plan\n1. Ship it",
        error: "",
        completed_at: 77_777,
        has_proposed_plan: true,
      });
      server.publish("app:events", "turn_settled", {
        turn_id: "turn:t1:plan1",
        thread_id: "t1",
        phase: "done",
        text: "## Plan\n1. Ship it",
        error: "",
        completed_at: 77_777,
        has_proposed_plan: true,
      });
      yield* eventually(() => {
        expect(shellRow(shell.items, "t1")?.hasActionableProposedPlan).toBe(true);
        expect(DateTime.toEpochMillis(shellRow(shell.items, "t1")!.latestRunCompletedAt!)).toBe(77_777);
        const planItem = thread
          .projection()
          ?.turnItems.find((item) => item.type === "proposed_plan");
        expect(planItem).toBeDefined();
        expect(planItem?.type === "proposed_plan" ? planItem.markdown : "").toBe(
          "## Plan\n1. Ship it",
        );
      });
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("wires blockedOnThreadWait and pendingBackgroundTasks for Waiting state", () => {
    const server = new FalqTestServer();
    server.subagents = [
      {
        task_id: "child-1",
        parent_thread_id: "t1",
        prompt: "run checks",
        status: "running",
        harness: "adk",
        model: "",
        title: "Checks",
      },
    ];
    server.on("GET /api/v1/bootstrap", () => ({
      epoch: server.epoch,
      server_time_ms: 5_000,
      sequence: 0,
      projects: server.projects,
      threads: server.threads,
      subagents: server.subagents,
      waiting_thread_ids: ["t1"],
      machines: [],
      models: [],
      harnesses: [{ id: "adk", driver: "builtin", binary: "", installed: true, path: "" }],
      commands: [],
    }));
    server.timeline.set("t1", [
      turnItem("turn:t1:1", "user", "delegate"),
      turnEnd("turn:t1:1", "delegated"),
    ]);
    return Effect.gen(function* () {
      const { session } = yield* connect;
      yield* session.ready;
      const shell = yield* followShell(session);
      yield* eventually(() => {
        expect(shellRow(shell.items, "t1")?.blockedOnThreadWait).toBe(true);
        expect(shellRow(shell.items, "t1")?.pendingBackgroundTasks).toMatchObject([
          { kind: "subagent", taskId: "child-1", childThreadId: "child-1", description: "Checks" },
        ]);
      });

      const thread = yield* followThread(session);
      yield* eventually(() => {
        expect(thread.projection()?.providerThreads[0]?.pendingBackgroundTasks).toMatchObject([
          { kind: "subagent", taskId: "child-1" },
        ]);
      });

      server.publish("app:events", "thread_wait_changed", { thread_id: "t1", waiting: false });
      yield* eventually(() => expect(shellRow(shell.items, "t1")?.blockedOnThreadWait).toBeUndefined());
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });
});

describe("Wave 13 fast reload, browse dedup, and warm resume", () => {
  it.live("honors afterSequence on subscribeShell without re-emitting a full snapshot", () => {
    const server = new FalqTestServer();
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const first = yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(
        Stream.take(2),
        Stream.runCollect,
      );
      expect(first[0]?.kind).toBe("snapshot");
      expect(first[1]?.kind).toBe("synchronized");
      const snap = first[0]!.kind === "snapshot" ? first[0]!.snapshot : null;

      // Resuming at the exact snapshotSequence & eventLogId emits ONLY synchronized!
      const resumed = yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
        afterSequence: snap!.snapshotSequence,
        eventLogId: snap!.eventLogId!,
      }).pipe(Stream.take(1), Stream.runCollect);
      expect(resumed).toEqual([{ kind: "synchronized", eventLogId: snap!.eventLogId }]);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("deduplicates concurrent /api/v1/fs/browse requests for sibling paths", () => {
    const server = new FalqTestServer();
    let browseCalls = 0;
    server.on("GET /api/v1/fs/browse", () => {
      browseCalls += 1;
      return {
        path: "/tmp",
        parent: "/",
        entries: [
          { name: "a.txt", path: "/tmp/a.txt", kind: "file", is_git_repo: false },
          { name: "b.txt", path: "/tmp/b.txt", kind: "file", is_git_repo: false },
          { name: "c.txt", path: "/tmp/c.txt", kind: "file", is_git_repo: false },
        ],
        truncated: false,
      };
    });
    return Effect.gen(function* () {
      const { session } = yield* connect;
      const result = yield* session.client[WS_METHODS.filesystemGetMetadata]({
        paths: ["/tmp/a.txt", "/tmp/b.txt", "/tmp/c.txt"],
      });
      expect(result.entries).toEqual([{ kind: "file" }, { kind: "file" }, { kind: "file" }]);
      expect(browseCalls).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });
});

describe("Wave 13 pure-Blood Git, PRs, Terminals, Local Servers, and Scratch", () => {
  it.live("consumes rich Git status and 0ms inline vcs_status_changed without extra HTTP calls", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/bootstrap", () => ({
      epoch: server.epoch,
      server_time_ms: 5_000,
      sequence: 0,
      projects: server.projects,
      project_identities: {
        p1: {
          canonical_key: "github.com/acme/repo",
          provider: "github",
          host: "github.com",
          owner: "acme",
          name: "repo",
          web_url: "https://github.com/acme/repo",
        },
      },
      threads: server.threads,
      machines: [],
      models: [],
      harnesses: [{ id: "adk", driver: "builtin", binary: "", installed: true, path: "" }],
      commands: [],
    }));
    server.on("POST /api/v1/git/status", () => ({
      ok: true,
      cwd: "/repo",
      repo_root: "/repo",
      branch: "feat/w13",
      detached: false,
      head_oid: "abc1234",
      is_default_ref: false,
      has_primary_remote: true,
      provider_kind: "github",
      provider_name: "GitHub",
      provider_base_url: "https://github.com",
      upstream_ref: "origin/feat/w13",
      has_upstream: true,
      ahead: 2,
      behind: 0,
      ahead_of_default: 3,
      insertions: 10,
      deletions: 2,
      files_digest: "dig1",
      files: [{ path: "a.ts", insertions: 10, deletions: 2, staged: false, unstaged: true }],
      branch_changes: { base_ref: "main", insertions: 20, deletions: 4 },
      refs_revision: 5,
      pr: {
        number: 42,
        title: "Wave 13",
        url: "https://github.com/acme/repo/pull/42",
        base_ref: "main",
        head_ref: "feat/w13",
        state: "open",
        is_draft: false,
        updated_at: "2026-12-25T10:00:00Z",
      },
    }));
    server.on("POST /api/v1/git/refs", () => ({
      ok: true,
      refs: [
        {
          name: "feat/w13",
          is_current: true,
          is_remote: false,
          is_default: false,
          upstream_ref: "origin/feat/w13",
          worktree_path: "/repo",
          is_at_repo_root: true,
        },
        {
          name: "main",
          is_current: false,
          is_remote: false,
          is_default: true,
          upstream_ref: "",
          worktree_path: "",
          is_at_repo_root: true,
        },
      ],
    }));
    server.on("POST /api/v1/git/branch-commits", () => ({
      ok: true,
      merge_base: "0000000",
      commits: [{ hash: "abc1234", author: "dev", date: "2026-12-25T10:00:00Z", subject: "ship" }],
    }));

    return Effect.gen(function* () {
      const { session } = yield* connect;
      yield* session.ready;
      const shell = yield* followShell(session);
      yield* eventually(() => {
        expect(
          shellProjects(shell.items).find((p) => p.id === "p1")?.repositoryIdentity?.canonicalKey,
        ).toBe("github.com/acme/repo");
      });

      const events = yield* Queue.unbounded<unknown>();
      yield* session.client[WS_METHODS.subscribeVcsStatus]({ cwd: "/repo" }).pipe(
        Stream.runForEach((e) => Queue.offer(events, e)),
        Effect.forkScoped,
      );
      const snap = (yield* Queue.take(events)) as {
        _tag: string;
        local: { refName: string; filesDigest?: string };
        remote: { aheadCount: number; pr: { number: number } | null };
      };
      expect(snap._tag).toBe("snapshot");
      expect(snap.local.refName).toBe("feat/w13");
      expect(snap.remote.aheadCount).toBe(2);
      expect(snap.remote.pr?.number).toBe(42);
      expect(server.requested("POST /api/v1/git/diff")).toHaveLength(0);
      expect(server.requested("POST /api/v1/git/upstream")).toHaveLength(0);

      // Push inline rich vcs_status_changed -> 0 additional HTTP status calls!
      const statusBefore = server.requested("POST /api/v1/git/status").length;
      server.publish("app:events", "vcs_status_changed", {
        project_id: "p1",
        cwd: "/repo",
        repo_root: "/repo",
        branch: "feat/w13",
        head_oid: "def5678",
        has_primary_remote: true,
        has_upstream: true,
        ahead: 3,
        behind: 0,
        insertions: 15,
        deletions: 2,
        files_digest: "dig2",
        files: [{ path: "a.ts", insertions: 15, deletions: 2 }],
        refs_revision: 6,
      });
      const localUpd = (yield* Queue.take(events)) as { _tag: string };
      expect(localUpd._tag).toBe("localUpdated");
      expect(server.requested("POST /api/v1/git/status").length).toBe(statusBefore);

      const refs = yield* session.client[WS_METHODS.vcsListRefs]({ cwd: "/repo" });
      expect(refs.refs.map((r) => r.name)).toEqual(["feat/w13", "main"]);
      expect(server.requested("POST /api/v1/git/refs")).toHaveLength(1);

      const commits = yield* session.client[WS_METHODS.reviewGetBranchCommits]({
        cwd: "/repo",
        baseRef: "main",
      });
      expect(commits.commits).toEqual([
        { sha: "abc1234", subject: "ship", committedAt: "2026-12-25T10:00:00Z" },
      ]);
      expect(server.requested("POST /api/v1/git/branch-commits")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("wires PR RPCs, thread PR link commands, and live pull_request_refreshed", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/threads/t1/pull-requests/link", () => ({
      ok: true,
      links: [
        {
          thread_id: "t1",
          host: "github.com",
          repository: "acme/repo",
          number: 7,
          url: "https://github.com/acme/repo/pull/7",
          source: "manual",
          linked_at: "2026-12-25T10:00:00Z",
        },
      ],
    }));
    server.on("POST /api/v1/pull-requests/diff-file-contents", () => ({
      ok: true,
      old_contents: "old",
      new_contents: "new",
    }));
    server.on("POST /api/v1/git/pr/resolve", () => ({
      ok: true,
      pull_request: {
        number: 7,
        title: "Fix it",
        url: "https://github.com/acme/repo/pull/7",
        base_ref: "main",
        head_ref: "fix/it",
        state: "open",
        is_draft: false,
        host: "github.com",
        repository: "acme/repo",
      },
    }));
    return Effect.gen(function* () {
      const { session } = yield* connect;
      yield* session.ready;
      const shell = yield* followShell(session);

      yield* dispatch(session, {
        type: "thread.pull-request.link",
        threadId: T1,
        host: "github.com",
        repository: "acme/repo",
        number: 7,
        url: "https://github.com/acme/repo/pull/7",
        source: "manual",
      });
      yield* eventually(() => {
        expect(shellRow(shell.items, "t1")?.pullRequests).toMatchObject([
          { host: "github.com", repository: "acme/repo", number: 7 },
        ]);
      });

      const contents = yield* session.client[WS_METHODS.pullRequestsDiffFileContents]({
        projectId: P1,
        repository: "acme/repo",
        number: 7,
        changeType: "change",
        oldPath: "a.ts",
        newPath: "a.ts",
      });
      expect(contents).toEqual({ oldContents: "old", newContents: "new" });

      const resolved = yield* session.client[WS_METHODS.gitResolvePullRequest]({
        cwd: "/repo",
        reference: "#7",
      });
      expect(resolved.pullRequest.number).toBe(7);

      const refreshes = yield* Queue.unbounded<unknown>();
      yield* session.client[WS_METHODS.pullRequestsSubscribeRefreshes]({ scoped: true }).pipe(
        Stream.runForEach((sig) => Queue.offer(refreshes, sig)),
        Effect.forkScoped,
      );
      yield* Effect.sleep("10 millis");
      server.publish("app:events", "pull_request_refreshed", {
        host: "github.com",
        repository: "acme/repo",
        number: 7,
        kind: "mutation",
        thread_ids: ["t1"],
      });
      const signal = (yield* Queue.take(refreshes)) as { revision: number; reason?: string };
      expect(signal.revision).toBe(1);
      expect(signal.reason).toBe("mutation");
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it.live("wires instant terminal labels/exit codes, local server discovery, thread groups default ON, and scratch projects", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/bootstrap", () => ({
      epoch: server.epoch,
      server_time_ms: 5_000,
      sequence: 0,
      projects: server.projects,
      threads: server.threads,
      terminals: [
        {
          id: "t1--1",
          cwd: "/repo",
          rows: 30,
          cols: 100,
          pid: 4242,
          has_running_subprocess: true,
          label: "bun dev",
          status: "running",
        },
      ],
      local_servers: [
        {
          host: "127.0.0.1",
          port: 3000,
          url: "http://127.0.0.1:3000",
          process_name: "bun",
          pid: 4242,
          terminal_id: "t1--1",
          thread_id: "t1",
          source: "terminal",
        },
      ],
      machines: [],
      models: [],
      harnesses: [{ id: "adk", driver: "builtin", binary: "", installed: true, path: "" }],
      commands: [],
    }));
    server.on("POST /api/v1/local-servers/stop", () => ({
      ok: false,
      reason: "shared-group",
    }));
    server.on("POST /api/v1/projects/from-thread", () => ({
      ok: true,
      project: projectRow("p-promoted", { name: "Promoted", cwd: "/scratch/t1" }),
    }));
    return Effect.gen(function* () {
      const { session } = yield* connect;
      yield* session.ready;

      // Thread groups default ON
      const cfg = yield* session.client[WS_METHODS.serverGetConfig]({});
      expect(cfg.settings.threadGroupsEnabled).toBe(true);

      // Scratch thread worktree path
      const scratchProj = { ...projectRow("scratch", { cwd: "/scratch" }), default_harness: "" };
      expect(falqThreadWorktreePath({ cwd: "/scratch/t1" }, scratchProj)).toBe("/scratch/t1");
      expect(falqThreadWorktreePath({ cwd: "/scratch" }, scratchProj)).toBeNull();

      // projects.createFromThread
      const promoted = yield* session.client[WS_METHODS.projectsCreateFromThread]({
        threadId: T1,
      });
      expect(promoted.projectId).toBe("p-promoted");

      // Terminal metadata seeded from bootstrap (no GET /api/v1/terminals!) + live exit code
      const termEvents = yield* Queue.unbounded<unknown>();
      yield* session.client[WS_METHODS.subscribeTerminalMetadata]({}).pipe(
        Stream.runForEach((e) => Queue.offer(termEvents, e)),
        Effect.forkScoped,
      );
      const snap = (yield* Queue.take(termEvents)) as {
        type: string;
        terminals: Array<{ label: string; hasRunningSubprocess: boolean }>;
      };
      expect(snap.type).toBe("snapshot");
      expect(snap.terminals[0]).toMatchObject({ label: "bun dev", hasRunningSubprocess: true });
      expect(server.requested("GET /api/v1/terminals")).toHaveLength(0);

      server.publish("app:events", "terminal_updated", {
        terminal_id: "t1--1",
        kind: "exited",
        cwd: "/repo",
        exit_code: 137,
        exit_signal: "SIGKILL",
      });
      const exited = (yield* Queue.take(termEvents)) as {
        type: string;
        terminal: { status: string; exitCode: number | null; exitSignal: number | null };
      };
      expect(exited.type).toBe("upsert");
      expect(exited.terminal).toMatchObject({ status: "exited", exitCode: 137, exitSignal: 9 });

      // Local servers seeded from bootstrap + stop error mapping
      const serverEvents = yield* Queue.unbounded<unknown>();
      yield* session.client[WS_METHODS.subscribeDiscoveredLocalServers]({}).pipe(
        Stream.runForEach((e) => Queue.offer(serverEvents, e)),
        Effect.forkScoped,
      );
      const initialServers = (yield* Queue.take(serverEvents)) as {
        servers: Array<{ port: number; processName: string | null }>;
      };
      expect(initialServers.servers[0]).toMatchObject({ port: 3000, processName: "bun" });

      const stopErr = yield* Effect.flip(
        session.client[WS_METHODS.previewStopLocalServer]({ pid: 4242, port: 3000 }),
      );
      expect(stopErr._tag).toBe("PreviewStopLocalServerError");
      expect("reason" in stopErr ? stopErr.reason : "").toBe("shared-group");
    }).pipe(Effect.scoped, Effect.provide(driverLayer(server)));
  });

  it("advertises all Wave 13 capabilities on falqDescriptor and supports live lineage/PR on thread_updated", () => {
    const desc = falqDescriptor("http://127.0.0.1:4200", {
      status: "ok",
      engine: "blood",
      version: "0.1.0",
    });
    expect(desc.capabilities).toMatchObject({
      repositoryIdentity: true,
      reviewFileGroups: true,
      shellThreadFamilies: true,
      pullRequests: true,
      pullRequestChecks: true,
      threadPullRequests: true,
      threadPullRequestLinking: true,
      threadPullRequestWatch: true,
      linkedThreadRefreshes: true,
      localServerStop: true,
      threadProjectFromScratch: true,
    });

    const store = new FalqStore(desc, () => 10_000);
    store.applyEvent(
      {
        event: "thread_updated",
        data: {
          thread: threadRow("side-1"),
          lineage: {
            thread_id: "side-1",
            parent_thread_id: "t1",
            root_thread_id: "t1",
            relationship: "fork",
            is_side_chat: true,
            forked_from_turn_id: "",
            worktree_path: "",
            worktree_branch: "",
          },
          pull_requests: [
            {
              thread_id: "side-1",
              host: "github.com",
              repository: "acme/repo",
              number: 99,
              url: "https://github.com/acme/repo/pull/99",
              repository_web_url: "",
              source: "agent",
              review_target: false,
              linked_at: "2026-12-25T10:00:00Z",
              linked_at_ms: 0,
            },
          ],
        },
      },
      { epoch: "e1", offset: 1 },
    );
    const shell = store.threadShell(store.thread("side-1")!);
    expect(shell.lineage.sideChat).toBe(true);
    expect(shell.lineage.parentThreadId).toBe("t1");
    expect(shell.pullRequests?.[0]?.number).toBe(99);
  });
});

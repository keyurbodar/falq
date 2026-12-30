/** The setup script of a new worktree, which Falq runs in a terminal of its own. */
import { ThreadId } from "@falq/contracts/baseSchemas";
import { WS_METHODS } from "@falq/contracts/rpc";
import type { WorktreeSetupSnapshot, WorktreeSetupStage } from "@falq/contracts/worktreeSetup";
import * as Effect from "effect/Effect";

import type { FalqClient } from "./client.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";
import type { FalqWorktreeSetupState } from "./thread.ts";

const PHASES: Readonly<Record<string, WorktreeSetupSnapshot["phase"]>> = { completed: "done", ready: "done", done: "done", failed: "failed", cancelled: "cancelled" };
const STAGE_STATUS = { running: "running", done: "done", failed: "failed", cancelled: "skipped" } as const satisfies Record<WorktreeSetupSnapshot["phase"], WorktreeSetupStage["status"]>;

const tailOf = (output: string): ReadonlyArray<string> =>
  output
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g, "")
    .split("\n")
    .map((l) => l.replace(/\r+$/, "").split("\r").at(-1)?.trimEnd() ?? "")
    .filter(Boolean)
    .slice(-20)
    .map((l) => l.slice(0, 400));

export function falqWorktreeSetupSnapshot(store: FalqStore, threadId: string, state: FalqWorktreeSetupState): WorktreeSetupSnapshot {
  const phase = PHASES[state.status] ?? "running";
  const startedAt = new Date(state.startedAtMs).toISOString();
  const endedAt = phase === "running" ? null : new Date(state.updatedAtMs).toISOString();
  const row = store.thread(threadId);
  const script = (store.project(state.projectId) ?? (row ? store.projectOf(row) : undefined))?.setup_script.trim();
  const stage = (id: WorktreeSetupStage["id"], status: WorktreeSetupStage["status"], fields: Partial<WorktreeSetupStage> = {}): WorktreeSetupStage => ({
    id, status, startedAt, endedAt: startedAt, percent: null, detail: null, tail: [], ...fields,
  });
  return {
    threadId: ThreadId.make(threadId), phase, startedAt, endedAt, branch: null, baseRef: null,
    worktreePath: state.worktreePath.trim() || null, setupScript: null,
    stages: [
      stage("checkout", "done"),
      stage("setup-script", STAGE_STATUS[phase], { endedAt, detail: script?.split("\n")[0]?.slice(0, 200) || null, tail: tailOf(state.output) }),
    ],
    error: phase === "failed" ? (state.error.trim() || "The setup script failed.").slice(0, 1_000) : null,
    sequence: state.sequence,
    attemptId: `${state.terminalId || "setup"}:${state.startedAtMs}`,
  };
}

export function worktreeSetupHandlers({ client, store }: { readonly client: FalqClient; readonly store: FalqStore }): Handlers {
  return {
    [WS_METHODS.subscribeWorktreeSetup]: ({ threadId }) =>
      listening((emit) => {
        const show = () => { const s = store.worktreeSetup(threadId); emit(s ? falqWorktreeSetupSnapshot(store, threadId, s) : null); };
        show();
        return store.listenWorktreeSetup((s) => { if (store.worktreeSetup(threadId) === s) show(); });
      }),
    [WS_METHODS.worktreeSetupCancel]: ({ threadId }) =>
      Effect.suspend(() => {
        const s = store.worktreeSetup(threadId);
        if (!s || !s.terminalId || PHASES[s.status] !== undefined) return Effect.succeed({ cancelled: false });
        return client.closeTerminal(s.terminalId).pipe(
          Effect.map(() => { store.cancelWorktreeSetup(s); return { cancelled: true }; }),
          Effect.catchIf((e) => e.status === 404 || e.code === "rejected", () => Effect.succeed({ cancelled: false })),
        );
      }),
  };
}

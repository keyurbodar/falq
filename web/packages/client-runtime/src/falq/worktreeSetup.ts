/** The setup script of a new worktree, which Falq runs in a terminal of its own. */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { WorktreeSetupSnapshot, WorktreeSetupStage } from "@t3tools/contracts/worktreeSetup";
import * as Effect from "effect/Effect";

import type { FalqClient } from "./client.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";
import type { FalqWorktreeSetupState } from "./thread.ts";

const TAIL_LINES = 20;
const MAX_LINE_CHARS = 400;
const MAX_ERROR_CHARS = 1_000;
const MAX_DETAIL_CHARS = 200;

const PHASES: Readonly<Record<string, WorktreeSetupSnapshot["phase"]>> = {
  completed: "done",
  ready: "done",
  done: "done",
  failed: "failed",
  cancelled: "cancelled",
};
const STAGE_STATUS = {
  running: "running",
  done: "done",
  failed: "failed",
  cancelled: "skipped",
} as const satisfies Record<WorktreeSetupSnapshot["phase"], WorktreeSetupStage["status"]>;

/** Terminal output as plain lines, each as it last looked. */
function tailOf(output: string): ReadonlyArray<string> {
  return (
    output
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g, "")
      .split("\n")
      .map((line) => line.replace(/\r+$/, "").split("\r").at(-1)?.trimEnd() ?? "")
      .filter((line) => line !== "")
      .slice(-TAIL_LINES)
      .map((line) => line.slice(0, MAX_LINE_CHARS))
  );
}

export function falqWorktreeSetupSnapshot(
  store: FalqStore,
  threadId: string,
  state: FalqWorktreeSetupState,
): WorktreeSetupSnapshot {
  const phase = PHASES[state.status] ?? "running";
  const startedAt = new Date(state.startedAtMs).toISOString();
  const endedAt = phase === "running" ? null : new Date(state.updatedAtMs).toISOString();
  const row = store.thread(threadId);
  const script = (
    store.project(state.projectId) ?? (row === undefined ? undefined : store.projectOf(row))
  )?.setup_script.trim();
  const stage = (
    id: WorktreeSetupStage["id"],
    status: WorktreeSetupStage["status"],
    fields: Partial<WorktreeSetupStage> = {},
  ): WorktreeSetupStage => ({
    id,
    status,
    startedAt,
    endedAt: startedAt,
    percent: null,
    detail: null,
    tail: [],
    ...fields,
  });
  return {
    threadId: ThreadId.make(threadId),
    phase,
    startedAt,
    endedAt,
    branch: null,
    baseRef: null,
    worktreePath: state.worktreePath.trim() || null,
    // Its terminal is none the app can open by the ids it uses.
    setupScript: null,
    stages: [
      // Falq runs the script only once the worktree is there.
      stage("checkout", "done"),
      stage("setup-script", STAGE_STATUS[phase], {
        endedAt,
        detail: script?.split("\n")[0]?.slice(0, MAX_DETAIL_CHARS) || null,
        tail: tailOf(state.output),
      }),
    ],
    error:
      phase === "failed"
        ? (state.error.trim() || "The setup script failed.").slice(0, MAX_ERROR_CHARS)
        : null,
    sequence: state.sequence,
    attemptId: `${state.terminalId || "setup"}:${state.startedAtMs}`,
  };
}

export function worktreeSetupHandlers({
  client,
  store,
}: {
  readonly client: FalqClient;
  readonly store: FalqStore;
}): Handlers {
  return {
    [WS_METHODS.subscribeWorktreeSetup]: ({ threadId }) =>
      listening((emit) => {
        const show = () => {
          const state = store.worktreeSetup(threadId);
          emit(state === undefined ? null : falqWorktreeSetupSnapshot(store, threadId, state));
        };
        show();
        return store.listenWorktreeSetup((state) => {
          if (store.worktreeSetup(threadId) === state) show();
        });
      }),
    [WS_METHODS.worktreeSetupCancel]: ({ threadId }) =>
      Effect.suspend(() => {
        const state = store.worktreeSetup(threadId);
        if (state === undefined || state.terminalId === "" || PHASES[state.status] !== undefined) {
          return Effect.succeed({ cancelled: false });
        }
        return client.closeTerminal(state.terminalId).pipe(
          Effect.map(() => {
            store.cancelWorktreeSetup(state);
            return { cancelled: true };
          }),
          // The script ended just before.
          Effect.catchIf(
            (error) => error.status === 404 || error.code === "rejected",
            () => Effect.succeed({ cancelled: false }),
          ),
        );
      }),
  };
}

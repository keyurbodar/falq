/** Repositories Falq is cloning, as the projects they become. */
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot, ProjectCloneStartInput } from "@t3tools/contracts/projectClone";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";

import type { FalqClient } from "./client.ts";
import { falqRejection, FalqUnsupportedError } from "./errors.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";
import type { FalqEvent, FalqProject } from "./wire.ts";

const PHASES: Readonly<Record<string, ProjectCloneSnapshot["phase"]>> = {
  completed: "done",
  failed: "failed",
  cancelled: "cancelled",
};
const MAX_ERROR_CHARS = 1_000;

/** One clone, by the project id the app chose for it. */
export interface FalqClone {
  readonly id: string;
  readonly title: string;
  /** As it was asked for, which a retry repeats. */
  readonly url: string;
  readonly snapshot: ProjectCloneSnapshot;
}

type Progress = Extract<FalqEvent, { event: "project_clone_progress" }>["data"];

const HOSTS: Readonly<Record<string, string>> = {
  github: "github.com",
  gitlab: "gitlab.com",
  bitbucket: "bitbucket.org",
};

export function falqCloneUrl(input: ProjectCloneStartInput): string | null {
  if (input.remoteUrl !== undefined) return input.remoteUrl;
  const host = HOSTS[input.provider ?? "github"];
  if (input.repository === undefined || host === undefined) return null;
  return input.protocol === "ssh"
    ? `git@${host}:${input.repository}.git`
    : `https://${host}/${input.repository}.git`;
}

/** Without a password or token. */
function publicUrl(url: string): string {
  return url.replace(/^(https?:\/\/)[^/@]*@/, "$1");
}

const splitPath = (path: string) => {
  const clean = path.replace(/\/+$/, "");
  const split = clean.lastIndexOf("/");
  return { parent: clean.slice(0, split) || "/", name: clean.slice(split + 1) };
};

export function cloneHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
  /** Runs what goes on after the call that asked for it. */
  readonly run: (effect: Effect.Effect<unknown>) => unknown;
  /** Has `listener` get events until the session ends. */
  readonly onEvent: (listener: (event: FalqEvent) => void) => void;
}): Handlers {
  const { client, store, run } = context;
  /** Events of clones whose request has not been answered yet, by clone id. */
  const early = new Map<string, Progress>();
  let starting = 0;

  const projectRow = (projectId: string, title: string, path: string): FalqProject => ({
    id: projectId,
    name: title,
    cwd: path,
    machine_id: "local",
    setup_script: "",
    created_at: store.now(),
    updated_at: store.now(),
    default_model: "",
    default_harness: "",
  });

  /** Has Falq's new project go by the id the app already uses for it. */
  const adopt = (clone: FalqClone, projectId: string, path: string) => {
    const row = {
      ...(store.project(projectId) ?? projectRow(projectId, clone.title, path)),
      id: clone.snapshot.projectId,
      name: clone.title,
    };
    return client.createProject(row).pipe(
      Effect.tap(() => Effect.sync(() => store.setProject(row))),
      Effect.andThen(client.deleteProject(projectId)),
      Effect.tap(() => Effect.sync(() => store.removeProject(projectId))),
      // Falq's own entry for the folder stays then, and works as well.
      Effect.ignore,
    );
  };

  const progress = (data: Progress) => {
    const clone = store.clones().find(({ id }) => id === data.clone_id);
    if (clone === undefined) {
      if (starting > 0) early.set(data.clone_id, data);
      return;
    }
    const phase = PHASES[data.status] ?? "running";
    if (clone.snapshot.phase !== "running") return;
    const { projectId, destinationPath } = clone.snapshot;
    store.setClone({
      ...clone,
      snapshot: {
        ...clone.snapshot,
        destinationPath: data.path || destinationPath,
        phase,
        stage:
          phase === "done" ? "checkout" : data.status === "queued" ? "connecting" : "receiving",
        percent: phase === "done" ? 100 : null,
        error:
          phase === "failed" ? (data.error || "The clone failed.").slice(0, MAX_ERROR_CHARS) : null,
        endedAt: phase === "running" ? null : new Date(store.now()).toISOString(),
        sequence: clone.snapshot.sequence + 1,
      },
    });
    if (phase === "done" && data.project_id !== "" && data.project_id !== projectId) {
      run(adopt(clone, data.project_id, data.path || destinationPath));
    } else if (phase === "running" && store.project(projectId) === undefined) {
      // A reconnect starts over with the projects Falq knows.
      store.setProject(projectRow(projectId, clone.title, data.path || destinationPath));
    } else if (phase === "failed" || phase === "cancelled") {
      // Nothing is in its folder, so there is no project to open.
      store.removeProject(projectId);
    }
  };
  context.onEvent((event) => {
    if (event.event === "project_clone_progress") progress(event.data);
  });

  const begin = Effect.fnUntraced(function* (input: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly url: string;
    readonly destinationPath: string;
  }) {
    const { projectId, title, url } = input;
    const { parent, name } = splitPath(input.destinationPath);
    starting += 1;
    const reply = yield* client
      .cloneProject({ url, parent_dir: parent, name })
      .pipe(Effect.ensuring(Effect.sync(() => (starting -= 1))));
    const path = reply.path || input.destinationPath;
    const remoteUrl = publicUrl(url);
    store.setClone({
      id: reply.clone_id,
      title,
      url,
      snapshot: {
        projectId,
        remoteUrl,
        destinationPath: path,
        repository: null,
        phase: "running",
        stage: "connecting",
        percent: null,
        detail: null,
        error: null,
        startedAt: new Date(store.now()).toISOString(),
        endedAt: null,
        sequence: (store.clone(projectId)?.snapshot.sequence ?? -1) + 1,
      },
    });
    // The app goes to the project at once; Falq makes its own only when the clone is done.
    store.setProject(projectRow(projectId, title, path));
    const missed = early.get(reply.clone_id);
    early.clear();
    if (missed !== undefined) progress(missed);
    return { projectId, cwd: path, remoteUrl, repository: null };
  });

  const applied = (value: boolean) => ({ applied: value });

  return {
    [WS_METHODS.projectCloneStart]: Effect.fnUntraced(function* (input) {
      if (input.subdirectory !== undefined) {
        return yield* new FalqUnsupportedError({
          method: "opening a folder of a cloned repository",
        });
      }
      const url = falqCloneUrl(input);
      if (url === null) return yield* falqRejection("Enter the address of the repository.");
      return yield* begin({ ...input, url });
    }),
    [WS_METHODS.projectCloneCancel]: ({ projectId }) =>
      Effect.suspend(() => {
        const clone = store.clone(projectId);
        if (clone === undefined || clone.snapshot.phase !== "running") {
          return Effect.succeed(applied(false));
        }
        return client.cancelClone(clone.id).pipe(
          Effect.as(applied(true)),
          // It ended just before.
          Effect.catchIf(
            (error) => error._tag === "FalqRequestError" && error.status === 404,
            () => Effect.succeed(applied(false)),
          ),
        );
      }),
    [WS_METHODS.projectCloneRetry]: ({ projectId }) =>
      Effect.suspend(() => {
        const clone = store.clone(projectId);
        const phase = clone?.snapshot.phase;
        if (clone === undefined || phase === "running" || phase === "done") {
          return Effect.succeed(applied(false));
        }
        const { title, url, snapshot } = clone;
        return begin({
          projectId,
          title,
          url,
          destinationPath: snapshot.destinationPath,
        }).pipe(Effect.as(applied(true)));
      }),
    [WS_METHODS.subscribeProjectClones]: () =>
      listening((emit) =>
        store.listenClones((clones) => emit(clones.map(({ snapshot }) => snapshot))),
      ),
  };
}

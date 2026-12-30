/** Repositories Falq is cloning, as the projects they become. */
import { ProjectId } from "@falq/contracts/baseSchemas";
import type { ProjectCloneSnapshot, ProjectCloneStartInput } from "@falq/contracts/projectClone";
import { WS_METHODS } from "@falq/contracts/rpc";
import * as Effect from "effect/Effect";

import type { FalqClient } from "./client.ts";
import { falqRejection } from "./errors.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";
import type { FalqEvent, FalqProject } from "./wire.ts";

const PHASES: Readonly<Record<string, ProjectCloneSnapshot["phase"]>> = { completed: "done", failed: "failed", cancelled: "cancelled" };
const HOSTS: Readonly<Record<string, string>> = { github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" };

export interface FalqClone {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly snapshot: ProjectCloneSnapshot;
}

type Progress = Extract<FalqEvent, { event: "project_clone_progress" }>["data"];

export function falqCloneUrl(input: ProjectCloneStartInput): string | null {
  if (input.remoteUrl !== undefined) return input.remoteUrl;
  const host = HOSTS[input.provider ?? "github"];
  if (input.repository === undefined || host === undefined) return null;
  return input.protocol === "ssh" ? `git@${host}:${input.repository}.git` : `https://${host}/${input.repository}.git`;
}

const publicUrl = (url: string) => url.replace(/^(https?:\/\/)[^/@]*@/, "$1");
const splitPath = (p: string) => { const c = p.replace(/\/+$/, ""), i = c.lastIndexOf("/"); return { parent: c.slice(0, i) || "/", name: c.slice(i + 1) }; };

export function cloneHandlers({ client, store, run, onEvent }: {
  readonly client: FalqClient;
  readonly store: FalqStore;
  readonly run: (effect: Effect.Effect<unknown>) => unknown;
  readonly onEvent: (listener: (event: FalqEvent) => void) => void;
}): Handlers {
  const early = new Map<string, Progress>();
  let starting = 0;

  const projectRow = (id: string, name: string, cwd: string): FalqProject => ({
    id, name, cwd, machine_id: "local", setup_script: "",
    created_at: store.now(), updated_at: store.now(), default_model: "", default_harness: "",
  });

  const adopt = (clone: FalqClone, projectId: string, path: string) => {
    const row = { ...(store.project(projectId) ?? projectRow(projectId, clone.title, path)), id: clone.snapshot.projectId, name: clone.title };
    return client.createProject(row).pipe(
      Effect.tap(() => Effect.sync(() => store.setProject(row))),
      Effect.andThen(client.deleteProject(projectId)),
      Effect.tap(() => Effect.sync(() => store.removeProject(projectId))),
      Effect.ignore,
    );
  };

  const progress = (data: Progress) => {
    const clone = store.clones().find(({ id }) => id === data.clone_id);
    if (!clone) { if (starting > 0) early.set(data.clone_id, data); return; }
    const phase = PHASES[data.status] ?? "running";
    if (clone.snapshot.phase !== "running") return;
    const { projectId, destinationPath } = clone.snapshot;
    const nextPath = data.path || destinationPath;
    store.setClone({
      ...clone,
      snapshot: {
        ...clone.snapshot, destinationPath: nextPath, phase,
        stage: phase === "done" ? "checkout" : data.status === "queued" ? "connecting" : "receiving",
        percent: phase === "done" ? 100 : null,
        error: phase === "failed" ? (data.error || "The clone failed.").slice(0, 1_000) : null,
        endedAt: phase === "running" ? null : new Date(store.now()).toISOString(),
        sequence: clone.snapshot.sequence + 1,
      },
    });
    if (phase === "done" && data.project_id !== "" && data.project_id !== projectId) run(adopt(clone, data.project_id, nextPath));
    else if (phase === "running" && !store.project(projectId)) store.setProject(projectRow(projectId, clone.title, nextPath));
    else if (phase === "failed" || phase === "cancelled") store.removeProject(projectId);
  };
  onEvent((ev) => { if (ev.event === "project_clone_progress") progress(ev.data); });

  const begin = Effect.fnUntraced(function* ({ projectId, title, url, destinationPath, subdirectory }: {
    readonly projectId: ProjectId; readonly title: string; readonly url: string;
    readonly destinationPath: string; readonly subdirectory?: string | undefined;
  }) {
    const { parent, name } = splitPath(destinationPath);
    starting += 1;
    const reply = yield* client.cloneProject({ url, parent_dir: parent, name, ...(subdirectory !== undefined ? { subdirectory } : {}) })
      .pipe(Effect.ensuring(Effect.sync(() => (starting -= 1))));
    const path = reply.path || destinationPath, remoteUrl = publicUrl(url);
    store.setClone({
      id: reply.clone_id, title, url,
      snapshot: {
        projectId, remoteUrl, destinationPath: path, repository: null, phase: "running", stage: "connecting",
        percent: null, detail: null, error: null, startedAt: new Date(store.now()).toISOString(), endedAt: null,
        sequence: (store.clone(projectId)?.snapshot.sequence ?? -1) + 1,
      },
    });
    store.setProject(projectRow(projectId, title, path));
    const missed = early.get(reply.clone_id);
    early.clear();
    if (missed) progress(missed);
    return { projectId, cwd: path, remoteUrl, repository: null };
  });

  const applied = (value: boolean) => ({ applied: value });

  return {
    [WS_METHODS.projectCloneStart]: Effect.fnUntraced(function* (input) {
      const url = falqCloneUrl(input);
      return url === null ? yield* falqRejection("Enter the address of the repository.") : yield* begin({ ...input, url });
    }),
    [WS_METHODS.projectCloneCancel]: ({ projectId }) =>
      Effect.suspend(() => {
        const clone = store.clone(projectId);
        if (!clone || clone.snapshot.phase !== "running") return Effect.succeed(applied(false));
        return client.cancelClone(clone.id).pipe(
          Effect.as(applied(true)),
          Effect.catchIf((e) => e._tag === "FalqRequestError" && e.status === 404, () => Effect.succeed(applied(false))),
        );
      }),
    [WS_METHODS.projectCloneRetry]: ({ projectId }) =>
      Effect.suspend(() => {
        const clone = store.clone(projectId);
        if (!clone || clone.snapshot.phase === "running" || clone.snapshot.phase === "done") return Effect.succeed(applied(false));
        return begin({ projectId, title: clone.title, url: clone.url, destinationPath: clone.snapshot.destinationPath }).pipe(Effect.as(applied(true)));
      }),
    [WS_METHODS.subscribeProjectClones]: () =>
      listening((emit) => store.listenClones((clones) => emit(clones.map(({ snapshot }) => snapshot)))),
  };
}

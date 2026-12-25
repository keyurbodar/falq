/** Installing agents and taking over the conversations they keep themselves. */
import {
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  type AgentSessionProjectCandidate,
  AgentSessionScanError,
  type AgentSessionSource,
} from "@t3tools/contracts/agentSessions";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderInstallState, ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { createFalqThread, type FalqCommandContext } from "./commands.ts";
import { falqRejection, type FalqRequestError, type FalqUnsupportedError } from "./errors.ts";
import { driverOf, FALQ_BUILTIN_HARNESS, falqModelSelection } from "./mapping.ts";
import { type Handlers, listening, messageOf, orNull } from "./rpc.ts";
import { type FalqProject, readJsonRecord } from "./wire.ts";

/** Agents whose stored conversations the app looks for, by Falq's id of them. */
const SESSION_SOURCES: Readonly<Record<string, AgentSessionSource>> = {
  claude: "claudeAgent",
  codex: "codex",
  pi: "pi",
};
/** Pages read of one agent's conversations in one project. */
const MAX_SESSION_PAGES = 5;
/** Falq starts an agent for each question, so only so many projects are asked about. */
const MAX_SCANNED_PROJECTS = 20;

export function agentHandlers(context: FalqCommandContext): Handlers {
  const { client, store } = context;

  // ---- installing ----

  const installs = new Map<string, ProviderInstallState>();
  const installListeners = new Set<(id: string, state: ProviderInstallState) => void>();
  const setInstall = (id: string, state: ProviderInstallState) => {
    installs.set(id, state);
    for (const listener of installListeners) listener(id, state);
    return state;
  };
  const installState = (id: string): ProviderInstallState =>
    installs.get(id) ?? {
      driver: driverOf(id),
      operationId: null,
      phase: "idle",
      downloadedBytes: 0,
      totalBytes: null,
      version: null,
      installedVersion: null,
      canRemove: false,
      message: null,
    };
  const refreshHarnesses = client.harnesses.pipe(
    Effect.map(({ harnesses }) => store.setHarnesses(harnesses)),
    Effect.ignore,
  );
  const install = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
    const id: string = instanceId;
    const started = installState(id);
    if (started.phase === "downloading") return started;
    const state = setInstall(id, {
      ...started,
      operationId: crypto.randomUUID(),
      phase: "downloading",
      message: null,
    });
    yield* client.installAcpAgent(id).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => setInstall(id, { ...state, phase: "failed", message: error.message })),
      ),
      Effect.mapError(
        (error) =>
          new ProviderSetupError({ instanceId, operation: "install", detail: error.message }),
      ),
    );
    yield* refreshHarnesses;
    // What Falq then says of the agent's version is better than what the registry promised.
    const known = yield* client.harnessStatuses.pipe(
      Effect.map(({ harnesses }) => harnesses.find((status) => status.harness_id === id)),
      Effect.orElseSucceed(() => undefined),
    );
    return setInstall(id, {
      ...state,
      phase: "succeeded",
      installedVersion: orNull(known?.version ?? ""),
    });
  });

  // ---- conversations an agent keeps ----

  /** The thread that goes on with the agent's conversation `sessionId`. */
  const importedAs = (harness: string, sessionId: string) =>
    store
      .threads()
      .find(
        (row) =>
          (row.harness || FALQ_BUILTIN_HARNESS) === harness &&
          Object.values(readJsonRecord(row.provider_session_ids_json)).includes(sessionId),
      )?.id;

  const requireProject = (id: string) =>
    Effect.suspend(() => {
      const project = store.project(id);
      return project === undefined
        ? Effect.fail(falqRejection(`Falq has no project '${id}'.`))
        : Effect.succeed(project);
    });

  const takeOver = Effect.fnUntraced(function* (
    project: FalqProject,
    harness: string,
    session: { readonly id: string; readonly title: string },
  ) {
    const known = importedAs(harness, session.id);
    if (known !== undefined) return { threadId: ThreadId.make(known), imported: false };
    const threadId = crypto.randomUUID();
    yield* createFalqThread(context, {
      id: threadId,
      title: session.title.trim() || "Imported conversation",
      cwd: project.cwd,
      modelSelection: falqModelSelection(harness, ""),
      runtimeMode: "full-access",
      interactionMode: "default",
      machineId: project.machine_id,
    });
    yield* client
      .resumeHarnessSession(harness, { thread_id: threadId, session_id: session.id })
      .pipe(
        // A thread without the conversation it was made for is of no use.
        Effect.tapError(() =>
          client
            .deleteThread(threadId)
            .pipe(Effect.andThen(Effect.sync(() => store.removeThread(threadId))), Effect.ignore),
        ),
      );
    // The row now names the session, which tells the next import that it is done.
    const { thread } = yield* client
      .thread(threadId)
      .pipe(Effect.orElseSucceed(() => ({ thread: null })));
    if (thread != null) store.setThread(thread);
    return { threadId: ThreadId.make(threadId), imported: true };
  });

  const sessionsIn = Effect.fnUntraced(function* (harness: string, cwd: string) {
    const sessions: Array<{ id: string; title: string; updatedAt: string }> = [];
    let cursor = "";
    for (let page = 0; page < MAX_SESSION_PAGES; page += 1) {
      const reply = yield* client.harnessSessions(harness, {
        cwd,
        ...(cursor === "" ? {} : { cursor }),
      });
      for (const session of reply.sessions) {
        // An agent can list what it keeps for other folders too.
        if (session.cwd !== "" && session.cwd !== cwd) continue;
        sessions.push({
          id: session.session_id,
          title: session.title,
          updatedAt: session.updated_at,
        });
      }
      cursor = reply.next_cursor;
      if (cursor === "") break;
    }
    return sessions;
  });

  const sources = client.harnesses.pipe(
    Effect.map(({ harnesses }) =>
      harnesses.flatMap(({ id, installed }) => {
        const source = SESSION_SOURCES[id];
        return installed && source !== undefined ? [{ id, source }] : [];
      }),
    ),
  );

  /** The conversations of every agent for `cwd`. An agent that cannot list its own has none. */
  const allSessions = (
    agents: ReadonlyArray<{ readonly id: string; readonly source: AgentSessionSource }>,
    cwd: string,
  ) =>
    Effect.forEach(
      agents,
      (agent) =>
        sessionsIn(agent.id, cwd).pipe(
          Effect.orElseSucceed(() => []),
          Effect.map((sessions) => ({ ...agent, sessions })),
        ),
      { concurrency: 2 },
    );

  const isoOf = (time: string) => {
    const atMs = Date.parse(time);
    return Number.isNaN(atMs) ? null : new Date(atMs).toISOString();
  };

  return {
    [WS_METHODS.providerInstallStart]: ({ instanceId }) => install(instanceId),
    [WS_METHODS.providerInstallSubscribe]: ({ instanceId }) =>
      listening<ProviderInstallState>((emit) => {
        emit(installState(instanceId));
        const listener = (id: string, state: ProviderInstallState) => {
          if (id === instanceId) emit(state);
        };
        installListeners.add(listener);
        return () => void installListeners.delete(listener);
      }).pipe(Stream.changes),
    [WS_METHODS.serverListAcpRegistrySessions]: Effect.fnUntraced(function* (input) {
      const { cwd } = yield* requireProject(input.projectId);
      const reply = yield* client.harnessSessions(input.instanceId, {
        cwd,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      });
      const cursor = orNull(reply.next_cursor);
      return {
        sessions: reply.sessions.slice(0, 256).map((session) => {
          const imported = importedAs(input.instanceId, session.session_id);
          return {
            sessionId: session.session_id,
            cwd: session.cwd || cwd,
            additionalDirectories: [],
            title: orNull(session.title),
            updatedAt: orNull(session.updated_at),
            importedThreadId: imported === undefined ? null : ThreadId.make(imported),
          };
        }),
        nextCursor: cursor !== null && cursor.length <= 2_048 ? cursor : null,
        ...(cursor !== null && cursor.length > 2_048 ? { longNextCursor: cursor } : {}),
        canLoad: false,
        canResume: true,
        canDelete: true,
      };
    }),
    [WS_METHODS.serverImportAcpRegistrySession]: Effect.fnUntraced(function* (input) {
      const project = yield* requireProject(input.projectId);
      return yield* takeOver(project, input.instanceId, {
        id: input.sessionId,
        title: input.title ?? "",
      });
    }),
    [WS_METHODS.serverDeleteAcpRegistrySession]: ({ instanceId, sessionId }) =>
      client
        .deleteHarnessSession(instanceId, sessionId)
        .pipe(Effect.as({ deleted: true as const })),
    [WS_METHODS.agentSessionsScan]: () =>
      Effect.gen(function* () {
        const agents = yield* sources;
        const projects = store.projects();
        const scanned = projects.slice(0, MAX_SCANNED_PROJECTS);
        const candidates = yield* Effect.forEach(
          scanned,
          (project) =>
            allSessions(agents, project.cwd).pipe(
              Effect.map((found): ReadonlyArray<AgentSessionProjectCandidate> => {
                const kept = found.filter(({ sessions }) => sessions.length > 0);
                const sessions = kept.flatMap((agent) =>
                  agent.sessions.map((session) => ({ ...session, harness: agent.id })),
                );
                if (sessions.length === 0) return [];
                return [
                  {
                    path: project.cwd,
                    title: project.name.trim() || project.cwd,
                    projectId: ProjectId.make(project.id),
                    sources: kept.map(({ source }) => source),
                    threadCount: sessions.length,
                    lastActiveAt:
                      sessions
                        .flatMap(({ updatedAt }) => isoOf(updatedAt) ?? [])
                        .toSorted()
                        .at(-1) ?? null,
                    alreadyImported: sessions.every(
                      ({ harness, id }) => importedAs(harness, id) !== undefined,
                    ),
                  },
                ];
              }),
            ),
          { concurrency: 2 },
        );
        return {
          candidates: candidates.flat(),
          scannedAt: new Date(store.now()).toISOString(),
          ...(scanned.length < projects.length ? { truncated: true } : {}),
        };
      }).pipe(
        Effect.mapError(
          (cause: FalqRequestError | FalqUnsupportedError) =>
            new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      ),
    [WS_METHODS.agentSessionsImport]: Effect.fnUntraced(function* (input) {
      const { projectId, expectedWorkspaceRoot } = input;
      const project = store.project(projectId);
      if (project === undefined) {
        return yield* new AgentSessionImportProjectNotFoundError({ projectId });
      }
      if (expectedWorkspaceRoot !== undefined && expectedWorkspaceRoot !== project.cwd) {
        return yield* new AgentSessionImportProjectChangedError({ projectId });
      }
      const found = yield* allSessions(yield* sources, project.cwd);
      const outcomes = yield* Effect.forEach(
        found.flatMap(({ id, sessions }) => sessions.map((session) => ({ harness: id, session }))),
        ({ harness, session }) =>
          takeOver(project, harness, session).pipe(
            Effect.map(({ imported }) => imported),
            Effect.catch((error) =>
              Effect.logWarning("Could not take over an agent's conversation.").pipe(
                Effect.annotateLogs({ harness, cause: messageOf(error) }),
                Effect.as(false),
              ),
            ),
          ),
        { concurrency: 1 },
      );
      const importedCount = outcomes.filter(Boolean).length;
      return { importedCount, skippedCount: outcomes.length - importedCount };
    }),
  };
}

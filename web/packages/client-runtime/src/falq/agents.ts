/** Installing agents and taking over the conversations they keep themselves. */
import {
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  type AgentSessionProjectCandidate,
  AgentSessionScanError,
  type AgentSessionSource,
} from "@falq/contracts/agentSessions";
import { ProjectId, ThreadId } from "@falq/contracts/baseSchemas";
import type { ProviderInstanceId } from "@falq/contracts/providerInstance";
import { type ProviderInstallState, ProviderSetupError } from "@falq/contracts/providerSetup";
import { WS_METHODS } from "@falq/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { createFalqThread, type FalqCommandContext } from "./commands.ts";
import { falqRejection, type FalqRequestError, type FalqUnsupportedError } from "./errors.ts";
import { driverOf, FALQ_BUILTIN_HARNESS, falqModelSelection } from "./mapping.ts";
import { type Handlers, listening, messageOf, orNull } from "./rpc.ts";
import { type FalqProject, readJsonRecord } from "./wire.ts";

const SESSION_SOURCES: Readonly<Record<string, AgentSessionSource>> = { claude: "claudeAgent", codex: "codex", pi: "pi" };
const MAX_SESSION_PAGES = 5;
const MAX_SCANNED_PROJECTS = 20;

export function agentHandlers(context: FalqCommandContext): Handlers {
  const { client, store } = context;
  const installs = new Map<string, ProviderInstallState>();
  const installListeners = new Set<(id: string, state: ProviderInstallState) => void>();

  const setInstall = (id: string, state: ProviderInstallState) => {
    installs.set(id, state);
    for (const listener of installListeners) listener(id, state);
    return state;
  };
  const installState = (id: string): ProviderInstallState =>
    installs.get(id) ?? {
      driver: driverOf(id), operationId: null, phase: "idle", downloadedBytes: 0,
      totalBytes: null, version: null, installedVersion: null, canRemove: false, message: null,
    };

  const install = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
    const id: string = instanceId;
    const started = installState(id);
    if (started.phase === "downloading") return started;
    const state = setInstall(id, { ...started, operationId: crypto.randomUUID(), phase: "downloading", message: null });
    yield* client.installAcpAgent(id).pipe(
      Effect.tapError((e) => Effect.sync(() => setInstall(id, { ...state, phase: "failed", message: e.message }))),
      Effect.mapError((e) => new ProviderSetupError({ instanceId, operation: "install", detail: e.message })),
    );
    yield* client.harnesses.pipe(Effect.map(({ harnesses }) => store.setHarnesses(harnesses)), Effect.ignore);
    const known = yield* client.harnessStatuses.pipe(
      Effect.map(({ harnesses }) => harnesses.find((s) => s.harness_id === id)),
      Effect.orElseSucceed(() => undefined),
    );
    return setInstall(id, { ...state, phase: "succeeded", installedVersion: orNull(known?.version ?? "") });
  });

  const importedAs = (harness: string, sessionId: string) =>
    store.threads().find(
      (row) => (row.harness || FALQ_BUILTIN_HARNESS) === harness && Object.values(readJsonRecord(row.provider_session_ids_json)).includes(sessionId),
    )?.id;

  const requireProject = (id: string) =>
    Effect.suspend(() => {
      const project = store.project(id);
      return project === undefined ? Effect.fail(falqRejection(`Falq has no project '${id}'.`)) : Effect.succeed(project);
    });

  const takeOver = Effect.fnUntraced(function* (project: FalqProject, harness: string, session: { readonly id: string; readonly title: string }) {
    const known = importedAs(harness, session.id);
    if (known !== undefined) return { threadId: ThreadId.make(known), imported: false };
    const threadId = crypto.randomUUID();
    yield* createFalqThread(context, {
      id: threadId, title: session.title.trim() || "Imported conversation", cwd: project.cwd,
      modelSelection: falqModelSelection(harness, ""), runtimeMode: "full-access", interactionMode: "default", machineId: project.machine_id,
    });
    yield* client.resumeHarnessSession(harness, { thread_id: threadId, session_id: session.id }).pipe(
      Effect.tapError(() => client.deleteThread(threadId).pipe(Effect.andThen(Effect.sync(() => store.removeThread(threadId))), Effect.ignore)),
    );
    const { thread } = yield* client.thread(threadId).pipe(Effect.orElseSucceed(() => ({ thread: null })));
    if (thread != null) store.setThread(thread);
    return { threadId: ThreadId.make(threadId), imported: true };
  });

  const sessionsIn = Effect.fnUntraced(function* (harness: string, cwd: string) {
    const sessions: Array<{ id: string; title: string; updatedAt: string }> = [];
    let cursor = "";
    for (let page = 0; page < MAX_SESSION_PAGES; page += 1) {
      const reply = yield* client.harnessSessions(harness, { cwd, ...(cursor === "" ? {} : { cursor }) });
      for (const s of reply.sessions) {
        if (s.cwd !== "" && s.cwd !== cwd) continue;
        sessions.push({ id: s.session_id, title: s.title, updatedAt: s.updated_at });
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

  const allSessions = (agents: ReadonlyArray<{ readonly id: string; readonly source: AgentSessionSource }>, cwd: string) =>
    Effect.forEach(
      agents,
      (agent) => sessionsIn(agent.id, cwd).pipe(Effect.orElseSucceed(() => []), Effect.map((sessions) => ({ ...agent, sessions }))),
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
        const listener = (id: string, state: ProviderInstallState) => { if (id === instanceId) emit(state); };
        installListeners.add(listener);
        return () => void installListeners.delete(listener);
      }).pipe(Stream.changes),
    [WS_METHODS.serverListAcpRegistrySessions]: Effect.fnUntraced(function* (input) {
      const { cwd } = yield* requireProject(input.projectId);
      const reply = yield* client.harnessSessions(input.instanceId, { cwd, ...(input.cursor === undefined ? {} : { cursor: input.cursor }) });
      const cursor = orNull(reply.next_cursor);
      return {
        sessions: reply.sessions.slice(0, 256).map((s) => {
          const imported = importedAs(input.instanceId, s.session_id);
          return {
            sessionId: s.session_id, cwd: s.cwd || cwd, additionalDirectories: [],
            title: orNull(s.title), updatedAt: orNull(s.updated_at),
            importedThreadId: imported === undefined ? null : ThreadId.make(imported),
          };
        }),
        nextCursor: cursor !== null && cursor.length <= 2_048 ? cursor : null,
        ...(cursor !== null && cursor.length > 2_048 ? { longNextCursor: cursor } : {}),
        canLoad: false, canResume: true, canDelete: true,
      };
    }),
    [WS_METHODS.serverImportAcpRegistrySession]: Effect.fnUntraced(function* (input) {
      return yield* takeOver(yield* requireProject(input.projectId), input.instanceId, { id: input.sessionId, title: input.title ?? "" });
    }),
    [WS_METHODS.serverDeleteAcpRegistrySession]: ({ instanceId, sessionId }) =>
      client.deleteHarnessSession(instanceId, sessionId).pipe(Effect.as({ deleted: true as const })),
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
                const sessions = kept.flatMap((a) => a.sessions.map((s) => ({ ...s, harness: a.id })));
                if (sessions.length === 0) return [];
                return [{
                  path: project.cwd, title: project.name.trim() || project.cwd, projectId: ProjectId.make(project.id),
                  sources: kept.map(({ source }) => source), threadCount: sessions.length,
                  lastActiveAt: sessions.flatMap(({ updatedAt }) => isoOf(updatedAt) ?? []).toSorted().at(-1) ?? null,
                  alreadyImported: sessions.every(({ harness, id }) => importedAs(harness, id) !== undefined),
                }];
              }),
            ),
          { concurrency: 2 },
        );
        return { candidates: candidates.flat(), scannedAt: new Date(store.now()).toISOString(), ...(scanned.length < projects.length ? { truncated: true } : {}) };
      }).pipe(Effect.mapError((cause: FalqRequestError | FalqUnsupportedError) => new AgentSessionScanError({ operation: "read-projects", cause }))),
    [WS_METHODS.agentSessionsImport]: Effect.fnUntraced(function* ({ projectId, expectedWorkspaceRoot }) {
      const project = store.project(projectId);
      if (project === undefined) return yield* new AgentSessionImportProjectNotFoundError({ projectId });
      if (expectedWorkspaceRoot !== undefined && expectedWorkspaceRoot !== project.cwd) return yield* new AgentSessionImportProjectChangedError({ projectId });
      const found = yield* allSessions(yield* sources, project.cwd);
      const outcomes = yield* Effect.forEach(
        found.flatMap(({ id, sessions }) => sessions.map((session) => ({ harness: id, session }))),
        ({ harness, session }) =>
          takeOver(project, harness, session).pipe(
            Effect.map(({ imported }) => imported),
            Effect.catch((error) => Effect.logWarning("Could not take over an agent's conversation.").pipe(Effect.annotateLogs({ harness, cause: messageOf(error) }), Effect.as(false))),
          ),
        { concurrency: 1 },
      );
      const importedCount = outcomes.filter(Boolean).length;
      return { importedCount, skippedCount: outcomes.length - importedCount };
    }),
  };
}

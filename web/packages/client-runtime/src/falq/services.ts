/** The app's requests to a Falq server that are about no single thread: projects, tools, storage. */
import type { AgentMcpServer } from "@falq/contracts/agentTools";
import { GuestShareId, ProjectId, ThreadId } from "@falq/contracts/baseSchemas";
import { GuestShareCreateError, type GuestShareListResult } from "@falq/contracts/guestShare";
import { ProviderMcpSignInError } from "@falq/contracts/provider";
import { ProviderDriverKind } from "@falq/contracts/providerInstance";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  DatabaseReclaimError,
  type DatabaseStorageStatus,
  ServerSettings,
} from "@falq/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { FALQ_EDITORS } from "./editors.ts";
import { type FalqClient } from "./client.ts";
import { falqRejection, FalqUnsupportedError } from "./errors.ts";
import { openFalqGuestShare } from "./guests.ts";
import { type Handlers, listening } from "./rpc.ts";
import { changeFalqSettings, type FalqSettings } from "./settings.ts";
import type { FalqStore } from "./store.ts";
import type { FalqProject, FalqStorageStats } from "./wire.ts";

/** Where Falq keeps the sign-in of an MCP server. */
const mcpVaultKey = (server: string) => `mcp:oauth:${server}`;

const decodeSettings = Schema.decodeUnknownSync(ServerSettings);

const storageStatus = (stats: FalqStorageStats): DatabaseStorageStatus => ({
  databaseBytes: stats.total_bytes,
  reclaimableBytes: stats.reclaimable_bytes,
  incrementalVacuumEnabled: true,
  // Falq shrinks its database while it runs, so there is nothing to type on its machine.
  compactCommand: "",
  canReclaim: true,
  canReclaimIncremental: true,
});

/** The code and state an MCP server's sign-in page sent the browser back with. */
function readCallback(url: string) {
  try {
    const { searchParams } = new URL(url);
    return {
      code: searchParams.get("code") ?? "",
      state: searchParams.get("state") ?? "",
      error: searchParams.get("error_description") ?? searchParams.get("error") ?? "",
    };
  } catch {
    return { code: "", state: "", error: "" };
  }
}

export function serviceHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
  /** Keeps the app's settings in the browser. */
  readonly saveSettings: (settings: FalqSettings) => void;
}): Handlers {
  const { client, store } = context;

  /** Reads the size again for everyone who watches it. */
  const storageListeners = new Set<(status: DatabaseStorageStatus) => void>();

  const requireProject = (reply: { readonly project?: FalqProject | null }) =>
    reply.project == null
      ? Effect.fail(falqRejection("Falq did not say which project it made."))
      : Effect.sync(() => {
          const project = reply.project!;
          // `app:events` repeats it, but the app opens the project right after this returns.
          store.setProject(project);
          return project;
        });

  const signInFailed = (server: string) => (error: Error) =>
    new ProviderMcpSignInError({ server, detail: error.message });

  const completeMcpSignIn = Effect.fnUntraced(function* (server: string, callbackUrl: string) {
    const completed = yield* client.mcpOAuthComplete(server, callbackUrl).pipe(
      Effect.catchTag("FalqUnsupportedError", () =>
        Effect.gen(function* () {
          const { code, state, error } = readCallback(callbackUrl);
          if (code === "" || state === "") {
            return yield* new ProviderMcpSignInError({
              server,
              detail: error || "This address does not carry a sign-in. Copy the whole address.",
            });
          }
          yield* client
            .finishMcpSignIn(server, { code, state })
            .pipe(Effect.mapError(signInFailed(server)));
          return { ok: true, signed_in_at: undefined, error: "" };
        }),
      ),
      Effect.mapError((error) =>
        error instanceof ProviderMcpSignInError ? error : signInFailed(server)(error),
      ),
    );
    return { signedInAt: completed.signed_in_at ?? new Date(store.now()).toISOString() };
  });

  return {
    // ---- projects ----
    [WS_METHODS.projectsCreateNew]: ({ name }) =>
      client.createNewProject({ name }).pipe(
        Effect.flatMap(requireProject),
        Effect.map(({ id, cwd }) => ({ projectId: ProjectId.make(id), workspaceRoot: cwd })),
      ),
    [WS_METHODS.projectsEnsureScratch]: () =>
      client.ensureScratch.pipe(
        Effect.flatMap(requireProject),
        Effect.map(({ id }) => ({ projectId: ProjectId.make(id) })),
      ),
    [WS_METHODS.projectsCreateFromThread]: ({ threadId }) =>
      client.createProjectFromThread(threadId).pipe(
        Effect.flatMap(requireProject),
        Effect.map(({ id }) => ({ projectId: ProjectId.make(id) })),
      ),
    [WS_METHODS.shellOpenInEditor]: Effect.fnUntraced(function* (input) {
      const editor = FALQ_EDITORS[input.editor];
      if (editor === undefined || input.reveal === true) {
        return yield* new FalqUnsupportedError({ method: `opening files in '${input.editor}'` });
      }
      // Without a position, the path can end with one.
      const suffixed =
        input.position === undefined ? /^(.+?):(\d+)(?::\d+)?$/.exec(input.cwd) : null;
      const line = suffixed === null ? input.position?.line : Number(suffixed[2]);
      yield* client.openInEditor({
        path: suffixed?.[1] ?? input.cwd,
        editor,
        ...(line === undefined ? {} : { line }),
      });
    }),

    // ---- MCP ----
    [WS_METHODS.mcpGatewayServers]: ({ projectId }) =>
      client.mcpGateway().pipe(
        Effect.map((gateway) => ({
          enabled: gateway.enabled,
          servers: gateway.servers.map((server) => ({
            name: server.name,
            summary: server.summary,
            signIn: server.sign_in,
            ...(server.icon !== undefined ? { icon: server.icon } : {}),
            ...(server.unavailable !== undefined ? { unavailable: server.unavailable } : {}),
            ...(server.unreachable_reason !== undefined
              ? { unreachableReason: server.unreachable_reason }
              : {}),
          })),
          ...(projectId !== undefined
            ? { projectId }
            : gateway.project_id !== undefined
              ? { projectId: ProjectId.make(gateway.project_id) }
              : {}),
        })),
        Effect.catchTag("FalqUnsupportedError", () =>
          client.mcpTools.pipe(
            Effect.map(({ tools, exposed_tools }) => ({
              enabled: true,
              // Falq has one list for all projects, and tells only of the servers it reached.
              servers:
                projectId === undefined
                  ? [...new Set([...tools, ...exposed_tools].map(({ server }) => server.trim()))]
                      .filter((name) => name !== "")
                      .toSorted()
                      .map((name) => ({ name, summary: "", signIn: "no-sign-in" as const }))
                  : [],
              ...(projectId === undefined ? {} : { projectId }),
            })),
          ),
        ),
      ),
    [WS_METHODS.mcpGatewaySignInStart]: ({ server }) =>
      client.mcpOAuthStart(server).pipe(
        Effect.map(({ authorize_url: authorizationUrl }) => ({ authorizationUrl })),
        Effect.mapError(signInFailed(server)),
      ),
    [WS_METHODS.mcpGatewaySignInComplete]: ({ server, callbackUrl }) =>
      completeMcpSignIn(server, callbackUrl),
    [WS_METHODS.providerMcpSignInStart]: ({ server }) =>
      client.mcpOAuthStart(server).pipe(
        Effect.map((reply) => ({
          authorizationUrl: reply.authorize_url !== "" ? reply.authorize_url : null,
          signedInAt: reply.signed_in_at ?? null,
        })),
        Effect.mapError(signInFailed(server)),
      ),
    [WS_METHODS.providerMcpSignInComplete]: ({ server, callbackUrl }) =>
      completeMcpSignIn(server, callbackUrl),
    [WS_METHODS.mcpGatewaySignOut]: ({ server }) =>
      client.deleteVaultSecret(mcpVaultKey(server)).pipe(Effect.asVoid),
    [WS_METHODS.toolsAgentMcpServers]: () =>
      client.mcpDiscovered.pipe(
        Effect.map((raw) => {
          const items = Array.isArray(raw.servers) ? raw.servers : [];
          const servers: Array<AgentMcpServer> = [];
          for (const item of items) {
            if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
            const rec = item as Record<string, unknown>;
            const name = typeof rec.name === "string" ? rec.name.trim() : "";
            if (name === "") continue;
            const source = typeof rec.source === "string" && rec.source.trim() !== "" ? rec.source.trim() : "falq";
            const rawTransport = typeof rec.transport === "string" ? rec.transport.toLowerCase() : "";
            const command = typeof rec.command === "string" ? rec.command.trim() : "";
            const url = typeof rec.url === "string" ? rec.url.trim() : "";
            const args = Array.isArray(rec.args)
              ? rec.args.filter((arg): arg is string => typeof arg === "string")
              : [];
            const transport =
              rawTransport === "http" || (rawTransport === "" && url !== "")
                ? url !== ""
                  ? { type: "http" as const, url, headers: [] }
                  : undefined
                : command !== ""
                  ? { type: "stdio" as const, command, args, env: [] }
                  : undefined;
            const driverKind =
              source.toLowerCase().includes("claude")
                ? "claudeAgent"
                : source.toLowerCase().includes("codex")
                  ? "codex"
                  : "adk";
            servers.push({
              name,
              ...(transport !== undefined ? { transport } : {}),
              ...(rawTransport === "sse" ? { unsupported: "sse" as const } : {}),
              valuesToEnter: [],
              dropped: [],
              sources: [
                {
                  agent: source,
                  driver: ProviderDriverKind.make(driverKind),
                  file: typeof rec.file === "string" && rec.file.trim() !== "" ? rec.file : `~/.${source}/mcp.json`,
                },
              ],
            });
          }
          return { servers };
        }),
        Effect.catch(() => Effect.succeed({ servers: [] })),
      ),

    // ---- storage ----
    [WS_METHODS.serverGetDatabaseStorage]: () =>
      Stream.unwrap(
        client.storageStats.pipe(
          Effect.map((stats) =>
            listening<DatabaseStorageStatus | null>((emit) => {
              emit(storageStatus(stats));
              storageListeners.add(emit);
              return () => void storageListeners.delete(emit);
            }),
          ),
          Effect.catchTag("FalqUnsupportedError", () => Effect.succeed(Stream.succeed(null))),
        ),
      ),
    [WS_METHODS.serverReclaimDatabaseSpace]: () =>
      client.reclaimStorage.pipe(
        Effect.map((stats) => {
          for (const emit of storageListeners) emit(storageStatus(stats));
        }),
        Effect.mapError(({ message }) => new DatabaseReclaimError({ reason: message })),
      ),

    // ---- settings and secrets ----
    [WS_METHODS.serverGetSettings]: () => Effect.sync(() => store.config().settings),
    [WS_METHODS.serverUpdateSettings]: Effect.fnUntraced(function* ({
      patch,
      providerInstanceMutation,
    }) {
      if (providerInstanceMutation !== undefined) {
        if (providerInstanceMutation.operation === "remove") {
          yield* client.deleteHarness(providerInstanceMutation.instanceId);
        } else {
          yield* client.upsertHarness({
            id: providerInstanceMutation.instanceId,
            ...providerInstanceMutation.instance,
          });
        }
      }
      const current = decodeSettings(store.settings);
      const next = changeFalqSettings(current, patch);
      store.setSettings(next);
      context.saveSettings(next);
      return store.config().settings;
    }),
    [WS_METHODS.secretsStorePasted]: Effect.fnUntraced(function* (input) {
      const key = `pasted:${crypto.randomUUID()}`;
      if ("value" in input) {
        const isRef = input.value.startsWith("op://");
        yield* client.setVaultSecret(
          key,
          input.value,
          isRef ? { reference: input.value } : undefined,
        );
        return { file: `vault:${key}` };
      }
      const refValue = input.reference.reference;
      yield* client.setVaultSecret(key, refValue, {
        reference: { provider: input.reference.provider, reference: refValue },
      });
      return { file: `vault:${key}` };
    }),
    [WS_METHODS.guestShareCreate]: Effect.fnUntraced(function* ({ threadId }) {
      if (store.thread(threadId) === undefined) {
        return yield* new GuestShareCreateError({ reason: "thread_unavailable" });
      }
      const { url, share } = yield* openFalqGuestShare(context, threadId);
      // The link's secret is told only now, so a share without one could never be opened.
      if (url === "") {
        store.setGuestShare(threadId, null);
        yield* client.closeGuestShare(threadId).pipe(Effect.ignore);
        return yield* falqRejection("Falq shared the thread but gave no link to it.");
      }
      return { url, share };
    }),
    [WS_METHODS.guestShareList]: Effect.fnUntraced(function* (input?: {
      readonly threadId?: string;
    }) {
      const raw = yield* client.listGuestShares(input?.threadId);
      const rawShares = Array.isArray(raw.shares) ? raw.shares : [];
      const shares: Array<GuestShareListResult["shares"][number]> = [];
      for (const item of rawShares) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        if (rec.revoked === true) continue;
        const threadIdRaw =
          (typeof rec.thread_id === "string" && rec.thread_id.trim()) ||
          (typeof rec.threadId === "string" && rec.threadId.trim()) ||
          "";
        const shareIdRaw =
          (typeof rec.share_id === "string" && rec.share_id.trim()) ||
          (typeof rec.shareId === "string" && rec.shareId.trim()) ||
          (typeof rec.id === "string" && rec.id.trim()) ||
          "";
        if (!threadIdRaw || !shareIdRaw) continue;
        const titleRaw =
          (typeof rec.title === "string" && rec.title) ||
          store.thread(threadIdRaw)?.title ||
          "";
        const guestNameRaw =
          (typeof rec.guest_name === "string" && rec.guest_name.trim()) ||
          (typeof rec.guestName === "string" && rec.guestName.trim()) ||
          null;
        shares.push({
          threadId: ThreadId.make(threadIdRaw),
          shareId: GuestShareId.make(shareIdRaw),
          title: titleRaw,
          guestName: guestNameRaw,
        });
      }
      return { shares } satisfies GuestShareListResult;
    }),
  };
}

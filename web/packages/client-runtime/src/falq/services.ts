/** Projects, MCP gateway, database storage, settings, secrets, and guest share RPC handlers. */
import type { AgentMcpServer } from "@falq/contracts/agentTools";
import { GuestShareId, ProjectId, ThreadId } from "@falq/contracts/baseSchemas";
import { GuestShareCreateError, type GuestShareListResult } from "@falq/contracts/guestShare";
import { ProviderMcpSignInError } from "@falq/contracts/provider";
import { ProviderDriverKind } from "@falq/contracts/providerInstance";
import { WS_METHODS } from "@falq/contracts/rpc";
import { DatabaseReclaimError, type DatabaseStorageStatus, ServerSettings } from "@falq/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type FalqClient } from "./client.ts";
import { asArray, asRecord, asString, asStringArray } from "./coerce.ts";
import { FALQ_EDITORS } from "./editors.ts";
import { falqRejection, FalqUnsupportedError } from "./errors.ts";
import { openFalqGuestShare } from "./guests.ts";
import { type Handlers, listening } from "./rpc.ts";
import { changeFalqSettings, type FalqSettings } from "./settings.ts";
import type { FalqStore } from "./store.ts";
import type { FalqProject, FalqStorageStats } from "./wire.ts";

const mcpVaultKey = (server: string) => `mcp:oauth:${server}`;
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const storageStatus = (s: FalqStorageStats): DatabaseStorageStatus => ({
  databaseBytes: s.total_bytes, reclaimableBytes: s.reclaimable_bytes,
  incrementalVacuumEnabled: true, compactCommand: "", canReclaim: true, canReclaimIncremental: true,
});

function readCallback(url: string) {
  try {
    const { searchParams } = new URL(url);
    return { code: searchParams.get("code") ?? "", state: searchParams.get("state") ?? "", error: searchParams.get("error_description") ?? searchParams.get("error") ?? "" };
  } catch {
    return { code: "", state: "", error: "" };
  }
}

export function serviceHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
  readonly saveSettings: (settings: FalqSettings) => void;
}): Handlers {
  const { client, store } = context;
  const storageListeners = new Set<(status: DatabaseStorageStatus) => void>();

  const requireProject = (reply: { readonly project?: FalqProject | null }) =>
    reply.project == null
      ? Effect.fail(falqRejection("Falq did not say which project it made."))
      : Effect.sync(() => { store.setProject(reply.project!); return reply.project!; });

  const signInFailed = (server: string) => (error: Error) =>
    new ProviderMcpSignInError({ server, detail: error.message });

  const completeMcpSignIn = Effect.fnUntraced(function* (server: string, callbackUrl: string) {
    const completed = yield* client.mcpOAuthComplete(server, callbackUrl).pipe(
      Effect.catchTag("FalqUnsupportedError", () =>
        Effect.gen(function* () {
          const { code, state, error } = readCallback(callbackUrl);
          if (code === "" || state === "") {
            return yield* new ProviderMcpSignInError({ server, detail: error || "This address does not carry a sign-in. Copy the whole address." });
          }
          yield* client.finishMcpSignIn(server, { code, state }).pipe(Effect.mapError(signInFailed(server)));
          return { ok: true, signed_in_at: undefined, error: "" };
        }),
      ),
      Effect.mapError((e) => (e instanceof ProviderMcpSignInError ? e : signInFailed(server)(e))),
    );
    return { signedInAt: completed.signed_in_at ?? new Date(store.now()).toISOString() };
  });

  return {
    [WS_METHODS.projectsCreateNew]: ({ name }) =>
      client.createNewProject({ name }).pipe(Effect.flatMap(requireProject), Effect.map(({ id, cwd }) => ({ projectId: ProjectId.make(id), workspaceRoot: cwd }))),
    [WS_METHODS.projectsEnsureScratch]: () =>
      client.ensureScratch.pipe(Effect.flatMap(requireProject), Effect.map(({ id }) => ({ projectId: ProjectId.make(id) }))),
    [WS_METHODS.projectsCreateFromThread]: ({ threadId }) =>
      client.createProjectFromThread(threadId).pipe(Effect.flatMap(requireProject), Effect.map(({ id }) => ({ projectId: ProjectId.make(id) }))),
    [WS_METHODS.shellOpenInEditor]: Effect.fnUntraced(function* (input) {
      const editor = FALQ_EDITORS[input.editor];
      if (editor === undefined || input.reveal === true) {
        return yield* new FalqUnsupportedError({ method: `opening files in '${input.editor}'` });
      }
      const suffixed = input.position === undefined ? /^(.+?):(\d+)(?::\d+)?$/.exec(input.cwd) : null;
      const line = suffixed === null ? input.position?.line : Number(suffixed[2]);
      yield* client.openInEditor({ path: suffixed?.[1] ?? input.cwd, editor, ...(line === undefined ? {} : { line }) });
    }),
    [WS_METHODS.mcpGatewayServers]: ({ projectId }) =>
      client.mcpGateway().pipe(
        Effect.map((gw) => ({
          enabled: gw.enabled,
          servers: gw.servers.map((s) => ({
            name: s.name, summary: s.summary, signIn: s.sign_in,
            ...(s.icon !== undefined ? { icon: s.icon } : {}),
            ...(s.unavailable !== undefined ? { unavailable: s.unavailable } : {}),
            ...(s.unreachable_reason !== undefined ? { unreachableReason: s.unreachable_reason } : {}),
          })),
          ...(projectId !== undefined ? { projectId } : gw.project_id !== undefined ? { projectId: ProjectId.make(gw.project_id) } : {}),
        })),
        Effect.catchTag("FalqUnsupportedError", () =>
          client.mcpTools.pipe(
            Effect.map(({ tools, exposed_tools }) => ({
              enabled: true,
              servers: projectId === undefined
                ? [...new Set([...tools, ...exposed_tools].map(({ server }) => server.trim()))].filter(Boolean).toSorted().map((name) => ({ name, summary: "", signIn: "no-sign-in" as const }))
                : [],
              ...(projectId === undefined ? {} : { projectId }),
            })),
          ),
        ),
      ),
    [WS_METHODS.mcpGatewaySignInStart]: ({ server }) =>
      client.mcpOAuthStart(server).pipe(Effect.map(({ authorize_url: authorizationUrl }) => ({ authorizationUrl })), Effect.mapError(signInFailed(server))),
    [WS_METHODS.mcpGatewaySignInComplete]: ({ server, callbackUrl }) => completeMcpSignIn(server, callbackUrl),
    [WS_METHODS.providerMcpSignInStart]: ({ server }) =>
      client.mcpOAuthStart(server).pipe(
        Effect.map((r) => ({ authorizationUrl: r.authorize_url !== "" ? r.authorize_url : null, signedInAt: r.signed_in_at ?? null })),
        Effect.mapError(signInFailed(server)),
      ),
    [WS_METHODS.providerMcpSignInComplete]: ({ server, callbackUrl }) => completeMcpSignIn(server, callbackUrl),
    [WS_METHODS.mcpGatewaySignOut]: ({ server }) => client.deleteVaultSecret(mcpVaultKey(server)).pipe(Effect.asVoid),
    [WS_METHODS.toolsAgentMcpServers]: () =>
      client.mcpDiscovered.pipe(
        Effect.map((raw) => {
          const servers: Array<AgentMcpServer> = [];
          for (const item of asArray(raw.servers)) {
            const rec = asRecord(item);
            const name = asString(rec.name).trim();
            if (!name) continue;
            const source = asString(rec.source).trim() || "falq";
            const rawTransport = asString(rec.transport).toLowerCase();
            const command = asString(rec.command).trim();
            const url = asString(rec.url).trim();
            const transport =
              rawTransport === "http" || (rawTransport === "" && url !== "")
                ? url !== "" ? { type: "http" as const, url, headers: [] } : undefined
                : command !== "" ? { type: "stdio" as const, command, args: asStringArray(rec.args), env: [] } : undefined;
            const driverKind = source.toLowerCase().includes("claude") ? "claudeAgent" : source.toLowerCase().includes("codex") ? "codex" : "adk";
            servers.push({
              name,
              ...(transport !== undefined ? { transport } : {}),
              ...(rawTransport === "sse" ? { unsupported: "sse" as const } : {}),
              valuesToEnter: [], dropped: [],
              sources: [{ agent: source, driver: ProviderDriverKind.make(driverKind), file: asString(rec.file).trim() || `~/.${source}/mcp.json` }],
            });
          }
          return { servers };
        }),
        Effect.catch(() => Effect.succeed({ servers: [] })),
      ),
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
        Effect.map((stats) => { for (const emit of storageListeners) emit(storageStatus(stats)); }),
        Effect.mapError(({ message }) => new DatabaseReclaimError({ reason: message })),
      ),
    [WS_METHODS.serverGetSettings]: () => Effect.sync(() => store.config().settings),
    [WS_METHODS.serverUpdateSettings]: Effect.fnUntraced(function* ({ patch, providerInstanceMutation }) {
      if (providerInstanceMutation !== undefined) {
        if (providerInstanceMutation.operation === "remove") yield* client.deleteHarness(providerInstanceMutation.instanceId);
        else yield* client.upsertHarness({ id: providerInstanceMutation.instanceId, ...providerInstanceMutation.instance });
      }
      const next = changeFalqSettings(decodeSettings(store.settings), patch);
      store.setSettings(next);
      context.saveSettings(next);
      return store.config().settings;
    }),
    [WS_METHODS.secretsStorePasted]: Effect.fnUntraced(function* (input) {
      const key = `pasted:${crypto.randomUUID()}`;
      if ("value" in input) {
        yield* client.setVaultSecret(key, input.value, input.value.startsWith("op://") ? { reference: input.value } : undefined);
      } else {
        yield* client.setVaultSecret(key, input.reference.reference, { reference: { provider: input.reference.provider, reference: input.reference.reference } });
      }
      return { file: `vault:${key}` };
    }),
    [WS_METHODS.guestShareCreate]: Effect.fnUntraced(function* ({ threadId }) {
      if (store.thread(threadId) === undefined) return yield* new GuestShareCreateError({ reason: "thread_unavailable" });
      const { url, share } = yield* openFalqGuestShare(context, threadId);
      if (url === "") {
        store.setGuestShare(threadId, null);
        yield* client.closeGuestShare(threadId).pipe(Effect.ignore);
        return yield* falqRejection("Falq shared the thread but gave no link to it.");
      }
      return { url, share };
    }),
    [WS_METHODS.guestShareList]: Effect.fnUntraced(function* (input?: { readonly threadId?: string }) {
      const raw = yield* client.listGuestShares(input?.threadId);
      const shares: Array<GuestShareListResult["shares"][number]> = [];
      for (const item of asArray(raw.shares)) {
        const rec = asRecord(item);
        if (rec.revoked === true) continue;
        const threadIdRaw = asString(rec.thread_id).trim() || asString(rec.threadId).trim();
        const shareIdRaw = asString(rec.share_id).trim() || asString(rec.shareId).trim() || asString(rec.id).trim();
        if (!threadIdRaw || !shareIdRaw) continue;
        shares.push({
          threadId: ThreadId.make(threadIdRaw),
          shareId: GuestShareId.make(shareIdRaw),
          title: asString(rec.title) || store.thread(threadIdRaw)?.title || "",
          guestName: asString(rec.guest_name).trim() || asString(rec.guestName).trim() || null,
        });
      }
      return { shares } satisfies GuestShareListResult;
    }),
  };
}

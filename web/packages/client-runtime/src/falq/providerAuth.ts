/** ACP Registry, Provider Auth/Install, and GitHub Source Control Auth RPC handlers. */
import { type AcpRegistryConfigurableProvider, AcpRegistryOperationError } from "@falq/contracts/acpRegistry";
import { ProviderUploadFeedbackError } from "@falq/contracts/provider";
import { ProviderDriverKind, type ProviderInstanceId } from "@falq/contracts/providerInstance";
import { type ProviderAuthInteraction, type ProviderAuthState, type ProviderInstallState, ProviderSetupError } from "@falq/contracts/providerSetup";
import { WS_METHODS } from "@falq/contracts/rpc";
import { SourceControlProviderKind, SourceControlRepositoryError, type SourceControlRepositoryInfo, SourceControlSignInError } from "@falq/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { FalqClient } from "./client.ts";
import { asArray, asBoolean, asRecord, asString } from "./coerce.ts";
import { type Handlers, listening, messageOf } from "./rpc.ts";
import type { FalqStore } from "./store.ts";

const isHttpUrl = (value: string) => /^https?:\/\//i.test(value.trim());

const PHASE_MAP: Readonly<Record<string, ProviderAuthState["phase"]>> = {
  authenticated: "succeeded", completed: "succeeded", succeeded: "succeeded",
  cancelled: "cancelled", canceled: "cancelled",
  failed: "failed", error: "failed", missing_tool: "failed",
  responded: "verifying", verifying: "verifying", starting: "starting", idle: "idle",
};

const blankAuthState = (instanceId: ProviderInstanceId, phase: ProviderAuthState["phase"] = "idle", message: string | null = null): ProviderAuthState => ({
  instanceId, phase, flowId: null, authorizationUrl: null, expiresAt: null, message, interaction: null, credentialOwner: "provider",
});

function buildAuthStateFromWire(instanceId: ProviderInstanceId, raw: Record<string, unknown>, fallbackFlowId: string | null = null): ProviderAuthState {
  const flowId = asString(raw.session_id).trim() || fallbackFlowId;
  const phase = PHASE_MAP[asString(raw.status, "pending").trim().toLowerCase()] ?? "waiting";
  const rawUri = asString(raw.verification_uri).trim();
  const authorizationUrl = isHttpUrl(rawUri) ? rawUri : null;
  const userCode = asString(raw.user_code).trim();
  const instructions = asString(raw.instructions).trim();
  const account = asString(raw.account).trim();
  const interaction: ProviderAuthInteraction | null =
    phase !== "waiting" || flowId === null
      ? null
      : authorizationUrl !== null && userCode !== ""
        ? { type: "deviceCode", id: flowId, url: authorizationUrl, userCode }
        : authorizationUrl !== null
          ? { type: "browser", id: flowId, url: authorizationUrl, requiresConsent: false }
          : { type: "credentials", id: flowId, fields: [{ name: "api_key", label: "API Key", secret: true }] };
  return {
    instanceId, phase, flowId, authorizationUrl, expiresAt: null,
    message: instructions || (account !== "" ? `Signed in as ${account}` : null),
    interaction, credentialOwner: "provider",
  };
}

const driverKindFor = (store: FalqStore, instanceId: ProviderInstanceId): ProviderDriverKind =>
  store.config().providers.find((p) => p.instanceId === instanceId)?.driver ?? ProviderDriverKind.make(String(instanceId).trim() || "acp");

const idleInstallState = (driver: ProviderDriverKind, overrides?: Partial<ProviderInstallState>): ProviderInstallState => ({
  driver, operationId: null, phase: "idle", downloadedBytes: 0, totalBytes: null,
  version: null, installedVersion: null, canRemove: false, message: null, ...overrides,
});

function parseRepoNameWithOwner(remoteUrl: string): string {
  const cleaned = remoteUrl.trim().replace(/\.git$/i, "");
  const sshMatch = /^[^@]+@[^:]+:(.+)$/.exec(cleaned);
  if (sshMatch?.[1]) return sshMatch[1].replace(/^\/+/, "");
  try { return new URL(cleaned).pathname.replace(/^\/+/, ""); } catch { return cleaned; }
}

const acpErr = (reason: "providers_list_failed" | "provider_configuration_failed" | "logout_failed" | "install_failed") =>
  (cause: unknown) => new AcpRegistryOperationError({ reason, message: messageOf(cause), cause });

const signInErr = (provider: SourceControlProviderKind, host: string, reason: "failed" | "not-started" | "cancelled" = "failed", detail?: string) =>
  (cause?: unknown) => new SourceControlSignInError({ provider, host, reason, detail: detail ?? messageOf(cause), ...(cause !== undefined ? { cause } : {}) });

export function providerAuthHandlers({ client, store }: { readonly client: FalqClient; readonly store: FalqStore }): Handlers {
  const authStates = new Map<string, ProviderAuthState>();
  const authListeners = new Set<(state: ProviderAuthState) => void>();
  const ghSignInSessions = new Map<string, string>();

  const emitAuth = (state: ProviderAuthState): ProviderAuthState => {
    authStates.set(state.instanceId, state);
    for (const l of authListeners) l(state);
    return state;
  };
  const currentAuth = (instanceId: ProviderInstanceId): ProviderAuthState => {
    const cached = authStates.get(instanceId);
    if (cached !== undefined) return cached;
    const provider = store.config().providers.find((p) => p.instanceId === instanceId);
    return blankAuthState(instanceId, provider?.auth.status === "authenticated" ? "succeeded" : "idle", provider?.auth.label ?? null);
  };
  const setupErr = (instanceId: ProviderInstanceId, operation: string) => (error: unknown) =>
    new ProviderSetupError({ instanceId, operation, detail: messageOf(error), cause: error });

  return {
    [WS_METHODS.serverListAcpRegistryProviders]: () =>
      client.acpRegistryProvidersList().pipe(
        Effect.map((raw) => {
          const providers: Array<AcpRegistryConfigurableProvider> = [];
          for (const entry of asArray(raw.providers)) {
            const r = asRecord(entry);
            const providerId = asString(r.id || r.providerId).trim();
            if (!providerId) continue;
            const dist = asString(r.distribution, "acp").trim() || "acp";
            const repo = asString(r.repository || r.base_url || r.baseUrl).trim();
            providers.push({
              providerId, supported: [dist], required: false,
              current: asBoolean(r.enabled) || asBoolean(r.installed)
                ? { apiType: asString(r.api_type || r.apiType, dist).trim() || dist, baseUrl: repo }
                : null,
            });
          }
          return { providers };
        }),
        Effect.mapError(acpErr("providers_list_failed")),
      ),
    [WS_METHODS.serverSetAcpRegistryProvider]: (i) =>
      client.acpRegistryProviderSave({ id: i.providerId, instance_id: i.instanceId, project_id: i.projectId, api_type: i.apiType, base_url: i.baseUrl, enabled: true, ...(i.headers !== undefined ? { headers: i.headers } : {}) }).pipe(
        Effect.as({ configured: true as const }), Effect.mapError(acpErr("provider_configuration_failed")),
      ),
    [WS_METHODS.serverDisableAcpRegistryProvider]: ({ providerId }) =>
      client.acpRegistryProviderDelete(providerId).pipe(Effect.as({ disabled: true as const }), Effect.mapError(acpErr("provider_configuration_failed"))),
    [WS_METHODS.serverLogoutAcpRegistry]: ({ instanceId }) =>
      client.acpRegistryProviderLogout(instanceId).pipe(Effect.as({ loggedOut: true as const }), Effect.mapError(acpErr("logout_failed"))),
    [WS_METHODS.serverAcceptAcpRegistryUrlAuth]: ({ instanceId, elicitationId }) =>
      client.acpRegistryProviderAcceptUrlAuth(instanceId, { elicitation_id: elicitationId }).pipe(
        Effect.map((raw) => ({ accepted: asBoolean(raw.url_auth_accepted, asBoolean(raw.accepted, true)) })),
      ),
    [WS_METHODS.serverUninstallAcpRegistryManagedBinary]: ({ agentId }) =>
      client.providerInstallDelete(agentId).pipe(
        Effect.map((raw) => ({ agentId, removed: asBoolean(raw.removed, true) })),
        Effect.mapError(acpErr("install_failed")),
      ),

    [WS_METHODS.providerAuthStart]: (i) =>
      client.providerAuthStart({
        provider: i.instanceId,
        ...(i.methodId !== undefined ? { method: i.methodId } : {}),
        ...(i.returnUrl !== undefined ? { return_url: i.returnUrl } : {}),
        ...(i.callbackMode !== undefined ? { callback_mode: i.callbackMode } : {}),
      }).pipe(Effect.map((raw) => emitAuth(buildAuthStateFromWire(i.instanceId, raw))), Effect.mapError(setupErr(i.instanceId, "auth.start"))),

    [WS_METHODS.providerAuthRespond]: (i) => {
      const payload: Record<string, unknown> = { session_id: i.flowId, interaction_id: i.interactionId };
      if (i.response.type === "credentials") {
        const vals = i.response.values;
        payload.api_key = vals.api_key ?? vals.apiKey ?? vals.token ?? Object.values(vals).find((v) => v.trim() !== "") ?? "";
        payload.values = vals;
      } else if (i.response.type === "terminal") payload.response = i.response.data;
      else if (i.response.type === "browser") payload.response = i.response.action;
      else payload.response = i.response.allow ? "allow" : "deny";
      return client.providerAuthRespond(payload).pipe(
        Effect.map((raw) => emitAuth(buildAuthStateFromWire(i.instanceId, raw, i.flowId))),
        Effect.mapError(setupErr(i.instanceId, "auth.respond")),
      );
    },
    [WS_METHODS.providerAuthComplete]: (i) =>
      client.providerAuthComplete({ session_id: i.flowId, callback_url: i.callbackUrl }).pipe(
        Effect.map((raw) => emitAuth(buildAuthStateFromWire(i.instanceId, raw, i.flowId))),
        Effect.mapError(setupErr(i.instanceId, "auth.complete")),
      ),
    [WS_METHODS.providerAuthCancel]: (i) =>
      client.providerAuthCancel({ session_id: i.flowId }).pipe(
        Effect.map((raw) => emitAuth(buildAuthStateFromWire(i.instanceId, { status: "cancelled", ...raw }, i.flowId))),
        Effect.mapError(setupErr(i.instanceId, "auth.cancel")),
      ),
    [WS_METHODS.providerAuthLogout]: ({ instanceId }) =>
      client.providerAuthLogout({ provider: instanceId }).pipe(Effect.map(() => emitAuth(blankAuthState(instanceId))), Effect.mapError(setupErr(instanceId, "auth.logout"))),
    [WS_METHODS.providerAuthRemoveMethod]: ({ instanceId, methodId }) =>
      client.providerAuthLogout({ provider: instanceId, method: methodId }).pipe(Effect.map(() => emitAuth(blankAuthState(instanceId))), Effect.mapError(setupErr(instanceId, "auth.removeMethod"))),
    [WS_METHODS.providerAuthSubscribe]: ({ instanceId }) =>
      Stream.concat(
        Stream.succeed(currentAuth(instanceId)),
        listening<ProviderAuthState>((emit) => {
          const onState = (s: ProviderAuthState) => { if (s.instanceId === instanceId) emit(s); };
          authListeners.add(onState);
          const stop = store.listenEvents((ev) => {
            if (ev.event === "harness_updated" && ev.data.harness_id === instanceId) {
              emit(emitAuth(blankAuthState(instanceId, ev.data.ok ? "succeeded" : "idle")));
            }
          });
          return () => { authListeners.delete(onState); stop(); };
        }),
      ),

    [WS_METHODS.providerInstallCancel]: ({ instanceId, operationId }) =>
      client.providerInstallCancel({ id: instanceId, operation_id: operationId }).pipe(
        Effect.map(() => idleInstallState(driverKindFor(store, instanceId), { operationId, phase: "cancelled" })),
        Effect.mapError(setupErr(instanceId, "install.cancel")),
      ),
    [WS_METHODS.providerInstallRemove]: ({ instanceId }) =>
      client.providerInstallDelete(instanceId).pipe(
        Effect.map(() => idleInstallState(driverKindFor(store, instanceId))),
        Effect.mapError(setupErr(instanceId, "install.remove")),
      ),
    [WS_METHODS.providerConsumeResetCredit]: () => Effect.succeed({ outcome: "nothingToReset" as const }),
    [WS_METHODS.providerUploadFeedback]: (i) =>
      client.serverClientError({ source: "provider.feedback", client: "falq", message: i.reason ?? `Feedback uploaded for thread ${i.threadId}`, url: `thread://${i.threadId}` }).pipe(
        Effect.map(() => ({ feedbackId: `fb-${i.threadId}-${store.now()}` })),
        Effect.mapError((cause) => new ProviderUploadFeedbackError({ threadId: i.threadId, cause })),
      ),

    [WS_METHODS.sourceControlCloneRepository]: (i) => {
      const provider = i.provider ?? SourceControlProviderKind.make("github");
      const slug = i.repository?.trim() ?? "";
      const remoteUrl = i.remoteUrl?.trim() || (slug ? (i.protocol === "ssh" ? `git@github.com:${slug}.git` : `https://github.com/${slug}.git`) : "");
      if (!remoteUrl) {
        return Effect.fail(new SourceControlRepositoryError({ provider, operation: "cloneRepository", detail: "Either remoteUrl or repository is required to clone." }));
      }
      const parts = i.destinationPath.replace(/\/+$/, "").split("/");
      const name = parts.pop() || "repo";
      return client.cloneProject({ url: remoteUrl, parent_dir: parts.join("/") || "/", name }).pipe(
        Effect.map((reply) => {
          const nameWithOwner = slug || parseRepoNameWithOwner(remoteUrl);
          const repository: SourceControlRepositoryInfo | null = nameWithOwner
            ? { provider, nameWithOwner, url: `https://github.com/${nameWithOwner}`, sshUrl: `git@github.com:${nameWithOwner}.git` }
            : null;
          return { cwd: reply.path || i.destinationPath, remoteUrl, repository };
        }),
        Effect.mapError((cause) => new SourceControlRepositoryError({ provider, operation: "cloneRepository", detail: messageOf(cause), cause })),
      );
    },
    [WS_METHODS.sourceControlPublishHost]: ({ provider }) =>
      client.sourceControlGithubAccess().pipe(
        Effect.map((raw) => ({ host: asString(raw.host, "github.com").trim() || "github.com" })),
        Effect.mapError((cause) => new SourceControlRepositoryError({ provider, operation: "publishHost", detail: messageOf(cause), cause })),
      ),
    [WS_METHODS.sourceControlAppAccess]: () =>
      client.sourceControlGithubAccess().pipe(
        Effect.map((raw) => ({ status: asBoolean(raw.authenticated) ? ("covered" as const) : ("signed-out" as const) })),
        Effect.catch(() => Effect.succeed({ status: "signed-out" as const })),
      ),
    [WS_METHODS.sourceControlSignInStart]: ({ host, provider }) =>
      client.sourceControlGithubSignInStart({ host, provider }).pipe(
        Effect.map((raw) => {
          const sid = asString(raw.session_id).trim();
          if (sid) ghSignInSessions.set(host, sid);
          return {
            userCode: asString(raw.user_code || raw.command, "gh auth login --web").trim() || "gh auth login --web",
            verificationUri: asString(raw.verification_uri, `https://${host}/login/device`).trim() || "https://github.com/login/device",
            expiresAt: store.now() + 15 * 60_000,
          };
        }),
        Effect.mapError(signInErr(provider, host)),
      ),
    [WS_METHODS.sourceControlSignInWait]: ({ host, provider }) =>
      Effect.gen(function* () {
        const sid = ghSignInSessions.get(host) ?? "";
        if (!sid) return yield* signInErr(provider, host, "not-started", "GitHub sign-in has not been started for this host.")();
        const raw = yield* client.sourceControlGithubSignInWait({ session_id: sid }).pipe(Effect.mapError(signInErr(provider, host)));
        if (asString(raw.status).trim() === "cancelled") {
          ghSignInSessions.delete(host);
          return yield* signInErr(provider, host, "cancelled", "GitHub sign-in was cancelled.")();
        }
        if (asBoolean(raw.authenticated)) {
          ghSignInSessions.delete(host);
          return { account: asString(raw.account, "github").trim() || "github" };
        }
        return yield* signInErr(provider, host, "failed", asBoolean(raw.missing_tool) ? "GitHub CLI (`gh`) is not installed on this host." : "GitHub sign-in is still pending.")();
      }),
    [WS_METHODS.sourceControlSignInCancel]: ({ host, provider }) =>
      Effect.gen(function* () {
        const sid = ghSignInSessions.get(host) ?? "";
        ghSignInSessions.delete(host);
        if (sid) yield* client.sourceControlGithubSignInCancel({ session_id: sid }).pipe(Effect.asVoid, Effect.mapError(signInErr(provider, host)));
      }),
  };
}

/**
 * Wave 3+4B: ACP Registry, Provider Auth/Install, and Pure GitHub Source Control RPC handlers.
 *
 * Covers:
 * - ACP Registry: `server.listAcpRegistryProviders`, `server.setAcpRegistryProvider`,
 *   `server.disableAcpRegistryProvider`, `server.logoutAcpRegistry`,
 *   `server.acceptAcpRegistryUrlAuth`, `server.uninstallAcpRegistryManagedBinary`
 * - Provider Auth & Install: `provider.auth.start`, `provider.auth.respond`,
 *   `provider.auth.complete`, `provider.auth.cancel`, `provider.auth.logout`,
 *   `provider.auth.removeMethod`, `provider.auth.subscribe`,
 *   `provider.install.cancel`, `provider.install.remove`,
 *   `provider.consumeResetCredit`, `provider.uploadFeedback`
 * - Pure GitHub Source Control: `sourceControl.cloneRepository`,
 *   `sourceControl.publishHost`, `sourceControl.appAccess`,
 *   `sourceControl.signInStart`, `sourceControl.signInWait`, `sourceControl.signInCancel`
 */
import {
  type AcpRegistryConfigurableProvider,
  AcpRegistryOperationError,
} from "@falq/contracts/acpRegistry";
import { ProviderUploadFeedbackError } from "@falq/contracts/provider";
import { ProviderDriverKind, type ProviderInstanceId } from "@falq/contracts/providerInstance";
import {
  type ProviderAuthInteraction,
  type ProviderAuthState,
  type ProviderInstallState,
  ProviderSetupError,
} from "@falq/contracts/providerSetup";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  SourceControlProviderKind,
  SourceControlRepositoryError,
  type SourceControlRepositoryInfo,
  SourceControlSignInError,
} from "@falq/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { FalqClient } from "./client.ts";
import { type Handlers, listening, messageOf } from "./rpc.ts";
import type { FalqStore } from "./store.ts";

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asBoolean = (value: unknown, fallback = false): boolean =>
  typeof value === "boolean" ? value : fallback;

const isHttpUrl = (value: string): boolean => /^https?:\/\//i.test(value.trim());

function normalizeAuthPhase(rawStatus: string): ProviderAuthState["phase"] {
  switch (rawStatus.toLowerCase()) {
    case "authenticated":
    case "completed":
    case "succeeded":
      return "succeeded";
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "failed":
    case "error":
    case "missing_tool":
      return "failed";
    case "responded":
    case "verifying":
      return "verifying";
    case "starting":
      return "starting";
    case "idle":
      return "idle";
    default:
      return "waiting";
  }
}

function buildAuthStateFromWire(
  instanceId: ProviderInstanceId,
  raw: Record<string, unknown>,
  fallbackFlowId: string | null = null,
): ProviderAuthState {
  const flowId = asString(raw.session_id).trim() || fallbackFlowId;
  const status = asString(raw.status, "pending").trim();
  const phase = normalizeAuthPhase(status);
  const rawUri = asString(raw.verification_uri).trim();
  const authorizationUrl = isHttpUrl(rawUri) ? rawUri : null;
  const userCode = asString(raw.user_code).trim();
  const instructions = asString(raw.instructions).trim();
  const account = asString(raw.account).trim();

  let interaction: ProviderAuthInteraction | null = null;
  if (phase === "waiting" && flowId !== null) {
    if (authorizationUrl !== null && userCode !== "") {
      interaction = {
        type: "deviceCode",
        id: flowId,
        url: authorizationUrl,
        userCode,
      };
    } else if (authorizationUrl !== null) {
      interaction = {
        type: "browser",
        id: flowId,
        url: authorizationUrl,
        requiresConsent: false,
      };
    } else {
      interaction = {
        type: "credentials",
        id: flowId,
        fields: [{ name: "api_key", label: "API Key", secret: true }],
      };
    }
  }

  return {
    instanceId,
    phase,
    flowId,
    authorizationUrl,
    expiresAt: null,
    message: instructions || (account !== "" ? `Signed in as ${account}` : null),
    interaction,
    credentialOwner: "provider",
  };
}

function driverKindForInstance(store: FalqStore, instanceId: ProviderInstanceId): ProviderDriverKind {
  const existing = store.config().providers.find((provider) => provider.instanceId === instanceId);
  if (existing !== undefined) return existing.driver;
  const raw = String(instanceId).trim();
  return ProviderDriverKind.make(raw || "acp");
}

function idleInstallState(
  driver: ProviderDriverKind,
  overrides?: Partial<ProviderInstallState>,
): ProviderInstallState {
  return {
    driver,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
    ...overrides,
  };
}

function parseRepoNameWithOwner(remoteUrl: string): string {
  const cleaned = remoteUrl.trim().replace(/\.git$/i, "");
  const sshMatch = /^[^@]+@[^:]+:(.+)$/.exec(cleaned);
  if (sshMatch?.[1]) return sshMatch[1].replace(/^\/+/, "");
  try {
    const parsed = new URL(cleaned);
    return parsed.pathname.replace(/^\/+/, "");
  } catch {
    return cleaned;
  }
}

export function providerAuthHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
}): Handlers {
  const { client, store } = context;

  const authStatesByInstance = new Map<string, ProviderAuthState>();
  const authListeners = new Set<(state: ProviderAuthState) => void>();
  const ghSignInSessionByHost = new Map<string, string>();

  const emitAuthState = (state: ProviderAuthState): ProviderAuthState => {
    authStatesByInstance.set(state.instanceId, state);
    for (const listener of authListeners) listener(state);
    return state;
  };

  const currentAuthState = (instanceId: ProviderInstanceId): ProviderAuthState => {
    const cached = authStatesByInstance.get(instanceId);
    if (cached !== undefined) return cached;
    const provider = store.config().providers.find((p) => p.instanceId === instanceId);
    const phase: ProviderAuthState["phase"] =
      provider?.auth.status === "authenticated" ? "succeeded" : "idle";
    return {
      instanceId,
      phase,
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: provider?.auth.label ?? null,
      interaction: null,
      credentialOwner: "provider",
    };
  };

  const setupError = (instanceId: ProviderInstanceId, operation: string) => (error: unknown) =>
    new ProviderSetupError({
      instanceId,
      operation,
      detail: messageOf(error),
      cause: error,
    });

  return {
    // ---- ACP Registry ----
    [WS_METHODS.serverListAcpRegistryProviders]: () =>
      client.acpRegistryProvidersList().pipe(
        Effect.map((raw) => {
          const providers: Array<AcpRegistryConfigurableProvider> = [];
          for (const entry of asArray(raw.providers)) {
            const rec = asRecord(entry);
            const providerId = asString(rec.id || rec.providerId).trim();
            if (providerId === "") continue;
            const dist = asString(rec.distribution, "acp").trim() || "acp";
            const repo = asString(rec.repository || rec.base_url || rec.baseUrl).trim();
            const enabled = asBoolean(rec.enabled, false);
            const installed = asBoolean(rec.installed, false);
            providers.push({
              providerId,
              supported: [dist],
              required: false,
              current:
                enabled || installed
                  ? {
                      apiType: asString(rec.api_type || rec.apiType, dist).trim() || dist,
                      baseUrl: repo,
                    }
                  : null,
            });
          }
          return { providers };
        }),
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "providers_list_failed",
              message: messageOf(cause),
              cause,
            }),
        ),
      ),

    [WS_METHODS.serverSetAcpRegistryProvider]: (input) =>
      client
        .acpRegistryProviderSave({
          id: input.providerId,
          instance_id: input.instanceId,
          project_id: input.projectId,
          api_type: input.apiType,
          base_url: input.baseUrl,
          enabled: true,
          ...(input.headers !== undefined ? { headers: input.headers } : {}),
        })
        .pipe(
          Effect.map(() => ({ configured: true as const })),
          Effect.mapError(
            (cause) =>
              new AcpRegistryOperationError({
                reason: "provider_configuration_failed",
                message: messageOf(cause),
                cause,
              }),
          ),
        ),

    [WS_METHODS.serverDisableAcpRegistryProvider]: (input) =>
      client.acpRegistryProviderDelete(input.providerId).pipe(
        Effect.map(() => ({ disabled: true as const })),
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "provider_configuration_failed",
              message: messageOf(cause),
              cause,
            }),
        ),
      ),

    [WS_METHODS.serverLogoutAcpRegistry]: (input) =>
      client.acpRegistryProviderLogout(input.instanceId).pipe(
        Effect.map(() => ({ loggedOut: true as const })),
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "logout_failed",
              message: messageOf(cause),
              cause,
            }),
        ),
      ),

    [WS_METHODS.serverAcceptAcpRegistryUrlAuth]: (input) =>
      client
        .acpRegistryProviderAcceptUrlAuth(input.instanceId, {
          elicitation_id: input.elicitationId,
        })
        .pipe(
          Effect.map((raw) => ({
            accepted: asBoolean(raw.url_auth_accepted, asBoolean(raw.accepted, true)),
          })),
        ),

    [WS_METHODS.serverUninstallAcpRegistryManagedBinary]: (input) =>
      client.providerInstallDelete(input.agentId).pipe(
        Effect.map((raw) => ({
          agentId: input.agentId,
          removed: asBoolean(raw.removed, true),
        })),
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "install_failed",
              message: messageOf(cause),
              cause,
            }),
        ),
      ),

    // ---- Provider Auth ----
    [WS_METHODS.providerAuthStart]: (input) =>
      client
        .providerAuthStart({
          provider: input.instanceId,
          ...(input.methodId !== undefined ? { method: input.methodId } : {}),
          ...(input.returnUrl !== undefined ? { return_url: input.returnUrl } : {}),
          ...(input.callbackMode !== undefined ? { callback_mode: input.callbackMode } : {}),
        })
        .pipe(
          Effect.map((raw) => emitAuthState(buildAuthStateFromWire(input.instanceId, raw))),
          Effect.mapError(setupError(input.instanceId, "auth.start")),
        ),

    [WS_METHODS.providerAuthRespond]: (input) => {
      const payload: Record<string, unknown> = {
        session_id: input.flowId,
        interaction_id: input.interactionId,
      };
      switch (input.response.type) {
        case "credentials": {
          const vals = input.response.values;
          const apiKey =
            vals.api_key ??
            vals.apiKey ??
            vals.token ??
            Object.values(vals).find((v) => v.trim() !== "") ??
            "";
          payload.api_key = apiKey;
          payload.values = vals;
          break;
        }
        case "terminal":
          payload.response = input.response.data;
          break;
        case "browser":
          payload.response = input.response.action;
          break;
        case "plaintextStorage":
          payload.response = input.response.allow ? "allow" : "deny";
          break;
      }
      return client.providerAuthRespond(payload).pipe(
        Effect.map((raw) =>
          emitAuthState(buildAuthStateFromWire(input.instanceId, raw, input.flowId)),
        ),
        Effect.mapError(setupError(input.instanceId, "auth.respond")),
      );
    },

    [WS_METHODS.providerAuthComplete]: (input) =>
      client
        .providerAuthComplete({
          session_id: input.flowId,
          callback_url: input.callbackUrl,
        })
        .pipe(
          Effect.map((raw) =>
            emitAuthState(buildAuthStateFromWire(input.instanceId, raw, input.flowId)),
          ),
          Effect.mapError(setupError(input.instanceId, "auth.complete")),
        ),

    [WS_METHODS.providerAuthCancel]: (input) =>
      client
        .providerAuthCancel({
          session_id: input.flowId,
        })
        .pipe(
          Effect.map((raw) =>
            emitAuthState(
              buildAuthStateFromWire(
                input.instanceId,
                { status: "cancelled", ...raw },
                input.flowId,
              ),
            ),
          ),
          Effect.mapError(setupError(input.instanceId, "auth.cancel")),
        ),

    [WS_METHODS.providerAuthLogout]: (input) =>
      client
        .providerAuthLogout({
          provider: input.instanceId,
        })
        .pipe(
          Effect.map(() =>
            emitAuthState({
              instanceId: input.instanceId,
              phase: "idle",
              flowId: null,
              authorizationUrl: null,
              expiresAt: null,
              message: null,
              interaction: null,
              credentialOwner: "provider",
            }),
          ),
          Effect.mapError(setupError(input.instanceId, "auth.logout")),
        ),

    [WS_METHODS.providerAuthRemoveMethod]: (input) =>
      client
        .providerAuthLogout({
          provider: input.instanceId,
          method: input.methodId,
        })
        .pipe(
          Effect.map(() =>
            emitAuthState({
              instanceId: input.instanceId,
              phase: "idle",
              flowId: null,
              authorizationUrl: null,
              expiresAt: null,
              message: null,
              interaction: null,
              credentialOwner: "provider",
            }),
          ),
          Effect.mapError(setupError(input.instanceId, "auth.removeMethod")),
        ),

    [WS_METHODS.providerAuthSubscribe]: (input) =>
      Stream.concat(
        Stream.succeed(currentAuthState(input.instanceId)),
        listening<ProviderAuthState>((emit) => {
          const onState = (state: ProviderAuthState) => {
            if (state.instanceId === input.instanceId) emit(state);
          };
          authListeners.add(onState);
          const stopEvents = store.listenEvents((event) => {
            if (event.event === "harness_updated" && event.data.harness_id === input.instanceId) {
              emit(
                emitAuthState({
                  instanceId: input.instanceId,
                  phase: event.data.ok ? "succeeded" : "idle",
                  flowId: null,
                  authorizationUrl: null,
                  expiresAt: null,
                  message: null,
                  interaction: null,
                  credentialOwner: "provider",
                }),
              );
            }
          });
          return () => {
            authListeners.delete(onState);
            stopEvents();
          };
        }),
      ),

    // ---- Provider Install & Extras ----
    [WS_METHODS.providerInstallCancel]: (input) =>
      client
        .providerInstallCancel({
          id: input.instanceId,
          operation_id: input.operationId,
        })
        .pipe(
          Effect.map(() =>
            idleInstallState(driverKindForInstance(store, input.instanceId), {
              operationId: input.operationId,
              phase: "cancelled",
            }),
          ),
          Effect.mapError(setupError(input.instanceId, "install.cancel")),
        ),

    [WS_METHODS.providerInstallRemove]: (input) =>
      client.providerInstallDelete(input.instanceId).pipe(
        Effect.map(() =>
          idleInstallState(driverKindForInstance(store, input.instanceId), {
            phase: "idle",
            canRemove: false,
            installedVersion: null,
          }),
        ),
        Effect.mapError(setupError(input.instanceId, "install.remove")),
      ),

    [WS_METHODS.providerConsumeResetCredit]: () =>
      Effect.succeed({ outcome: "nothingToReset" as const }),

    [WS_METHODS.providerUploadFeedback]: (input) =>
      client
        .serverClientError({
          source: "provider.feedback",
          client: "falq",
          message: input.reason ?? `Feedback uploaded for thread ${input.threadId}`,
          url: `thread://${input.threadId}`,
        })
        .pipe(
          Effect.map(() => ({
            feedbackId: `fb-${input.threadId}-${store.now()}`,
          })),
          Effect.mapError(
            (cause) =>
              new ProviderUploadFeedbackError({
                threadId: input.threadId,
                cause,
              }),
          ),
        ),

    // ---- Pure GitHub Source Control ----
    [WS_METHODS.sourceControlCloneRepository]: (input) => {
      const provider = input.provider ?? SourceControlProviderKind.make("github");
      const repoSlug = input.repository?.trim() ?? "";
      const remoteUrl =
        input.remoteUrl?.trim() ||
        (repoSlug !== ""
          ? input.protocol === "ssh"
            ? `git@github.com:${repoSlug}.git`
            : `https://github.com/${repoSlug}.git`
          : "");
      if (remoteUrl === "") {
        return Effect.fail(
          new SourceControlRepositoryError({
            provider,
            operation: "cloneRepository",
            detail: "Either remoteUrl or repository is required to clone.",
          }),
        );
      }
      const destParts = input.destinationPath.replace(/\/+$/, "").split("/");
      const folderName = destParts.pop() || "repo";
      const parentDir = destParts.join("/") || "/";
      return client
        .cloneProject({
          url: remoteUrl,
          parent_dir: parentDir,
          name: folderName,
        })
        .pipe(
          Effect.map((reply) => {
            const nameWithOwner = repoSlug || parseRepoNameWithOwner(remoteUrl);
            const repository: SourceControlRepositoryInfo | null =
              nameWithOwner !== ""
                ? {
                    provider,
                    nameWithOwner,
                    url: `https://github.com/${nameWithOwner}`,
                    sshUrl: `git@github.com:${nameWithOwner}.git`,
                  }
                : null;
            return {
              cwd: reply.path || input.destinationPath,
              remoteUrl,
              repository,
            };
          }),
          Effect.mapError(
            (cause) =>
              new SourceControlRepositoryError({
                provider,
                operation: "cloneRepository",
                detail: messageOf(cause),
                cause,
              }),
          ),
        );
    },

    [WS_METHODS.sourceControlPublishHost]: (input) =>
      client.sourceControlGithubAccess().pipe(
        Effect.map((raw) => {
          const host = asString(raw.host, "github.com").trim();
          return { host: host === "" ? "github.com" : host };
        }),
        Effect.mapError(
          (cause) =>
            new SourceControlRepositoryError({
              provider: input.provider,
              operation: "publishHost",
              detail: messageOf(cause),
              cause,
            }),
        ),
      ),

    [WS_METHODS.sourceControlAppAccess]: () =>
      client.sourceControlGithubAccess().pipe(
        Effect.map((raw) => ({
          status: asBoolean(raw.authenticated, false)
            ? ("covered" as const)
            : ("signed-out" as const),
        })),
        Effect.catch(() => Effect.succeed({ status: "signed-out" as const })),
      ),

    [WS_METHODS.sourceControlSignInStart]: (input) =>
      client
        .sourceControlGithubSignInStart({
          host: input.host,
          provider: input.provider,
        })
        .pipe(
          Effect.map((raw) => {
            const sessionId = asString(raw.session_id).trim();
            if (sessionId !== "") {
              ghSignInSessionByHost.set(input.host, sessionId);
            }
            const userCode = asString(raw.user_code || raw.command, "gh auth login --web").trim();
            const verificationUri = asString(
              raw.verification_uri,
              `https://${input.host}/login/device`,
            ).trim();
            return {
              userCode: userCode || "gh auth login --web",
              verificationUri: verificationUri || "https://github.com/login/device",
              expiresAt: store.now() + 15 * 60_000,
            };
          }),
          Effect.mapError(
            (cause) =>
              new SourceControlSignInError({
                provider: input.provider,
                host: input.host,
                reason: "failed",
                detail: messageOf(cause),
                cause,
              }),
          ),
        ),

    [WS_METHODS.sourceControlSignInWait]: (input) =>
      Effect.gen(function* () {
        const sessionId = ghSignInSessionByHost.get(input.host) ?? "";
        if (sessionId === "") {
          return yield* new SourceControlSignInError({
            provider: input.provider,
            host: input.host,
            reason: "not-started",
            detail: "GitHub sign-in has not been started for this host.",
          });
        }
        const raw = yield* client
          .sourceControlGithubSignInWait({ session_id: sessionId })
          .pipe(
            Effect.mapError(
              (cause) =>
                new SourceControlSignInError({
                  provider: input.provider,
                  host: input.host,
                  reason: "failed",
                  detail: messageOf(cause),
                  cause,
                }),
            ),
          );
        const status = asString(raw.status).trim();
        if (status === "cancelled") {
          ghSignInSessionByHost.delete(input.host);
          return yield* new SourceControlSignInError({
            provider: input.provider,
            host: input.host,
            reason: "cancelled",
            detail: "GitHub sign-in was cancelled.",
          });
        }
        if (asBoolean(raw.authenticated, false)) {
          ghSignInSessionByHost.delete(input.host);
          return {
            account: asString(raw.account, "github").trim() || "github",
          };
        }
        return yield* new SourceControlSignInError({
          provider: input.provider,
          host: input.host,
          reason: "failed",
          detail: asBoolean(raw.missing_tool, false)
            ? "GitHub CLI (`gh`) is not installed on this host."
            : "GitHub sign-in is still pending.",
        });
      }),

    [WS_METHODS.sourceControlSignInCancel]: (input) =>
      Effect.gen(function* () {
        const sessionId = ghSignInSessionByHost.get(input.host) ?? "";
        ghSignInSessionByHost.delete(input.host);
        if (sessionId === "") return;
        yield* client.sourceControlGithubSignInCancel({ session_id: sessionId }).pipe(
          Effect.asVoid,
          Effect.mapError(
            (cause) =>
              new SourceControlSignInError({
                provider: input.provider,
                host: input.host,
                reason: "failed",
                detail: messageOf(cause),
                cause,
              }),
          ),
        );
      }),
  };
}

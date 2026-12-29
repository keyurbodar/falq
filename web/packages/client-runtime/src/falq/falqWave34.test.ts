/**
 * Wave 3+4B verification suite:
 * 1. ACP Registry, Provider Auth/Install, and Pure GitHub Source Control (`providerAuth.ts`)
 * 2. Preview Browser Sessions + Device Controller + live WS events (`previewAndDevices.ts`)
 * 3. Server/Process/OTLP Diagnostics + Cross-Machine `peerLinks.*` + live WS events (`serverAndPeers.ts`)
 * 4. Meta-audit proving 0 non-SKIP `WS_METHODS` remain unwired in `src/falq/`
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@falq/contracts/baseSchemas";
import { BrowserProfileId } from "@falq/contracts/browserProfile";
import { ProviderDriverKind, ProviderInstanceId } from "@falq/contracts/providerInstance";
import { WS_METHODS } from "@falq/contracts/rpc";
import { SourceControlProviderKind } from "@falq/contracts/sourceControl";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import type { RpcSession } from "../rpc/session.ts";
import { FalqTestServer } from "./falqTestServer.ts";
import { connect, driverLayer } from "./falqTestSession.ts";

const P1 = ProjectId.make("p1");
const T1 = ThreadId.make("t1");
const ENV_PEER = EnvironmentId.make("falq-machine:peer-1");
const GH = SourceControlProviderKind.make("github");
const CLAUDE = ProviderInstanceId.make("claude");

const bodies = (server: FalqTestServer, route: string) =>
  server.requested(route).map(({ body }) => body);

const withSession = <A, E>(
  server: FalqTestServer,
  use: (session: RpcSession) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const { session } = yield* connect;
    return yield* use(session);
  }).pipe(Effect.scoped, Effect.provide(driverLayer(server, null, null)));

describe("Wave 3+4B: ACP Registry, Provider Auth & Pure GitHub Source Control", () => {
  it.live("wires all ACP registry provider endpoints", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/acp-registry/providers", () => ({
      ok: true,
      providers: [
        {
          id: "goose",
          name: "Goose",
          distribution: "npx",
          repository: "https://github.com/block/goose",
          enabled: true,
          installed: true,
        },
      ],
    }));
    server.on("POST /api/v1/acp-registry/providers", () => ({
      ok: true,
      provider: { id: "goose", enabled: true, installed: true },
    }));
    server.on("DELETE /api/v1/acp-registry/providers/goose", () => ({
      ok: true,
      id: "goose",
      removed: true,
    }));
    server.on("POST /api/v1/acp-registry/providers/claude/logout", () => ({
      ok: true,
      id: "claude",
      logged_out: true,
    }));
    server.on("POST /api/v1/acp-registry/providers/claude/accept-url-auth", () => ({
      ok: true,
      id: "claude",
      url_auth_accepted: true,
    }));
    server.on("DELETE /api/v1/providers/install/goose", () => ({
      ok: true,
      id: "goose",
      removed: true,
    }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const listed = yield* session.client[WS_METHODS.serverListAcpRegistryProviders]({
          instanceId: CLAUDE,
          projectId: P1,
        });
        expect(listed.providers).toHaveLength(1);
        expect(listed.providers[0]?.providerId).toBe("goose");
        expect(listed.providers[0]?.current?.baseUrl).toBe("https://github.com/block/goose");

        const setRes = yield* session.client[WS_METHODS.serverSetAcpRegistryProvider]({
          instanceId: CLAUDE,
          projectId: P1,
          providerId: "goose",
          apiType: "openai",
          baseUrl: "https://api.example.com",
        });
        expect(setRes.configured).toBe(true);
        expect(bodies(server, "POST /api/v1/acp-registry/providers")[0]).toMatchObject({
          id: "goose",
          api_type: "openai",
          base_url: "https://api.example.com",
        });

        const disabled = yield* session.client[WS_METHODS.serverDisableAcpRegistryProvider]({
          instanceId: CLAUDE,
          projectId: P1,
          providerId: "goose",
        });
        expect(disabled.disabled).toBe(true);

        const loggedOut = yield* session.client[WS_METHODS.serverLogoutAcpRegistry]({
          instanceId: CLAUDE,
        });
        expect(loggedOut.loggedOut).toBe(true);

        const accepted = yield* session.client[WS_METHODS.serverAcceptAcpRegistryUrlAuth]({
          instanceId: CLAUDE,
          elicitationId: "elicit-1",
        });
        expect(accepted.accepted).toBe(true);

        const uninstalled = yield* session.client[
          WS_METHODS.serverUninstallAcpRegistryManagedBinary
        ]({
          agentId: "goose",
        });
        expect(uninstalled).toEqual({ agentId: "goose", removed: true });
      }),
    );
  });

  it.live("wires provider.auth.*, provider.install.*, consumeResetCredit, and uploadFeedback", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/providers/auth/start", () => ({
      ok: true,
      session_id: "auth-1",
      provider: "claude",
      method: "api_key",
      status: "pending",
      verification_uri: "https://console.anthropic.com/login",
      instructions: "Enter API key",
    }));
    server.on("POST /api/v1/providers/auth/respond", () => ({
      ok: true,
      session_id: "auth-1",
      provider: "claude",
      status: "responded",
      vault_stored: true,
    }));
    server.on("POST /api/v1/providers/auth/complete", () => ({
      ok: true,
      session_id: "auth-1",
      provider: "claude",
      status: "completed",
      vault_stored: true,
    }));
    server.on("POST /api/v1/providers/auth/cancel", () => ({
      ok: true,
      session_id: "auth-1",
      provider: "claude",
      status: "cancelled",
    }));
    server.on("POST /api/v1/providers/auth/logout", () => ({
      ok: true,
      provider: "claude",
      logged_out: true,
    }));
    server.on("POST /api/v1/providers/install/cancel", () => ({
      ok: true,
      id: "claude",
      status: "cancelled",
      removed: false,
    }));
    server.on("DELETE /api/v1/providers/install/claude", () => ({
      ok: true,
      id: "claude",
      status: "removed",
      removed: true,
    }));
    server.on("POST /api/v1/server/client-error", () => ({
      ok: true,
      recorded: true,
      timestamp_ms: 1000,
    }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const subFiber = yield* session.client[WS_METHODS.providerAuthSubscribe]({
          instanceId: CLAUDE,
        }).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
        yield* Effect.sleep("10 millis");

        const started = yield* session.client[WS_METHODS.providerAuthStart]({
          instanceId: CLAUDE,
          methodId: "api_key",
        });
        expect(started.phase).toBe("waiting");
        expect(started.flowId).toBe("auth-1");
        expect(started.authorizationUrl).toBe("https://console.anthropic.com/login");

        const authEvents = yield* Fiber.join(subFiber);
        expect(authEvents).toHaveLength(2);
        expect(authEvents[1]?.flowId).toBe("auth-1");

        const responded = yield* session.client[WS_METHODS.providerAuthRespond]({
          instanceId: CLAUDE,
          flowId: "auth-1",
          interactionId: "auth-1",
          response: { type: "credentials", values: { api_key: "sk-test-123" } },
        });
        expect(responded.phase).toBe("verifying");

        const completed = yield* session.client[WS_METHODS.providerAuthComplete]({
          instanceId: CLAUDE,
          flowId: "auth-1",
          callbackUrl: "https://localhost/callback?code=abc",
        });
        expect(completed.phase).toBe("succeeded");

        const cancelled = yield* session.client[WS_METHODS.providerAuthCancel]({
          instanceId: CLAUDE,
          flowId: "auth-1",
        });
        expect(cancelled.phase).toBe("cancelled");

        const removedMethod = yield* session.client[WS_METHODS.providerAuthRemoveMethod]({
          instanceId: CLAUDE,
          methodId: "api_key",
        });
        expect(removedMethod.phase).toBe("idle");

        const loggedOut = yield* session.client[WS_METHODS.providerAuthLogout]({
          instanceId: CLAUDE,
        });
        expect(loggedOut.phase).toBe("idle");

        const installCancelled = yield* session.client[WS_METHODS.providerInstallCancel]({
          instanceId: CLAUDE,
          operationId: "op-1",
        });
        expect(installCancelled.phase).toBe("cancelled");

        const installRemoved = yield* session.client[WS_METHODS.providerInstallRemove]({
          instanceId: CLAUDE,
        });
        expect(installRemoved.phase).toBe("idle");
        expect(installRemoved.canRemove).toBe(false);

        const credit = yield* session.client[WS_METHODS.providerConsumeResetCredit]({
          instanceId: CLAUDE,
        });
        expect(credit.outcome).toBe("nothingToReset");

        const feedback = yield* session.client[WS_METHODS.providerUploadFeedback]({
          threadId: T1,
          reason: "Slow response",
        });
        expect(feedback.feedbackId).toContain("fb-t1");
      }),
    );
  });

  it.live("wires Pure GitHub sourceControl.* endpoints", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/projects/clone", () => ({
      ok: true,
      clone_id: "c1",
      path: "/tmp/my-repo",
      error: "",
    }));
    server.on("GET /api/v1/source-control/github/access", () => ({
      ok: true,
      host: "github.com",
      authenticated: true,
      account: "octocat",
      scopes: ["repo"],
      missing_tool: false,
    }));
    server.on("POST /api/v1/source-control/github/signin/start", () => ({
      ok: true,
      session_id: "gh-sess-1",
      host: "github.com",
      status: "pending",
      command: "gh auth login --web",
    }));
    server.on("POST /api/v1/source-control/github/signin/wait", () => ({
      ok: true,
      session_id: "gh-sess-1",
      authenticated: true,
      status: "authenticated",
      account: "octocat",
      missing_tool: false,
    }));
    server.on("POST /api/v1/source-control/github/signin/cancel", () => ({
      ok: true,
      session_id: "gh-sess-2",
      status: "cancelled",
    }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const cloned = yield* session.client[WS_METHODS.sourceControlCloneRepository]({
          provider: GH,
          repository: "octocat/my-repo",
          destinationPath: "/tmp/my-repo",
        });
        expect(cloned.cwd).toBe("/tmp/my-repo");
        expect(cloned.repository?.nameWithOwner).toBe("octocat/my-repo");

        const host = yield* session.client[WS_METHODS.sourceControlPublishHost]({
          cwd: "/repo",
          provider: GH,
        });
        expect(host.host).toBe("github.com");

        const access = yield* session.client[WS_METHODS.sourceControlAppAccess]({
          provider: GH,
          host: "github.com",
          repository: "octocat/my-repo",
        });
        expect(access.status).toBe("covered");

        const prompt = yield* session.client[WS_METHODS.sourceControlSignInStart]({
          provider: GH,
          host: "github.com",
        });
        expect(prompt.verificationUri).toContain("github.com");

        const signedIn = yield* session.client[WS_METHODS.sourceControlSignInWait]({
          provider: GH,
          host: "github.com",
        });
        expect(signedIn.account).toBe("octocat");

        // Start again and cancel
        server.on("POST /api/v1/source-control/github/signin/start", () => ({
          ok: true,
          session_id: "gh-sess-2",
          host: "github.com",
          status: "pending",
          command: "gh auth login --web",
        }));
        yield* session.client[WS_METHODS.sourceControlSignInStart]({
          provider: GH,
          host: "github.com",
        });
        yield* session.client[WS_METHODS.sourceControlSignInCancel]({
          provider: GH,
          host: "github.com",
        });
        expect(bodies(server, "POST /api/v1/source-control/github/signin/cancel")[0]).toEqual({
          session_id: "gh-sess-2",
        });
      }),
    );
  });
});

describe("Wave 3+4B: Preview Sessions & Device Controller + Live WS Events", () => {
  it.live("wires preview.* CRUD and streams live preview_event pushes", () => {
    const server = new FalqTestServer();
    const baseSession = {
      id: "prev-1",
      url: "http://localhost:5173",
      thread_id: "t1",
      width: 1280,
      height: 800,
      zoom: 1.0,
      title: "App",
      created_at_ms: 1000,
      updated_at_ms: 2000,
    };
    server.on("POST /api/v1/preview/sessions", () => ({ ok: true, session: baseSession }));
    server.on("GET /api/v1/preview/sessions", () => ({ ok: true, sessions: [baseSession] }));
    server.on("PATCH /api/v1/preview/sessions/prev-1", (req) => ({
      ok: true,
      session: { ...baseSession, ...(req.body as Record<string, unknown>) },
    }));
    server.on("DELETE /api/v1/preview/sessions/prev-1", () => ({
      ok: true,
      id: "prev-1",
      deleted: true,
    }));
    server.on("POST /api/v1/preview/profiles/clear", () => ({ ok: true, cleared: true }));
    server.on("POST /api/v1/preview/status", () => ({ ok: true, recorded: true }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const opened = yield* session.client[WS_METHODS.previewOpen]({
          threadId: T1,
          url: "http://localhost:5173",
        });
        expect(opened.tabId).toBe("prev-1");

        const listed = yield* session.client[WS_METHODS.previewList]({ threadId: T1 });
        expect(listed.sessions).toHaveLength(1);

        const resized = yield* session.client[WS_METHODS.previewResize]({
          threadId: T1,
          tabId: "prev-1",
          viewport: { _tag: "freeform", width: 1024, height: 768 },
        });
        expect(resized.viewport).toEqual({ _tag: "freeform", width: 1024, height: 768 });

        const adjusted = yield* session.client[WS_METHODS.previewAdjust]({
          threadId: T1,
          tabId: "prev-1",
          zoomFactor: 1.25,
        });
        expect(adjusted.zoomFactor).toBe(1.25);

        yield* session.client[WS_METHODS.previewClearProfile]({
          profileId: BrowserProfileId.make("default"),
        });
        yield* session.client[WS_METHODS.previewReportProfiles]({
          profiles: [],
          defaultProfileId: BrowserProfileId.make("default"),
        });
        yield* session.client[WS_METHODS.previewReportStatus]({
          threadId: T1,
          tabId: "prev-1",
          navStatus: { _tag: "Success", url: "http://localhost:5173", title: "App" },
          canGoBack: false,
          canGoForward: false,
        });

        const themeAck = yield* session.client[WS_METHODS.subscribeHtmlPreviewTheme]({
          threadId: T1,
          theme: { appearance: "dark", colors: { "--bg": "#000000" } },
        }).pipe(Stream.take(1), Stream.runCollect);
        expect(themeAck).toEqual([true]);

        // Live preview_event subscription
        const previewFiber = yield* session.client[WS_METHODS.subscribePreviewEvents]({}).pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.sleep("10 millis");
        server.publish("app:events", "preview_event", {
          action: "opened",
          session_id: "prev-1",
          session: baseSession,
        });
        server.publish("app:events", "preview_event", {
          action: "closed",
          session_id: "prev-1",
          session: null,
        });
        const events = yield* Fiber.join(previewFiber);
        expect(events.map((e) => e.type)).toEqual(["opened", "closed"]);

        yield* session.client[WS_METHODS.previewClose]({ threadId: T1, tabId: "prev-1" });
        expect(server.requested("DELETE /api/v1/preview/sessions/prev-1")).toHaveLength(1);
      }),
    );
  });

  it.live("wires device.* endpoints and streams live device_state_updated pushes", () => {
    const server = new FalqTestServer();
    let rev = 1;
    server.on("GET /api/v1/devices", () => ({
      ok: true,
      host_status: "ready",
      devices: [
        {
          id: "emu-5554",
          host_id: "local",
          platform: "android",
          name: "Pixel 8",
          version: "14",
          booted: true,
          physical: false,
        },
      ],
      sessions: [],
      revision: rev,
    }));
    server.on("POST /api/v1/devices/configure", () => ({
      ok: true,
      host_status: "ready",
      devices: [],
      sessions: [],
      onboarding_completed: true,
      agent_access_enabled: true,
      revision: 2,
    }));
    server.on("POST /api/v1/devices/test-host", () => ({
      ok: true,
      host: { id: "mac-mini", label: "Mac Mini", kind: "ssh", hub_installed: true, agent_device_installed: true },
    }));
    server.on("POST /api/v1/devices/emu-5554/open", () => ({
      ok: true,
      session: {
        thread_id: "t1",
        host_id: "local",
        device_id: "emu-5554",
        platform: "android",
      },
    }));
    server.on("POST /api/v1/devices/emu-5554/close", () => ({ ok: true }));
    server.on("POST /api/v1/devices/emu-5554/shutdown", () => ({ ok: true }));
    server.on("GET /api/v1/devices/emu-5554/detail", () => ({
      ok: true,
      device_id: "emu-5554",
      host_id: "local",
      settings: { appearance: "dark" },
      foreground_app: { id: "com.example.app", name: "Example" },
    }));
    server.on("POST /api/v1/devices/emu-5554/action", () => ({
      ok: true,
      device_id: "emu-5554",
      host_id: "local",
      settings: { appearance: "light" },
      foreground_app: null,
    }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const listed = yield* session.client[WS_METHODS.deviceList]({});
        expect(listed.devices).toHaveLength(1);
        expect(listed.devices[0]?.id).toBe("emu-5554");

        const configured = yield* session.client[WS_METHODS.deviceConfigure]({
          enabled: true,
          agentAccessEnabled: true,
          onboardingCompleted: true,
        });
        expect(configured.agentAccessEnabled).toBe(true);

        const host = yield* session.client[WS_METHODS.deviceTestHost]({
          kind: "ssh",
          id: "mac-mini",
          label: "Mac Mini",
          target: "ubuntu@mac-mini.local",
        });
        expect(host.id).toBe("mac-mini");

        const opened = yield* session.client[WS_METHODS.deviceOpen]({
          threadId: T1,
          deviceId: "emu-5554",
          platform: "android",
        });
        expect(opened.deviceId).toBe("emu-5554");

        const detail = yield* session.client[WS_METHODS.deviceDetail]({
          deviceId: "emu-5554",
        });
        expect(detail.settings.appearance).toBe("dark");
        expect(detail.foregroundApp?.id).toBe("com.example.app");

        const acted = yield* session.client[WS_METHODS.deviceAction]({
          deviceId: "emu-5554",
          type: "setAppearance",
          value: "light",
        });
        expect(acted.settings.appearance).toBe("light");

        yield* session.client[WS_METHODS.deviceClose]({
          threadId: T1,
          deviceId: "emu-5554",
        });
        yield* session.client[WS_METHODS.deviceShutdown]({
          deviceId: "emu-5554",
          platform: "android",
        });

        // Live device_state_updated subscription
        const stateFiber = yield* session.client[WS_METHODS.subscribeDeviceState]({}).pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.sleep("10 millis");
        rev = 5;
        server.publish("app:events", "device_state_updated", {
          action: "updated",
          device_id: "emu-5554",
          revision: 5,
        });
        const states = yield* Fiber.join(stateFiber);
        expect(states).toHaveLength(2);
        expect(states[1]?.revision).toBeGreaterThanOrEqual(5);
      }),
    );
  });
});

describe("Wave 3+4B: Server Diagnostics & Cross-Machine peerLinks.*", () => {
  it.live("wires all server.*, process, OTLP, telemetry, wrapped, and self-update RPCs", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/server/probe", () => ({
      ok: true,
      status: "ok",
      server: "falq",
      timestamp_ms: 1700000000000,
    }));
    server.on("POST /api/v1/presence", () => ({ ok: true, devices: [] }));
    server.on("POST /api/v1/server/client-error", () => ({
      ok: true,
      recorded: true,
      timestamp_ms: 1700000000000,
    }));
    server.on("GET /api/v1/server/processes/history", () => ({
      ok: true,
      processes: [{ pid: 4242, label: "worker", turn_id: "turn-1", started_at_ms: 1000 }],
      pressure: { cpu: { some_avg10: 12.5 }, mem_total_kib: 1024, mem_available_kib: 512 },
      timestamp_ms: 1700000000000,
    }));
    server.on("POST /api/v1/server/processes/signal", () => ({
      ok: true,
      terminal_id: "4242",
      signal: "SIGINT",
      signaled: 1,
    }));
    server.on("GET /api/v1/server/wrapped-history", () => ({
      ok: true,
      total_threads: 5,
      total_projects: 2,
      total_messages: 40,
      generated_at_ms: 1700000000000,
      providers: [{ provider: "claude", threads: 5, cost_micro_usd: 2500000 }],
    }));
    server.on("GET /api/v1/models", () => ({
      models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
    }));
    server.on("GET /api/v1/server/runtime-mode-limits", () => ({
      ok: true,
      modes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
      harnesses: [{ harness: "claude", allowed_modes: ["auto", "full-access"], default_mode: "auto" }],
    }));
    server.on("POST /api/v1/server/otlp/check", () => ({
      ok: true,
      endpoint: "http://localhost:4318/v1/traces",
      reachable: true,
      status_code: 200,
      detail: "reachable (HTTP 200)",
    }));
    server.on("POST /api/v1/server/telemetry-tier", () => ({
      ok: true,
      tier: "verbose",
    }));
    server.on("POST /api/v1/models/refresh", () => ({
      models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4", harness: "claude" }],
    }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const probe = yield* session.client[WS_METHODS.serverProbe]({});
        expect(probe.serverTime).toBe(new Date(1700000000000).toISOString());

        yield* session.client[WS_METHODS.serverReportClientActivity]({
          clientId: "web-1",
          clientKind: "web",
          visible: true,
          focused: true,
          recentlyInteracted: true,
          scopes: [{ type: "thread", threadId: T1 }],
          observedAt: DateTime.makeUnsafe(1700000000000),
        });
        expect(server.requested("POST /api/v1/presence")).toHaveLength(1);

        const reported = yield* session.client[WS_METHODS.serverReportClientError]({
          runtime: "web",
          source: "window.error",
          errorTag: "TypeError",
          appFrames: ["assets/index-123.js:10"],
        });
        expect(reported).toBe(true);

        const procHist = yield* session.client[WS_METHODS.serverGetProcessResourceHistory]({
          windowMs: 60_000,
          bucketMs: 5_000,
        });
        expect(procHist.topProcesses).toHaveLength(1);
        expect(procHist.topProcesses[0]?.pid).toBe(4242);

        const sig = yield* session.client[WS_METHODS.serverSignalProcess]({
          pid: 4242,
          startTimeMs: 1000,
          signal: "SIGINT",
        });
        expect(sig.signaled).toBe(true);

        const wrapped = yield* session.client[WS_METHODS.serverGetWrappedHistory]({});
        expect(wrapped.models[0]?.family).toBe("claude");
        expect(wrapped.spend?.items[0]?.usd).toBe(2.5);

        const models = yield* session.client[WS_METHODS.serverListTextGeneratorModels]({
          id: CLAUDE,
          test: true,
        });
        expect(models.models[0]?.id).toBe("claude-sonnet-4");
        expect(models.testedModel).toBe("claude-sonnet-4");

        const limits = yield* session.client[WS_METHODS.serverGetProviderRuntimeModeLimits]({
          instanceId: CLAUDE,
          cwd: "/repo",
        });
        expect(limits.limits.map((l) => l.mode)).toEqual(["approval-required", "auto-accept-edits"]);

        const otlp = yield* session.client[WS_METHODS.serverCheckOtlpEndpoint]({
          signal: "traces",
          url: "http://localhost:4318/v1/traces",
        });
        expect(otlp._tag).toBe("Accepted");

        const tier = yield* session.client[WS_METHODS.serverSetTelemetryTier]({
          tier: "full",
        });
        expect(tier.effectiveTier).toBe("full");

        const updatedProvider = yield* session.client[WS_METHODS.serverUpdateProvider]({
          provider: ProviderDriverKind.make("claudeAgent"),
        });
        expect(Array.isArray(updatedProvider.providers)).toBe(true);

        const updateExit = yield* Effect.exit(
          session.client[WS_METHODS.serverUpdateServer]({
            targetVersion: "1.2.3",
          }),
        );
        expect(updateExit._tag).toBe("Failure");

        const progressExit = yield* Effect.exit(
          session.client[WS_METHODS.serverUpdateServerWithProgress]({
            targetVersion: "1.2.3",
          }).pipe(Stream.runCollect),
        );
        expect(progressExit._tag).toBe("Failure");
      }),
    );
  });

  it.live("wires all peerLinks.* endpoints and streams live peer_links_updated pushes", () => {
    const server = new FalqTestServer();
    let historyCalls = 0;
    server.on("POST /api/v1/peer-links/link", () => ({
      ok: true,
      link: {
        environment_id: "falq-machine:peer-1",
        label: "VPS",
        urls: ["https://vps.example.com"],
        access: "full-access",
        linked_at_ms: 1000,
        expires_at_ms: 999999999,
      },
    }));
    server.on("POST /api/v1/peer-links/unlink", () => ({
      ok: true,
      removed: true,
      ended_there: true,
    }));
    server.on("POST /api/v1/peer-links/pair-client", () => ({
      ok: true,
      credential: "pair-client-code-1",
      label: "VPS",
      urls: ["https://vps.example.com"],
      expires_at_ms: 999999999,
    }));
    server.on("POST /api/v1/peer-links/pair-link", () => ({
      ok: true,
      credential: "pair-link-code-2",
      label: "VPS",
      urls: ["https://vps.example.com"],
      expires_at_ms: 999999999,
    }));
    server.on("GET /api/v1/peer-links/peer-1/threads/t1/history", () => {
      historyCalls += 1;
      return {
        ok: true,
        snapshot_sequence: historyCalls,
        items: [{ id: `item-${historyCalls}`, kind: "assistant", text: `Hello ${historyCalls}` }],
        next_cursor: null,
        has_more: false,
      };
    });
    server.on("GET /api/v1/peer-links/peer-1/threads/t1/items/item-1", () => ({
      ok: true,
      item: { id: "item-1", kind: "assistant", text: "Item detail" },
    }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const linked = yield* session.client[WS_METHODS.peerLinksLink]({
          url: "https://vps.example.com",
          pairingCode: "123456",
          access: "full-access",
        });
        expect(linked.environmentId).toBe(ENV_PEER);
        expect(linked.label).toBe("VPS");

        const pairClient = yield* session.client[WS_METHODS.peerLinksPairClient]({
          environmentId: ENV_PEER,
        });
        expect(pairClient.type).toBe("credential");

        const pairLink = yield* session.client[WS_METHODS.peerLinksPairLink]({
          environmentId: ENV_PEER,
          access: "full-access",
        });
        expect(pairLink.type).toBe("credential");

        const page = yield* session.client[WS_METHODS.peerLinksThreadHistoryPage]({
          environmentId: ENV_PEER,
          threadId: T1,
          cursor: "cursor-0",
        });
        expect(page.items).toHaveLength(1);

        const item = yield* session.client[WS_METHODS.peerLinksThreadItem]({
          environmentId: ENV_PEER,
          threadId: T1,
          itemId: TurnItemId.make("item-1"),
        });
        expect(item.item?.type).toBe("assistant_message");

        // Live peer_links_updated subscription
        const subFiber = yield* session.client[WS_METHODS.peerLinksSubscribeThread]({
          environmentId: ENV_PEER,
          threadId: T1,
        }).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
        yield* Effect.sleep("10 millis");
        server.publish("app:events", "peer_links_updated", {
          action: "thread_updated",
          peer_id: "peer-1",
          thread_id: "t1",
        });
        const snapshots = yield* Fiber.join(subFiber);
        expect(snapshots).toHaveLength(2);
        expect(snapshots[0]?.kind).toBe("snapshot");
        expect(snapshots[1]?.kind).toBe("snapshot");

        const unlinked = yield* session.client[WS_METHODS.peerLinksUnlink]({
          environmentId: ENV_PEER,
        });
        expect(unlinked.removed).toBe(true);
      }),
    );
  });
});

describe("Wave 3+4B Meta-Audit: 100% Non-SKIP WS_METHODS Coverage", () => {
  const SKIP_WS_METHODS = new Set<string>([
    WS_METHODS.cloudGetRelayClientStatus,
    WS_METHODS.cloudInstallRelayClient,
    WS_METHODS.serverCommitDesktopUpdate,
    WS_METHODS.serverGetNpmRelease,
    WS_METHODS.deviceEasAccount,
    WS_METHODS.deviceSimlockIdentity,
    WS_METHODS.chatGptReconnectProfile,
    WS_METHODS.chatGptImportProfile,
    WS_METHODS.chatGptHandoffSubscribe,
    WS_METHODS.issueTrackersList,
    WS_METHODS.issueTrackersConnect,
    WS_METHODS.issueTrackersBindProject,
  ]);

  it("wires every single non-SKIP WS_METHODS entry in src/falq/ with 0 remaining", () => {
    const falqDir = import.meta.dirname;
    const source = readdirSync(falqDir)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => readFileSync(join(falqDir, file), "utf8"))
      .join("\n");

    const wiredKeys = new Set<string>();
    for (const match of source.matchAll(/\[WS_METHODS\.(\w+)\]/g)) {
      if (match[1]) wiredKeys.add(match[1]);
    }

    const missingNonSkip: Array<string> = [];
    const accidentallyWiredSkip: Array<string> = [];

    for (const [key, methodName] of Object.entries(WS_METHODS)) {
      const isSkip = SKIP_WS_METHODS.has(methodName);
      const isWired = wiredKeys.has(key);
      if (!isSkip && !isWired) {
        missingNonSkip.push(`${key} (${methodName})`);
      }
      if (isSkip && isWired) {
        accidentallyWiredSkip.push(`${key} (${methodName})`);
      }
    }

    expect(missingNonSkip).toEqual([]);
    expect(accidentallyWiredSkip).toEqual([]);
  });
});

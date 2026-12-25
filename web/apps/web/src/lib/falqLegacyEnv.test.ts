import { describe, expect, it, vi } from "vite-plus/test";
import {
  BearerConnectionRegistration,
  ConnectionBlockedError,
  EnvironmentRegistry,
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  reachesRemoteFalqEnvironment,
  tryRegisterRemoteFalqPairing,
} from "../connection/onboarding";
import {
  buildFalqRemoteMachineThreadPayload,
  falqModelFields,
  toFalqModes,
} from "../state/falqMachines";
import {
  FALQ_MIGRATABLE_UI_STORAGE_KEYS,
  legacyFalqSlugOf,
  migrateLegacyFalqEnvironmentStorage,
  resolveLegacyFalqRedirect,
  type FalqLegacyStorageLike,
} from "./falqLegacyEnv";

function createMemoryStorage(initial?: Record<string, string>): FalqLegacyStorageLike & {
  readonly data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function makePrimaryEntry(environmentId: EnvironmentId, httpBaseUrl: string): ConnectionCatalogEntry {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "Falq",
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
    }),
    profile: Option.none(),
    enabled: true,
  };
}

describe("legacyFalqSlugOf & resolveLegacyFalqRedirect", () => {
  const uuidEnvId = EnvironmentId.make("550e8400-e29b-41d4-a716-446655440000");
  const legacySlug = EnvironmentId.make("falq-4243-130-210-104-105-sslip-io");

  it("computes the exact legacy slug matching mapping.ts", () => {
    expect(legacyFalqSlugOf("https://4243-130-210-104-105.sslip.io")).toBe(legacySlug);
    expect(legacyFalqSlugOf("http://127.0.0.1:8080/")).toBe(
      EnvironmentId.make("falq-127-0-0-1-8080"),
    );
  });

  it("redirects legacy falq-<host> URLs to the connected primary UUID environmentId", () => {
    const entries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [uuidEnvId, makePrimaryEntry(uuidEnvId, "https://4243-130-210-104-105.sslip.io")],
    ]);

    expect(
      resolveLegacyFalqRedirect({
        environmentId: legacySlug,
        catalogEntries: entries,
        primaryTransport: "falq",
      }),
    ).toBe(uuidEnvId);
  });

  it("does not redirect valid UUID environmentIds", () => {
    const entries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [uuidEnvId, makePrimaryEntry(uuidEnvId, "https://4243-130-210-104-105.sslip.io")],
    ]);

    expect(
      resolveLegacyFalqRedirect({
        environmentId: uuidEnvId,
        catalogEntries: entries,
        primaryTransport: "falq",
      }),
    ).toBeNull();
  });

  it("does not redirect non-Falq environments or non-slug unknown IDs", () => {
    const nonFalqPrimaryId = EnvironmentId.make("env-local-t3");
    const entries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [nonFalqPrimaryId, makePrimaryEntry(nonFalqPrimaryId, "http://127.0.0.1:3773")],
    ]);

    expect(
      resolveLegacyFalqRedirect({
        environmentId: EnvironmentId.make("falq-127-0-0-1-3773"),
        catalogEntries: entries,
      }),
    ).toBeNull();

    const falqEntries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [uuidEnvId, makePrimaryEntry(uuidEnvId, "https://4243-130-210-104-105.sslip.io")],
    ]);
    expect(
      resolveLegacyFalqRedirect({
        environmentId: EnvironmentId.make("other-env-id"),
        catalogEntries: falqEntries,
        primaryTransport: "falq",
      }),
    ).toBeNull();
  });

  it("does not redirect when the legacy slug itself is an active registered environment", () => {
    const entries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [legacySlug, makePrimaryEntry(legacySlug, "https://4243-130-210-104-105.sslip.io")],
    ]);

    expect(
      resolveLegacyFalqRedirect({
        environmentId: legacySlug,
        catalogEntries: entries,
        primaryTransport: "falq",
      }),
    ).toBeNull();
  });
});

describe("migrateLegacyFalqEnvironmentStorage", () => {
  const legacyEnvId = "falq-4243-130-210-104-105-sslip-io";
  const newEnvId = "550e8400-e29b-41d4-a716-446655440000";

  it("migrates falq.settings and scoped JSON UI keys once, idempotently", () => {
    const storage = createMemoryStorage({
      [`falq.settings.${legacyEnvId}`]: JSON.stringify({ defaultRuntimeMode: "auto" }),
      "t3code:ui-state:v1": JSON.stringify({
        expandedProjects: {
          [`${legacyEnvId}:proj-1`]: true,
        },
        lastEnvironmentId: legacyEnvId,
      }),
      "t3code:right-panel-state:v2": JSON.stringify({
        state: {
          byThreadKey: {
            [`${legacyEnvId}:thread-1`]: { open: true },
          },
        },
      }),
    });

    const firstRun = migrateLegacyFalqEnvironmentStorage(storage, legacyEnvId, newEnvId);
    expect(firstRun).toBe(true);
    expect(storage.getItem(`falq.settings.${newEnvId}`)).toBe(
      JSON.stringify({ defaultRuntimeMode: "auto" }),
    );
    expect(JSON.parse(storage.getItem("t3code:ui-state:v1")!)).toEqual({
      expandedProjects: {
        [`${newEnvId}:proj-1`]: true,
      },
      lastEnvironmentId: newEnvId,
    });
    expect(JSON.parse(storage.getItem("t3code:right-panel-state:v2")!)).toEqual({
      state: {
        byThreadKey: {
          [`${newEnvId}:thread-1`]: { open: true },
        },
      },
    });
    expect(storage.getItem(`falq:migrated-env:${legacyEnvId}`)).toBe(newEnvId);

    // Second run is a no-op because of the migration marker.
    const secondRun = migrateLegacyFalqEnvironmentStorage(storage, legacyEnvId, newEnvId);
    expect(secondRun).toBe(false);
  });

  it("preserves existing UUID settings and newer UUID map entries without overwriting", () => {
    const storage = createMemoryStorage({
      [`falq.settings.${legacyEnvId}`]: JSON.stringify({ defaultRuntimeMode: "approval-required" }),
      [`falq.settings.${newEnvId}`]: JSON.stringify({ defaultRuntimeMode: "full-access" }),
      "t3code:composer-drafts:v1": JSON.stringify({
        drafts: {
          [`${legacyEnvId}:thread-1`]: { prompt: "old legacy prompt" },
          [`${newEnvId}:thread-1`]: { prompt: "newer uuid prompt" },
          [`${legacyEnvId}:thread-2`]: { prompt: "migrated prompt" },
        },
      }),
      "t3code:terminal-state:v1": "{corrupt-json",
    });

    const ran = migrateLegacyFalqEnvironmentStorage(
      storage,
      legacyEnvId,
      newEnvId,
      FALQ_MIGRATABLE_UI_STORAGE_KEYS,
    );
    expect(ran).toBe(true);
    expect(JSON.parse(storage.getItem(`falq.settings.${newEnvId}`)!)).toEqual({
      defaultRuntimeMode: "full-access",
    });
    expect(JSON.parse(storage.getItem("t3code:composer-drafts:v1")!)).toEqual({
      drafts: {
        [`${newEnvId}:thread-1`]: { prompt: "newer uuid prompt" },
        [`${newEnvId}:thread-2`]: { prompt: "migrated prompt" },
      },
    });
    // Corrupt JSON key is untouched and does not abort migration.
    expect(storage.getItem("t3code:terminal-state:v1")).toBe("{corrupt-json");
  });
});

describe("remote Falq onboarding wiring", () => {
  const remoteUuid = EnvironmentId.make("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");

  it("registers a remote falq-blood endpoint directly in EnvironmentRegistry", async () => {
    const registered: Array<BearerConnectionRegistration> = [];
    const enabledCalls: Array<[EnvironmentId, boolean]> = [];
    const fakeRegistry = {
      register: vi.fn((reg: BearerConnectionRegistration) => {
        registered.push(reg);
        return Effect.succeed(true);
      }),
      setCompatibility: vi.fn(() => Effect.void),
      setEnabled: vi.fn((id: EnvironmentId, enabled: boolean) => {
        enabledCalls.push([id, enabled]);
        return Effect.void;
      }),
    };

    const prepareRemoteFalq = vi.fn(async () => ({
      transport: "falq" as const,
      environmentId: remoteUuid,
      label: "Remote Falq VPS",
      httpBaseUrl: "https://falq.remote.example/",
      socketUrl: "wss://falq.remote.example/ws",
      httpAuthorization: { _tag: "Bearer" as const, token: "pair-token" },
      descriptor: {
        environmentId: remoteUuid,
        label: "Remote Falq VPS",
        platform: { os: "unknown" as const, arch: "other" as const },
        serverVersion: "0.9.0",
        capabilities: { repositoryIdentity: false },
      },
    }));

    const result = await Effect.runPromise(
      tryRegisterRemoteFalqPairing(
        { host: "https://falq.remote.example", pairingCode: "pair-token" },
        { prepareRemoteFalq },
      ).pipe(
        Effect.provideService(
          EnvironmentRegistry.EnvironmentRegistry,
          fakeRegistry as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"],
        ),
      ),
    );

    expect(result).toBe(remoteUuid);
    expect(prepareRemoteFalq).toHaveBeenCalledTimes(1);
    expect(registered).toHaveLength(1);
    expect(registered[0]?.target.environmentId).toBe(remoteUuid);
    expect(registered[0]?.profile.httpBaseUrl).toBe("https://falq.remote.example/");
    expect(enabledCalls).toEqual([[remoteUuid, true]]);
  });

  it("returns null for non-Falq endpoints so caller falls through to T3 pairing", async () => {
    const prepareRemoteFalq = vi.fn(async () => null);
    const result = await Effect.runPromise(
      tryRegisterRemoteFalqPairing(
        { host: "https://t3.remote.example", pairingCode: "code-123" },
        { prepareRemoteFalq },
      ).pipe(
        Effect.provideService(
          EnvironmentRegistry.EnvironmentRegistry,
          {} as EnvironmentRegistry.EnvironmentRegistry["Service"],
        ),
      ),
    );
    expect(result).toBeNull();
  });

  it("rejects mismatched expectedEnvironmentId with ConnectionBlockedError", async () => {
    const prepareRemoteFalq = vi.fn(async () => ({
      transport: "falq" as const,
      environmentId: remoteUuid,
      label: "Other Machine",
      httpBaseUrl: "https://other.example/",
      socketUrl: "wss://other.example/ws",
      httpAuthorization: { _tag: "Bearer" as const, token: "tok" },
      descriptor: {
        environmentId: remoteUuid,
        label: "Other Machine",
        platform: { os: "unknown" as const, arch: "other" as const },
        serverVersion: "0.9.0",
        capabilities: { repositoryIdentity: false },
      },
    }));

    const exit = await Effect.runPromiseExit(
      tryRegisterRemoteFalqPairing(
        {
          host: "https://other.example",
          pairingCode: "tok",
          expectedEnvironmentId: EnvironmentId.make("00000000-0000-4000-8000-000000000000"),
        },
        { prepareRemoteFalq },
      ).pipe(
        Effect.provideService(
          EnvironmentRegistry.EnvironmentRegistry,
          {} as EnvironmentRegistry.EnvironmentRegistry["Service"],
        ),
      ),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const error = exit.cause.reasons[0];
      expect(error?._tag).toBe("Fail");
      if (error?._tag === "Fail") {
        expect(error.error).toBeInstanceOf(ConnectionBlockedError);
      }
    }
  });

  it("probes remote Falq reachability by environmentId", async () => {
    const probeRemoteFalq = vi.fn(async () => ({
      transport: "falq" as const,
      descriptor: {
        environmentId: remoteUuid,
        label: "Falq",
        platform: { os: "unknown" as const, arch: "other" as const },
        serverVersion: "0.9.0",
        capabilities: { repositoryIdentity: false },
      },
    }));

    expect(
      await reachesRemoteFalqEnvironment(
        { host: "falq.remote.example", environmentId: remoteUuid },
        { probeRemoteFalq },
      ),
    ).toBe(true);
    expect(
      await reachesRemoteFalqEnvironment(
        {
          host: "falq.remote.example",
          environmentId: EnvironmentId.make("11111111-1111-4111-8111-111111111111"),
        },
        { probeRemoteFalq },
      ),
    ).toBe(false);
  });
});

describe("remote Falq machine thread creation payload", () => {
  it("maps 'default' model to empty string and preserves real harness and explicit models", () => {
    expect(
      falqModelFields({
        instanceId: ProviderInstanceId.make("claude"),
        model: "default",
      }),
    ).toEqual({ harness: "claude", model: "" });

    expect(
      falqModelFields({
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      }),
    ).toEqual({ harness: "codex", model: "gpt-5.4" });
  });

  it("maps plan mode and all runtime modes accurately via toFalqModes", () => {
    expect(toFalqModes("plan", "full-access")).toEqual({
      interaction_mode: "plan",
      runtime_mode: "full-access",
    });
    expect(toFalqModes("plan", "auto-accept-edits")).toEqual({
      interaction_mode: "plan",
      runtime_mode: "approval-required",
    });
    expect(toFalqModes("default", "approval-required")).toEqual({
      interaction_mode: "approval-required",
      runtime_mode: "approval-required",
    });
    expect(toFalqModes("default", "auto-accept-edits")).toEqual({
      interaction_mode: "approval-required",
      runtime_mode: "approval-required",
    });
    expect(toFalqModes("default", "auto")).toEqual({
      interaction_mode: "default",
      runtime_mode: "auto",
    });
    expect(toFalqModes("default", "full-access")).toEqual({
      interaction_mode: "default",
      runtime_mode: "full-access",
    });
  });

  it("builds a complete remote machine createThread payload with plan mode, runtime mode, harness, and model", () => {
    const payload = buildFalqRemoteMachineThreadPayload({
      id: "thread-remote-1",
      title: "Fix build",
      cwd: "/srv/app",
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude"),
        model: "default",
      },
      machineId: "vps-eu",
      interactionMode: "plan",
      runtimeMode: "auto",
      nowMs: 1_700_000_000_000,
    });

    expect(payload).toMatchObject({
      id: "thread-remote-1",
      title: "Fix build",
      cwd: "/srv/app",
      model: "",
      harness: "claude",
      machine_id: "vps-eu",
      interaction_mode: "plan",
      runtime_mode: "auto",
      status: "idle",
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_000_000,
    });
  });
});

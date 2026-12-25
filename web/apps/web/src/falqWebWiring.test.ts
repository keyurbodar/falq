import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { promptLinkFor } from "./components/promptLinks/copyPromptLink";
import {
  createThreadIntentPrefetchController,
  THREAD_PREFETCH_DEBOUNCE_MS,
} from "./components/sidebar/useThreadIntentPrefetch";
import {
  FALQ_BLOOD_ENGINE,
  prepareRemoteFalqConnection,
  probeRemoteFalqEndpoint,
} from "./environments/remote/falqDetect";
import { configuredHostedAppUrl, getHostedAppUrl, isHostedStaticApp } from "./hostedPairing";
import { resolveActiveReferenceCopyTarget } from "./lib/copyThreadReference";
import {
  applyFalqBtwStreamEvent,
  askFalqBtw,
  parseFalqBtwCommand,
  type FalqBtwStreamEvent,
  type FalqBtwStreamState,
} from "./lib/falqBtw";
import {
  applyFalqMachineStatusChange,
  falqMachineEnvironmentId,
  falqMachineIdFromEnvironmentId,
  getFalqMachines,
  isFalqMachineEnvironmentId,
  projectFalqMachineEnvironments,
  setFalqMachines,
  setSelectedFalqMachineId,
  getSelectedFalqMachineId,
  clearSelectedFalqMachineId,
} from "./state/falqMachines";

describe("Falq active origin links (no app.t3.codes fallback)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("getHostedAppUrl uses window.location.origin and never falls back to app.t3.codes", () => {
    vi.stubGlobal("window", {
      location: {
        origin: "https://falq.my-vps.internal:8443",
        href: "https://falq.my-vps.internal:8443/threads/t1",
      },
    });

    expect(getHostedAppUrl()).toBe("https://falq.my-vps.internal:8443");
    expect(configuredHostedAppUrl()).toBe("https://falq.my-vps.internal:8443");
    expect(getHostedAppUrl()).not.toContain("app.t3.codes");
    // Self-hosted Falq origin must not be treated as the hosted static app.
    expect(isHostedStaticApp()).toBe(false);
  });

  it("promptLinkFor uses window.location.origin instead of app.t3.codes", () => {
    vi.stubGlobal("window", {
      location: {
        origin: "https://falq.example.org",
        href: "https://falq.example.org/",
      },
    });

    const link = promptLinkFor("Investigate build latency");
    expect(link).not.toBeNull();
    expect(link!.startsWith("https://falq.example.org/")).toBe(true);
    expect(link).not.toContain("app.t3.codes");
  });

  it("resolveActiveReferenceCopyTarget uses window.location.origin for copied thread links", () => {
    vi.stubGlobal("window", {
      location: {
        origin: "http://100.64.0.5:8080",
        href: "http://100.64.0.5:8080/threads/env-1/thread-1",
      },
    });

    const envId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-1");
    const target = resolveActiveReferenceCopyTarget({
      activeSurface: null,
      thread: {
        threadRef: { environmentId: envId, threadId },
        title: "Falq session",
        linkedPullRequestUrl: null,
      },
    });

    expect(target).not.toBeNull();
    expect(target?.kind).toBe("thread");
    expect(target?.value).toBe("http://100.64.0.5:8080/threads/env-1/thread-1");
    expect(target?.value).not.toContain("app.t3.codes");
  });
});

describe("falq-node machines projection for Run on dropdown", () => {
  afterEach(() => {
    setFalqMachines([]);
  });

  it("projects non-local enabled falq-node machines with online/offline status and pin state", () => {
    const projectId = ProjectId.make("proj-1");
    const vpsEuId = falqMachineEnvironmentId("vps-eu");

    const projected = projectFalqMachineEnvironments({
      machines: [
        {
          id: "local",
          name: "Local",
          endpoint: "",
          status: "online",
          enabled: true,
          updated_at: 100,
        },
        {
          id: "vps-eu",
          name: "EU Build Box",
          endpoint: "https://eu.example.com",
          status: "online",
          enabled: true,
          updated_at: 200,
        },
        {
          id: "vps-us",
          name: "",
          endpoint: "https://us.example.com",
          status: "offline",
          enabled: true,
          updated_at: 300,
        },
        {
          id: "vps-disabled",
          name: "Disabled Box",
          endpoint: "https://disabled.example.com",
          status: "online",
          enabled: false,
          updated_at: 400,
        },
      ],
      pinnedIds: new Set([vpsEuId]),
      projectId,
    });

    expect(projected).toEqual([
      {
        environmentId: vpsEuId,
        projectId,
        label: "EU Build Box",
        isPrimary: false,
        pinned: true,
        machine: "server",
        status: "online",
      },
      {
        environmentId: falqMachineEnvironmentId("vps-us"),
        projectId,
        label: "vps-us",
        isPrimary: false,
        pinned: false,
        machine: "server",
        status: "offline",
      },
    ]);
    expect(isFalqMachineEnvironmentId(vpsEuId)).toBe(true);
    expect(falqMachineIdFromEnvironmentId(vpsEuId)).toBe("vps-eu");
  });

  it("updates live machine status and tracks per-draft selected machine_id", () => {
    setFalqMachines([
      {
        id: "vps-1",
        name: "VPS 1",
        endpoint: "https://vps1.example.com",
        status: "offline",
        enabled: true,
        updated_at: 1,
      },
    ]);
    applyFalqMachineStatusChange("vps-1", "online");
    expect(getFalqMachines()[0]?.status).toBe("online");

    setSelectedFalqMachineId("draft-1", "vps-1");
    expect(getSelectedFalqMachineId("draft-1")).toBe("vps-1");
    clearSelectedFalqMachineId("draft-1");
    expect(getSelectedFalqMachineId("draft-1")).toBeNull();
  });

  it("detects remote falq-blood endpoints and sets transport to falq", async () => {
    const falqFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          status: "ok",
          engine: FALQ_BLOOD_ENGINE,
          version: "0.9.0",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof globalThis.fetch;

    const detected = await probeRemoteFalqEndpoint("https://remote-vps.example.com", {
      fetch: falqFetch,
    });
    expect(detected?.transport).toBe("falq");
    expect(detected?.descriptor.serverVersion).toBe("0.9.0");

    const prepared = await prepareRemoteFalqConnection({
      httpBaseUrl: "https://remote-vps.example.com",
      wsBaseUrl: "wss://remote-vps.example.com",
      token: "secret-key",
      fetch: falqFetch,
    });
    expect(prepared).toMatchObject({
      transport: "falq",
      httpBaseUrl: "https://remote-vps.example.com",
      socketUrl: "wss://remote-vps.example.com/ws",
      httpAuthorization: { _tag: "Bearer", token: "secret-key" },
    });

    const nonFalqFetch = vi.fn(async () =>
      new Response(JSON.stringify({ status: "ok", engine: "t3-node", version: "1.0.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof globalThis.fetch;
    expect(
      await probeRemoteFalqEndpoint("https://t3-server.example.com", { fetch: nonFalqFetch }),
    ).toBeNull();
  });
});

describe("50 ms sidebar hover/focus prefetch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces for 50 ms and cancels cleanly on pointer leave before 50 ms", () => {
    vi.useFakeTimers();
    expect(THREAD_PREFETCH_DEBOUNCE_MS).toBe(50);

    const release = vi.fn();
    const mount = vi.fn(() => release);
    const registry = new Map();
    const threadRef = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    };

    const controller = createThreadIntentPrefetchController(threadRef, {
      mount,
      registry,
    });

    controller.schedule();
    vi.advanceTimersByTime(49);
    expect(mount).not.toHaveBeenCalled();

    // Leaving before 50 ms cancels the pending prefetch cleanly.
    controller.cancelOrScheduleRelease();
    vi.advanceTimersByTime(200);
    expect(mount).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();

    // Hovering for the full 50 ms warms the snapshot.
    controller.schedule();
    vi.advanceTimersByTime(50);
    expect(mount).toHaveBeenCalledTimes(1);

    // Leaving after mount schedules release cleanly.
    controller.cancelOrScheduleRelease();
    vi.advanceTimersByTime(1_000);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent prefetches for the same scoped thread", () => {
    vi.useFakeTimers();
    const release = vi.fn();
    const mount = vi.fn(() => release);
    const registry = new Map();
    const threadRef = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-dup"),
    };

    const first = createThreadIntentPrefetchController(threadRef, { mount, registry });
    const second = createThreadIntentPrefetchController(threadRef, { mount, registry });

    first.schedule();
    second.schedule();
    vi.advanceTimersByTime(50);

    expect(mount).toHaveBeenCalledTimes(1);

    first.dispose();
    expect(release).not.toHaveBeenCalled();

    second.dispose();
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("Falq ephemeral /btw routing", () => {
  it("parses /btw commands without matching /side", () => {
    expect(parseFalqBtwCommand("/btw what port does postgres use?")).toEqual({
      question: "what port does postgres use?",
    });
    expect(parseFalqBtwCommand("/btw /btw quick check")).toEqual({
      question: "quick check",
    });
    expect(parseFalqBtwCommand("/side regular side chat")).toBeNull();
    expect(parseFalqBtwCommand("normal prompt")).toBeNull();
  });

  it("invokes POST /api/v1/threads/{id}/btw with question and bearer token", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          topic_id: "topic-1",
          turn_id: "turn-1",
          result: {
            answer: "Port 5432",
            inject_text: "",
            status: "complete",
            error: "",
            input_tokens: 10,
            output_tokens: 5,
            cached_input_tokens: 0,
            tool_calls: 0,
          },
          error: "",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof globalThis.fetch;

    const reply = await askFalqBtw({
      httpBaseUrl: "http://127.0.0.1:8080",
      token: "falq-token",
      threadId: "thread-42",
      question: "what port?",
      model: "claude-sonnet-4-6",
      fetch: fetchMock,
    });

    expect(reply).toMatchObject({
      topicId: "topic-1",
      turnId: "turn-1",
      answer: "Port 5432",
      status: "complete",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe("http://127.0.0.1:8080/api/v1/threads/thread-42/btw");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: "Bearer falq-token" });
    expect(JSON.parse(String(init.body))).toEqual({
      question: "what port?",
      model: "claude-sonnet-4-6",
      async_run: true,
    });
  });

  it("invokes optimistic callback at 0 ms before fetch resolves and streams btw_delta -> btw_done", async () => {
    const events: FalqBtwStreamState[] = [];
    const optimisticStates: FalqBtwStreamState[] = [];
    const subscriber: { emit: ((event: FalqBtwStreamEvent) => void) | null } = { emit: null };
    let resolveFetch!: (response: Response) => void;

    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    ) as unknown as typeof globalThis.fetch;

    const promise = askFalqBtw({
      httpBaseUrl: "http://127.0.0.1:8080",
      token: "falq-token",
      threadId: "thread-stream",
      question: "what changed?",
      fetch: fetchMock,
      onOptimistic: (state) => optimisticStates.push(state),
      onStateChange: (state) => events.push(state),
      subscribeEvents: (listener) => {
        subscriber.emit = listener;
        return () => {
          subscriber.emit = null;
        };
      },
    });

    // Optimistic state must fire synchronously at 0 ms BEFORE the POST round-trip returns.
    expect(optimisticStates).toHaveLength(1);
    expect(optimisticStates[0]).toMatchObject({
      threadId: "thread-stream",
      question: "what changed?",
      status: "optimistic",
      pending: true,
      answer: "",
    });

    // Server returns immediate async pending response.
    resolveFetch(
      new Response(
        JSON.stringify({
          ok: true,
          pending: true,
          topic_id: "topic-async",
          turn_id: "turn-async",
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      ),
    );
    await Promise.resolve();
    await Promise.resolve();

    subscriber.emit?.({
      event: "btw_delta",
      data: {
        thread_id: "thread-stream",
        topic_id: "topic-async",
        turn_id: "turn-async",
        delta: "Part 1 ",
      },
    });
    subscriber.emit?.({
      event: "btw_delta",
      data: {
        thread_id: "thread-stream",
        topic_id: "topic-async",
        turn_id: "turn-async",
        delta: "Part 2",
      },
    });
    subscriber.emit?.({
      event: "btw_done",
      data: {
        thread_id: "thread-stream",
        topic_id: "topic-async",
        turn_id: "turn-async",
        status: "complete",
        answer: "Part 1 Part 2",
        inject_text: "",
        error: "",
      },
    });

    const reply = await promise;
    expect(reply).toMatchObject({
      topicId: "topic-async",
      turnId: "turn-async",
      answer: "Part 1 Part 2",
      status: "complete",
      pending: false,
      error: "",
    });
    expect(events.map((s) => `${s.status}:${s.answer}`)).toEqual([
      "optimistic:",
      "streaming:",
      "streaming:Part 1 ",
      "streaming:Part 1 Part 2",
      "complete:Part 1 Part 2",
    ]);

    // Pure reducer ignores unrelated thread events.
    const unchanged = applyFalqBtwStreamEvent(events[0]!, {
      event: "btw_delta",
      data: {
        thread_id: "other-thread",
        topic_id: "t",
        turn_id: "u",
        delta: "ignored",
      },
    });
    expect(unchanged).toBe(events[0]);
  });
});

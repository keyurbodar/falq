import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "android", select: (obj: Record<string, unknown>) => obj.android },
}));
vi.mock("nitro-ui-renderer", () => ({
  Text: () => null,
  View: () => null,
}));
vi.mock("../platform/globals.ts", () => ({
  platformFetch: globalThis.fetch,
}));
vi.mock("../ui/Pressable.tsx", () => ({
  Pressable: () => null,
}));
vi.mock("../ui/theme.ts", () => ({
  useTheme: () => ({
    surface: "#111",
    screen: "#000",
    border: "#333",
    foreground: "#fff",
    muted: "#999",
    warning: "#f59e0b",
    destructive: "#ef4444",
  }),
}));

import {
  buildRecoverDirectoryPayload,
  DISK_CRITICAL_AVAIL_BYTES,
  DISK_WARN_AVAIL_BYTES,
  evaluateDiskSpaceLevel,
  formatMobileBytesCompact,
  requestMobileRecoverDirectory,
  requestMobileStorageCleanup,
  resolveMobileTerminalAccess,
} from "./MobileOsBanners.tsx";

describe("Mobile OS parity: disk space headroom thresholds", () => {
  it("classifies healthy, warn (pct and avail bytes), and critical (pct and avail bytes)", () => {
    expect(
      evaluateDiskSpaceLevel({
        disk_total_bytes: 100 * 1024 ** 3,
        disk_avail_bytes: 50 * 1024 ** 3,
        disk_used_pct: 50,
      }),
    ).toEqual({ level: "ok", low_disk_space: false });

    expect(
      evaluateDiskSpaceLevel({
        disk_total_bytes: 100 * 1024 ** 3,
        disk_avail_bytes: 13 * 1024 ** 3,
        disk_used_pct: 87,
      }),
    ).toEqual({ level: "warn", low_disk_space: true });

    expect(
      evaluateDiskSpaceLevel({
        disk_total_bytes: 20 * 1024 ** 3,
        disk_avail_bytes: DISK_WARN_AVAIL_BYTES - 1,
        disk_used_pct: 75,
      }),
    ).toEqual({ level: "warn", low_disk_space: true });

    expect(
      evaluateDiskSpaceLevel({
        disk_total_bytes: 100 * 1024 ** 3,
        disk_avail_bytes: 6 * 1024 ** 3,
        disk_used_pct: 94,
      }),
    ).toEqual({ level: "critical", low_disk_space: true });

    expect(
      evaluateDiskSpaceLevel({
        disk_total_bytes: 10 * 1024 ** 3,
        disk_avail_bytes: DISK_CRITICAL_AVAIL_BYTES - 1,
        disk_used_pct: 90,
      }),
    ).toEqual({ level: "critical", low_disk_space: true });

    // Unmeasured (0 total bytes) must not trigger false alarm.
    expect(
      evaluateDiskSpaceLevel({
        disk_total_bytes: 0,
        disk_avail_bytes: 0,
        disk_used_pct: 0,
      }),
    ).toEqual({ level: "ok", low_disk_space: false });
  });

  it("formats compact byte labels cleanly", () => {
    expect(formatMobileBytesCompact(0)).toBe("0 B");
    expect(formatMobileBytesCompact(512)).toBe("512 B");
    expect(formatMobileBytesCompact(4096)).toBe("4 KiB");
    expect(formatMobileBytesCompact(256 * 1024 * 1024)).toBe("256 MiB");
    expect(formatMobileBytesCompact(4.5 * 1024 ** 3)).toBe("4.5 GiB");
  });
});

describe("Mobile OS parity: missing directory recovery payloads & API calls", () => {
  it("formats recreate, rebind, move_to_scratch, and archive payloads cleanly", () => {
    expect(
      buildRecoverDirectoryPayload({
        action: "recreate",
        path: "  /home/user/repo  ",
        threadId: "thr-1",
      }),
    ).toEqual({
      action: "recreate",
      path: "/home/user/repo",
      thread_id: "thr-1",
    });

    expect(
      buildRecoverDirectoryPayload({
        action: "rebind",
        path: "/old/path",
        projectId: "proj-1",
        threadId: "thr-1",
        newPath: "~/new/path",
      }),
    ).toEqual({
      action: "rebind",
      path: "/old/path",
      thread_id: "thr-1",
      project_id: "proj-1",
      new_path: "~/new/path",
    });

    expect(
      buildRecoverDirectoryPayload({
        action: "move_to_scratch",
        path: "/gone",
        threadId: "thr-2",
      }),
    ).toEqual({
      action: "move_to_scratch",
      path: "/gone",
      thread_id: "thr-2",
    });

    expect(
      buildRecoverDirectoryPayload({
        action: "archive",
        path: "/gone",
        threadId: "thr-3",
        projectId: "",
      }),
    ).toEqual({
      action: "archive",
      path: "/gone",
      thread_id: "thr-3",
    });
  });

  it("posts storage cleanup and directory recovery with Bearer auth headers", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: headers.get("Authorization"),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(
        JSON.stringify({ ok: true, reclaimed_bytes: 2048, path: "/home/user/scratch", archived: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const cleanup = await requestMobileStorageCleanup({
      httpBaseUrl: "http://127.0.0.1:8080/",
      bearerToken: "tok-abc",
      fetchFn: mockFetch,
    });
    expect(cleanup).toEqual({ ok: true, reclaimedBytes: 2048 });

    const recovery = await requestMobileRecoverDirectory({
      connection: {
        httpBaseUrl: "http://127.0.0.1:8080/",
        bearerToken: "tok-abc",
        fetchFn: mockFetch,
      },
      action: "move_to_scratch",
      path: "/deleted/folder",
      threadId: "thr-9",
    });
    expect(recovery).toEqual({
      ok: true,
      action: "move_to_scratch",
      path: "/home/user/scratch",
      archived: false,
    });

    expect(calls[0]?.url).toBe("http://127.0.0.1:8080/api/v1/storage/cleanup");
    expect(calls[0]?.auth).toBe("Bearer tok-abc");
    expect(calls[1]?.url).toBe("http://127.0.0.1:8080/api/v1/projects/recover-directory");
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({
      action: "move_to_scratch",
      path: "/deleted/folder",
      thread_id: "thr-9",
    });
  });
});

describe("Mobile OS parity: Android terminal-access resolution", () => {
  it("grants terminal access immediately for verified Falq Bearer connections even if desktop auth probe failed", () => {
    const res = resolveMobileTerminalAccess({
      sessionStateTag: "Failure",
      sessionAuthenticated: false,
      sessionGrantsRead: false,
      sessionGrantsOperate: false,
      connectionPhase: "connected",
      hasPreparedConnection: true,
      isFalqTransport: true,
      hasBearerAuth: true,
    });
    expect(res).toEqual({
      checked: true,
      failed: false,
      isAuthenticated: true,
      canRead: true,
      canOperate: true,
      shouldAutoRetry: false,
      showRetryAction: false,
    });
  });

  it("does not get stuck on failure during transient reconnect and schedules auto-retry", () => {
    const res = resolveMobileTerminalAccess({
      sessionStateTag: "Failure",
      sessionAuthenticated: false,
      sessionGrantsRead: false,
      sessionGrantsOperate: false,
      connectionPhase: "reconnecting",
      hasPreparedConnection: false,
      isFalqTransport: true,
      hasBearerAuth: false,
    });
    expect(res.checked).toBe(false);
    expect(res.failed).toBe(false);
    expect(res.shouldAutoRetry).toBe(true);
    expect(res.showRetryAction).toBe(false);
  });

  it("surfaces 1-tap Retry when disconnected and auth probe failed without Bearer session", () => {
    const res = resolveMobileTerminalAccess({
      sessionStateTag: "Failure",
      sessionAuthenticated: false,
      sessionGrantsRead: false,
      sessionGrantsOperate: false,
      connectionPhase: "error",
      hasPreparedConnection: false,
      isFalqTransport: false,
      hasBearerAuth: false,
    });
    expect(res.checked).toBe(true);
    expect(res.failed).toBe(true);
    expect(res.canOperate).toBe(false);
    expect(res.showRetryAction).toBe(true);
  });

  it("respects explicit server unauthorized response and shows Retry", () => {
    const res = resolveMobileTerminalAccess({
      sessionStateTag: "Success",
      sessionAuthenticated: false,
      sessionGrantsRead: false,
      sessionGrantsOperate: false,
      connectionPhase: "connected",
      hasPreparedConnection: true,
      isFalqTransport: true,
      hasBearerAuth: true,
    });
    expect(res.checked).toBe(true);
    expect(res.isAuthenticated).toBe(false);
    expect(res.canOperate).toBe(false);
    expect(res.showRetryAction).toBe(true);
  });
});

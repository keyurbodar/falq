import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createFileIntentPrefetchController,
  FALQ_FILE_CACHE_MAX_BYTES,
  FALQ_FILE_CACHE_MAX_ENTRIES,
  FALQ_FILE_PREFETCH_DEBOUNCE_MS,
  FALQ_WINDOWED_FILE_THRESHOLD_BYTES,
  FalqFileLruCache,
  fetchFalqFileWindow,
  isHugeFileForWindowing,
  sliceFileLineWindow,
} from "./falqFileCache";
import { isStaleThreadError, threadSyncLabel } from "./threadSync";

describe("FalqFileLruCache", () => {
  it("enforces bounded entry count and byte limit with LRU eviction", () => {
    expect(FALQ_FILE_CACHE_MAX_ENTRIES).toBe(32);
    expect(FALQ_FILE_CACHE_MAX_BYTES).toBe(8 * 1024 * 1024);

    const cache = new FalqFileLruCache({ maxEntries: 2, maxBytes: 1_024 });
    const a = { environmentId: "env-1", cwd: "/repo", relativePath: "a.ts" };
    const b = { environmentId: "env-1", cwd: "/repo", relativePath: "b.ts" };
    const c = { environmentId: "env-1", cwd: "/repo", relativePath: "c.ts" };

    cache.set(a, { relativePath: "a.ts", contents: "aaa", byteLength: 3, truncated: false });
    cache.set(b, { relativePath: "b.ts", contents: "bbb", byteLength: 3, truncated: false });
    // Promote `a` to MRU so `b` is evicted next.
    expect(cache.get(a)?.contents).toBe("aaa");

    cache.set(c, { relativePath: "c.ts", contents: "ccc", byteLength: 3, truncated: false });
    expect(cache.get(b)).toBeNull();
    expect(cache.get(a)?.contents).toBe("aaa");
    expect(cache.get(c)?.contents).toBe("ccc");
    expect(cache.stats.entryCount).toBe(2);
  });

  it("invalidates workspace entries when workspace_changed advances workspaceMutationId", () => {
    const cache = new FalqFileLruCache();
    const fileA = { environmentId: "env-1", cwd: "/repo", relativePath: "src/a.ts" };
    const fileOther = { environmentId: "env-1", cwd: "/other", relativePath: "src/b.ts" };

    cache.observeWorkspaceMutation("env-1", "/repo", "mut-1");
    cache.set(
      fileA,
      { relativePath: "src/a.ts", contents: "v1", byteLength: 2, truncated: false },
      "mut-1",
    );
    cache.set(
      fileOther,
      { relativePath: "src/b.ts", contents: "other", byteLength: 5, truncated: false },
      "mut-1",
    );

    expect(cache.get(fileA, "mut-1")?.contents).toBe("v1");
    // Advancing workspaceMutationId invalidates `/repo` but keeps `/other`.
    expect(cache.observeWorkspaceMutation("env-1", "/repo", "mut-2")).toBe(true);
    expect(cache.get(fileA)).toBeNull();
    expect(cache.get(fileOther)?.contents).toBe("other");
  });
});

describe("50 ms file-tree hover/focus intent prefetch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces 50 ms, aborts on pointer leave, deduplicates, and caps concurrency", async () => {
    vi.useFakeTimers();
    expect(FALQ_FILE_PREFETCH_DEBOUNCE_MS).toBe(50);

    const cache = new FalqFileLruCache();
    const controller = createFileIntentPrefetchController({ cache, maxInFlight: 1 });
    const target = { environmentId: "env-1", cwd: "/repo", relativePath: "src/index.ts" };

    let aborted = false;
    const loader = vi.fn(
      (signal: AbortSignal) =>
        new Promise<{ relativePath: string; contents: string; byteLength: number; truncated: boolean }>(
          (resolve) => {
            signal.addEventListener("abort", () => {
              aborted = true;
            });
            setTimeout(
              () =>
                resolve({
                  relativePath: "src/index.ts",
                  contents: "export const ok = true;",
                  byteLength: 23,
                  truncated: false,
                }),
              100,
            );
          },
        ),
    );

    // Leaving before 50 ms cancels without calling loader.
    controller.schedule(target, loader);
    vi.advanceTimersByTime(49);
    controller.cancel(target);
    vi.advanceTimersByTime(100);
    expect(loader).not.toHaveBeenCalled();

    // Hovering for 50 ms starts fetch; leaving mid-flight aborts it.
    controller.schedule(target, loader);
    vi.advanceTimersByTime(50);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(controller.inFlightCount()).toBe(1);
    controller.cancel(target);
    expect(aborted).toBe(true);
    expect(controller.inFlightCount()).toBe(0);

    // Completing prefetch populates the LRU cache so subsequent schedule is a 0 ms no-op.
    const fastLoader = vi.fn(async () => ({
      relativePath: "src/index.ts",
      contents: "cached-content",
      byteLength: 14,
      truncated: false,
    }));
    controller.schedule(target, fastLoader);
    vi.advanceTimersByTime(50);
    await Promise.resolve();
    await Promise.resolve();
    expect(cache.get(target)?.contents).toBe("cached-content");

    controller.schedule(target, fastLoader);
    vi.advanceTimersByTime(100);
    expect(fastLoader).toHaveBeenCalledTimes(1);

    controller.dispose();
  });
});

describe("Windowed large-file support", () => {
  it("flags files > 256 KiB or truncated and slices progressive line windows", () => {
    expect(isHugeFileForWindowing({ byteLength: FALQ_WINDOWED_FILE_THRESHOLD_BYTES })).toBe(false);
    expect(isHugeFileForWindowing({ byteLength: FALQ_WINDOWED_FILE_THRESHOLD_BYTES + 1 })).toBe(
      true,
    );
    expect(isHugeFileForWindowing({ byteLength: 100, truncated: true })).toBe(true);

    const text = Array.from({ length: 12 }, (_, idx) => `line-${idx + 1}`).join("\n");
    const first = sliceFileLineWindow(text, 1, 5);
    expect(first).toMatchObject({
      startLine: 1,
      endLine: 5,
      lineCount: 5,
      totalLines: 12,
      hasMore: true,
      text: "line-1\nline-2\nline-3\nline-4\nline-5",
    });

    const last = sliceFileLineWindow(text, 11, 5);
    expect(last).toMatchObject({
      startLine: 11,
      endLine: 12,
      lineCount: 2,
      totalLines: 12,
      hasMore: false,
      text: "line-11\nline-12",
    });
  });

  it("sends start_line and line_count query params in fetchFalqFileWindow", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          content: "line-501\nline-502",
          start_line: 501,
          end_line: 502,
          total_lines: 1200,
          has_more: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof globalThis.fetch;

    const result = await fetchFalqFileWindow({
      httpBaseUrl: "http://127.0.0.1:8080",
      token: "secret",
      projectId: "proj-1",
      cwd: "/repo",
      relativePath: "logs/server.log",
      startLine: 501,
      lineCount: 500,
      fetch: fetchMock,
    });

    expect(result).toMatchObject({
      startLine: 501,
      endLine: 502,
      lineCount: 2,
      totalLines: 1200,
      hasMore: true,
      text: "line-501\nline-502",
    });
    const [url, init] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toContain("start_line=501");
    expect(url).toContain("line_count=500");
    expect(url).toContain("path=logs%2Fserver.log");
    expect(init.headers).toMatchObject({ authorization: "Bearer secret" });
  });
});

describe("Graceful stale-thread recovery helpers", () => {
  it("detects 404 / missing-thread errors and renders recovery copy", () => {
    expect(isStaleThreadError({ status: 404, message: "Not Found" })).toBe(true);
    expect(isStaleThreadError(new Error("HTTP 404: unknown thread"))).toBe(true);
    expect(isStaleThreadError("Thread does not exist")).toBe(true);
    expect(isStaleThreadError(new Error("Network timeout"))).toBe(false);
    expect(isStaleThreadError(null)).toBe(false);

    expect(threadSyncLabel("failed", undefined, { staleThread: true })).toBe(
      "This thread is no longer on the server.",
    );
    expect(threadSyncLabel("failed")).toBe("Could not sync messages");
  });
});

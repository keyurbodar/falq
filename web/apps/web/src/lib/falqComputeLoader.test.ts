import {
  rankFuzzyBatch,
  registerFuzzyBatchRanker,
  registerFuzzyBatchRankerLoader,
} from "@t3tools/shared/searchRanking";
import {
  GhosttyRuntime,
  registerBloodVtBackend,
  registerBloodVtBackendLoader,
} from "@t3tools/terminal-ghostty/runtime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { registerFalqComputeLoaders } from "./falqComputeLoader";

vi.mock("../wasm/falq-compute.wasm?url", async () => ({
  default: (await import("../wasm/falq-compute.wasm?inline")).default,
}));

describe("registerFalqComputeLoaders", () => {
  afterEach(() => {
    registerBloodVtBackend(null);
    registerBloodVtBackendLoader(null);
    registerFuzzyBatchRanker(null);
    registerFuzzyBatchRankerLoader(null);
  });

  it("loads GhosttyRuntime via the lazy loader without importing DiffPanel", async () => {
    registerBloodVtBackend(null);
    registerFalqComputeLoaders();

    const runtime = await GhosttyRuntime.load();
    const handle = runtime.backend.create(80, 24);
    expect(handle).toBeGreaterThan(0);
    runtime.backend.free(handle);
  });

  it("lazily activates the fuzzy batch ranker without blocking the first search", async () => {
    const mockRanker = vi.fn(() => [{ index: 0, score: 1 }]);
    const loader = vi.fn(async () => mockRanker);
    registerFuzzyBatchRanker(null);
    registerFuzzyBatchRankerLoader(loader);

    const candidates = Array.from({ length: 80 }, (_, index) => `src/file-${index}.ts`);
    const first = rankFuzzyBatch("file-1", candidates, 5);
    expect(first.length).toBeGreaterThan(0);
    expect(loader).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    const second = rankFuzzyBatch("file-1", candidates, 5);
    expect(second).toEqual([{ index: 0, score: 1 }]);
    expect(mockRanker).toHaveBeenCalledTimes(1);
  });
});

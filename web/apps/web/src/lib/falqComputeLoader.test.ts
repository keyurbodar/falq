import {
  GhosttyRuntime,
  registerBloodVtBackend,
  registerBloodVtBackendLoader,
} from "@falq/terminal-ghostty/runtime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { registerFalqComputeLoaders, registerFuzzyBatchRankerLoader } from "./falqComputeLoader";
import { registerFuzzyBatchRanker } from "./falqCompute";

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

  it("registers the fuzzy batch ranker loader cleanly", () => {
    const mockRanker = vi.fn(() => [{ index: 0, score: 1 }]);
    const loader = vi.fn(async () => mockRanker);
    registerFuzzyBatchRanker(null);
    registerFuzzyBatchRankerLoader(loader);
    expect(mockRanker).not.toHaveBeenCalled();
  });
});

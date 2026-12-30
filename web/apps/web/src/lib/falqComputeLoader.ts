import { registerBloodVtBackendLoader } from "@falq/terminal-ghostty/runtime";

type FuzzyBatchRankerLoader = (() => Promise<unknown>) | null;
let fuzzyRankerLoader: FuzzyBatchRankerLoader = null;

export function registerFuzzyBatchRankerLoader(loader: FuzzyBatchRankerLoader): void {
  fuzzyRankerLoader = loader;
}

export function getRegisteredFuzzyBatchRankerLoader(): FuzzyBatchRankerLoader {
  return fuzzyRankerLoader;
}

/**
 * Registers lazy loaders for `falq-compute.wasm` without eagerly fetching the WASM binary at boot.
 * The module loads on first demand from the terminal, fuzzy search, or diff panel.
 */
export function registerFalqComputeLoaders(): void {
  registerBloodVtBackendLoader(async () => {
    const mod = await import("./falqCompute");
    return mod.vtBackend;
  });
  registerFuzzyBatchRankerLoader(async () => {
    const mod = await import("./falqCompute");
    void mod.initFalqCompute();
    return mod.bloodFuzzyRankBatch;
  });
}

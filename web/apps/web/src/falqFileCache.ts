/**
 * Zero-dependency client LRU file cache, 50 ms hover/focus intent prefetch controller,
 * and windowed line-range reader for huge files (> 256 KiB or truncated).
 */

export const FALQ_FILE_CACHE_MAX_ENTRIES = 32;
export const FALQ_FILE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const FALQ_FILE_PREFETCH_DEBOUNCE_MS = 50;
export const FALQ_FILE_PREFETCH_MAX_INFLIGHT = 4;
export const FALQ_WINDOWED_FILE_THRESHOLD_BYTES = 256 * 1024;
export const FALQ_WINDOWED_DEFAULT_LINE_COUNT = 500;

export interface CachedProjectFileData {
  readonly relativePath: string;
  readonly contents: string;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly exists?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
}

export interface FalqFileCacheKey {
  readonly environmentId: string;
  readonly cwd: string;
  readonly relativePath: string;
}

export interface FalqFileCacheEntry {
  readonly key: string;
  readonly environmentId: string;
  readonly cwd: string;
  readonly relativePath: string;
  readonly data: CachedProjectFileData;
  readonly byteLength: number;
  readonly workspaceMutationId: string | null;
  readonly cachedAtMs: number;
}

export interface FalqFileCacheStats {
  readonly entryCount: number;
  readonly totalBytes: number;
}

export function falqFileCacheKeyString(target: FalqFileCacheKey): string {
  return `${target.environmentId}\0${target.cwd}\0${target.relativePath}`;
}

function estimateDataBytes(data: CachedProjectFileData): number {
  const stringBytes = data.contents.length * 2;
  return Math.max(data.byteLength, stringBytes, 1);
}

/**
 * Bounded LRU cache (default 32 entries / 8 MiB) invalidated per-workspace on `workspace_changed`.
 */
export class FalqFileLruCache {
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #entries = new Map<string, FalqFileCacheEntry>();
  readonly #workspaceMutationIds = new Map<string, string | null>();
  #totalBytes = 0;

  constructor(options?: { readonly maxEntries?: number; readonly maxBytes?: number }) {
    this.#maxEntries = Math.max(1, options?.maxEntries ?? FALQ_FILE_CACHE_MAX_ENTRIES);
    this.#maxBytes = Math.max(1, options?.maxBytes ?? FALQ_FILE_CACHE_MAX_BYTES);
  }

  get stats(): FalqFileCacheStats {
    return {
      entryCount: this.#entries.size,
      totalBytes: this.#totalBytes,
    };
  }

  has(target: FalqFileCacheKey, workspaceMutationId?: string | null): boolean {
    return this.get(target, workspaceMutationId) !== null;
  }

  get(target: FalqFileCacheKey, workspaceMutationId?: string | null): CachedProjectFileData | null {
    const key = falqFileCacheKeyString(target);
    const entry = this.#entries.get(key);
    if (!entry) return null;
    if (
      workspaceMutationId !== undefined &&
      entry.workspaceMutationId !== null &&
      workspaceMutationId !== null &&
      entry.workspaceMutationId !== workspaceMutationId
    ) {
      this.#deleteEntry(key, entry);
      return null;
    }
    // Promote to most-recently-used.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.data;
  }

  set(
    target: FalqFileCacheKey,
    data: CachedProjectFileData,
    workspaceMutationId: string | null = null,
  ): boolean {
    const byteLength = estimateDataBytes(data);
    if (byteLength > this.#maxBytes) {
      this.invalidatePath(target);
      return false;
    }
    const key = falqFileCacheKeyString(target);
    const existing = this.#entries.get(key);
    if (existing) {
      this.#deleteEntry(key, existing);
    }
    const entry: FalqFileCacheEntry = {
      key,
      environmentId: target.environmentId,
      cwd: target.cwd,
      relativePath: target.relativePath,
      data,
      byteLength,
      workspaceMutationId,
      cachedAtMs: Date.now(),
    };
    this.#entries.set(key, entry);
    this.#totalBytes += byteLength;
    this.#evictOverflow();
    return true;
  }

  invalidatePath(target: FalqFileCacheKey): void {
    const key = falqFileCacheKeyString(target);
    const existing = this.#entries.get(key);
    if (existing) this.#deleteEntry(key, existing);
  }

  invalidateWorkspace(environmentId: string, cwd?: string): void {
    for (const [key, entry] of this.#entries) {
      if (entry.environmentId !== environmentId) continue;
      if (cwd !== undefined && entry.cwd !== cwd) continue;
      this.#deleteEntry(key, entry);
    }
  }

  /**
   * Invalidates cached files for `(environmentId, cwd)` when a new `workspace_changed`
   * mutation id is observed.
   */
  observeWorkspaceMutation(
    environmentId: string,
    cwd: string,
    workspaceMutationId: string | null,
  ): boolean {
    const scopeKey = `${environmentId}\0${cwd}`;
    const previous = this.#workspaceMutationIds.get(scopeKey);
    if (previous === undefined) {
      this.#workspaceMutationIds.set(scopeKey, workspaceMutationId);
      return false;
    }
    if (previous === workspaceMutationId) {
      return false;
    }
    this.#workspaceMutationIds.set(scopeKey, workspaceMutationId);
    this.invalidateWorkspace(environmentId, cwd);
    return true;
  }

  clear(): void {
    this.#entries.clear();
    this.#workspaceMutationIds.clear();
    this.#totalBytes = 0;
  }

  #deleteEntry(key: string, entry: FalqFileCacheEntry): void {
    this.#entries.delete(key);
    this.#totalBytes = Math.max(0, this.#totalBytes - entry.byteLength);
  }

  #evictOverflow(): void {
    while (this.#entries.size > this.#maxEntries || this.#totalBytes > this.#maxBytes) {
      const oldest = this.#entries.entries().next();
      if (oldest.done) break;
      const [oldestKey, oldestEntry] = oldest.value;
      this.#deleteEntry(oldestKey, oldestEntry);
    }
  }
}

export const falqFileCache = new FalqFileLruCache();

export type FalqFilePrefetchLoader = (signal: AbortSignal) => Promise<CachedProjectFileData | null>;

export interface FileIntentPrefetchController {
  readonly schedule: (
    target: FalqFileCacheKey,
    loader: FalqFilePrefetchLoader,
    workspaceMutationId?: string | null,
  ) => void;
  readonly cancel: (target?: FalqFileCacheKey) => void;
  readonly dispose: () => void;
  readonly inFlightCount: () => number;
}

/**
 * 50 ms debounced hover/focus file prefetch controller.
 * - Deduplicates against the LRU cache and in-flight requests
 * - Aborts in-flight requests if pointer leaves or moves to another row
 * - Caps concurrent prefetches so hovering across a tree never spams the server
 */
export function createFileIntentPrefetchController(options?: {
  readonly cache?: FalqFileLruCache;
  readonly delayMs?: number;
  readonly maxInFlight?: number;
}): FileIntentPrefetchController {
  const cache = options?.cache ?? falqFileCache;
  const delayMs = options?.delayMs ?? FALQ_FILE_PREFETCH_DEBOUNCE_MS;
  const maxInFlight = Math.max(1, options?.maxInFlight ?? FALQ_FILE_PREFETCH_MAX_INFLIGHT);

  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Map<string, AbortController>();

  const cancelKey = (key: string) => {
    const timer = pendingTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingTimers.delete(key);
    }
    const controller = inFlight.get(key);
    if (controller !== undefined) {
      inFlight.delete(key);
      controller.abort();
    }
  };

  const cancelAll = () => {
    for (const timer of pendingTimers.values()) clearTimeout(timer);
    pendingTimers.clear();
    for (const controller of inFlight.values()) controller.abort();
    inFlight.clear();
  };

  return {
    schedule: (target, loader, workspaceMutationId = null) => {
      const key = falqFileCacheKeyString(target);
      if (cache.has(target, workspaceMutationId)) return;
      if (inFlight.has(key) || pendingTimers.has(key)) return;

      const timer = setTimeout(() => {
        pendingTimers.delete(key);
        if (cache.has(target, workspaceMutationId)) return;
        if (inFlight.has(key) || inFlight.size >= maxInFlight) return;

        const controller = new AbortController();
        inFlight.set(key, controller);
        void loader(controller.signal)
          .then((data) => {
            if (controller.signal.aborted || data === null) return;
            cache.set(target, data, workspaceMutationId);
          })
          .catch(() => undefined)
          .finally(() => {
            if (inFlight.get(key) === controller) {
              inFlight.delete(key);
            }
          });
      }, delayMs);

      pendingTimers.set(key, timer);
    },
    cancel: (target) => {
      if (target === undefined) {
        cancelAll();
        return;
      }
      cancelKey(falqFileCacheKeyString(target));
    },
    dispose: cancelAll,
    inFlightCount: () => inFlight.size,
  };
}

export interface FalqFileWindowResult {
  readonly startLine: number;
  readonly endLine: number;
  readonly lineCount: number;
  readonly totalLines: number;
  readonly hasMore: boolean;
  readonly text: string;
  readonly byteLength: number;
}

/**
 * Returns whether a file should use progressive windowed line loading to keep the main thread snappy.
 */
export function isHugeFileForWindowing(file: {
  readonly byteLength: number;
  readonly truncated?: boolean;
}): boolean {
  return file.truncated === true || file.byteLength > FALQ_WINDOWED_FILE_THRESHOLD_BYTES;
}

/**
 * Slices a 1-indexed `[startLine, startLine + lineCount - 1]` window from text without copying
 * the full file into extra intermediate arrays when unnecessary.
 */
export function sliceFileLineWindow(
  content: string,
  startLine: number,
  lineCount: number = FALQ_WINDOWED_DEFAULT_LINE_COUNT,
): FalqFileWindowResult {
  const safeStart = Math.max(1, Math.floor(startLine));
  const safeCount = Math.max(1, Math.floor(lineCount));
  const allLines = content.length === 0 ? [] : content.split(/\r?\n/);
  const totalLines = allLines.length;
  const sliceStart = Math.min(safeStart - 1, totalLines);
  const sliceEnd = Math.min(sliceStart + safeCount, totalLines);
  const windowLines = allLines.slice(sliceStart, sliceEnd);
  const text = windowLines.join("\n");
  const endLine = windowLines.length === 0 ? safeStart - 1 : sliceStart + windowLines.length;

  return {
    startLine: safeStart,
    endLine,
    lineCount: windowLines.length,
    totalLines,
    hasMore: sliceEnd < totalLines,
    text,
    byteLength: new TextEncoder().encode(text).byteLength,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Fetches a line-range window (`start_line`, `line_count`) from Falq's workspace file endpoint.
 * Compatible with servers that honor `start_line`/`line_count` natively and servers that return
 * full content (sliced client-side to the requested window).
 */
export async function fetchFalqFileWindow(input: {
  readonly httpBaseUrl: string;
  readonly token?: string | null;
  readonly projectId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly relativePath: string;
  readonly startLine: number;
  readonly lineCount?: number;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<FalqFileWindowResult> {
  const startLine = Math.max(1, Math.floor(input.startLine));
  const lineCount = Math.max(1, Math.floor(input.lineCount ?? FALQ_WINDOWED_DEFAULT_LINE_COUNT));
  const baseUrl = input.httpBaseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams();
  if (input.projectId) params.set("project_id", input.projectId);
  if (input.cwd) params.set("cwd", input.cwd);
  params.set("path", input.relativePath);
  params.set("start_line", String(startLine));
  params.set("line_count", String(lineCount));

  const headers: Record<string, string> = {};
  if (input.token) {
    headers.authorization = `Bearer ${input.token}`;
  }
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const response = await fetchImpl(`${baseUrl}/api/v1/workspace/file?${params.toString()}`, {
    method: "GET",
    headers,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch file window (${response.status})`);
  }
  const raw: unknown = await response.json();
  if (!isRecord(raw)) {
    throw new Error("Invalid file window response");
  }
  const content = typeof raw.content === "string" ? raw.content : "";
  const serverWindowed =
    typeof raw.start_line === "number" ||
    typeof raw.end_line === "number" ||
    typeof raw.has_more === "boolean";

  if (serverWindowed) {
    const lines = content.length === 0 ? [] : content.split(/\r?\n/);
    const reportedStart = typeof raw.start_line === "number" ? raw.start_line : startLine;
    const reportedEnd =
      typeof raw.end_line === "number" ? raw.end_line : reportedStart + lines.length - 1;
    const reportedTotal =
      typeof raw.total_lines === "number" ? raw.total_lines : Math.max(reportedEnd, lines.length);
    const hasMore =
      typeof raw.has_more === "boolean"
        ? raw.has_more
        : typeof raw.truncated === "boolean"
          ? raw.truncated
          : reportedEnd < reportedTotal;
    return {
      startLine: reportedStart,
      endLine: reportedEnd,
      lineCount: lines.length,
      totalLines: reportedTotal,
      hasMore,
      text: content,
      byteLength:
        typeof raw.size_bytes === "number"
          ? raw.size_bytes
          : new TextEncoder().encode(content).byteLength,
    };
  }

  return sliceFileLineWindow(content, startLine, lineCount);
}

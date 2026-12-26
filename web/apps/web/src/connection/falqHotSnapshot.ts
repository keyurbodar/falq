/**
 * What this browser last saw of its Falq server, small enough to read before anything is fetched.
 * It holds real server rows only. `index.html` reads the same entry to start loading extensions, so
 * the key and the shape are shared with its inline script.
 */
export const HOT_SNAPSHOT_STORAGE_KEY = "falq:hot-snapshot:v1";
export const HOT_SNAPSHOT_MAX_BYTES = 98_304;
export const HOT_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
export const HOT_SNAPSHOT_MAX_THREADS = 40;
export const HOT_SNAPSHOT_MAX_ITEMS = 25;
const WRITE_DELAY_MS = 1_000;

export interface FalqHotSnapshotExtensions {
  readonly epoch: number;
  readonly token_pins: Readonly<Record<string, string>>;
  readonly keybindings: Readonly<Record<string, unknown>>;
  readonly extensions: readonly unknown[];
}

export interface FalqHotSnapshotV1 {
  readonly v: 1;
  readonly savedAtMs: number;
  readonly httpBaseUrl: string;
  readonly environmentId: string;
  readonly epoch: string;
  readonly sequence: number;
  readonly projects: readonly unknown[];
  readonly threads: readonly unknown[];
  readonly threadBranches: Readonly<Record<string, string>>;
  readonly branchPrs: Readonly<Record<string, unknown>>;
  readonly models: readonly unknown[];
  readonly harnesses: readonly unknown[];
  readonly pending_turns: readonly unknown[];
  readonly pending_requests: readonly unknown[];
  readonly thread_pull_requests: readonly unknown[];
  readonly waiting_thread_ids: readonly string[];
  readonly project_t3_json: Readonly<Record<string, unknown>>;
  readonly activeThread: { readonly threadId: string; readonly snapshot: unknown } | null;
  readonly extensions: FalqHotSnapshotExtensions | null;
}

/** The server a snapshot is of. One of another server is never read, only replaced. */
export interface HotSnapshotOwner {
  readonly httpBaseUrl: string;
  readonly environmentId: string;
}

export type HotSnapshotPatch = Partial<
  Omit<FalqHotSnapshotV1, "v" | "savedAtMs" | "httpBaseUrl" | "environmentId">
>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : (window.localStorage ?? null);
  } catch {
    return null;
  }
}

const sameBaseUrl = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

function isExtensions(value: unknown): value is FalqHotSnapshotExtensions {
  return (
    isRecord(value) &&
    typeof value.epoch === "number" &&
    isRecord(value.token_pins) &&
    isRecord(value.keybindings) &&
    Array.isArray(value.extensions)
  );
}

function isHotSnapshotBase(
  value: unknown,
): value is Omit<
  FalqHotSnapshotV1,
  | "models"
  | "harnesses"
  | "pending_turns"
  | "pending_requests"
  | "thread_pull_requests"
  | "waiting_thread_ids"
  | "project_t3_json"
> &
  Partial<
    Pick<
      FalqHotSnapshotV1,
      | "models"
      | "harnesses"
      | "pending_turns"
      | "pending_requests"
      | "thread_pull_requests"
      | "waiting_thread_ids"
      | "project_t3_json"
    >
  > {
  return (
    isRecord(value) &&
    value.v === 1 &&
    typeof value.savedAtMs === "number" &&
    typeof value.httpBaseUrl === "string" &&
    typeof value.environmentId === "string" &&
    typeof value.epoch === "string" &&
    typeof value.sequence === "number" &&
    Array.isArray(value.projects) &&
    Array.isArray(value.threads) &&
    isRecord(value.threadBranches) &&
    isRecord(value.branchPrs) &&
    (value.activeThread === null ||
      (isRecord(value.activeThread) && typeof value.activeThread.threadId === "string")) &&
    (value.extensions === null || isExtensions(value.extensions))
  );
}

/** The snapshot of `owner`, or null when there is none that can be trusted. */
export function readHotSnapshot(
  owner: HotSnapshotOwner,
  nowMs: number = Date.now(),
): FalqHotSnapshotV1 | null {
  try {
    const raw = storage()?.getItem(HOT_SNAPSHOT_STORAGE_KEY);
    if (!raw || raw.length > HOT_SNAPSHOT_MAX_BYTES) return null;
    const value: unknown = JSON.parse(raw);
    if (
      !isHotSnapshotBase(value) ||
      !sameBaseUrl(value.httpBaseUrl, owner.httpBaseUrl) ||
      value.environmentId !== owner.environmentId ||
      // A clock that was set back makes a snapshot of unknown age.
      value.savedAtMs > nowMs ||
      nowMs - value.savedAtMs > HOT_SNAPSHOT_MAX_AGE_MS
    ) {
      return null;
    }
    return {
      ...value,
      models: Array.isArray(value.models) ? value.models : [],
      harnesses: Array.isArray(value.harnesses) ? value.harnesses : [],
      pending_turns: Array.isArray(value.pending_turns) ? value.pending_turns : [],
      pending_requests: Array.isArray(value.pending_requests) ? value.pending_requests : [],
      thread_pull_requests: Array.isArray(value.thread_pull_requests)
        ? value.thread_pull_requests
        : [],
      waiting_thread_ids: Array.isArray(value.waiting_thread_ids)
        ? value.waiting_thread_ids.filter((id): id is string => typeof id === "string")
        : [],
      project_t3_json: isRecord(value.project_t3_json) ? value.project_t3_json : {},
    };
  } catch {
    return null;
  }
}

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/** Keeps the newest `count` items, and says that older ones exist when it drops any. */
function withNewestItems(
  active: NonNullable<FalqHotSnapshotV1["activeThread"]>,
  count: number,
): FalqHotSnapshotV1["activeThread"] {
  const { snapshot } = active;
  if (!isRecord(snapshot) || !Array.isArray(snapshot.items) || snapshot.items.length <= count) {
    return active;
  }
  const items: readonly unknown[] = snapshot.items.slice(-count);
  const [oldest] = items;
  return {
    ...active,
    snapshot: {
      ...snapshot,
      items,
      has_more: true,
      ...(isRecord(oldest) && typeof oldest.seq === "number" ? { oldest_seq: oldest.seq } : {}),
    },
  };
}

/**
 * `snapshot` as text of at most `HOT_SNAPSHOT_MAX_BYTES`. It drops whole rows, oldest chat items
 * first, and never shortens one: what is read back is what the server said. Null if even the
 * extensions alone are too much.
 */
export function serializeHotSnapshot(snapshot: FalqHotSnapshotV1): string | null {
  let next: FalqHotSnapshotV1 = {
    ...snapshot,
    threads: snapshot.threads.slice(0, HOT_SNAPSHOT_MAX_THREADS),
    activeThread:
      snapshot.activeThread && withNewestItems(snapshot.activeThread, HOT_SNAPSHOT_MAX_ITEMS),
  };
  const smaller: ReadonlyArray<(current: FalqHotSnapshotV1) => FalqHotSnapshotV1> = [
    ...[12, 6, 3].map((count) => (current: FalqHotSnapshotV1) => ({
      ...current,
      activeThread: current.activeThread && withNewestItems(current.activeThread, count),
    })),
    (current) => ({ ...current, activeThread: null }),
    (current) => ({ ...current, branchPrs: {}, thread_pull_requests: [], project_t3_json: {} }),
    (current) => ({
      ...current,
      models: [],
      harnesses: [],
      pending_turns: [],
      pending_requests: [],
      waiting_thread_ids: [],
    }),
    ...[20, 10, 0].map((count) => (current: FalqHotSnapshotV1) => ({
      ...current,
      threads: current.threads.slice(0, count),
    })),
    (current) => ({ ...current, threadBranches: {}, projects: [] }),
  ];
  for (const shrink of [null, ...smaller]) {
    if (shrink) next = shrink(next);
    const text = JSON.stringify(next);
    if (byteLength(text) <= HOT_SNAPSHOT_MAX_BYTES) return text;
  }
  return null;
}

let pending: {
  readonly readOwner: () => HotSnapshotOwner | null;
  readonly patch: HotSnapshotPatch;
} | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Writes what is waiting now. The page also does this when it is left. */
export function flushHotSnapshot(): void {
  clearTimeout(timer);
  timer = undefined;
  const write = pending;
  pending = null;
  const owner = write?.readOwner() ?? null;
  if (write === null || owner === null) return;
  // Read again, so another tab's newer rows are only replaced by the ones in the patch.
  const text = serializeHotSnapshot({
    epoch: "",
    sequence: 0,
    projects: [],
    threads: [],
    threadBranches: {},
    branchPrs: {},
    models: [],
    harnesses: [],
    pending_turns: [],
    pending_requests: [],
    thread_pull_requests: [],
    waiting_thread_ids: [],
    project_t3_json: {},
    activeThread: null,
    extensions: null,
    ...readHotSnapshot(owner),
    ...write.patch,
    v: 1,
    savedAtMs: Date.now(),
    httpBaseUrl: owner.httpBaseUrl,
    environmentId: owner.environmentId,
  });
  try {
    if (text === null) storage()?.removeItem(HOT_SNAPSHOT_STORAGE_KEY);
    else storage()?.setItem(HOT_SNAPSHOT_STORAGE_KEY, text);
  } catch {
    // Storage is full or blocked; the next visit starts without a snapshot.
  }
}

/** Saves `patch` over the owner's snapshot, a moment later. The owner is asked for only then. */
export function saveHotSnapshot(
  readOwner: () => HotSnapshotOwner | null,
  patch: HotSnapshotPatch,
): void {
  pending = { readOwner, patch: { ...pending?.patch, ...patch } };
  // Adding the same listener again changes nothing.
  if (typeof window !== "undefined") window.addEventListener("pagehide", flushHotSnapshot);
  timer ??= setTimeout(flushHotSnapshot, WRITE_DELAY_MS);
}

export function saveHotSnapshotExtensions(
  readOwner: () => HotSnapshotOwner | null,
  extensions: FalqHotSnapshotExtensions,
): void {
  saveHotSnapshot(readOwner, { extensions });
}

/** Forgets everything, as when the server refuses the access key. */
export function clearHotSnapshot(): void {
  clearTimeout(timer);
  timer = undefined;
  pending = null;
  try {
    storage()?.removeItem(HOT_SNAPSHOT_STORAGE_KEY);
  } catch {
    // Storage may be blocked, and then nothing was saved.
  }
}

/** Tells access keys apart without keeping one. `index.html` has the same function. */
export function falqTokenHash(token: string | null): string {
  let hash = 0x811c9dc5;
  for (const char of token ?? "") hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export interface FalqPreloadReply {
  readonly status: number;
  readonly ok: boolean;
  readonly json: unknown;
}

/** Takes the reply `index.html` already asked this page's server for, at most once. */
export function consumeFalqPreload(
  path: string,
  token: string | null,
): Promise<FalqPreloadReply> | null {
  if (typeof window === "undefined") return null;
  const registry = Reflect.get(window, "__falqPreload") as
    | {
        readonly consume: (
          path: string,
          tokenHash: string,
        ) => { readonly promise: Promise<FalqPreloadReply> } | null;
      }
    | undefined;
  return registry?.consume(path, falqTokenHash(token))?.promise ?? null;
}

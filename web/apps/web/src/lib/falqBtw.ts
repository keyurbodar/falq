export interface FalqBtwCommand {
  readonly question: string;
}

export type FalqBtwStreamStatus = "optimistic" | "streaming" | "complete" | "cancelled" | "error";

export interface FalqBtwStreamState {
  readonly localId: string;
  readonly threadId: string;
  readonly question: string;
  readonly topicId: string;
  readonly turnId: string;
  readonly answer: string;
  readonly injectText: string;
  readonly status: FalqBtwStreamStatus;
  readonly pending: boolean;
  readonly error: string;
}

export type FalqBtwStreamEvent =
  | {
      readonly event: "btw_delta";
      readonly data: {
        readonly thread_id: string;
        readonly topic_id: string;
        readonly turn_id: string;
        readonly delta: string;
      };
    }
  | {
      readonly event: "btw_done";
      readonly data: {
        readonly thread_id: string;
        readonly topic_id: string;
        readonly turn_id: string;
        readonly status: string;
        readonly answer: string;
        readonly inject_text: string;
        readonly error: string;
      };
    };

export interface FalqBtwAnswer {
  readonly topicId: string;
  readonly turnId: string;
  readonly answer: string;
  readonly injectText: string;
  readonly status: string;
  readonly pending: boolean;
  readonly error: string;
}

interface FalqBtwWireResponse {
  readonly ok?: boolean;
  readonly pending?: boolean;
  readonly topic_id?: string;
  readonly turn_id?: string;
  readonly result?: {
    readonly answer?: string;
    readonly inject_text?: string;
    readonly status?: string;
    readonly error?: string;
  } | null;
  readonly error?: string;
  readonly message?: string;
  readonly detail?: string;
}

const FALQ_BTW_COMMAND_RE = /^\/btw(?:[^\S\n]+\/btw)*(?=\s|$)[^\S\n]*([\s\S]*)$/i;
let nextLocalBtwId = 1;

function createLocalBtwId(): string {
  const id = nextLocalBtwId;
  nextLocalBtwId += 1;
  return `btw-local-${id}`;
}

function normalizeHttpBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseWireResponse(raw: unknown): FalqBtwWireResponse {
  if (!isObjectRecord(raw)) return {};
  const resultRaw = isObjectRecord(raw.result) ? raw.result : null;
  return {
    ...(typeof raw.ok === "boolean" ? { ok: raw.ok } : {}),
    ...(typeof raw.pending === "boolean" ? { pending: raw.pending } : {}),
    topic_id: asString(raw.topic_id),
    turn_id: asString(raw.turn_id),
    result: resultRaw
      ? {
          answer: asString(resultRaw.answer),
          inject_text: asString(resultRaw.inject_text),
          status: asString(resultRaw.status),
          error: asString(resultRaw.error),
        }
      : null,
    error: asString(raw.error),
    message: asString(raw.message),
    detail: asString(raw.detail),
  };
}

function normalizeDoneStatus(status: string, error: string): FalqBtwStreamStatus {
  if (status === "cancelled") return "cancelled";
  if (status === "error" || error.length > 0) return "error";
  return "complete";
}

/**
 * Matches `/btw <question>` (excluding `/side`). Returns `{ question }` when matched, or `null`.
 */
export function parseFalqBtwCommand(text: string): FalqBtwCommand | null {
  const match = FALQ_BTW_COMMAND_RE.exec(text.trim());
  if (!match) return null;
  return { question: match[1]?.trim() ?? "" };
}

/**
 * Creates the 0 ms optimistic state rendered immediately when `/btw <question>` is submitted.
 */
export function createOptimisticFalqBtwState(input: {
  readonly threadId: string;
  readonly question: string;
  readonly topicId?: string;
  readonly localId?: string;
}): FalqBtwStreamState {
  return {
    localId: input.localId ?? createLocalBtwId(),
    threadId: input.threadId,
    question: input.question,
    topicId: input.topicId ?? "",
    turnId: "",
    answer: "",
    injectText: "",
    status: "optimistic",
    pending: true,
    error: "",
  };
}

/**
 * Applies a live `btw_delta` or `btw_done` event to the current `/btw` stream state.
 */
export function applyFalqBtwStreamEvent(
  state: FalqBtwStreamState,
  event: FalqBtwStreamEvent,
): FalqBtwStreamState {
  if (event.data.thread_id && event.data.thread_id !== state.threadId) {
    return state;
  }
  if (state.turnId && event.data.turn_id && event.data.turn_id !== state.turnId) {
    return state;
  }
  if (event.event === "btw_delta") {
    return {
      ...state,
      topicId: event.data.topic_id || state.topicId,
      turnId: event.data.turn_id || state.turnId,
      answer: `${state.answer}${event.data.delta}`,
      status: "streaming",
      pending: true,
    };
  }
  const error = event.data.error;
  return {
    ...state,
    topicId: event.data.topic_id || state.topicId,
    turnId: event.data.turn_id || state.turnId,
    answer: event.data.answer || state.answer,
    injectText: event.data.inject_text,
    status: normalizeDoneStatus(event.data.status, error),
    pending: false,
    error,
  };
}

/**
 * Invokes Falq's ephemeral `POST /api/v1/threads/{id}/btw` endpoint without mutating parent
 * thread history. Emits an optimistic local state synchronously at 0 ms before the request
 * returns, sends `async_run: true`, and supports both immediate `{ pending: true }` streaming
 * replies (`btw_delta` -> `btw_done`) and synchronous replies.
 */
export async function askFalqBtw(input: {
  readonly httpBaseUrl: string;
  readonly token?: string | null;
  readonly threadId: string;
  readonly question: string;
  readonly topicId?: string | undefined;
  readonly model?: string | undefined;
  readonly asyncRun?: boolean;
  readonly signal?: AbortSignal;
  readonly onOptimistic?: (state: FalqBtwStreamState) => void;
  readonly onStateChange?: (state: FalqBtwStreamState) => void;
  readonly subscribeEvents?: (listener: (event: FalqBtwStreamEvent) => void) => () => void;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<FalqBtwAnswer> {
  let state = createOptimisticFalqBtwState({
    threadId: input.threadId,
    question: input.question,
    ...(input.topicId ? { topicId: input.topicId } : {}),
  });
  // Emit synchronously at 0 ms before the POST round-trip starts.
  input.onOptimistic?.(state);
  input.onStateChange?.(state);

  const bufferedEvents: FalqBtwStreamEvent[] = [];
  let postSettled = false;
  let resolveDone: ((answer: FalqBtwAnswer) => void) | null = null;
  let rejectDone: ((error: Error) => void) | null = null;

  const publish = (next: FalqBtwStreamState) => {
    if (next === state) return;
    state = next;
    input.onStateChange?.(state);
  };

  const toAnswer = (current: FalqBtwStreamState): FalqBtwAnswer => ({
    topicId: current.topicId,
    turnId: current.turnId,
    answer: current.answer,
    injectText: current.injectText,
    status: current.status,
    pending: current.pending,
    error: current.error,
  });

  const handleEvent = (event: FalqBtwStreamEvent) => {
    const next = applyFalqBtwStreamEvent(state, event);
    if (next === state) return;
    publish(next);
    if (event.event === "btw_done") {
      unsubscribe?.();
      unsubscribe = null;
      if (next.status === "error" && next.error) {
        rejectDone?.(new Error(next.error));
      } else {
        resolveDone?.(toAnswer(next));
      }
      resolveDone = null;
      rejectDone = null;
    }
  };

  let unsubscribe: (() => void) | null = input.subscribeEvents
    ? input.subscribeEvents((event) => {
        if (!postSettled) {
          bufferedEvents.push(event);
          return;
        }
        handleEvent(event);
      })
    : null;

  const fetchImpl = input.fetch ?? globalThis.fetch;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (input.token) {
    headers.authorization = `Bearer ${input.token}`;
  }
  const url = `${normalizeHttpBaseUrl(input.httpBaseUrl)}/api/v1/threads/${encodeURIComponent(
    input.threadId,
  )}/btw`;
  const payload: Record<string, unknown> = {
    question: input.question,
    async_run: input.asyncRun ?? true,
  };
  if (input.model) payload.model = input.model;
  if (input.topicId) payload.topic_id = input.topicId;

  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const rawBody: unknown = await response.json().catch(() => null);
    const wire = parseWireResponse(rawBody);
    const wireError = wire.error || wire.result?.error || wire.message || wire.detail || "";

    if (!response.ok || wire.ok === false) {
      const errorMessage = wireError || `Aside request failed (${response.status})`;
      publish({
        ...state,
        topicId: wire.topic_id || state.topicId,
        turnId: wire.turn_id || state.turnId,
        status: "error",
        pending: false,
        error: errorMessage,
      });
      unsubscribe?.();
      unsubscribe = null;
      throw new Error(errorMessage);
    }

    const isPending = wire.pending === true || (wire.result === null && wireError.length === 0);
    if (isPending) {
      publish({
        ...state,
        topicId: wire.topic_id || state.topicId,
        turnId: wire.turn_id || state.turnId,
        status: "streaming",
        pending: true,
      });
      postSettled = true;
      for (const buffered of bufferedEvents.splice(0)) {
        handleEvent(buffered);
      }
      if (!state.pending || unsubscribe === null) {
        return toAnswer(state);
      }
      return await new Promise<FalqBtwAnswer>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
        if (input.signal) {
          const onAbort = () => {
            unsubscribe?.();
            unsubscribe = null;
            publish({
              ...state,
              status: "cancelled",
              pending: false,
              error: "Cancelled",
            });
            reject(new Error("Cancelled"));
          };
          if (input.signal.aborted) {
            onAbort();
            return;
          }
          input.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
    }

    // Synchronous reply compatibility.
    unsubscribe?.();
    unsubscribe = null;
    postSettled = true;
    const status = normalizeDoneStatus(wire.result?.status || "complete", wireError);
    publish({
      ...state,
      topicId: wire.topic_id || state.topicId,
      turnId: wire.turn_id || state.turnId,
      answer: wire.result?.answer ?? "",
      injectText: wire.result?.inject_text ?? "",
      status,
      pending: false,
      error: wireError,
    });
    return toAnswer(state);
  } catch (error) {
    unsubscribe?.();
    unsubscribe = null;
    if (state.status !== "error" && state.status !== "cancelled") {
      const message = error instanceof Error ? error.message : String(error);
      publish({
        ...state,
        status: "error",
        pending: false,
        error: message,
      });
    }
    throw error;
  }
}

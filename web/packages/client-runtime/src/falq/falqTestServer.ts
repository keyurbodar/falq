/**
 * A Falq server for tests: its HTTP routes answer from a table and its `/ws` keeps channel history
 * and replays it the way `apps/falq/ws.blood` and `pkg/agent/event_hub.blood` do.
 */
import type { FalqWebSocket, FalqWebSocketConstructor } from "./socket.ts";

export interface SeenRequest {
  readonly method: string;
  /** Path and query. */
  readonly path: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly init: RequestInit;
}

type Reply = Response | object;
type Handler = (request: SeenRequest) => Reply | Promise<Reply>;

interface HeldEvent {
  readonly offset: number;
  readonly event: string;
  readonly data: object;
}

const OPEN = 1;
const CLOSED = 3;

/** The client's end of a socket, with the server's end as methods. */
export class TestSocket implements FalqWebSocket {
  binaryType = "blob";
  readyState = 0;
  onopen: ((event: never) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose: ((event: { readonly code: number; readonly reason: string }) => void) | null = null;
  readonly sent: Array<string | Uint8Array> = [];
  readonly channels = new Set<string>();
  onSend: (data: string | Uint8Array) => void = () => {};

  readonly url: string;
  readonly protocols: ReadonlyArray<string>;

  constructor(url: string, protocols: ReadonlyArray<string>) {
    this.url = url;
    this.protocols = protocols;
  }

  send(data: string | Uint8Array): void {
    if (this.readyState !== OPEN) throw new Error("The socket is not open.");
    this.sent.push(data);
    this.onSend(data);
  }
  close(code = 1005, reason = ""): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.channels.clear();
    this.onclose?.({ code, reason });
  }

  accept(): void {
    this.readyState = OPEN;
    this.onopen?.(undefined as never);
  }
  receive(data: unknown): void {
    this.onmessage?.({ data });
  }
  json(value: object): void {
    this.receive(JSON.stringify(value));
  }
  /** The JSON-RPC calls made so far. */
  calls(method?: string): ReadonlyArray<{ id: number; method: string; params: object }> {
    return this.sent
      .filter((frame): frame is string => typeof frame === "string")
      .map((frame) => JSON.parse(frame))
      .filter((call) => method === undefined || call.method === method);
  }
}

/** Hands sockets out unopened, for tests that play the server themselves. */
export function socketRecorder(): {
  readonly sockets: Array<TestSocket>;
  readonly webSocket: FalqWebSocketConstructor;
} {
  const sockets: Array<TestSocket> = [];
  return {
    sockets,
    webSocket: (url, protocols) => {
      const socket = new TestSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
  };
}

export const threadRow = (id: string, fields: object = {}) => ({
  id,
  title: `Thread ${id}`,
  cwd: "/repo",
  model: "",
  harness: "adk",
  machine_id: "local",
  interaction_mode: "default",
  runtime_mode: "full-access",
  status: "idle",
  brief: "",
  provider_session_ids_json: "{}",
  created_at: 1_000,
  updated_at: 2_000,
  pinned: false,
  archived: false,
  settled: false,
  snoozed_until_ms: 0,
  unread: false,
  tags_json: "[]",
  ...fields,
});

export const projectRow = (id: string, fields: object = {}) => ({
  id,
  name: "Repo",
  cwd: "/repo",
  machine_id: "local",
  setup_script: "",
  created_at: 1_000,
  updated_at: 1_000,
  default_model: "",
  ...fields,
});

export class FalqTestServer {
  epoch = "epoch-1";
  readonly requests: Array<SeenRequest> = [];
  readonly sockets: Array<TestSocket> = [];
  threads: Array<ReturnType<typeof threadRow>> = [threadRow("t1")];
  projects: Array<ReturnType<typeof projectRow>> = [projectRow("p1")];
  pending: Array<object> = [];
  stored = new Map<string, Array<object>>();
  /** The access key requests must carry; null when the server needs none. */
  key: string | null = null;
  /** Whether new sockets are let in. */
  accepting = true;

  readonly #routes = new Map<string, Handler>();
  readonly #channels = new Map<string, { top: number; held: Array<HeldEvent> }>();

  constructor() {
    this.on("GET /api/v1/health", () => ({ status: "ok", engine: "blood", version: "2.0.0" }));
    this.on("GET /api/v1/turns/pending", () => ({ turns: this.pending }));
    this.on("GET /api/v1/bootstrap", () => ({
      epoch: this.epoch,
      server_time_ms: 5_000,
      sequence: this.#channel("app:events").top,
      projects: this.projects,
      threads: this.threads,
      machines: [],
      models: [],
      harnesses: [{ id: "adk", driver: "builtin", binary: "", installed: true, path: "" }],
      commands: [],
    }));
  }

  /** Answers `route`, a method and a path without its query. */
  on(route: string, handler: Handler): void {
    this.#routes.set(route, handler);
  }

  requested(route: string): ReadonlyArray<SeenRequest> {
    return this.requests.filter(
      ({ method, path }) =>
        `${method} ${path}` === route || `${method} ${path.split("?")[0]}` === route,
    );
  }

  readonly fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const { pathname, search } = new URL(url, "http://falq.test");
    const request: SeenRequest = {
      method: init.method ?? "GET",
      path: pathname + search,
      url,
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
      init,
    };
    this.requests.push(request);
    if (
      this.key !== null &&
      pathname !== "/api/v1/health" &&
      request.headers.get("authorization") !== `Bearer ${this.key}`
    ) {
      return Response.json({ code: "unauthorized", message: "Missing token" }, { status: 401 });
    }
    const thread = /^\/api\/v1\/threads\/([^/]+)$/.exec(pathname);
    const handler =
      this.#routes.get(`${request.method} ${pathname}`) ??
      (thread !== null && request.method === "GET"
        ? () => this.#thread(decodeURIComponent(thread[1]!))
        : undefined);
    if (handler === undefined) {
      return Response.json({ code: "not_found", message: "No such route" }, { status: 404 });
    }
    const reply = await handler(request);
    return reply instanceof Response ? reply : Response.json(reply);
  }) as typeof globalThis.fetch;

  readonly webSocket: FalqWebSocketConstructor = (url, protocols) => {
    const socket = new TestSocket(url, protocols);
    this.sockets.push(socket);
    if (new URL(url).pathname === "/ws") {
      socket.onSend = (data) => this.#answer(socket, String(data));
    }
    queueMicrotask(() => (this.accepting ? socket.accept() : socket.close(1006)));
    return socket;
  };

  /** Publishes an event, as Falq numbers and keeps it. */
  publish(channel: string, event: string, data: object = {}): void {
    const state = this.#channel(channel);
    state.top += 1;
    const held = { offset: state.top, event, data };
    state.held.push(held);
    for (const socket of this.sockets) {
      if (socket.channels.has(channel)) this.#frame(socket, channel, held);
    }
  }

  /** Forgets all but the newest `count` events of a channel. */
  trim(channel: string, count: number): void {
    const state = this.#channel(channel);
    state.held = count === 0 ? [] : state.held.slice(-count);
  }

  /** Drops every connection; a new epoch also starts every channel over. */
  restart(epoch = this.epoch): void {
    if (epoch !== this.epoch) this.#channels.clear();
    this.epoch = epoch;
    for (const socket of this.sockets) socket.close(1006);
  }

  #channel(name: string) {
    let state = this.#channels.get(name);
    if (state === undefined) {
      state = { top: 0, held: [] };
      this.#channels.set(name, state);
    }
    return state;
  }

  #thread(id: string) {
    const thread = this.threads.find((row) => row.id === id) ?? null;
    return { found: thread !== null, thread, events: this.stored.get(id) ?? [] };
  }

  #frame(socket: TestSocket, channel: string, { offset, event, data }: HeldEvent): void {
    const params = { channel, epoch: this.epoch, offset, event, data };
    socket.json({ jsonrpc: "2.0", method: "event", params });
  }

  #answer(socket: TestSocket, text: string): void {
    const { id, method, params } = JSON.parse(text);
    const reply = (result: object) => socket.json({ jsonrpc: "2.0", id, result });
    if (method === "ping") return reply({ ok: true });
    if (method === "unsubscribe") {
      socket.channels.delete(params.channel);
      return reply({ ok: true });
    }
    const channel: string = params.channel;
    const state = this.#channel(channel);
    // Without a cursor the app's channel starts at its end; a thread's replays all it holds.
    const asked = params.offset ?? (channel === "app:events" ? state.top : 0);
    const reset = (params.epoch !== undefined && params.epoch !== this.epoch) || asked > state.top;
    const since: number = reset ? 0 : asked;
    const oldest = state.held[0]?.offset ?? state.top + 1;
    const recovered = !reset && (since === 0 || since >= state.top || since + 1 >= oldest);
    reply({ channel, epoch: this.epoch, offset: state.top, recovered });
    socket.channels.add(channel);
    if (reset) {
      this.#frame(socket, channel, {
        offset: 0,
        event: "epoch_reset",
        data: { epoch: this.epoch },
      });
    } else if (!recovered) {
      this.#frame(socket, channel, {
        offset: 0,
        event: "history_gap",
        data: { after: since, resumes_at: oldest },
      });
    }
    for (const held of state.held) if (held.offset > since) this.#frame(socket, channel, held);
    this.#frame(socket, channel, {
      offset: state.top,
      event: "synchronized",
      data: { offset: state.top, recovered },
    });
  }
}

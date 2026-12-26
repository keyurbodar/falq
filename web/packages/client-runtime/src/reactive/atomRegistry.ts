/** Holds atoms' values: makes a node for each atom on first use, and drops those nobody uses. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { constVoid, dual } from "effect/Function";
import * as Option from "effect/Option";
import { hasProperty } from "effect/Predicate";
import * as Queue from "effect/Queue";
import { MixedScheduler, type Scheduler } from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as AsyncResult from "./asyncResult.ts";
import type { Atom, Writable } from "./atom.ts";
import { type AtomNode, batch, DerivedNode, Node, StateNode } from "./atomNode.ts";

export type TypeId = "~t3tools/reactive/AtomRegistry";
export const TypeId: TypeId = "~t3tools/reactive/AtomRegistry";

export { batch };
export type { AtomNode };

export interface AtomRegistry {
  readonly [TypeId]: TypeId;
  /** Runs the fibers of atoms' effects. */
  readonly scheduler: Scheduler;
  /** The nodes there are, by atom, or by its key for a serializable one. */
  readonly getNodes: () => ReadonlyMap<Atom<any> | string, AtomNode<any>>;
  /** The node of `atom`, made if there is none. */
  readonly ensureNode: <A>(atom: Atom<A>) => Node<A>;
  /** Runs `task` soon, after the nodes that nobody uses by now are dropped. */
  readonly defer: (task: () => void) => void;
  /** Drops `node` a little later if nobody has come to use it by then. */
  readonly release: (node: Node<any>) => void;
  /** The last value of `atom`, without computing one or making a node. */
  readonly peek: <A>(atom: Atom<A>) => Option.Option<A>;
  /** Whether anyone subscribed to `atom` or mounted it. */
  readonly isMounted: (atom: Atom<any>) => boolean;
  readonly get: <A>(atom: Atom<A>) => A;
  readonly set: <R, W>(atom: Writable<R, W>, value: W) => void;
  readonly update: <R, W>(atom: Writable<R, W>, f: (value: R) => W) => void;
  /** Sets the second of what `f` returns, and returns the first. */
  readonly modify: <R, W, A>(
    atom: Writable<R, W>,
    f: (value: R) => [returnValue: A, nextValue: W],
  ) => A;
  /** Computes `atom` again, or what its `refresh` says to. A plain value becomes its first one. */
  readonly refresh: <A>(atom: Atom<A>) => void;
  /** Calls `listener` with each later value, and with `immediate` with the one now. */
  readonly subscribe: <A>(
    atom: Atom<A>,
    listener: (value: A) => void,
    options?: { readonly immediate?: boolean },
  ) => () => void;
  /** Keeps `atom` up to date until the returned function runs. */
  readonly mount: <A>(atom: Atom<A>) => () => void;
  /** Drops every node. */
  readonly reset: () => void;
  /** Drops every node and makes no more. */
  readonly dispose: () => void;
}

export interface AtomRegistryOptions {
  readonly initialValues?: Iterable<readonly [Atom<any>, any]> | undefined;
  /** Runs a task soon and returns how to cancel it. */
  readonly scheduleTask?: ((task: () => void) => () => void) | undefined;
  /** Idle nodes are dropped up to this much late, many at once. A second by default. */
  readonly timeoutResolution?: number | undefined;
  /** How long a node outlives its last use if its atom does not say. */
  readonly defaultIdleTTL?: number | undefined;
}

export const isAtomRegistry = (u: unknown): u is AtomRegistry => hasProperty(u, TypeId);

export const make = (options: AtomRegistryOptions = {}): AtomRegistry => new RegistryImpl(options);

/** The registry an atom's effect runs in. */
export const AtomRegistry = Context.Service<AtomRegistry>(TypeId);

export type SerializableTypeId = "~t3tools/reactive/Atom/Serializable";
export const SerializableTypeId: SerializableTypeId = "~t3tools/reactive/Atom/Serializable";

const keyOf = (atom: Atom<any>): Atom<any> | string =>
  SerializableTypeId in atom ? (atom[SerializableTypeId] as { readonly key: string }).key : atom;

class RegistryImpl implements AtomRegistry {
  readonly [TypeId]: TypeId = TypeId;
  readonly scheduler: Scheduler;
  readonly #removals;
  readonly #timeoutResolution: number;
  readonly #defaultIdleTTL: number | undefined;
  readonly #nodes = new Map<Atom<any> | string, Node<any>>();
  /** Idle nodes by when they are dropped. */
  readonly #buckets = new Map<
    number,
    { readonly nodes: Set<Node<any>>; readonly timer: ReturnType<typeof setTimeout> }
  >();
  readonly #bucketOf = new Map<Node<any>, number>();
  /** The idle time that the nodes above the one being dropped have already waited with it. */
  #waited: number | undefined;
  #disposed = false;

  constructor(options: AtomRegistryOptions) {
    this.scheduler = new MixedScheduler("sync", options.scheduleTask);
    this.#removals = new MixedScheduler("async", options.scheduleTask).makeDispatcher();
    this.#defaultIdleTTL = options.defaultIdleTTL;
    this.#timeoutResolution =
      options.timeoutResolution ??
      (options.defaultIdleTTL === undefined ? 1000 : Math.round(options.defaultIdleTTL / 2));
    for (const [atom, value] of options.initialValues ?? []) {
      (this.ensureNode(atom.initialValueTarget ?? atom) as StateNode<any> | DerivedNode<any>).seed(
        value,
      );
    }
  }

  readonly getNodes = () => this.#nodes;
  readonly peek = <A>(atom: Atom<A>): Option.Option<A> =>
    this.#nodes.get(keyOf(atom))?.valueOption() ?? Option.none();
  readonly isMounted = (atom: Atom<any>) => (this.#nodes.get(keyOf(atom))?.listeners.size ?? 0) > 0;

  readonly defer = (task: () => void): void => this.#removals.scheduleTask(task, 0);

  readonly get = <A>(atom: Atom<A>): A => this.ensureNode(atom).read(false);

  readonly set = <R, W>(atom: Writable<R, W>, value: W): void => {
    const node = this.ensureNode(atom);
    atom.write(
      {
        get: this.get,
        set: this.set,
        setSelf: (next) => node.write(next),
        refreshSelf: () => node.invalidate(),
      },
      value,
    );
  };

  readonly update = <R, W>(atom: Writable<R, W>, f: (value: R) => W): void =>
    this.set(atom, f(this.get(atom)));

  readonly modify = <R, W, A>(
    atom: Writable<R, W>,
    f: (value: R) => [returnValue: A, nextValue: W],
  ): A => {
    const [result, next] = f(this.get(atom));
    this.set(atom, next);
    return result;
  };

  readonly refresh = <A>(atom: Atom<A>): void => {
    if (atom.refresh !== undefined) atom.refresh(this.refresh);
    else this.ensureNode(atom).invalidate();
  };

  readonly subscribe = <A>(
    atom: Atom<A>,
    listener: (value: A) => void,
    options?: { readonly immediate?: boolean },
  ): (() => void) => {
    const node = this.ensureNode(atom);
    if (options?.immediate === true) {
      listener(node.read());
    } else {
      try {
        node.read();
      } catch {
        // Left for the next read to report.
      }
    }
    const stop = node.listen(listener);
    return () => {
      stop();
      this.release(node);
    };
  };

  readonly mount = <A>(atom: Atom<A>): (() => void) =>
    this.subscribe(atom, constVoid, { immediate: true });

  readonly ensureNode = <A>(atom: Atom<A>): Node<A> => {
    const key = keyOf(atom);
    const known = this.#nodes.get(key);
    if (known !== undefined) {
      this.#keep(known);
      return known;
    }
    if (this.#disposed) {
      throw new Error(`Cannot access atom ${atom.label?.[0] ?? ""}: its registry is disposed`);
    }
    const node =
      atom.initial === undefined
        ? new DerivedNode(this, atom)
        : new StateNode(this, atom, atom.initial.value);
    this.#nodes.set(key, node);
    this.release(node);
    return node;
  };

  readonly release = (node: Node<any>): void => {
    if (node.atom.keepAlive || node.removed) return;
    this.defer(() => {
      if (node.canBeRemoved) batch(() => this.#retire(node));
    });
  };

  readonly reset = (): void => {
    for (const { timer } of this.#buckets.values()) clearTimeout(timer);
    this.#buckets.clear();
    this.#bucketOf.clear();
    const nodes = [...this.#nodes.values()];
    this.#nodes.clear();
    // All of them first, so that a finalizer finds none of them half gone.
    for (const node of nodes) node.removed = true;
    batch(() => {
      for (const node of nodes) node.remove();
    });
  };

  readonly dispose = (): void => {
    this.#disposed = true;
    this.reset();
  };

  #idleTtlOf(node: Node<any>): number {
    return node.atom.idleTTL ?? this.#defaultIdleTTL ?? 0;
  }

  /** Drops `node`, once its idle time is over if it has one. */
  #retire(node: Node<any>): void {
    if (this.#bucketOf.has(node)) return;
    const idleTtl = this.#idleTtlOf(node) - (this.#waited ?? 0);
    if (idleTtl <= 0) return this.#remove(node);
    const resolution = this.#timeoutResolution;
    // oxlint-disable-next-line effecttsgo/global-date -- runs outside an Effect runtime
    const now = Date.now();
    const at = now + Math.ceil(idleTtl / resolution) * resolution;
    const due = at - (at % resolution) + resolution;
    let bucket = this.#buckets.get(due);
    if (bucket === undefined) {
      // oxlint-disable-next-line effecttsgo/global-timers -- runs outside an Effect runtime
      bucket = { nodes: new Set(), timer: setTimeout(() => this.#sweep(due), due - now) };
      this.#buckets.set(due, bucket);
    }
    bucket.nodes.add(node);
    this.#bucketOf.set(node, due);
  }

  /** Has the idle time of `node` start over. */
  #keep(node: Node<any>): void {
    const due = this.#bucketOf.get(node);
    if (due === undefined) return;
    this.#bucketOf.delete(node);
    this.release(node);
    const bucket = this.#buckets.get(due)!;
    bucket.nodes.delete(node);
    if (bucket.nodes.size > 0) return;
    clearTimeout(bucket.timer);
    this.#buckets.delete(due);
  }

  #sweep(due: number): void {
    const { nodes } = this.#buckets.get(due)!;
    this.#buckets.delete(due);
    batch(() => {
      for (const node of nodes) {
        this.#bucketOf.delete(node);
        if (!node.canBeRemoved) continue;
        const outer = this.#waited;
        this.#waited = this.#idleTtlOf(node);
        try {
          this.#remove(node);
        } finally {
          this.#waited = outer;
        }
      }
    });
  }

  #remove(node: Node<any>): void {
    this.#nodes.delete(keyOf(node.atom));
    for (const parent of node.remove()) {
      if (parent.canBeRemoved) this.#retire(parent);
    }
  }
}

/** The value of `atom` now and each later one. */
export const toStream = <A>(self: AtomRegistry, atom: Atom<A>): Stream.Stream<A> =>
  Stream.callback<A>((queue) =>
    Effect.suspend(() => {
      const scope = Context.getUnsafe(Fiber.getCurrent()!.context, Scope.Scope);
      const stop = self.subscribe(atom, (value) => Queue.offerUnsafe(queue, value), {
        immediate: true,
      });
      return Scope.addFinalizer(scope, Effect.sync(stop));
    }),
  );

/** The successes of `atom`, failing as it does. */
export const toStreamResult = <A, E>(
  self: AtomRegistry,
  atom: Atom<AsyncResult.AsyncResult<A, E>>,
): Stream.Stream<A, E> =>
  toStream(self, atom).pipe(
    Stream.filter(AsyncResult.isNotInitial),
    Stream.mapEffect((result) =>
      result._tag === "Success" ? Effect.succeed(result.value) : Effect.failCause(result.cause),
    ),
    Stream.changes,
  );

/** The answer of `atom`, once it has one, and with `suspendOnWaiting` once no other is coming. */
export const getResult: {
  <A, E>(
    atom: Atom<AsyncResult.AsyncResult<A, E>>,
    options?: { readonly suspendOnWaiting?: boolean | undefined },
  ): (self: AtomRegistry) => Effect.Effect<A, E>;
  <A, E>(
    self: AtomRegistry,
    atom: Atom<AsyncResult.AsyncResult<A, E>>,
    options?: { readonly suspendOnWaiting?: boolean | undefined },
  ): Effect.Effect<A, E>;
} = dual(
  (args) => isAtomRegistry(args[0]),
  <A, E>(
    self: AtomRegistry,
    atom: Atom<AsyncResult.AsyncResult<A, E>>,
    options?: { readonly suspendOnWaiting?: boolean | undefined },
  ): Effect.Effect<A, E> =>
    Effect.callback<A, E>((resume) => {
      const answers = (result: AsyncResult.AsyncResult<A, E>) =>
        result._tag !== "Initial" && !(options?.suspendOnWaiting === true && result.waiting);
      const exitOf = (result: AsyncResult.AsyncResult<A, E>) =>
        AsyncResult.toExit(result) as Effect.Effect<A, E>;
      const now = self.get(atom);
      if (answers(now)) return resume(exitOf(now));
      const stop = self.subscribe(atom, (result) => {
        if (!answers(result)) return;
        stop();
        resume(exitOf(result));
      });
      return Effect.sync(stop);
    }),
);

/** Keeps `atom` up to date for as long as the scope is open. */
export const mount: {
  <A>(atom: Atom<A>): (self: AtomRegistry) => Effect.Effect<void, never, Scope.Scope>;
  <A>(self: AtomRegistry, atom: Atom<A>): Effect.Effect<void, never, Scope.Scope>;
} = dual(2, <A>(self: AtomRegistry, atom: Atom<A>) =>
  Effect.acquireRelease(
    Effect.sync(() => self.mount(atom)),
    (stop) => Effect.sync(stop),
  ),
);

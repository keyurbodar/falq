/**
 * One atom's value in one registry, on `@tanstack/store`'s atoms: the store tracks what a build
 * reads, tells exactly those a change reaches, and computes each at most once per change. What the
 * store has no notion of lives here: the lifetime of a build with its finalizers, values written
 * over a derived one, and which nodes nobody needs any more.
 */
import { batch as storeBatch, createAtom, type ReadonlyAtom } from "@tanstack/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AsyncResult } from "./asyncResult.ts";
import type { Atom, AtomContext, Writable } from "./atom.ts";
import type { AtomRegistry } from "./atomRegistry.ts";

/** What a node shows. A new one stands for a change, whatever `equals` makes of the value. */
class Held<A> {
  readonly value: A;
  constructor(value: A) {
    this.value = value;
  }
}

/** Shown instead while the last build threw. */
class Failed {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

/** What the store keeps on every atom and its public types leave out. */
interface StoreNode {
  flags: number;
  subs?: StoreLink | undefined;
  subsTail?: StoreLink | undefined;
}
/** One observer of an atom, in the list of those it has. */
interface StoreLink {
  readonly version: number;
  readonly dep: StoreNode;
  readonly sub: StoreNode;
  prevSub: StoreLink | undefined;
  nextSub: StoreLink | undefined;
}
/** An observer that the store calls, once per change, when something it observes may be outdated. */
interface StoreWatcher extends StoreNode {
  readonly notify: () => void;
}
const WATCHING = 2;
const DIRTY = 16;
const PENDING = 32;

const flagsOf = (atom: ReadonlyAtom<unknown>) => (atom as unknown as StoreNode).flags;

/**
 * Has `sub` observe `atom`. The store's own `subscribe` computes the atom while it is walking the
 * graph, and gets lost when that build reads or writes atoms on its way.
 */
function observe(atom: ReadonlyAtom<unknown>, sub: StoreNode | StoreWatcher): () => void {
  const dep = atom as unknown as StoreNode;
  const link: StoreLink = {
    version: -1,
    dep,
    sub,
    prevSub: dep.subsTail,
    nextSub: undefined,
  };
  if (dep.subsTail === undefined) dep.subs = link;
  else dep.subsTail.nextSub = link;
  dep.subsTail = link;
  return () => {
    if (link.prevSub === undefined) dep.subs = link.nextSub;
    else link.prevSub.nextSub = link.nextSub;
    if (link.nextSub === undefined) dep.subsTail = link.prevSub;
    else link.nextSub.prevSub = link.prevSub;
  };
}

/**
 * An observer that is never told, as the store takes a dirty one for told already. A computed atom
 * forgets its value with its last observer, and an idle node has to keep it.
 */
const KEEPER: StoreNode = { flags: DIRTY };

/**
 * The computation the store links reads to right now, which it does not tell. Undefined outside
 * one. Everything that runs a computation here keeps this up.
 */
let tracking: object | undefined;
const PROBE = {};

/** Runs `read` without the running computation coming to depend on what it reads. */
function untracked(read: () => void): void {
  if (tracking === undefined || tracking === PROBE) return read();
  const outer = tracking;
  // The store links reads to the innermost computation, which this makes one that is dropped.
  const probe = createAtom(() => {
    tracking = PROBE;
    try {
      read();
    } finally {
      tracking = outer;
    }
    return 0;
  });
  probe.subscribe(() => {}).unsubscribe();
}

/** Running calls that settle what they changed when they return. */
let operations = 0;
let batches = 0;
/** Which outermost call is running. A build that failed is tried again once in each. */
let call = 0;
/** Nodes with listeners that a change may have reached. */
const reached = new Set<Node<any>>();
/** Nodes that read something which changed since, with the lifetime they had then. */
const outdated = new Map<Node<any>, Lifetime<any>>();
const failures: Array<unknown> = [];

function attempt(run: () => void): void {
  try {
    run();
  } catch (error) {
    failures.push(error);
  }
}

/**
 * Computes what the changes reached and somebody observes, ends what else they outdated. Changes
 * made by a build wait for the call that started it, as what they reach may be half built.
 */
function settle(): void {
  if (batches > 0 || tracking !== undefined) return;
  while (reached.size > 0 || outdated.size > 0) {
    const changed: Array<Node<any>> = [];
    for (const node of reached) {
      reached.delete(node);
      attempt(() => {
        if (node.catchUp()) changed.push(node);
      });
    }
    for (const [node, lifetime] of outdated) {
      outdated.delete(node);
      node.expire(lifetime);
    }
    for (const node of changed) attempt(() => node.announce());
  }
  if (failures.length > 0) throw failures.splice(0)[0];
}

const isOutermost = () => operations === 0 && tracking === undefined;

function operate(run: () => void): void {
  if (isOutermost()) call++;
  operations++;
  try {
    run();
  } finally {
    operations--;
    settle();
  }
}

/** Applies what `run` changes as one change, also when it throws. */
export function batch(run: () => void): void {
  operate(() => {
    batches++;
    try {
      storeBatch(run);
    } finally {
      batches--;
    }
  });
}

/** What a registry shows of one atom's node. */
export interface AtomNode<A> {
  readonly atom: Atom<A>;
  /** Whoever subscribed. Mounts count. */
  readonly listeners: ReadonlySet<() => void>;
  /** Whether nobody subscribed to it or was built from it, so that it may be dropped. */
  readonly canBeRemoved: boolean;
  /** The last value, without computing one. */
  valueOption(): Option.Option<A>;
}

export abstract class Node<A> implements AtomNode<A> {
  readonly registry: AtomRegistry;
  readonly atom: Atom<A>;
  readonly listeners = new Set<() => void>();
  /** The nodes built from this one, which keep it. */
  readonly children = new Set<Node<any>>();
  removed = false;
  /** Whether it has served whom it was made for, before which a prompt scheduler would drop it. */
  #used = false;
  protected held: Held<A> | undefined;
  /** What the listeners know. */
  #told: Held<A> | Failed | undefined;
  #stop: (() => void) | undefined;

  constructor(registry: AtomRegistry, atom: Atom<A>) {
    this.registry = registry;
    this.atom = atom;
  }

  /** The atom to observe for changes. */
  abstract readonly source: ReadonlyAtom<unknown>;
  /** Whether nothing has to be computed to know the value. */
  abstract readonly isCurrent: boolean;
  /** The value now, computed if it has to be. */
  abstract show(): Held<A> | Failed;
  /** Shows `value` until this is computed again. */
  protected abstract put(value: A): void;
  protected abstract recompute(): void;
  /** Has a build that failed run again when next shown. */
  protected retry(): void {}
  /** Marks a build to be ended by `settle`, unless it has been replaced by then. */
  outdate(): void {}
  expire(_lifetime: Lifetime<any>): void {}
  protected detach(): ReadonlyArray<Node<any>> {
    return [];
  }

  get canBeRemoved(): boolean {
    return (
      this.#used &&
      !this.removed &&
      !this.atom.keepAlive &&
      this.listeners.size === 0 &&
      this.children.size === 0
    );
  }

  valueOption(): Option.Option<A> {
    return this.held === undefined ? Option.none() : Option.some(this.held.value);
  }

  /** The value now, which with `track` the running build depends on. */
  read(track = false): A {
    this.#used = true;
    const outermost = isOutermost();
    if (outermost) call++;
    this.retry();
    const shown = this.show();
    if (track) this.source.get();
    // Computing may itself have changed other nodes.
    if (outermost) settle();
    if (shown instanceof Failed) throw shown.error;
    return shown.value;
  }

  write(value: A): void {
    this.#used = true;
    if (!this.removed) operate(() => this.put(value));
  }

  invalidate(): void {
    this.#used = true;
    if (!this.removed) operate(() => this.recompute());
  }

  /** Calls `listener` after each change. What a build threw goes to who made the change instead. */
  listen(listener: (value: A) => void): () => void {
    // The same function may subscribe twice.
    const entry = () => listener(this.held!.value);
    this.listeners.add(entry);
    if (this.#stop === undefined) {
      this.#told = this.show();
      const watcher: StoreWatcher = {
        flags: WATCHING,
        notify: () => {
          watcher.flags = WATCHING;
          if (this.listeners.size === 0) return;
          reached.add(this);
          // Something other than a registry changed it, as a signal its build read.
          if (operations === 0) settle();
        },
      };
      this.#stop = observe(this.source, watcher);
    }
    return () => {
      if (!this.listeners.delete(entry) || this.listeners.size > 0) return;
      this.#stop?.();
      this.#stop = undefined;
    };
  }

  /** Computes the value if it has to be, and says whether listeners have yet to hear of it. */
  catchUp(): boolean {
    if (this.listeners.size === 0) return false;
    const shown = this.show();
    if (shown === this.#told) return false;
    this.#told = shown;
    if (shown instanceof Failed) throw shown.error;
    return true;
  }

  announce(): void {
    for (const listener of this.listeners) attempt(listener);
  }

  /** Ends the node, and returns those it was built from. */
  remove(): ReadonlyArray<Node<any>> {
    this.removed = true;
    this.listeners.clear();
    this.#stop?.();
    this.#stop = undefined;
    return this.detach();
  }

  /** Tells those built from this one that they are outdated. */
  protected changed(): void {
    for (const child of this.children) child.outdate();
  }
}

/** A plain value. */
export class StateNode<A> extends Node<A> {
  readonly #initial: A;
  readonly source = createAtom<Held<A> | undefined>(undefined);
  readonly isCurrent = true;

  constructor(registry: AtomRegistry, atom: Atom<A>, initial: A) {
    super(registry, atom);
    this.#initial = initial;
  }

  seed(value: A): void {
    this.put(value);
  }

  show(): Held<A> {
    if (this.held === undefined) this.#hold(this.#initial);
    return this.held!;
  }

  protected put(value: A): void {
    if (this.held !== undefined && this.atom.equals(this.held.value, value)) return;
    this.changed();
    this.#hold(value);
  }

  protected recompute(): void {
    if (this.held !== undefined) this.put(this.#initial);
  }

  #hold(value: A): void {
    this.held = new Held(value);
    this.source.set(this.held);
  }
}

/** Builds that keep changing what they read are given up on after this many. */
const MAX_REBUILDS = 100;

/** A value computed by the atom's `read`. */
export class DerivedNode<A> extends Node<A> {
  /** Raised to compute again although nothing that was read has changed. */
  readonly #revision = createAtom(0);
  /** Runs `read`. Each run is a new lifetime. */
  readonly #lifetimes = createAtom<Lifetime<A>>(() => this.#build());
  /** The last value written over a build's. */
  readonly #override = createAtom<
    { readonly lifetime: Lifetime<A>; readonly held: Held<A> } | undefined
  >(undefined);
  readonly source = createAtom<Held<A> | Failed>(() => this.#select());

  #building = false;
  #lifetime: Lifetime<A> | undefined;
  #parents = new Set<Node<any>>();
  #failed: Failed | undefined;
  #failedIn = 0;
  /** Whether the next build keeps the value given to it, and only starts what `read` starts. */
  #seeded = false;
  /** Whether the next build is to be skipped for a value written while there was none. */
  #adopts = false;

  constructor(registry: AtomRegistry, atom: Atom<A>) {
    super(registry, atom);
    observe(this.source, KEEPER);
  }

  seed(value: A): void {
    this.held = new Held(value);
    this.#seeded = true;
  }

  override outdate(): void {
    if (this.#lifetime !== undefined && !this.#building) outdated.set(this, this.#lifetime);
  }

  get isCurrent(): boolean {
    return this.#building || (flagsOf(this.source) & (DIRTY | PENDING)) === 0;
  }

  protected override retry(): void {
    if (this.#failed !== undefined && this.#failedIn !== call && !this.#building) this.#revise();
  }

  show(): Held<A> | Failed {
    if (!this.isCurrent) {
      untracked(() => {
        this.#showParents();
        if (!this.isCurrent) this.source.get();
      });
    }
    const shown = this.#failed ?? this.held;
    if (shown === undefined) throw new Error("An atom read itself while it was built");
    return shown;
  }

  /**
   * Computes those the last build read, first read first, until one has changed. The store would do
   * so on its own, but see `observe`.
   */
  #showParents(): void {
    for (let rounds = 0; rounds < MAX_REBUILDS; rounds++) {
      const lifetime = this.#lifetime;
      const outdatedParents = [...(lifetime?.reads ?? [])].filter((parent) => !parent.isCurrent);
      if (outdatedParents.length === 0) return;
      for (const parent of outdatedParents) {
        if (flagsOf(this.#lifetimes) & DIRTY || this.#lifetime !== lifetime) return;
        parent.show();
      }
    }
  }

  protected put(value: A): void {
    if (this.#building) return this.putFrom(this.#lifetime!, value);
    // Brought up to date first, or what it read before would soon replace the value.
    if (this.#lifetime !== undefined) this.show();
    if (this.#lifetime !== undefined) return this.putFrom(this.#lifetime, value);
    this.#commit(value);
    this.#adopts = true;
    this.#revise();
    this.show();
  }

  /** Shows `value` in place of what the build of `lifetime` returned or will return. */
  putFrom(lifetime: Lifetime<A>, value: A): void {
    if (lifetime !== this.#lifetime) return;
    const shown = this.#failed ?? this.held;
    const held = this.#commit(value);
    if (this.#building) lifetime.outcome = held;
    else if (held !== shown) this.#override.set({ lifetime, held });
  }

  protected recompute(): void {
    this.outdate();
    this.#revise();
  }

  override expire(lifetime: Lifetime<any>): void {
    if (lifetime !== this.#lifetime || this.#building || this.removed) return;
    this.#lifetime = undefined;
    attempt(() => lifetime.dispose());
    this.#revise();
  }

  /** The value of `atom`, which `lifetime` depends on from now on. */
  depend<B>(node: Node<B>, lifetime: Lifetime<A>): B {
    this.#parents.add(node);
    node.children.add(this);
    if (tracking === lifetime) {
      lifetime.reads.add(node);
      return node.read(true);
    }
    // Read after the build, as by its effect, so the store no longer links it. Mounted, it stays
    // up to date and outdates this node when it changes.
    if (!lifetime.reads.has(node)) {
      lifetime.reads.add(node);
      lifetime.addFinalizer(node.listen(() => {}));
    }
    return node.read();
  }

  protected override detach(): ReadonlyArray<Node<any>> {
    const lifetime = this.#lifetime;
    this.#lifetime = undefined;
    if (lifetime !== undefined) attempt(() => lifetime.dispose());
    // Builds once more, to nothing, by which the store unlinks what was read.
    this.#revise();
    untracked(() => this.source.get());
    const parents = [...this.#parents];
    this.#parents.clear();
    for (const parent of parents) parent.children.delete(this);
    return parents;
  }

  #revise(): void {
    this.#revision.set((revision) => revision + 1);
  }

  #select(): Held<A> | Failed {
    let lifetime = this.#lifetimes.get();
    // A build can change what it has read, which only another look at it finds.
    for (let builds = 0; builds < MAX_REBUILDS; builds++) {
      const next = this.#lifetimes.get();
      if (next === lifetime) break;
      lifetime = next;
    }
    const override = this.#override.get();
    return override?.lifetime === lifetime ? override.held : lifetime.outcome!;
  }

  #build(): Lifetime<A> {
    this.#revision.get();
    const lifetime = makeLifetime(this);
    const previous = this.#lifetime;
    if (this.removed) {
      lifetime.disposed = true;
      lifetime.outcome = this.held ?? new Failed(new Error("The atom was removed"));
      return lifetime;
    }
    const outer = tracking;
    tracking = lifetime;
    this.#lifetime = lifetime;
    this.#building = true;
    try {
      if (previous !== undefined) attempt(() => previous.dispose());
      if (this.#adopts) {
        this.#adopts = false;
        this.#seeded = false;
        lifetime.outcome = this.held;
        // Those it was built from can still replace the value.
        for (const parent of this.#parents) {
          lifetime.reads.add(parent);
          parent.show();
          parent.source.get();
        }
      } else {
        const value = this.atom.read(lifetime);
        if (lifetime.outcome === undefined) {
          lifetime.outcome = this.#seeded ? this.held : this.#commit(value);
        }
        this.#seeded = false;
      }
    } catch (error) {
      this.#failed = lifetime.outcome = new Failed(error);
      this.#failedIn = call;
      this.changed();
    } finally {
      this.#building = false;
      tracking = outer;
    }
    for (const parent of this.#parents) {
      if (lifetime.reads.has(parent)) continue;
      this.#parents.delete(parent);
      parent.children.delete(this);
      this.registry.release(parent);
    }
    return lifetime;
  }

  #commit(value: A): Held<A> {
    const recovered = this.#failed !== undefined;
    this.#failed = undefined;
    if (this.held === undefined || !this.atom.equals(this.held.value, value)) {
      this.held = new Held(value);
      this.changed();
    } else if (recovered) {
      this.changed();
    }
    return this.held;
  }
}

/** One build of a derived node: the `get` its `read` was called with, and what that set up. */
export interface Lifetime<A> extends AtomContext {
  readonly node: DerivedNode<A>;
  readonly reads: Set<Node<any>>;
  outcome: Held<A> | Failed | undefined;
  finalizers: Array<() => void> | undefined;
  disposed: boolean;
  readonly dispose: () => void;
}

const LifetimeProto: ThisType<Lifetime<any>> & object = {
  get registry(): AtomRegistry {
    return this.node.registry;
  },
  get<A>(atom: Atom<A>): A {
    return this(atom);
  },
  once<A>(atom: Atom<A>): A {
    return this.registry.get(atom);
  },
  result<A, E>(
    atom: Atom<AsyncResult<A, E>>,
    options?: { readonly suspendOnWaiting?: boolean | undefined },
  ): Effect.Effect<A, E> {
    const result = this(atom);
    if (result._tag === "Initial" || (options?.suspendOnWaiting === true && result.waiting)) {
      return Effect.never;
    }
    return result._tag === "Success"
      ? Effect.succeed(result.value)
      : Effect.failCause(result.cause);
  },
  self<A>(): Option.Option<A> {
    return this.disposed ? Option.none() : (this.node.valueOption() as Option.Option<A>);
  },
  setSelf<A>(value: A): void {
    if (!this.disposed) operate(() => this.node.putFrom(this, value));
  },
  refreshSelf(): void {
    if (!this.disposed) this.node.invalidate();
  },
  set<R, W>(atom: Writable<R, W>, value: W): void {
    if (!this.disposed) this.registry.set(atom, value);
  },
  refresh<A>(atom: Atom<A>): void {
    if (!this.disposed) this.registry.refresh(atom);
  },
  mount<A>(atom: Atom<A>): void {
    if (!this.disposed) this.addFinalizer(this.registry.mount(atom));
  },
  subscribe<A>(
    atom: Atom<A>,
    listener: (value: A) => void,
    options?: { readonly immediate?: boolean },
  ): void {
    if (!this.disposed) this.addFinalizer(this.registry.subscribe(atom, listener, options));
  },
  addFinalizer(finalizer: () => void): void {
    if (this.disposed) return finalizer();
    (this.finalizers ??= []).push(finalizer);
  },
  dispose(): void {
    this.disposed = true;
    const finalizers = this.finalizers;
    this.finalizers = undefined;
    // Last set up, first torn down, and one that throws keeps none of the others from it.
    for (const finalizer of finalizers?.reverse() ?? []) attempt(finalizer);
  },
};

function makeLifetime<A>(node: DerivedNode<A>): Lifetime<A> {
  const get = <B>(atom: Atom<B>): B =>
    lifetime.disposed
      ? node.registry.get(atom)
      : node.depend(node.registry.ensureNode(atom), lifetime);
  const lifetime: Lifetime<A> = Object.assign(Object.setPrototypeOf(get, LifetimeProto), {
    node,
    reads: new Set(),
    outcome: undefined,
    finalizers: undefined,
    disposed: false,
  });
  return lifetime;
}

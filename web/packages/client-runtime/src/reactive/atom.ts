/**
 * Descriptions of values that change: what they start as or how they are computed, and how they are
 * written. A registry (`./atomRegistry.ts`) holds the values themselves.
 */
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Channel from "effect/Channel";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import { constTrue, constVoid, dual } from "effect/Function";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import { type Pipeable, pipeArguments } from "effect/Pipeable";
import { hasProperty } from "effect/Predicate";
import * as Pull from "effect/Pull";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as AsyncResult from "./asyncResult.ts";
import { AtomRegistry, SerializableTypeId } from "./atomRegistry.ts";

export { batch } from "./atomRegistry.ts";
export { SerializableTypeId };

export type TypeId = "~t3tools/reactive/Atom";
export const TypeId: TypeId = "~t3tools/reactive/Atom";
export type WritableTypeId = "~t3tools/reactive/Atom/Writable";
export const WritableTypeId: WritableTypeId = "~t3tools/reactive/Atom/Writable";

export interface Atom<A> extends Pipeable {
  readonly [TypeId]: TypeId;
  /** Whether its node stays when nobody uses it. */
  readonly keepAlive: boolean;
  readonly read: (get: AtomContext) => A;
  /** Whether a new value is the old one, which then tells nobody. `Object.is` by default. */
  equals(value: A, next: A): boolean;
  /** What refreshing it refreshes instead of itself. */
  readonly refresh?: ((refresh: <B>(atom: Atom<B>) => void) => void) | undefined;
  readonly label?: readonly [name: string];
  /** How long its node outlives its last use, in milliseconds. */
  readonly idleTTL?: number | undefined;
  /** The atom that holds the value this one passes on. */
  readonly initialValueTarget?: Atom<A>;
  /** The first value of a plain one, which nothing computes. */
  readonly initial?: { readonly value: A };
}

export interface Writable<R, W = R> extends Atom<R> {
  readonly [WritableTypeId]: WritableTypeId;
  readonly write: (ctx: WriteContext<R>, value: W) => void;
}

export type Type<T extends Atom<any>> = T extends Atom<infer A> ? A : never;
export type Success<T extends Atom<any>> =
  T extends Atom<AsyncResult.AsyncResult<infer A, infer _>> ? A : never;
export type Failure<T extends Atom<any>> =
  T extends Atom<AsyncResult.AsyncResult<infer _, infer E>> ? E : never;

/** What an atom's `read` works with. Calling it reads another atom and depends on that. */
export interface AtomContext {
  <A>(atom: Atom<A>): A;
  get<A>(this: AtomContext, atom: Atom<A>): A;
  /** Reads `atom` without depending on it. */
  once<A>(this: AtomContext, atom: Atom<A>): A;
  /**
   * The answer of `atom`, which this depends on. Without one it never ends, as the answer has this
   * built again. With `suspendOnWaiting` that goes for one that is about to be replaced too.
   */
  result<A, E>(
    this: AtomContext,
    atom: Atom<AsyncResult.AsyncResult<A, E>>,
    options?: { readonly suspendOnWaiting?: boolean | undefined },
  ): Effect.Effect<A, E>;
  /** The value before this build, or the one set since. */
  self<A>(this: AtomContext): Option.Option<A>;
  setSelf<A>(this: AtomContext, value: A): void;
  refreshSelf(this: AtomContext): void;
  set<R, W>(this: AtomContext, atom: Writable<R, W>, value: W): void;
  refresh<A>(this: AtomContext, atom: Atom<A>): void;
  /** Keeps `atom` up to date until the atom is built again or dropped. */
  mount<A>(this: AtomContext, atom: Atom<A>): void;
  subscribe<A>(
    this: AtomContext,
    atom: Atom<A>,
    listener: (value: A) => void,
    options?: { readonly immediate?: boolean },
  ): void;
  /** Runs when the atom is built again or dropped. */
  addFinalizer(this: AtomContext, finalizer: () => void): void;
  readonly registry: AtomRegistry;
}

export interface WriteContext<A> {
  get<T>(this: WriteContext<A>, atom: Atom<T>): T;
  set<R, W>(this: WriteContext<A>, atom: Writable<R, W>, value: W): void;
  setSelf(this: WriteContext<A>, value: A): void;
  refreshSelf(this: WriteContext<A>): void;
}

const AtomProto = {
  [TypeId]: TypeId,
  keepAlive: false,
  equals: Object.is,
  pipe() {
    return pipeArguments(this, arguments);
  },
  // An atom is what a registry finds its value by, so no other one equals it.
  [Equal.symbol](this: object, that: unknown): boolean {
    return this === that;
  },
  [Hash.symbol](this: object): number {
    return Hash.random(this);
  },
};
const WritableProto = { ...AtomProto, [WritableTypeId]: WritableTypeId };

const create = <A>(proto: object, fields: object): A => Object.assign(Object.create(proto), fields);
const withFields = <A extends object>(self: A, fields: object): A =>
  create(Object.getPrototypeOf(self), { ...self, ...fields });

export const isAtom = (u: unknown): u is Atom<any> => hasProperty(u, TypeId);
export const isWritable = <R, W>(atom: Atom<R>): atom is Writable<R, W> => WritableTypeId in atom;

export type Refresh = (refresh: <A>(atom: Atom<A>) => void) => void;

export const readable = <A>(read: (get: AtomContext) => A, refresh?: Refresh): Atom<A> =>
  create(AtomProto, { read, refresh });

export const writable = <R, W>(
  read: (get: AtomContext) => R,
  write: (ctx: WriteContext<R>, value: W) => void,
  refresh?: Refresh,
): Writable<R, W> => create(WritableProto, { read, write, refresh });

const state = <A>(value: A): Writable<A> =>
  create(WritableProto, {
    read: () => value,
    write: (ctx: WriteContext<A>, next: A) => ctx.setSelf(next),
    initial: { value },
  });

// Settings of a node

export const keepAlive = <A extends Atom<any>>(self: A): A => withFields(self, { keepAlive: true });

export const setIdleTTL: {
  (duration: Duration.Input): <A extends Atom<any>>(self: A) => A;
  <A extends Atom<any>>(self: A, duration: Duration.Input): A;
} = dual(2, <A extends Atom<any>>(self: A, input: Duration.Input): A => {
  const duration = Duration.fromInputUnsafe(input);
  const finite = Duration.isFinite(duration);
  return withFields(self, {
    keepAlive: !finite,
    idleTTL: finite ? Duration.toMillis(duration) : undefined,
  });
});

export const withEquality: {
  <A>(equals: (value: A, next: A) => boolean): <T extends Atom<A>>(self: T) => T;
  <T extends Atom<any>>(self: T, equals: (value: Type<T>, next: Type<T>) => boolean): T;
} = dual(2, <T extends Atom<any>>(self: T, equals: (value: Type<T>, next: Type<T>) => boolean): T =>
  withFields(self, { equals }),
);

export const withLabel: {
  (name: string): <A extends Atom<any>>(self: A) => A;
  <A extends Atom<any>>(self: A, name: string): A;
} = dual(2, <A extends Atom<any>>(self: A, name: string): A => withFields(self, { label: [name] }));

/** A value for `AtomRegistry.make` to start `self` with. */
export const initialValue: {
  <A>(value: A): (self: Atom<A>) => readonly [Atom<A>, A];
  <A>(self: Atom<A>, value: A): readonly [Atom<A>, A];
} = dual(2, <A>(self: Atom<A>, value: A) => [self, value] as const);

export interface Serializable {
  readonly [SerializableTypeId]: { readonly key: string };
}
/** Whether the registry finds its node by a key of its own instead of by the atom. */
export const isSerializable = (self: Atom<any>): self is Atom<any> & Serializable =>
  SerializableTypeId in self;

// Atoms of effects and streams

export interface EffectOptions<A> {
  /** Shown as a success until the first answer. */
  readonly initialValue?: A | undefined;
  /** Whether it runs to its end though the atom is dropped. */
  readonly uninterruptible?: boolean | undefined;
}
type Services = Context.Context<never>;
type EffectServices = Scope.Scope | AtomRegistry;

export const make: {
  <A, E>(
    create: (get: AtomContext) => Effect.Effect<A, E, EffectServices>,
    options?: EffectOptions<A>,
  ): Atom<AsyncResult.AsyncResult<A, E>>;
  <A, E>(
    effect: Effect.Effect<A, E, EffectServices>,
    options?: EffectOptions<A>,
  ): Atom<AsyncResult.AsyncResult<A, E>>;
  <A, E>(
    create: (get: AtomContext) => Stream.Stream<A, E, AtomRegistry>,
    options?: { readonly initialValue?: A },
  ): Atom<AsyncResult.AsyncResult<A, E | Cause.NoSuchElementError>>;
  <A, E>(
    stream: Stream.Stream<A, E, AtomRegistry>,
    options?: { readonly initialValue?: A },
  ): Atom<AsyncResult.AsyncResult<A, E | Cause.NoSuchElementError>>;
  <A>(create: (get: AtomContext) => A): Atom<A>;
  <A>(initialValue: A): Writable<A>;
} = (arg: any, options?: EffectOptions<any>): any => {
  // An effect can be a function too, as a service's tag is.
  if (Effect.isEffect(arg) || Stream.isStream(arg) || typeof arg === "function") {
    const run = runner(arg, options);
    return readable((get) => run(get, Context.empty()));
  }
  return state(arg);
};

/** Computes a value, or runs the effect or stream that it turns out to be. */
const runner = (arg: any, options: EffectOptions<any> | undefined) => {
  const compute: (get: AtomContext) => unknown =
    Effect.isEffect(arg) || Stream.isStream(arg) ? () => arg : arg;
  const initial = () =>
    options?.initialValue === undefined
      ? AsyncResult.initial<any, any>(true)
      : AsyncResult.success<any, any>(options.initialValue, { waiting: true });
  return (get: AtomContext, services: Services): unknown => {
    const value = compute(get);
    if (Effect.isEffect(value)) {
      return runEffect(get, value as Effect.Effect<any, any>, initial, services, options);
    }
    if (Stream.isStream(value)) {
      return runStream(get, value as Stream.Stream<any, any>, initial, services);
    }
    return value;
  };
};

function runEffect<A, E>(
  get: AtomContext,
  effect: Effect.Effect<A, E>,
  initial: () => AsyncResult.AsyncResult<A, E>,
  services: Services,
  options?: EffectOptions<A>,
): AsyncResult.AsyncResult<A, E> {
  const previous = get.self<AsyncResult.AsyncResult<A, E>>();
  const scope = Scope.makeUnsafe();
  get.addFinalizer(() => runTeardown(Scope.close(scope, Exit.void), services));
  let returned: AsyncResult.AsyncResult<A, E> | undefined;
  let building = true;
  const cancel = runUntilAsync(
    get.registry,
    effect,
    Context.add(services, Scope.Scope, scope) as Context.Context<any>,
    (exit) => {
      if (building) returned = AsyncResult.fromExitWithPrevious(exit, previous);
      // What it shows by now, which can be newer than `previous`.
      else get.setSelf(AsyncResult.fromExitWithPrevious(exit, get.self()));
    },
  );
  building = false;
  if (cancel !== undefined) {
    get.addFinalizer(() => cancel(options?.uninterruptible !== true));
  }
  if (returned !== undefined) return returned;
  return previous._tag === "Some" ? AsyncResult.waiting(previous.value) : initial();
}

function runStream<A, E>(
  get: AtomContext,
  stream: Stream.Stream<A, E>,
  initial: () => AsyncResult.AsyncResult<A, E | Cause.NoSuchElementError>,
  services: Services,
): AsyncResult.AsyncResult<A, E | Cause.NoSuchElementError> {
  type Result = AsyncResult.AsyncResult<A, E | Cause.NoSuchElementError>;
  const previous = get.self<Result>();
  let emitted = false;
  const run = Effect.scopedWith((scope) =>
    Effect.flatMap(Channel.toPullScoped(stream.channel, scope), (pull) =>
      Effect.whileLoop({
        while: constTrue,
        body: () => pull,
        step(values) {
          emitted = true;
          get.setSelf(AsyncResult.success(Arr.lastNonEmpty(values), { waiting: true }));
        },
      }),
    ),
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        const current = get.self<Result>();
        if (!Pull.isDoneCause(cause)) {
          get.setSelf(
            AsyncResult.failureWithPrevious(cause as Cause.Cause<E>, { previous: current }),
          );
          return;
        }
        const last = emitted ? Option.flatMap(current, AsyncResult.value) : Option.none<A>();
        get.setSelf(
          Option.isSome(last)
            ? AsyncResult.success(last.value)
            : AsyncResult.failureWithPrevious(Cause.fail(new Cause.NoSuchElementError()), {
                previous: current,
              }),
        );
      }),
    ),
  );
  const cancel = runUntilAsync(get.registry, run, services as Context.Context<any>, constVoid);
  if (cancel !== undefined) get.addFinalizer(() => cancel(true));
  return previous._tag === "Some" ? AsyncResult.waiting(previous.value) : initial();
}

/**
 * Runs `effect` as far as it goes without waiting. One that is not done then reports its exit
 * later, unless the returned function has cancelled that.
 */
function runUntilAsync<A, E>(
  registry: AtomRegistry,
  effect: Effect.Effect<A, E, any>,
  services: Context.Context<any>,
  onExit: (exit: Exit.Exit<A, E>) => void,
): ((interrupt: boolean) => void) | undefined {
  if (Exit.isExit(effect)) {
    onExit(effect as Exit.Exit<A, E>);
    return undefined;
  }
  const fiber = Effect.runForkWith(
    services.pipe(
      Context.add(AtomRegistry, registry),
      Context.add(Scheduler.Scheduler, registry.scheduler),
    ) as Context.Context<any>,
  )(effect);
  fiber.currentDispatcher?.flush();
  const exit = fiber.pollUnsafe();
  if (exit !== undefined) {
    onExit(exit);
    return undefined;
  }
  const forget = fiber.addObserver(onExit);
  return (interrupt) => {
    forget();
    if (interrupt) fiber.interruptUnsafe();
  };
}

function runTeardown(effect: Effect.Effect<void>, services: Services): void {
  Effect.runForkWith(services)(
    Effect.catchCause(effect, (cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logError("Unhandled error in atom finalizer", cause),
    ),
  );
}

// Runtimes

/** The services of a layer as an atom, and atoms whose effects use them. */
export interface AtomRuntime<R, ER = never> extends Atom<
  AsyncResult.AsyncResult<Context.Context<R>, ER>
> {
  readonly atom: {
    <A, E>(
      create: (get: AtomContext) => Effect.Effect<A, E, EffectServices | R>,
      options?: EffectOptions<A>,
    ): Atom<AsyncResult.AsyncResult<A, E | ER>>;
    <A, E>(
      effect: Effect.Effect<A, E, EffectServices | R>,
      options?: EffectOptions<A>,
    ): Atom<AsyncResult.AsyncResult<A, E | ER>>;
    <A, E>(
      create: (get: AtomContext) => Stream.Stream<A, E, AtomRegistry | R>,
      options?: { readonly initialValue?: A },
    ): Atom<AsyncResult.AsyncResult<A, E | ER | Cause.NoSuchElementError>>;
    <A, E>(
      stream: Stream.Stream<A, E, AtomRegistry | R>,
      options?: { readonly initialValue?: A },
    ): Atom<AsyncResult.AsyncResult<A, E | ER | Cause.NoSuchElementError>>;
  };
}

const RuntimeProto = {
  ...AtomProto,
  atom(this: AtomRuntime<any, any>, arg: any, options?: EffectOptions<any>) {
    const run = runner(arg, options);
    return readable((get) => {
      const services = get(this);
      if (services._tag === "Success") return run(get, services.value);
      const previous = get.self<AsyncResult.AsyncResult<any, any>>();
      return services._tag === "Initial"
        ? AsyncResult.waitingFrom(previous)
        : AsyncResult.replacePrevious(services, previous);
    });
  },
};

/** Per registry, so that runtimes in one share the layers they have in common. */
const memoMaps = new WeakMap<AtomRegistry, Layer.MemoMap>();
function memoMapOf(registry: AtomRegistry): Layer.MemoMap {
  let memoMap = memoMaps.get(registry);
  if (memoMap === undefined) {
    memoMap = Layer.makeMemoMapUnsafe();
    memoMaps.set(registry, memoMap);
  }
  return memoMap;
}

/** Builds `layer` while an atom made by the runtime is in use, and tears it down after. */
export const runtime = <R, E>(
  layer: Layer.Layer<R, E, AtomRegistry> | ((get: AtomContext) => Layer.Layer<R, E, AtomRegistry>),
): AtomRuntime<R, E> =>
  create(RuntimeProto, {
    read(get: AtomContext) {
      const managed = ManagedRuntime.make(
        Layer.provide(
          typeof layer === "function" ? layer(get) : layer,
          Layer.succeed(AtomRegistry, get.registry),
        ),
        { memoMap: memoMapOf(get.registry) },
      );
      const services = managed.contextEffect;
      // Not before it is built: another runtime can be waiting for a layer that this one builds.
      get.addFinalizer(() =>
        runTeardown(
          Effect.andThen(Effect.exit(services), managed.disposeEffect),
          managed.cachedContext ?? Context.empty(),
        ),
      );
      return runEffect(get, services, () => AsyncResult.initial(true), Context.empty(), {
        uninterruptible: true,
      });
    },
  });

// Atoms made of others

/**
 * One atom per argument for as long as anything holds on to it, a registry's node included. Not
 * dropped before that: two atoms for one argument would be two values.
 */
export const family = <Arg, T extends object>(make: (arg: Arg) => T): ((arg: Arg) => T) => {
  const members = MutableHashMap.empty<Arg, WeakRef<T>>();
  const collected = new FinalizationRegistry<Arg>((arg) => {
    const member = Option.getOrUndefined(MutableHashMap.get(members, arg));
    if (member !== undefined && member.deref() === undefined) MutableHashMap.remove(members, arg);
  });
  return (arg) => {
    const known = Option.getOrUndefined(MutableHashMap.get(members, arg))?.deref();
    if (known !== undefined) return known;
    const member = make(arg);
    MutableHashMap.set(members, arg, new WeakRef(member));
    collected.register(member, arg);
    return member;
  };
};

/** `R` holding a `B`, and still writable if it was. */
export type Mapped<R extends Atom<any>, B> = [R] extends [Writable<infer _, infer W>]
  ? Writable<B, W>
  : Atom<B>;
export interface TransformOptions<B> {
  /** The atom that holds the value, when `f` only passes it on. */
  readonly initialValueTarget?: Atom<B> | undefined;
}

/** Computes from `self`, and passes writes and refreshes on to it. Without an idle time of its own. */
export const transform: {
  <R extends Atom<any>, B>(
    f: (get: AtomContext, atom: R) => B,
    options?: TransformOptions<B>,
  ): (self: R) => Mapped<R, B>;
  <R extends Atom<any>, B>(
    self: R,
    f: (get: AtomContext, atom: R) => B,
    options?: TransformOptions<B>,
  ): Mapped<R, B>;
} = dual(
  (args) => isAtom(args[0]),
  (
    self: Atom<any>,
    f: (get: AtomContext, atom: Atom<any>) => unknown,
    options?: TransformOptions<any>,
  ): any => {
    const read = (get: AtomContext) => f(get, self);
    const refresh: Refresh = (refresh) => refresh(self);
    const atom = isWritable(self)
      ? writable(read, (ctx, value) => ctx.set(self, value), refresh)
      : readable(read, refresh);
    const target = options?.initialValueTarget;
    return withFields(atom, {
      idleTTL: 0,
      ...(target === undefined ? {} : { initialValueTarget: target.initialValueTarget ?? target }),
    });
  },
);

export const map: {
  <R extends Atom<any>, B>(f: (value: Type<R>) => B): (self: R) => Mapped<R, B>;
  <R extends Atom<any>, B>(self: R, f: (value: Type<R>) => B): Mapped<R, B>;
} = dual(2, <R extends Atom<any>, B>(self: R, f: (value: Type<R>) => B): Mapped<R, B> =>
  transform(self, (get) => f(get(self))),
);

type ResultSuccess<R extends Atom<any>> = AsyncResult.AsyncResult.Success<Type<R>>;
type ResultFailure<R extends Atom<any>> = AsyncResult.AsyncResult.Failure<Type<R>>;

/** Maps the value of a success, and of the one kept by a failure. */
export const mapResult: {
  <R extends Atom<AsyncResult.AsyncResult<any, any>>, B>(
    f: (value: ResultSuccess<R>) => B,
  ): (self: R) => Mapped<R, AsyncResult.AsyncResult<B, ResultFailure<R>>>;
  <R extends Atom<AsyncResult.AsyncResult<any, any>>, B>(
    self: R,
    f: (value: ResultSuccess<R>) => B,
  ): Mapped<R, AsyncResult.AsyncResult<B, ResultFailure<R>>>;
} = dual(2, (self: Atom<AsyncResult.AsyncResult<any, any>>, f: (value: any) => unknown): any =>
  map(self, AsyncResult.map(f)),
);

/** Refreshes `self` every `duration` while it is in use. */
export const withRefresh: {
  (duration: Duration.Input): <A extends Atom<any>>(self: A) => A;
  <A extends Atom<any>>(self: A, duration: Duration.Input): A;
} = dual(2, (self: Atom<any>, duration: Duration.Input): Atom<any> => {
  const millis = Duration.toMillis(Duration.fromInputUnsafe(duration));
  return transform(
    self,
    (get) => {
      // oxlint-disable-next-line effecttsgo/global-timers -- runs outside an Effect runtime
      const timer = setTimeout(() => get.refresh(self), millis);
      get.addFinalizer(() => clearTimeout(timer));
      return get(self);
    },
    { initialValueTarget: self },
  );
});

export interface SwrOptions {
  /** How old an answer may be before it is asked for again. */
  readonly staleTime: Duration.Input;
  /** Whether the first reader asks again for a stale answer. True by default. */
  readonly revalidateOnMount?: boolean | undefined;
  /** Whether each change of `focusSignal` does, or does so whatever its age. */
  readonly revalidateOnFocus?: boolean | "always" | undefined;
  readonly focusSignal?: Atom<any> | undefined;
}

/** Shows the last answer of `self` while a stale one is asked for again. */
export const swr: {
  (options: SwrOptions): <R extends Atom<AsyncResult.AsyncResult<any, any>>>(self: R) => R;
  <R extends Atom<AsyncResult.AsyncResult<any, any>>>(self: R, options: SwrOptions): R;
} = dual(
  2,
  (
    self: Atom<AsyncResult.AsyncResult<any, any>>,
    options: SwrOptions,
  ): Atom<AsyncResult.AsyncResult<any, any>> => {
    const staleTime = Duration.toMillis(Duration.fromInputUnsafe(options.staleTime));
    return transform(
      self,
      (get) => {
        const current = get.once(self);
        get.subscribe(self, (value) => get.setSelf(value));
        const revalidate = () => {
          if (isStale(get.once(self), staleTime)) get.refresh(self);
        };
        if (options.revalidateOnFocus && options.focusSignal) {
          get.subscribe(
            options.focusSignal,
            options.revalidateOnFocus === "always" ? () => get.refresh(self) : revalidate,
          );
        }
        const first = Option.isNone(get.self());
        if (first && options.revalidateOnMount === false) return current;
        if (isStale(current, staleTime)) {
          // Not while this builds, which can be while React renders.
          let active = true;
          get.addFinalizer(() => {
            active = false;
          });
          get.registry.defer(() => {
            if (active) revalidate();
          });
        }
        return current;
      },
      { initialValueTarget: self },
    );
  },
) as never;

const isStale = (result: AsyncResult.AsyncResult<any, any>, staleTime: number): boolean => {
  if (result.waiting || result._tag === "Initial") return false;
  const success =
    result._tag === "Success" ? result : Option.getOrUndefined(result.previousSuccess);
  // oxlint-disable-next-line effecttsgo/global-date -- `AsyncResult` timestamps come from `Date.now`
  return success === undefined || Date.now() - success.timestamp >= staleTime;
};

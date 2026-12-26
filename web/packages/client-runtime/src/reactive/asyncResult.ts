/**
 * How far an atom's effect or stream has come: nothing yet, its last success, or a failure that
 * keeps the success before it. `waiting` says another answer is on its way.
 */
import * as Cause from "effect/Cause";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import { dual, identity, type LazyArg } from "effect/Function";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import { type Pipeable, pipeArguments } from "effect/Pipeable";
import { hasProperty } from "effect/Predicate";

export type TypeId = "~t3tools/reactive/AsyncResult";
export const TypeId: TypeId = "~t3tools/reactive/AsyncResult";

export type AsyncResult<A, E = never> = Initial<A, E> | Success<A, E> | Failure<A, E>;

export declare namespace AsyncResult {
  export interface Proto<A, E> extends Pipeable {
    readonly [TypeId]: {
      readonly E: (_: never) => E;
      readonly A: (_: never) => A;
    };
    readonly waiting: boolean;
  }
  export type Success<R> = R extends AsyncResult<infer A, infer _> ? A : never;
  export type Failure<R> = R extends AsyncResult<infer _, infer E> ? E : never;
}

export interface Initial<A, E = never> extends AsyncResult.Proto<A, E> {
  readonly _tag: "Initial";
}

export interface Success<A, E = never> extends AsyncResult.Proto<A, E> {
  readonly _tag: "Success";
  readonly value: A;
  /** When it was answered, by `Date.now`. */
  readonly timestamp: number;
}

export interface Failure<A, E = never> extends AsyncResult.Proto<A, E> {
  readonly _tag: "Failure";
  readonly cause: Cause.Cause<E>;
  readonly previousSuccess: Option.Option<Success<A, E>>;
}

/** `R` with its value and error replaced, and its state kept. */
export type With<R extends AsyncResult<any, any>, A, E> =
  R extends Initial<infer _A, infer _E>
    ? Initial<A, E>
    : R extends Success<infer _A, infer _E>
      ? Success<A, E>
      : R extends Failure<infer _A, infer _E>
        ? Failure<A, E>
        : never;

const ResultProto = {
  [TypeId]: { E: identity, A: identity },
  pipe() {
    return pipeArguments(this, arguments);
  },
  [Equal.symbol](this: AsyncResult<unknown, unknown>, that: Equal.Equal): boolean {
    if (!isAsyncResult(that) || this._tag !== that._tag || this.waiting !== that.waiting) {
      return false;
    }
    switch (this._tag) {
      case "Initial":
        return true;
      case "Success":
        return Equal.equals(this.value, (that as Success<unknown, unknown>).value);
      case "Failure":
        return Equal.equals(this.cause, (that as Failure<unknown, unknown>).cause);
    }
  },
  [Hash.symbol](this: AsyncResult<unknown, unknown>): number {
    const tag = Hash.string(`${this._tag}:${this.waiting}`);
    if (this._tag === "Initial") return tag;
    return Hash.combine(tag)(Hash.hash(this._tag === "Success" ? this.value : this.cause));
  },
};

const make = (fields: object) => Object.assign(Object.create(ResultProto), fields);

export const isAsyncResult = (u: unknown): u is AsyncResult<unknown, unknown> =>
  hasProperty(u, TypeId);
export const isInitial = <A, E>(result: AsyncResult<A, E>): result is Initial<A, E> =>
  result._tag === "Initial";
export const isNotInitial = <A, E>(
  result: AsyncResult<A, E>,
): result is Success<A, E> | Failure<A, E> => result._tag !== "Initial";
export const isSuccess = <A, E>(result: AsyncResult<A, E>): result is Success<A, E> =>
  result._tag === "Success";
export const isFailure = <A, E>(result: AsyncResult<A, E>): result is Failure<A, E> =>
  result._tag === "Failure";

export const initial = <A = never, E = never>(waiting = false): Initial<A, E> =>
  make({ _tag: "Initial", waiting });

export const success = <A, E = never>(
  value: A,
  options?: { readonly waiting?: boolean | undefined; readonly timestamp?: number | undefined },
): Success<A, E> =>
  make({
    _tag: "Success",
    value,
    waiting: options?.waiting ?? false,
    // oxlint-disable-next-line effecttsgo/global-date -- results are made outside an Effect runtime
    timestamp: options?.timestamp ?? Date.now(),
  });

export const failure = <A, E = never>(
  cause: Cause.Cause<E>,
  options?: {
    readonly previousSuccess?: Option.Option<Success<A, E>> | undefined;
    readonly waiting?: boolean | undefined;
  },
): Failure<A, E> =>
  make({
    _tag: "Failure",
    cause,
    previousSuccess: options?.previousSuccess ?? Option.none(),
    waiting: options?.waiting ?? false,
  });

/** A failure that keeps the last success of `previous`. */
export const failureWithPrevious = <A, E>(
  cause: Cause.Cause<E>,
  options: {
    readonly previous: Option.Option<AsyncResult<A, E>>;
    readonly waiting?: boolean | undefined;
  },
): Failure<A, E> =>
  failure(cause, {
    previousSuccess: Option.flatMap(options.previous, (result) =>
      isSuccess(result)
        ? Option.some(result)
        : isFailure(result)
          ? result.previousSuccess
          : Option.none(),
    ),
    waiting: options.waiting,
  });

export const fail = <E, A = never>(
  error: E,
  options?: {
    readonly previousSuccess?: Option.Option<Success<A, E>> | undefined;
    readonly waiting?: boolean | undefined;
  },
): Failure<A, E> => failure(Cause.fail(error), options);

export const fromExit = <A, E>(exit: Exit.Exit<A, E>): Success<A, E> | Failure<A, E> =>
  exit._tag === "Success" ? success(exit.value) : failure(exit.cause);

export const fromExitWithPrevious = <A, E>(
  exit: Exit.Exit<A, E>,
  previous: Option.Option<AsyncResult<A, E>>,
): Success<A, E> | Failure<A, E> =>
  exit._tag === "Success" ? success(exit.value) : failureWithPrevious(exit.cause, { previous });

export const toExit = <A, E>(
  self: AsyncResult<A, E>,
): Exit.Exit<A, E | Cause.NoSuchElementError> => {
  switch (self._tag) {
    case "Success":
      return Exit.succeed(self.value);
    case "Failure":
      return Exit.failCause(self.cause);
    case "Initial":
      return Exit.fail(new Cause.NoSuchElementError());
  }
};

/** `self` with another answer on its way. `touch` also makes a success as recent as now. */
export const waiting: {
  (options?: {
    readonly touch?: boolean | undefined;
  }): <R extends AsyncResult<any, any>>(self: R) => R;
  <R extends AsyncResult<any, any>>(self: R, options?: { readonly touch?: boolean | undefined }): R;
} = dual(
  (args) => isAsyncResult(args[0]),
  <R extends AsyncResult<any, any>>(
    self: R,
    options?: { readonly touch?: boolean | undefined },
  ): R => {
    const touch = options?.touch === true && isSuccess(self);
    if (self.waiting && !touch) return self;
    // oxlint-disable-next-line effecttsgo/global-date -- results are made outside an Effect runtime
    return make({ ...self, waiting: true, ...(touch ? { timestamp: Date.now() } : {}) });
  },
);

export const waitingFrom = <A, E>(previous: Option.Option<AsyncResult<A, E>>): AsyncResult<A, E> =>
  previous._tag === "None" ? initial(true) : waiting(previous.value);

/** A failure takes over the last success of `previous`; any other state stays as it is. */
export const replacePrevious = <R extends AsyncResult<any, any>, XE, A>(
  self: R,
  previous: Option.Option<AsyncResult<A, XE>>,
): With<R, A, AsyncResult.Failure<R>> =>
  (self._tag === "Failure"
    ? failureWithPrevious(self.cause, { previous, waiting: self.waiting })
    : self) as never;

/** The value of a success, or of the one before a failure. */
export const value = <A, E>(self: AsyncResult<A, E>): Option.Option<A> => {
  switch (self._tag) {
    case "Success":
      return Option.some(self.value);
    case "Failure":
      return Option.map(self.previousSuccess, (success) => success.value);
    default:
      return Option.none();
  }
};

export const getOrElse: {
  <B>(orElse: LazyArg<B>): <A, E>(self: AsyncResult<A, E>) => A | B;
  <A, E, B>(self: AsyncResult<A, E>, orElse: LazyArg<B>): A | B;
} = dual(2, <A, E, B>(self: AsyncResult<A, E>, orElse: LazyArg<B>): A | B =>
  Option.getOrElse(value(self), orElse),
);

export const getOrThrow = <A, E>(self: AsyncResult<A, E>): A =>
  Option.getOrThrowWith(
    value(self),
    () => new Cause.NoSuchElementError("AsyncResult.getOrThrow: no value found"),
  );

export const map: {
  <A, B>(f: (a: A) => B): <E>(self: AsyncResult<A, E>) => AsyncResult<B, E>;
  <E, A, B>(self: AsyncResult<A, E>, f: (a: A) => B): AsyncResult<B, E>;
} = dual(2, <E, A, B>(self: AsyncResult<A, E>, f: (a: A) => B): AsyncResult<B, E> => {
  switch (self._tag) {
    case "Initial":
      return self as unknown as AsyncResult<B, E>;
    case "Failure":
      return failure(self.cause, {
        previousSuccess: Option.map(self.previousSuccess, (previous) =>
          success(f(previous.value), previous),
        ),
        waiting: self.waiting,
      });
    case "Success":
      return success(f(self.value), self);
  }
});

export const flatMap: {
  <A, E, B, E2>(
    f: (a: A, previous: Success<A, E>) => AsyncResult<B, E2>,
  ): (self: AsyncResult<A, E>) => AsyncResult<B, E | E2>;
  <E, A, B, E2>(
    self: AsyncResult<A, E>,
    f: (a: A, previous: Success<A, E>) => AsyncResult<B, E2>,
  ): AsyncResult<B, E | E2>;
} = dual(
  2,
  <E, A, B, E2>(
    self: AsyncResult<A, E>,
    f: (a: A, previous: Success<A, E>) => AsyncResult<B, E2>,
  ): AsyncResult<B, E | E2> => {
    switch (self._tag) {
      case "Initial":
        return self as unknown as AsyncResult<B, E>;
      case "Failure":
        return failure<B, E | E2>(self.cause, {
          previousSuccess: Option.flatMap(self.previousSuccess, (previous) => {
            const next = f(previous.value, previous);
            return isSuccess(next) ? Option.some(next) : Option.none();
          }),
          waiting: self.waiting,
        });
      case "Success":
        return f(self.value, self);
    }
  },
);

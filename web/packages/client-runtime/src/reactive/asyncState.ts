import { Opt } from "./opt.ts";

export interface AsyncInitial {
  readonly _tag: "Initial";
}
export interface AsyncPending<A> {
  readonly _tag: "Pending";
  /** The last success, to show meanwhile. */
  readonly previous: Opt<A>;
}
export interface AsyncSuccess<A> {
  readonly _tag: "Success";
  readonly value: A;
}
export interface AsyncFailure<A, E> {
  readonly _tag: "Failure";
  readonly error: E;
  /** The last success, to show instead. */
  readonly previous: Opt<A>;
}
/** How far something that is being loaded has come. */
export type AsyncState<A, E = never> =
  | AsyncInitial
  | AsyncPending<A>
  | AsyncSuccess<A>
  | AsyncFailure<A, E>;

const INITIAL: AsyncInitial = { _tag: "Initial" };

/** The value of a success, or the last one before a pending or failed state. */
function value<A, E>(state: AsyncState<A, E>): Opt<A> {
  switch (state._tag) {
    case "Initial":
      return Opt.none();
    case "Success":
      return Opt.some(state.value);
    case "Pending":
    case "Failure":
      return state.previous;
  }
}

const previousOf = <A, E>(state: AsyncState<A, E> | undefined): Opt<A> =>
  state === undefined ? Opt.none() : value(state);

export const AsyncState = {
  initial: <A = never, E = never>(): AsyncState<A, E> => INITIAL,
  /** Loading, with `previous` as the state it was in before. */
  pending: <A = never, E = never>(previous?: AsyncState<A, E>): AsyncState<A, E> => ({
    _tag: "Pending",
    previous: previousOf(previous),
  }),
  success: <A, E = never>(value: A): AsyncState<A, E> => ({ _tag: "Success", value }),
  /** Failed, with `previous` as the state it was in before. */
  failure: <E, A = never>(error: E, previous?: AsyncState<A, E>): AsyncState<A, E> => ({
    _tag: "Failure",
    error,
    previous: previousOf(previous),
  }),
  isInitial: <A, E>(state: AsyncState<A, E>): state is AsyncInitial => state._tag === "Initial",
  isPending: <A, E>(state: AsyncState<A, E>): state is AsyncPending<A> => state._tag === "Pending",
  isSuccess: <A, E>(state: AsyncState<A, E>): state is AsyncSuccess<A> => state._tag === "Success",
  isFailure: <A, E>(state: AsyncState<A, E>): state is AsyncFailure<A, E> =>
    state._tag === "Failure",
  value,
  getOrElse: <A, E, B>(state: AsyncState<A, E>, orElse: () => B): A | B =>
    Opt.getOrElse(value(state), orElse),
};

/** A value that may be missing. */
export interface Some<A> {
  readonly _tag: "Some";
  readonly value: A;
}
export interface None {
  readonly _tag: "None";
}
export type Opt<A> = Some<A> | None;

const NONE: None = { _tag: "None" };

const some = <A>(value: A): Opt<A> => ({ _tag: "Some", value });
const none = <A = never>(): Opt<A> => NONE;
const isSome = <A>(opt: Opt<A>): opt is Some<A> => opt._tag === "Some";
const isNone = <A>(opt: Opt<A>): opt is None => opt._tag === "None";

export const Opt = {
  some,
  none,
  isSome,
  isNone,
  getOrNull: <A>(opt: Opt<A>): A | null => (isSome(opt) ? opt.value : null),
  getOrUndefined: <A>(opt: Opt<A>): A | undefined => (isSome(opt) ? opt.value : undefined),
  getOrElse: <A, B>(opt: Opt<A>, orElse: () => B): A | B => (isSome(opt) ? opt.value : orElse()),
  fromUndefinedOr: <A>(value: A): Opt<Exclude<A, undefined>> =>
    value === undefined ? NONE : some(value as Exclude<A, undefined>),
};

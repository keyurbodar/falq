import {
  hasThreadLinks,
  type ParsedThreadLinks,
} from "@falq/shared/threadLinks";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

const empty = Atom.make<ParsedThreadLinks | null>(null);

/** Scope the parse to the mounted message. A global family would retain every streamed prefix on Hermes. */
export function createThreadLinksAtom(markdown: string) {
  if (!hasThreadLinks(markdown)) return empty;
  return Atom.make<ParsedThreadLinks | null>({ markdown, spans: [] }).pipe(
    Atom.setIdleTTL(0),
    Atom.map((result) => AsyncResult.getOrElse(AsyncResult.success(result), () => null)),
  );
}

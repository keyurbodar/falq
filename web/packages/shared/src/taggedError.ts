/** An error callers tell apart by `_tag`. Subclasses word it in a `message` getter. */
export abstract class TaggedError<Tag extends string> extends Error {
  readonly _tag: Tag;

  constructor(tag: Tag, cause?: unknown) {
    super(undefined, cause === undefined ? undefined : { cause });
    this._tag = tag;
    this.name = tag;
  }
}

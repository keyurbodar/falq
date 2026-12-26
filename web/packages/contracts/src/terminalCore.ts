import { TrimmedNonEmptyString, NonBlankString } from "./baseSchemas.ts";
import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";

export const DEFAULT_MAX_TERMINAL_BUFFER_BYTES = 512 * 1024;

const historyEncoder = /* @__PURE__ */ new TextEncoder();
// A BOM at a retained chunk boundary is terminal data, not an encoding marker.
const historyDecoder = /* @__PURE__ */ new TextDecoder("utf-8", { ignoreBOM: true });

// libghostty-vt's parser states, merged where the same input takes them back to ground.
export const TERMINAL_SEQUENCE_GROUND = 0;
const SEQUENCE_ESCAPE = 1;
const SEQUENCE_ESCAPE_INTERMEDIATE = 2;
const SEQUENCE_CSI = 3;
const SEQUENCE_DCS = 4;
const SEQUENCE_SOS_PM_APC = 5;
export const SEQUENCE_OSC = 6;

// Bits above the low three hold a high surrogate until its other half arrives.
function nextTerminalSequenceState(
  state: number,
  unit: number,
  onC1ReturnToGround?: (byte: number, remainingBytes: number) => void,
): number {
  if (unit === 0x1b) return SEQUENCE_ESCAPE;
  if (state === TERMINAL_SEQUENCE_GROUND || unit === 0x18 || unit === 0x1a) {
    return TERMINAL_SEQUENCE_GROUND;
  }
  let mode = state & 7;
  if (unit < 0x80) {
    switch (mode) {
      case SEQUENCE_ESCAPE:
        if (unit < 0x20 || unit === 0x7f) return mode;
        if (unit < 0x30) return SEQUENCE_ESCAPE_INTERMEDIATE;
        if (unit === 0x5b) return SEQUENCE_CSI;
        if (unit === 0x5d) return SEQUENCE_OSC;
        if (unit === 0x50) return SEQUENCE_DCS;
        return unit === 0x58 || unit === 0x5e || unit === 0x5f
          ? SEQUENCE_SOS_PM_APC
          : TERMINAL_SEQUENCE_GROUND;
      case SEQUENCE_ESCAPE_INTERMEDIATE:
        return unit >= 0x30 && unit !== 0x7f ? TERMINAL_SEQUENCE_GROUND : mode;
      case SEQUENCE_CSI:
        return unit >= 0x40 && unit !== 0x7f ? TERMINAL_SEQUENCE_GROUND : mode;
      case SEQUENCE_OSC:
        return unit === 0x07 ? TERMINAL_SEQUENCE_GROUND : mode;
      default:
        return mode;
    }
  }
  if (mode === SEQUENCE_OSC) return mode;
  if (unit >= 0xd800 && unit <= 0xdbff) return mode | (unit << 3);
  let codePoint = unit;
  if (unit >= 0xdc00 && unit <= 0xdfff) {
    if (state < 8) return mode;
    codePoint = 0x10000 + (((state >> 3) - 0xd800) << 10) + (unit - 0xdc00);
  }
  // Outside ground and OSC the parser reads UTF-8 bytes one at a time, so a continuation
  // byte in 0x80-0x9F acts as a C1 control: most end the sequence, five start another.
  for (let shift = codePoint > 0xffff ? 12 : codePoint > 0x7ff ? 6 : 0; shift >= 0; shift -= 6) {
    const byte = 0x80 | ((codePoint >> shift) & 0x3f);
    if (byte >= 0xa0) continue;
    if (byte === 0x9d) return SEQUENCE_OSC;
    if (byte === 0x90) mode = SEQUENCE_DCS;
    else if (byte === 0x9b) mode = SEQUENCE_CSI;
    else if (byte === 0x98 || byte >= 0x9e) mode = SEQUENCE_SOS_PM_APC;
    else {
      onC1ReturnToGround?.(byte, shift / 6);
      return TERMINAL_SEQUENCE_GROUND;
    }
  }
  return mode;
}

/** The parser state after `text.slice(start, end)`, for a terminal that entered it in `state`. */
export function terminalSequenceStateAfter(
  state: number,
  text: string,
  start = 0,
  end = text.length,
): number {
  if (end <= start) return state;
  // ESC enters the escape state from every state, so only what follows the last one matters.
  const escape = text.lastIndexOf("\u001b", end - 1);
  if (escape >= start) {
    state = SEQUENCE_ESCAPE;
    start = escape + 1;
  }
  for (let index = start; index < end && state !== TERMINAL_SEQUENCE_GROUND; index += 1) {
    state = nextTerminalSequenceState(state, text.charCodeAt(index));
  }
  return state;
}

/** Where in `text` a terminal that entered it in `state` is first back in ground state. */
export function terminalSequenceEnd(state: number, text: string): number {
  let index = 0;
  while (state !== TERMINAL_SEQUENCE_GROUND && index < text.length) {
    state = nextTerminalSequenceState(state, text.charCodeAt(index));
    index += 1;
  }
  return index;
}

function scanSnapshotContinuation(state: number, data: string, limit = data.length) {
  let control = "";
  let replacementCount = 0;
  const replayC1 = (byte: number, remainingBytes: number) => {
    // Replay IND, NEL, HTS and RI from ground. Any bytes parsed after the control
    // are now stray UTF-8 continuation bytes.
    if (byte === 0x84 || byte === 0x85 || byte === 0x88 || byte === 0x8d) {
      control = "\u001b" + String.fromCharCode(byte - 0x40);
    }
    replacementCount = remainingBytes;
  };
  // Inside a CSI Ghostty executes 0x00-0x0F as they arrive, so a dropped CSI keeps them.
  let executed = "";
  let end = 0;
  while (state !== TERMINAL_SEQUENCE_GROUND && end < limit) {
    const unit = data.charCodeAt(end);
    if ((state & 7) === SEQUENCE_CSI && unit < 0x10) executed += data[end];
    state = nextTerminalSequenceState(state, unit, replayC1);
    end += 1;
  }
  return { state, end, control: executed + control, replacementCount };
}

/** Skip the continuation of an omitted snapshot prefix, retaining any new escape sequence. */
export function skipTerminalSnapshotContinuation(state: number, data: string) {
  if (data.length === 0) return { state, data };
  if (state === SEQUENCE_ESCAPE) {
    return {
      state: TERMINAL_SEQUENCE_GROUND,
      data: data[0] === "\\" ? data.slice(1) : "\u001b" + data,
    };
  }

  const escape = data.indexOf("\u001b");
  const {
    state: next,
    end,
    control,
    replacementCount,
  } = scanSnapshotContinuation(state, data, escape < 0 ? data.length : escape);
  if (next === TERMINAL_SEQUENCE_GROUND || end === data.length) {
    return { state: next, data: control + "\ufffd".repeat(replacementCount) + data.slice(end) };
  }
  // Hold a final ESC until we know whether it starts a new sequence or completes ST.
  if (end + 1 === data.length) return { state: SEQUENCE_ESCAPE, data: control };
  return {
    state: TERMINAL_SEQUENCE_GROUND,
    data: control + data.slice(data[end + 1] === "\\" ? end + 2 : end),
  };
}

/**
 * The final `maxBytes` of UTF-8 a client retains, starting at a code point boundary and
 * outside any control sequence the cut went through. A caller that already dropped output before
 * `history` passes the parser state that output ended in.
 */
export function retainedTerminalHistory(
  history: string,
  maxBytes: number,
  initialState = TERMINAL_SEQUENCE_GROUND,
): string {
  if (maxBytes <= 0) {
    return "";
  }

  // Each UTF-16 unit encodes to at least one UTF-8 byte; +1 ensures a split leading surrogate falls outside maxBytes.
  const suffix = history.length > maxBytes + 1 ? history.slice(-(maxBytes + 1)) : history;
  const encoded = historyEncoder.encode(suffix);
  if (suffix.length === history.length && encoded.byteLength <= maxBytes) {
    return history;
  }

  let start = Math.max(0, encoded.byteLength - maxBytes);
  while (start < encoded.length) {
    const byte = encoded[start];
    if (byte === undefined || (byte & 0b1100_0000) !== 0b1000_0000) {
      break;
    }
    start += 1;
  }

  const retained = historyDecoder.decode(encoded.subarray(start));
  const state = terminalSequenceStateAfter(
    initialState,
    history,
    0,
    history.length - retained.length,
  );
  if (state === TERMINAL_SEQUENCE_GROUND) return retained;
  const escape = retained.indexOf("\u001b");
  const {
    state: next,
    end,
    control,
    replacementCount,
  } = scanSnapshotContinuation(state, retained, escape < 0 ? retained.length : escape);
  const tail = retained.slice(
    next !== TERMINAL_SEQUENCE_GROUND && retained[end + 1] === "\\" ? end + 2 : end,
  );
  if (replacementCount === 0) return control + tail;
  // The two-byte ESC form fits where the consumed code point did. Each replacement
  // glyph takes three bytes, so keep only as many as fit alongside the control and tail.
  const available = maxBytes - historyEncoder.encode(tail).byteLength - control.length;
  return control + "\ufffd".repeat(Math.min(replacementCount, Math.floor(available / 3))) + tail;
}

/** Keep a whole unfinished prefix when possible, or skip its continuation during replay. */
export function retainTerminalSnapshotHistory(history: string, maxBytes: number) {
  const retained = retainedTerminalHistory(history, maxBytes);
  // The last ESC starts a sequence independently of the discarded prefix. Without one in
  // the retained text, a history ending outside ground was cut inside its final sequence.
  const start = history.lastIndexOf("\u001b");
  if (start < 0 || retained.includes("\u001b")) return { history: retained };
  const state = terminalSequenceStateAfter(TERMINAL_SEQUENCE_GROUND, history, start);
  if (state === TERMINAL_SEQUENCE_GROUND) return { history: retained };
  return { history: retained, historySequenceState: state };
}

export const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;
export const TerminalColsSchema = /* @__PURE__ */ (() =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(1000)))();
export const TerminalRowsSchema = /* @__PURE__ */ (() =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(500)))();
export const TerminalIdSchema = /* @__PURE__ */ (() =>
  TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(128)))();
const TerminalEnvKeySchema = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)).check(
    Schema.isMaxLength(128),
  ))();
const TerminalEnvValueSchema = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isMaxLength(8_192)))();
export const TerminalEnvSchema = /* @__PURE__ */ (() =>
  Schema.Record(TerminalEnvKeySchema, TerminalEnvValueSchema).check(Schema.isMaxProperties(128)))();

export const TerminalThreadInput = /* @__PURE__ */ Schema.Struct({
  threadId: TrimmedNonEmptyStringSchema,
});
export type TerminalThreadInput = typeof TerminalThreadInput.Type;

// Terminal ids are client-chosen; the server never allocates them.
export const TerminalSessionInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalThreadInput.fields,
    terminalId: TerminalIdSchema,
  }))();
export type TerminalSessionInput = typeof TerminalSessionInput.Encoded;

export const TerminalObserveInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalSessionInput.fields,
    // The viewer can skip a discarded prefix using the snapshot's parser state.
    supportsSnapshotSequenceState: Schema.optional(Schema.Boolean),
    // Snapshots carry only the history a client this bounded keeps; older servers ignore it.
    maxHistoryBytes: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    // Incremental attach cursor; older servers ignore these and return a full snapshot.
    afterSequence: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    sessionGeneration: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(128))),
  }))();
export type TerminalObserveInput = typeof TerminalObserveInput.Encoded;

export const TerminalAttachInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalObserveInput.fields,
    cwd: Schema.optional(NonBlankString),
    worktreePath: Schema.optional(Schema.NullOr(NonBlankString)),
    cols: Schema.optional(TerminalColsSchema),
    rows: Schema.optional(TerminalRowsSchema),
    env: Schema.optional(TerminalEnvSchema),
    providerInstanceId: Schema.optional(ProviderInstanceId),
    stopOnSettle: Schema.optional(Schema.Boolean),
    restartIfNotRunning: Schema.optional(Schema.Boolean),
    // Resubscriptions preserve stopped terminals; unknown IDs recover after a server restart.
    resume: Schema.optional(Schema.Boolean),
  }))();
export type TerminalAttachInput = typeof TerminalAttachInput.Type;

/** Longest `data` one `terminal.write` carries, in UTF-16 code units. */
export const TERMINAL_WRITE_MAX_LENGTH = 65_536;

/** Splits input into writes that fit `TerminalWriteInput`, never between a surrogate pair. */
export function chunkTerminalWrite(data: string): ReadonlyArray<string> {
  const chunks: string[] = [];
  let start = 0;
  while (start < data.length) {
    let end = Math.min(start + TERMINAL_WRITE_MAX_LENGTH, data.length);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) {
      end -= 1;
    }
    chunks.push(data.slice(start, end));
    start = end;
  }
  return chunks;
}

export function terminalWritePhase(index: number, count: number) {
  if (count <= 1) return undefined;
  return index === 0 ? "start" : index === count - 1 ? "end" : "continue";
}

export class TerminalNotRunningError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalNotRunningError>()("TerminalNotRunningError", {
      threadId: Schema.String,
      terminalId: Schema.String,
    }))()
{
  override get message() {
    return `Terminal is not running for thread: ${this.threadId}, terminal: ${this.terminalId}`;
  }
}

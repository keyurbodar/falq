import { decodeMarkdownString } from "./markdownDecode.ts";
import { isMarkdownFileLinkLabel } from "./markdownLinks.ts";

export interface MarkdownMathRange {
  readonly start: number;
  readonly end: number;
  readonly source: string;
  readonly tex: string;
  readonly display: boolean;
  readonly inTable: boolean;
}

interface LineSlice {
  readonly start: number;
  readonly end: number; // excludes line ending
  readonly next: number; // includes line ending
  readonly raw: string;
}

function splitLines(source: string, startOffset: number): LineSlice[] {
  const lines: LineSlice[] = [];
  let i = startOffset;
  while (i < source.length) {
    let end = i;
    while (end < source.length && source[end] !== "\n" && source[end] !== "\r") end++;
    let next = end;
    if (next < source.length) {
      if (source[next] === "\r" && source[next + 1] === "\n") next += 2;
      else next += 1;
    }
    lines.push({ start: i, end, next, raw: source.slice(i, end) });
    i = next;
  }
  return lines;
}

interface QuoteStripped {
  readonly quoteDepth: number;
  readonly contentOffset: number; // offset within line.raw
  readonly text: string;
}

function stripBlockquotePrefix(raw: string): QuoteStripped {
  let i = 0;
  let quoteDepth = 0;
  while (i < raw.length) {
    let spaces = 0;
    let j = i;
    while (j < raw.length && raw[j] === " " && spaces < 3) {
      j++;
      spaces++;
    }
    if (j < raw.length && raw[j] === ">") {
      quoteDepth++;
      j++;
      if (j < raw.length && raw[j] === " ") j++;
      i = j;
    } else {
      break;
    }
  }
  return { quoteDepth, contentOffset: i, text: raw.slice(i) };
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/[ \t\r\n]+/g, " ").toLowerCase();
}

function isAsciiPunctuation(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 0x30 && code <= 0x39;
}

function isWhitespaceOrEol(ch: string | undefined): boolean {
  return ch === undefined || ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function matchFenceOpen(text: string): { char: "`" | "~"; len: number; info: string } | null {
  const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(text);
  if (!match) return null;
  const marker = match[1]!;
  const info = match[2]!;
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0] as "`" | "~", len: marker.length, info };
}

function isFenceClose(text: string, char: "`" | "~", minLen: number): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(text);
  return Boolean(match && match[1]![0] === char && match[1]!.length >= minLen);
}

function isTableDelimiterRow(text: string): boolean {
  if (!text.includes("-")) return false;
  return /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/.test(text);
}

function isBlank(text: string): boolean {
  return /^[ \t]*$/.test(text);
}

function isThematicBreak(text: string): boolean {
  return /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(text);
}

function isAtxHeading(text: string): boolean {
  return /^ {0,3}#{1,6}(?:[ \t]|$)/.test(text);
}

function isListItemStart(text: string): boolean {
  return /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(text);
}

/** Collect CommonMark link reference definitions (first wins), skipping fenced/indented code. */
function collectLinkDefinitions(lines: readonly LineSlice[]): Map<string, string> {
  const defs = new Map<string, string>();
  let fence: { char: "`" | "~"; len: number; quoteDepth: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const stripped = stripBlockquotePrefix(lines[i]!.raw);
    if (fence) {
      if (
        stripped.quoteDepth < fence.quoteDepth ||
        isFenceClose(stripped.text, fence.char, fence.len)
      ) {
        fence = null;
      }
      continue;
    }
    const open = matchFenceOpen(stripped.text);
    if (open) {
      fence = { char: open.char, len: open.len, quoteDepth: stripped.quoteDepth };
      continue;
    }
    const match = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^<>\r\n]+)>|([^\s]+))/.exec(stripped.text);
    if (match) {
      const id = normalizeRefLabel(match[1]!);
      const url = decodeMarkdownString((match[2] ?? match[3] ?? "").trim());
      if (id.length > 0 && !defs.has(id)) {
        defs.set(id, url);
      }
    }
  }
  return defs;
}

/** Parse a link destination starting right after `(` in `text[pos]`. Returns `{ url, end }` where `end` is past `)`. */
function parseInlineLinkDestination(
  text: string,
  start: number,
): { url: string; end: number } | null {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) {
    i++;
  }
  if (i >= text.length) return null;
  if (text[i] === ")") return { url: "", end: i + 1 };

  let rawUrl = "";
  if (text[i] === "<") {
    i++;
    const urlStart = i;
    while (i < text.length && text[i] !== ">" && text[i] !== "\n" && text[i] !== "\r") {
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (text[i] === "<") return null;
      i++;
    }
    if (text[i] !== ">") return null;
    rawUrl = text.slice(urlStart, i);
    i++;
  } else {
    const urlStart = i;
    let parens = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length && isAsciiPunctuation(text[i + 1]!)) {
        i += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch.charCodeAt(0) < 0x20) {
        break;
      }
      if (ch === "(") {
        parens++;
        if (parens > 32) return null;
      } else if (ch === ")") {
        if (parens === 0) break;
        parens--;
      }
      i++;
    }
    rawUrl = text.slice(urlStart, i);
  }

  // Optional whitespace + optional title + `)`
  let j = i;
  while (j < text.length && (text[j] === " " || text[j] === "\t" || text[j] === "\n" || text[j] === "\r")) {
    j++;
  }
  if (j < text.length && text[j] === ")") {
    return { url: decodeMarkdownString(rawUrl), end: j + 1 };
  }
  if (j > i && (text[j] === '"' || text[j] === "'" || text[j] === "(")) {
    const closeChar = text[j] === "(" ? ")" : text[j]!;
    j++;
    while (j < text.length && text[j] !== closeChar) {
      if (text[j] === "\\" && j + 1 < text.length) {
        j += 2;
        continue;
      }
      j++;
    }
    if (text[j] !== closeChar) return null;
    j++;
    while (j < text.length && (text[j] === " " || text[j] === "\t" || text[j] === "\n" || text[j] === "\r")) {
      j++;
    }
    if (text[j] === ")") {
      return { url: decodeMarkdownString(rawUrl), end: j + 1 };
    }
  }
  return null;
}

/** Find matching `]` for a `[` at `openPos`, respecting escapes, code spans, and nested brackets. */
function findMatchingBracket(text: string, openPos: number): number {
  let depth = 1;
  let i = openPos + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickEnd = i + 1;
      while (tickEnd < text.length && text[tickEnd] === "`") tickEnd++;
      const tickLen = tickEnd - i;
      const close = findClosingBackticks(text, tickEnd, tickLen);
      i = close !== -1 ? close : tickEnd;
      continue;
    }
    if (ch === "$") {
      let openEnd = i + 1;
      while (openEnd < text.length && text[openEnd] === "$") openEnd++;
      const sizeOpen = openEnd - i;
      const afterOpen = text[openEnd];
      if (
        afterOpen !== undefined &&
        afterOpen !== "\r" &&
        afterOpen !== "\n" &&
        !(sizeOpen === 1 && (afterOpen === " " || afterOpen === "\t" || afterOpen === ","))
      ) {
        let j = openEnd;
        let slashes = 0;
        let closed = -1;
        while (j < text.length) {
          const c = text[j]!;
          if (c === "`") break;
          if (sizeOpen === 1 && (c === "\r" || c === "\n")) break;
          if (c === "$" && slashes % 2 === 0) {
            let closeEnd = j + 1;
            while (closeEnd < text.length && text[closeEnd] === "$") closeEnd++;
            if (closeEnd - j === sizeOpen) {
              const beforeClose = text[j - 1];
              if (beforeClose !== " " && beforeClose !== "\t" && beforeClose !== "\r" && beforeClose !== "\n") {
                closed = closeEnd;
              }
              break;
            }
            j = closeEnd;
            slashes = 0;
            continue;
          }
          slashes = c === "\\" ? slashes + 1 : 0;
          j++;
        }
        if (closed !== -1) {
          i = closed;
          continue;
        }
      }
      i = openEnd;
      continue;
    }
    if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function findClosingBackticks(text: string, from: number, len: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let end = i + 1;
      while (end < text.length && text[end] === "`") end++;
      if (end - i === len) return end;
      i = end;
      continue;
    }
    i++;
  }
  return -1;
}

/** Check if a `$` at `closePos` with open `brackets > 0` sits inside a link label before `](`. */
function hasLinkLabelTail(text: string, from: number, initialBrackets: number): boolean {
  let depth = initialBrackets;
  let mathBrackets = 0;
  let escaped = false;
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (!escaped && ch === "$" && depth > initialBrackets) {
      mathBrackets = depth - initialBrackets;
    }
    if (!escaped && ch === "[") {
      depth++;
    } else if (!escaped && ch === "]") {
      depth--;
      if (depth === 0 || depth === mathBrackets) {
        if (text[i + 1] === "(") return true;
        if (depth === 0) return false;
      }
    }
    escaped = !escaped && ch === "\\";
  }
  return false;
}

/**
 * Scan an inline region `text` (whose characters map to `source` via `toSourceOffset`)
 * and append any valid math ranges to `out`.
 */
function scanInlineMath(
  text: string,
  source: string,
  toSourceOffset: (localIndex: number) => number,
  definitions: ReadonlyMap<string, string>,
  inTable: boolean,
  inLinkLabel: boolean,
  out: MarkdownMathRange[],
): void {
  let i = 0;
  let noBracket = false;
  let noEscParen = false;
  let noEscBracket = false;
  const noTickLen = new Set<number>();
  while (i < text.length) {
    const ch = text[i]!;

    // Backslash: could be escaped char, `\(`, or `\[`.
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined) {
        i++;
        continue;
      }
      if ((next === "(" && !noEscParen) || (next === "[" && !noEscBracket)) {
        const closeChar = next === "(" ? ")" : "]";
        const isBracket = next === "[";
        let j = i + 2;
        let substantive = false;
        let hitBacktick = false;
        let found = -1;
        while (j < text.length) {
          const c = text[j]!;
          if (c === "`") {
            hitBacktick = true;
            break;
          }
          if (c === "\\" && j + 1 < text.length) {
            if (text[j + 1] === closeChar) {
              if (!isBracket || substantive) {
                found = j + 2;
              }
              break;
            }
            substantive = true;
            j += 2;
            continue;
          }
          if (
            c !== " " &&
            c !== "," &&
            c !== "\r" &&
            c !== "\n" &&
            !isAsciiDigit(c)
          ) {
            substantive = true;
          }
          j++;
        }
        if (found !== -1) {
          const start = toSourceOffset(i);
          const end = toSourceOffset(found);
          const tex = text.slice(i + 2, found - 2).trim();
          out.push({
            start,
            end,
            source: source.slice(start, end),
            tex,
            display: isBracket,
            inTable,
          });
          i = found;
          continue;
        }
        if (!hitBacktick && j >= text.length) {
          if (isBracket) noEscBracket = true;
          else noEscParen = true;
        }
        // Unmatched `\(` or `\[`: skip the escaped punctuation pair.
        i += 2;
        continue;
      }
      if (next === "(" || next === "[") {
        i += 2;
        continue;
      }
      if (isAsciiPunctuation(next)) {
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    // Inline code span.
    if (ch === "`") {
      let tickEnd = i + 1;
      while (tickEnd < text.length && text[tickEnd] === "`") tickEnd++;
      const tickLen = tickEnd - i;
      const close = noTickLen.has(tickLen) ? -1 : findClosingBackticks(text, tickEnd, tickLen);
      if (close === -1) noTickLen.add(tickLen);
      i = close !== -1 ? close : tickEnd;
      continue;
    }

    // Autolink `<scheme:...>` or `<email>`.
    if (ch === "<") {
      const autolink = /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/.exec(
        text.slice(i),
      );
      if (autolink) {
        i += autolink[0].length;
        continue;
      }
    }

    // Link `[label](dest)`, `[label][ref]`, or `[label]` (only when not already inside a link label).
    if (ch === "[" && !inLinkLabel && !noBracket) {
      const closeBracket = findMatchingBracket(text, i);
      if (closeBracket === -1) {
        noBracket = true;
      } else {
        const label = text.slice(i + 1, closeBracket);
        let href: string | undefined;
        let linkEnd = -1;

        if (text[closeBracket + 1] === "(") {
          const parsed = parseInlineLinkDestination(text, closeBracket + 2);
          if (parsed) {
            href = parsed.url;
            linkEnd = parsed.end;
          }
        } else if (text[closeBracket + 1] === "[") {
          const refClose = text.indexOf("]", closeBracket + 2);
          if (refClose !== -1) {
            const refRaw = text.slice(closeBracket + 2, refClose);
            const refId = normalizeRefLabel(refRaw.length > 0 ? refRaw : label);
            if (definitions.has(refId)) {
              href = definitions.get(refId);
              linkEnd = refClose + 1;
            }
          }
        } else {
          const refId = normalizeRefLabel(label);
          if (definitions.has(refId)) {
            href = definitions.get(refId);
            linkEnd = closeBracket + 1;
          }
        }

        if (href !== undefined && linkEnd !== -1) {
          const isLiteralFileLabel =
            label.includes("$") &&
            (href.includes("$") || href.includes("%24")) &&
            isMarkdownFileLinkLabel(decodeMarkdownString(label), href);
          if (!isLiteralFileLabel && label.length > 0) {
            const labelBase = i + 1;
            scanInlineMath(
              label,
              source,
              (idx) => toSourceOffset(labelBase + idx),
              definitions,
              inTable,
              true,
              out,
            );
          }
          i = linkEnd;
          continue;
        }
      }
    }

    // Dollar math: `$...$` or `$$...$$`.
    if (ch === "$") {
      let openEnd = i + 1;
      while (openEnd < text.length && text[openEnd] === "$") openEnd++;
      const sizeOpen = openEnd - i;
      const afterOpen = text[openEnd];

      // Reject if opening is followed by line ending, or single `$` followed by space/tab/comma.
      if (
        afterOpen === undefined ||
        afterOpen === "\r" ||
        afterOpen === "\n"
      ) {
        i = openEnd;
        continue;
      }
      const openWhitespace = afterOpen === " " || afterOpen === "\t" || afterOpen === ",";
      if (sizeOpen === 1 && openWhitespace) {
        i = openEnd;
        continue;
      }

      // Scan for matching closing `$` run of exact length `sizeOpen`.
      let j = openEnd;
      let slashes = 0;
      let prevChar = "";
      let prevPrevChar = "";
      let brackets = 0;
      let destination = 0;
      let labelEnd = false;
      let foundEnd = -1;

      while (j < text.length) {
        const c = text[j]!;
        if (c === "`") break;
        if (sizeOpen === 1 && (c === "\r" || c === "\n")) break;

        if (c === "$" && slashes % 2 === 1) {
          slashes = 0;
          prevPrevChar = prevChar;
          prevChar = c;
          j++;
          continue;
        }

        if (c === "$") {
          let closeEnd = j + 1;
          while (closeEnd < text.length && text[closeEnd] === "$") closeEnd++;
          const sizeClose = closeEnd - j;
          if (sizeClose === sizeOpen) {
            const charBeforeClose = text[j - 1];
            const charAfterClose = text[closeEnd];
            const closeWhitespace =
              charBeforeClose === " " ||
              charBeforeClose === "\t" ||
              (charBeforeClose === "," && openWhitespace);
            const invalidCommaClose =
              charBeforeClose === "," &&
              !openWhitespace &&
              !isWhitespaceOrEol(charAfterClose) &&
              !/[.,;:)\]}]/.test(charAfterClose!);
            const validClose =
              charBeforeClose !== "\r" &&
              charBeforeClose !== "\n" &&
              !isAsciiDigit(charAfterClose) &&
              !invalidCommaClose &&
              openWhitespace === closeWhitespace &&
              destination === 0 &&
              !(brackets > 0 && !inLinkLabel && hasLinkLabelTail(text, closeEnd, brackets));

            if (validClose) {
              foundEnd = closeEnd;
            }
            break;
          }
          // Different `$` count: advance past this `$` run.
          slashes = 0;
          prevPrevChar = prevChar;
          prevChar = "$";
          j = closeEnd;
          continue;
        }

        // Reject `://` inside single-dollar math (e.g. URLs).
        if (c === "/" && prevChar === "/" && prevPrevChar === ":") break;

        // Track link brackets/destinations for single-dollar math.
        if (sizeOpen === 1 && slashes % 2 === 0) {
          if (c === "(" && labelEnd) {
            if (brackets === 0) break;
            brackets--;
            destination++;
          } else {
            if (labelEnd && brackets > 0) brackets--;
            if (c === "[") brackets++;
            if (destination > 0 && c === "(") destination++;
            if (destination > 0 && c === ")") destination--;
          }
          labelEnd = c === "]";
        }

        prevPrevChar = prevChar;
        prevChar = c;
        slashes = c === "\\" ? slashes + 1 : 0;
        j++;
      }

      if (foundEnd !== -1) {
        const start = toSourceOffset(i);
        const end = toSourceOffset(foundEnd);
        let tex = text.slice(openEnd, foundEnd - sizeOpen);
        if (sizeOpen >= 2 && tex.startsWith(" ") && tex.endsWith(" ") && tex.trim().length > 0) {
          tex = tex.slice(1, -1);
        }
        out.push({
          start,
          end,
          source: source.slice(start, end),
          tex,
          display: sizeOpen >= 2,
          inTable,
        });
        i = foundEnd;
        continue;
      }

      i = openEnd;
      continue;
    }

    i++;
  }
}

/** Closed, parser-owned formulas with authored source for editors. */
export function markdownMathRanges(source: string): MarkdownMathRange[] {
  const ranges: MarkdownMathRange[] = [];
  if (!mayContainMath(source)) return ranges;

  const bomOffset = source.startsWith("\uFEFF") ? 1 : 0;
  const lines = splitLines(source, bomOffset);
  const definitions =
    source.includes("]:") && source.includes("$") ? collectLinkDefinitions(lines) : new Map<string, string>();

  let i = 0;
  let afterBlankOrStart = true;
  // Miss frontier for unclosed block display-math openers (`$$` / `\[`) at a given quoteDepth.
  const noBlockCloseUntil = new Map<string, number>();

  while (i < lines.length) {
    const line = lines[i]!;
    const stripped = stripBlockquotePrefix(line.raw);

    if (isBlank(stripped.text)) {
      afterBlankOrStart = true;
      i++;
      continue;
    }

    // Indented code block (4+ spaces or tab after blank/start).
    if (afterBlankOrStart && /^(?: {4}|\t)/.test(stripped.text)) {
      i++;
      while (i < lines.length) {
        const nextStripped = stripBlockquotePrefix(lines[i]!.raw);
        if (
          nextStripped.quoteDepth === stripped.quoteDepth &&
          (isBlank(nextStripped.text) || /^(?: {4}|\t)/.test(nextStripped.text))
        ) {
          i++;
        } else {
          break;
        }
      }
      afterBlankOrStart = true;
      continue;
    }

    // Fenced code block (``` or ~~~), including ```math / ~~~math.
    const fence = matchFenceOpen(stripped.text);
    if (fence) {
      const isMathFence = fence.info.trim().split(/[ \t]/)[0] === "math";
      const openLine = line;
      const bodyLines: string[] = [];
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const cur = stripBlockquotePrefix(lines[j]!.raw);
        if (cur.quoteDepth < stripped.quoteDepth) break;
        if (cur.quoteDepth === stripped.quoteDepth && isFenceClose(cur.text, fence.char, fence.len)) {
          closeIdx = j;
          break;
        }
        bodyLines.push(cur.text);
      }
      if (closeIdx !== -1) {
        if (isMathFence) {
          const start = openLine.start + stripped.contentOffset;
          const end = lines[closeIdx]!.end;
          ranges.push({
            start,
            end,
            source: source.slice(start, end),
            tex: bodyLines.join("\n"),
            display: true,
            inTable: false,
          });
        }
        i = closeIdx + 1;
      } else {
        // Unclosed fence runs to end of container/document.
        i = lines.length;
      }
      afterBlankOrStart = true;
      continue;
    }

    // Display math block: `$$` or `\[` on its own line.
    const blockMathOpen = /^ {0,3}(\$\$|\\\[)[ \t]*$/.exec(stripped.text);
    if (blockMathOpen) {
      const marker = blockMathOpen[1]!;
      const blockKey = `${stripped.quoteDepth}:${marker}`;
      const skipUntil = noBlockCloseUntil.get(blockKey) ?? -1;
      if (i >= skipUntil) {
        const closeRe = marker === "$$" ? /^ {0,3}\$\$[ \t]*$/ : /^ {0,3}\\\][ \t]*$/;
        const bodyLines: string[] = [];
        let closeIdx = -1;
        let scanEnd = lines.length;
        for (let j = i + 1; j < lines.length; j++) {
          const cur = stripBlockquotePrefix(lines[j]!.raw);
          if (cur.quoteDepth < stripped.quoteDepth) {
            scanEnd = j;
            break;
          }
          if (cur.quoteDepth === stripped.quoteDepth && closeRe.test(cur.text)) {
            closeIdx = j;
            break;
          }
          bodyLines.push(cur.text);
        }
        if (closeIdx !== -1) {
          const start = line.start + stripped.contentOffset + stripped.text.indexOf(marker);
          const end = lines[closeIdx]!.end;
          ranges.push({
            start,
            end,
            source: source.slice(start, end),
            tex: bodyLines.join("\n"),
            display: true,
            inTable: false,
          });
          i = closeIdx + 1;
          afterBlankOrStart = true;
          continue;
        }
        noBlockCloseUntil.set(blockKey, scanEnd);
      }
      // Unclosed display block: fall through and treat as normal text/paragraph.
    }

    // GFM table: header row + delimiter row + body rows.
    if (
      stripped.text.includes("|") &&
      i + 1 < lines.length
    ) {
      const nextStripped = stripBlockquotePrefix(lines[i + 1]!.raw);
      if (
        nextStripped.quoteDepth === stripped.quoteDepth &&
        isTableDelimiterRow(nextStripped.text)
      ) {
        // Scan header row and all subsequent body rows as `inTable = true`.
        const scanTableRow = (rowLine: LineSlice, rowStripped: QuoteStripped) => {
          const base = rowLine.start + rowStripped.contentOffset;
          scanInlineMath(
            rowStripped.text,
            source,
            (idx) => base + idx,
            definitions,
            true,
            false,
            ranges,
          );
        };
        scanTableRow(line, stripped);
        i += 2; // skip header + delimiter
        while (i < lines.length) {
          const rowLine = lines[i]!;
          const rowStripped = stripBlockquotePrefix(rowLine.raw);
          if (
            rowStripped.quoteDepth !== stripped.quoteDepth ||
            isBlank(rowStripped.text) ||
            matchFenceOpen(rowStripped.text) ||
            isAtxHeading(rowStripped.text) ||
            isThematicBreak(rowStripped.text) ||
            isListItemStart(rowStripped.text)
          ) {
            break;
          }
          scanTableRow(rowLine, rowStripped);
          i++;
        }
        afterBlankOrStart = true;
        continue;
      }
    }

    // Skip CommonMark link reference definitions (e.g. `[r]: /r/$a/$b.ts`).
    if (/^ {0,3}\[[^\]]+\]:[ \t]*(?:<[^<>\r\n]+>|\S+)/.test(stripped.text)) {
      i++;
      afterBlankOrStart = true;
      continue;
    }

    // ATX heading or single-line block.
    if (isAtxHeading(stripped.text) || isThematicBreak(stripped.text)) {
      if (isAtxHeading(stripped.text)) {
        const base = line.start + stripped.contentOffset;
        scanInlineMath(
          stripped.text,
          source,
          (idx) => base + idx,
          definitions,
          false,
          false,
          ranges,
        );
      }
      i++;
      afterBlankOrStart = true;
      continue;
    }

    // Paragraph (or list item line + continuation lines) within the same blockquote depth.
    const paraLines: Array<{ line: LineSlice; stripped: QuoteStripped }> = [{ line, stripped }];
    i++;
    while (i < lines.length) {
      const nextLine = lines[i]!;
      const nextStripped = stripBlockquotePrefix(nextLine.raw);
      if (
        nextStripped.quoteDepth !== stripped.quoteDepth ||
        isBlank(nextStripped.text) ||
        matchFenceOpen(nextStripped.text) ||
        isAtxHeading(nextStripped.text) ||
        isThematicBreak(nextStripped.text) ||
        isListItemStart(nextStripped.text) ||
        /^ {0,3}(\$\$|\\\[)[ \t]*$/.test(nextStripped.text)
      ) {
        break;
      }
      paraLines.push({ line: nextLine, stripped: nextStripped });
      i++;
    }

    if (paraLines.length === 1) {
      const only = paraLines[0]!;
      const base = only.line.start + only.stripped.contentOffset;
      scanInlineMath(
        only.stripped.text,
        source,
        (idx) => base + idx,
        definitions,
        false,
        false,
        ranges,
      );
    } else {
      // Join paragraph lines with `\n`, preserving exact source offset mapping.
      const segments: Array<{ localStart: number; localEnd: number; sourceStart: number }> = [];
      let joined = "";
      for (let k = 0; k < paraLines.length; k++) {
        const item = paraLines[k]!;
        if (k > 0) joined += "\n";
        const localStart = joined.length;
        joined += item.stripped.text;
        segments.push({
          localStart,
          localEnd: joined.length,
          sourceStart: item.line.start + item.stripped.contentOffset,
        });
      }
      const toSource = (localIndex: number): number => {
        for (const seg of segments) {
          if (localIndex <= seg.localEnd) {
            return seg.sourceStart + (localIndex - seg.localStart);
          }
        }
        const last = segments[segments.length - 1]!;
        return last.sourceStart + (last.localEnd - last.localStart);
      };
      scanInlineMath(joined, source, toSource, definitions, false, false, ranges);
    }
    afterBlankOrStart = false;
  }

  return ranges;
}

/** Messages without these characters skip math parsing entirely. */
export function mayContainMath(text: string): boolean {
  return (
    mayContainDollarMath(text) ||
    text.includes("\\(") ||
    text.includes("\\[") ||
    /(?:(?<!`)`{3,}|(?<!~)~{3,})[ \t]*math\b/.test(text)
  );
}

/**
 * A `$` formula needs a closing `$` (or the second `$` of `$$`) after another `$` on its line and
 * not right after a space (micromark reads a tab as virtual spaces, which still close). So `$skill`
 * chips and prices skip the parser.
 */
function mayContainDollarMath(text: string): boolean {
  let previous = text.indexOf("$");
  while (previous !== -1) {
    const next = text.indexOf("$", previous + 1);
    if (next === -1) break;
    if (text[next - 1] !== " " && !/[\r\n]/.test(text.slice(previous + 1, next))) return true;
    previous = next;
  }
  return false;
}

export function mathKind(className: string | undefined): "inline" | "display" | null {
  if (!className?.includes("language-math")) return null;
  if (className.includes("math-display")) return "display";
  return className.includes("math-inline") ? "inline" : null;
}

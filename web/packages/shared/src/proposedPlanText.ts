import { decodeMarkdownString } from "./markdownDecode.ts";

function headingText(line: string): string | null {
  const heading = line.match(/^ {0,3}#{1,6}([ \t].*)?$/s);
  if (!heading) return null;
  const text = heading[1] ?? "";
  return text.replace(/[ \t]#+[ \t]*$/, "").trim();
}

const REFERENCE_DEF_RE = /^ {0,3}\[([^\]]+)\]:[ \t]*\S/;
const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})([\s\S]*)$/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;

function normalizeReferenceLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function collectDefinedLabels(lines: readonly string[]): Set<string> {
  const labels = new Set<string>();
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of lines) {
    if (fenceChar) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const marker = openMatch[2]!;
      if (marker[0] === "~" || !openMatch[3]!.includes("`")) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
        continue;
      }
    }
    const def = REFERENCE_DEF_RE.exec(line);
    if (def) labels.add(normalizeReferenceLabel(def[1]!));
  }
  return labels;
}

function decodeHeadingText(raw: string, definedLabels: ReadonlySet<string>): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    // Inline code spans keep escapes and character references literal.
    if (ch === "`") {
      let tickEnd = i + 1;
      while (raw[tickEnd] === "`") tickEnd++;
      const tickCount = tickEnd - i;
      let close = -1;
      for (let j = tickEnd; j < raw.length; j++) {
        if (raw[j] === "`") {
          let runEnd = j + 1;
          while (raw[runEnd] === "`") runEnd++;
          if (runEnd - j === tickCount) {
            close = runEnd;
            break;
          }
          j = runEnd - 1;
        }
      }
      if (close !== -1) {
        out += raw.slice(i, close);
        i = close;
        continue;
      }
      out += raw.slice(i, tickEnd);
      i = tickEnd;
      continue;
    }
    // Reference link `[label][ref]` keeps `[ref]` verbatim when `ref` is defined.
    if (ch === "[" && definedLabels.size > 0) {
      const closeLabel = raw.indexOf("]", i + 1);
      if (closeLabel !== -1 && raw[closeLabel + 1] === "[") {
        const closeRef = raw.indexOf("]", closeLabel + 2);
        if (closeRef !== -1) {
          const refLabel = raw.slice(closeLabel + 2, closeRef);
          const lookup = refLabel.length > 0 ? refLabel : raw.slice(i + 1, closeLabel);
          if (definedLabels.has(normalizeReferenceLabel(lookup))) {
            out += `[${decodeHeadingText(raw.slice(i + 1, closeLabel), definedLabels)}][${refLabel}]`;
            i = closeRef + 1;
            continue;
          }
        }
      }
    }
    // Backslash escape of ASCII punctuation.
    if (ch === "\\" && i + 1 < raw.length && /[!-/:-@[-`{-~]/.test(raw[i + 1]!)) {
      out += raw[i + 1]!;
      i += 2;
      continue;
    }
    // HTML character reference.
    if (ch === "&") {
      const entity = /^&(?:#(?:[xX][0-9a-fA-F]+|\d+)|[a-zA-Z][a-zA-Z0-9]*);/.exec(raw.slice(i));
      if (entity) {
        out += decodeMarkdownString(entity[0]);
        i += entity[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

interface PlanHeading {
  readonly index: number;
  readonly end: number;
  readonly text: string;
}

function* planHeadings(lines: readonly string[]): Generator<PlanHeading> {
  let fenceChar = "";
  let fenceLen = 0;
  let inHtmlComment = false;
  let paragraphStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (fenceChar) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    if (inHtmlComment) {
      if (line.includes("-->")) inHtmlComment = false;
      continue;
    }

    if (/^[ \t]*$/.test(line)) {
      paragraphStart = -1;
      continue;
    }

    // Setext heading underline closes an open paragraph.
    if (paragraphStart >= 0 && SETEXT_UNDERLINE_RE.test(line)) {
      const text = lines
        .slice(paragraphStart, i)
        .map((l) => l.trim())
        .filter(Boolean)
        .join(" ");
      const startIndex = paragraphStart;
      paragraphStart = -1;
      if (text) yield { index: startIndex, end: i, text };
      continue;
    }

    // Fenced code opener.
    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const marker = openMatch[2]!;
      if (marker[0] === "~" || !openMatch[3]!.includes("`")) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
        paragraphStart = -1;
        continue;
      }
    }

    // Indented code block (only when not continuing a paragraph).
    if (paragraphStart < 0 && INDENTED_CODE_RE.test(line)) {
      continue;
    }

    // CommonMark HTML block type 2 (`<!-- ... -->`).
    if (paragraphStart < 0 && /^ {0,3}<!--/.test(line)) {
      if (!line.includes("-->")) inHtmlComment = true;
      continue;
    }

    // ATX heading.
    const atx = headingText(line);
    if (atx !== null) {
      paragraphStart = -1;
      if (atx) yield { index: i, end: i, text: atx };
      continue;
    }

    // Link reference definition does not start a paragraph.
    if (paragraphStart < 0 && REFERENCE_DEF_RE.test(line)) {
      continue;
    }

    // Blockquote, list item, or thematic break cannot start a setext heading paragraph.
    if (
      paragraphStart < 0 &&
      /^ {0,3}(?:>|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$)/.test(
        line,
      )
    ) {
      continue;
    }

    if (paragraphStart < 0) paragraphStart = i;
  }
}

function firstPlanHeading(planMarkdown: string) {
  const markdown = planMarkdown.replace(/^\uFEFF/, "");
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const [title] = planHeadings(lines);
  return title ? { ...title, lines } : undefined;
}

/** Plain-text title with Markdown escapes and character references decoded. */
export function proposedPlanTitle(planMarkdown: string): string | null {
  const title = firstPlanHeading(planMarkdown);
  if (!title) return null;
  const definedLabels =
    title.text.includes("[") && title.lines.some((line) => line.includes("]:"))
      ? collectDefinedLabels(title.lines)
      : new Set<string>();
  return (
    decodeHeadingText(title.text, definedLabels)
      .replace(/\s*\n\s*/g, " ")
      .trim() || null
  );
}

/** The title as authored, for rendering as Markdown. */
export function proposedPlanTitleMarkdown(planMarkdown: string): string | null {
  return firstPlanHeading(planMarkdown)?.text ?? null;
}

/** The separator line is a zero-based index into the returned Markdown. */
export function displayedPlanMarkdown(planMarkdown: string): {
  markdown: string;
  separatorLine?: number;
} {
  const source = planMarkdown.replace(/^\uFEFF/, "");
  const trimmed = source.trimEnd();
  const lines = trimmed.split(/\r\n?|\n/);
  const [title, nextHeading] = planHeadings(trimmed === source ? lines : source.split(/\r\n?|\n/));
  let start = 0;
  let commentStart = -1;
  const preambleBlocks: Array<{ start: number; end: number }> = [];
  for (const line of lines) {
    if (commentStart < 0 && /^ {0,3}<!--/.test(line)) commentStart = start;
    if (commentStart < 0 && line.trim().length > 0 && headingText(line) !== "") break;
    let cursor = 0;
    while (commentStart >= 0) {
      const end = line.indexOf("-->", cursor);
      if (end < 0) break;
      const rest = line.slice(end + 3).trimStart();
      if (rest.startsWith("<!--") && rest.includes("-->", 4)) {
        cursor = line.length - rest.length;
        continue;
      }
      if (preambleBlocks.length > 0 || rest) {
        preambleBlocks.push({ start: commentStart, end: start + 1 });
      }
      commentStart = -1;
    }
    start += 1;
  }
  const firstPreambleBlock = preambleBlocks[0];
  if (!title && firstPreambleBlock) {
    return { markdown: lines.slice(firstPreambleBlock.start).join("\n") };
  }
  const contentStart = start;
  if (title) start = title.end + 1;
  while (lines[start]?.trim().length === 0) {
    start += 1;
  }
  if (headingText(lines[start] ?? "")?.toLowerCase() === "summary") {
    start += 1;
  } else if (nextHeading?.index === start && nextHeading.text.toLowerCase() === "summary") {
    start = nextHeading.end + 1;
  }
  while (lines[start]?.trim().length === 0) {
    start += 1;
  }
  const body = lines.slice(start).join("\n");
  if (title && title.index > contentStart) {
    const beforeLines = lines.slice(firstPreambleBlock?.start ?? contentStart, title.index);
    while (beforeLines.at(-1)?.trim() === "") beforeLines.pop();
    const before = beforeLines.join("\n");
    if (!body) return { markdown: before };
    // A link definition keeps adjacent lists separate even when mobile strips HTML comments.
    // Use a label absent from the plan so the definition cannot resolve an authored reference.
    const usedLabels = new Set(`${before}\n${body}`.match(/\d+/g));
    let label = 0;
    while (usedLabels.has(String(label))) label += 1;
    return {
      markdown: `${before}\n\n[${label}]: <>\n\n${body}`,
      separatorLine: before.split("\n").length + 1,
    };
  }
  if (!firstPreambleBlock) return { markdown: body };
  const preamble = preambleBlocks
    .map(({ start, end }) => lines.slice(start, end).join("\n"))
    .join("\n");
  return { markdown: body ? `${preamble}\n\n${body}` : preamble };
}

export function stripDisplayedPlanMarkdown(planMarkdown: string): string {
  return displayedPlanMarkdown(planMarkdown).markdown;
}

const LIST_MARKER_RE = /^( {0,3})(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;

function expandLeadingSpaces(line: string): number {
  let spaces = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === " ") spaces += 1;
    else if (ch === "\t") spaces += 4 - (spaces % 4);
    else break;
  }
  return spaces;
}

/**
 * The fence that closes the code block still open after `line` (a zero-based index into
 * `markdown`, which uses "\n" line endings), or null when a cut there is outside fenced code.
 */
export function planCodeFenceOpenAfterLine(markdown: string, line: number): string | null {
  const lines = markdown.split("\n");
  const limit = Math.min(line, lines.length - 1);
  let open: {
    char: string;
    len: number;
    bqDepth: number;
    listIndent: number;
    closerPrefix: string;
  } | null = null;

  for (let i = 0; i <= limit; i++) {
    const current = lines[i]!;
    if (open) {
      let pos = 0;
      let bq = 0;
      while (bq < open.bqDepth) {
        const m = /^ {0,3}>[ \t]?/.exec(current.slice(pos));
        if (!m) break;
        pos += m[0].length;
        bq++;
      }
      const restAfterBq = current.slice(pos);
      const restBlank = /^[ \t]*$/.test(restAfterBq);
      const restSpaces = expandLeadingSpaces(restAfterBq);
      if (
        bq < open.bqDepth ||
        (!restBlank && open.listIndent > 0 && restSpaces < open.listIndent)
      ) {
        open = null;
      } else {
        const restForClose =
          open.listIndent > 0
            ? restAfterBq.slice(Math.min(open.listIndent, restAfterBq.length))
            : restAfterBq;
        const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(restForClose);
        if (closeMatch && closeMatch[1]![0] === open.char && closeMatch[1]!.length >= open.len) {
          open = null;
        }
        continue;
      }
    }

    let pos = 0;
    let bqDepth = 0;
    let listIndent = 0;
    for (;;) {
      const bqMatch = /^ {0,3}>[ \t]?/.exec(current.slice(pos));
      if (bqMatch) {
        pos += bqMatch[0].length;
        bqDepth++;
        listIndent = 0;
        continue;
      }
      const listMatch = LIST_MARKER_RE.exec(current.slice(pos));
      if (listMatch) {
        pos += listMatch[0].length;
        listIndent += listMatch[0].length;
        continue;
      }
      break;
    }

    const prefix = current.slice(0, pos);
    const rest = current.slice(pos);
    const openMatch = FENCE_OPEN_RE.exec(rest);
    if (openMatch) {
      const marker = openMatch[2]!;
      if (marker[0] === "~" || !openMatch[3]!.includes("`")) {
        const beforeMarker = prefix + openMatch[1]!;
        open = {
          char: marker[0]!,
          len: marker.length,
          bqDepth,
          listIndent,
          closerPrefix: beforeMarker.replace(/[^\s>]/g, " "),
        };
      }
    }
  }

  return open ? open.closerPrefix + open.char.repeat(open.len) : null;
}

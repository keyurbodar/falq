import type { CodexArtifactTemplate } from "./codexArtifactTemplates.ts";
import {
  parseCodexArtifactTemplateLine,
  parseCodexInlineDirectiveAt,
} from "./codexMarkdownDirectives.ts";
import { decodeMarkdownString } from "./markdownDecode.ts";
import { remarkGithubAlerts } from "./markdownGithubAlerts.ts";
import { markdownMathRanges, type MarkdownMathRange } from "./markdownMath.ts";
import { autolinkLengthAtScriptPunctuation } from "./markdownScriptPunctuationAutolinks.ts";
import {
  decodeWindowsPathDestination,
  isWindowsPathEscapePrefix,
} from "./markdownWindowsPaths.ts";

export interface LitePoint {
  line: number;
  column: number;
  offset: number;
}

export interface LitePosition {
  start: LitePoint;
  end: LitePoint;
}

export interface LiteData {
  codexArtifactTemplate?: CodexArtifactTemplate;
  codexFileCitationMarkdown?: string;
  codexFollowUp?: true;
  hName?: string;
  hProperties?: Record<string, unknown>;
}

export type LiteNode =
  | LiteRoot
  | LiteParagraph
  | LiteHeading
  | LiteBlockquote
  | LiteList
  | LiteListItem
  | LiteCode
  | LiteMath
  | LiteTable
  | LiteTableRow
  | LiteTableCell
  | LiteHtml
  | LiteThematicBreak
  | LiteDefinition
  | LiteFootnoteDefinition
  | LiteText
  | LiteInlineCode
  | LiteInlineMath
  | LiteLink
  | LiteLinkReference
  | LiteImage
  | LiteImageReference
  | LiteEmphasis
  | LiteStrong
  | LiteDelete
  | LiteBreak
  | LiteFootnoteReference
  | LiteCodexFollowUp;

export type LiteContent = Exclude<LiteNode, LiteRoot>;

export interface LiteRoot {
  type: "root";
  children: LiteContent[];
  position?: LitePosition;
}

export interface LiteParagraph {
  type: "paragraph";
  children: LiteContent[];
  position?: LitePosition;
  data?: LiteData;
}

export interface LiteHeading {
  type: "heading";
  depth: number;
  children: LiteContent[];
  position?: LitePosition;
}

export interface LiteBlockquote {
  type: "blockquote";
  children: LiteContent[];
  position?: LitePosition;
  data?: LiteData;
}

export interface LiteList {
  type: "list";
  ordered: boolean;
  children: LiteListItem[];
  position?: LitePosition;
}

export interface LiteListItem {
  type: "listItem";
  checked?: boolean | null;
  children: LiteContent[];
  position?: LitePosition;
}

export interface LiteCode {
  type: "code";
  lang?: string | null;
  value: string;
  position?: LitePosition;
}

export interface LiteMath {
  type: "math";
  value: string;
  position?: LitePosition;
}

export interface LiteTable {
  type: "table";
  align?: Array<"left" | "right" | "center" | null>;
  children: LiteTableRow[];
  position?: LitePosition;
}

export interface LiteTableRow {
  type: "tableRow";
  children: LiteTableCell[];
  position?: LitePosition;
}

export interface LiteTableCell {
  type: "tableCell";
  children: LiteContent[];
  position?: LitePosition;
}

export interface LiteHtml {
  type: "html";
  value: string;
  position?: LitePosition;
}

export interface LiteThematicBreak {
  type: "thematicBreak";
  position?: LitePosition;
}

export interface LiteDefinition {
  type: "definition";
  identifier: string;
  url: string;
  position?: LitePosition;
}

export interface LiteFootnoteDefinition {
  type: "footnoteDefinition";
  identifier: string;
  children: LiteContent[];
  position?: LitePosition;
}

export interface LiteText {
  type: "text";
  value: string;
  position?: LitePosition;
}

export interface LiteInlineCode {
  type: "inlineCode";
  value: string;
  position?: LitePosition;
}

export interface LiteInlineMath {
  type: "inlineMath";
  value: string;
  position?: LitePosition;
}

export interface LiteLink {
  type: "link";
  url: string;
  children: LiteContent[];
  position?: LitePosition;
  data?: LiteData;
}

export interface LiteLinkReference {
  type: "linkReference";
  identifier: string;
  children: LiteContent[];
  position?: LitePosition;
}

export interface LiteImage {
  type: "image";
  url: string;
  alt?: string;
  position?: LitePosition;
}

export interface LiteImageReference {
  type: "imageReference";
  identifier: string;
  position?: LitePosition;
}

export interface LiteEmphasis {
  type: "emphasis";
  children: LiteContent[];
  position?: LitePosition;
}

export interface LiteStrong {
  type: "strong";
  children: LiteContent[];
  position?: LitePosition;
}

export interface LiteDelete {
  type: "delete";
  children: LiteContent[];
  position?: LitePosition;
}

export interface LiteBreak {
  type: "break";
  position?: LitePosition;
}

export interface LiteFootnoteReference {
  type: "footnoteReference";
  identifier: string;
  position?: LitePosition;
}

export interface LiteCodexFollowUp {
  type: "codexFollowUp";
  children: LiteContent[];
  position?: LitePosition;
  data?: LiteData;
}

interface SourceLine {
  readonly lineNum: number; // 1-based
  readonly start: number; // offset in full source
  readonly end: number; // offset excluding line ending
  readonly raw: string; // content slice
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\r") {
      if (source[i + 1] === "\n") i++;
      starts.push(i + 1);
    } else if (ch === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}

function pointAt(lineStarts: readonly number[], offset: number): LitePoint {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - lineStarts[lo]! + 1, offset };
}

function pos(lineStarts: readonly number[], start: number, end: number): LitePosition {
  return { start: pointAt(lineStarts, start), end: pointAt(lineStarts, end) };
}

function splitSourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let i = 0;
  let lineNum = 1;
  while (i < source.length) {
    let end = i;
    while (end < source.length && source[end] !== "\n" && source[end] !== "\r") end++;
    lines.push({ lineNum, start: i, end, raw: source.slice(i, end) });
    if (source[end] === "\r" && source[end + 1] === "\n") i = end + 2;
    else if (end < source.length) i = end + 1;
    else i = end;
    lineNum++;
  }
  return lines;
}

function normalizeIdentifier(label: string): string {
  return label.trim().replace(/[ \t\r\n]+/g, " ").toLowerCase();
}

function isAsciiPunctuation(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (
    (c >= 0x21 && c <= 0x2f) ||
    (c >= 0x3a && c <= 0x40) ||
    (c >= 0x5b && c <= 0x60) ||
    (c >= 0x7b && c <= 0x7e)
  );
}

const BLANK_RE = /^[ \t]*$/;
const ATX_RE = /^( {0,3})(#{1,6})(?:([ \t]+)(.*?))?[ \t]*$/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const THEMATIC_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/;
const QUOTE_RE = /^ {0,3}>( ?)/;
const LIST_ITEM_RE = /^( {0,3})([-+*]|(\d{1,9})([.)]))(?:([ \t]+)|$)/;
const FOOTNOTE_DEF_RE = /^ {0,3}\[\^((?:[^ \t\n\r\\[\]]|\\[^\r\n])+)\]:[ \t]?/;
const LINK_DEF_RE = /^ {0,3}\[(?!\^)([^\]]+)\]:[ \t]*(?:<([^<>\r\n]+)>|([^\s]+))(?=[ \t]*(?:$|"|'|\())/;
const TABLE_DELIM_RE = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;
const HTML_COMMENT_OPEN = /^ {0,3}<!--/;
const HTML_BLOCK_OPEN =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?=[ \t>]|\/>|$)/i;

interface ParseContext {
  readonly source: string;
  readonly lineStarts: readonly number[];
  readonly math: boolean;
  readonly mathByStart: ReadonlyMap<number, MarkdownMathRange>;
  readonly definitions: Map<string, string>;
}

function indentCols(s: string): number {
  let col = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\t") col += 4 - (col % 4);
    else if (s[i] === " ") col++;
    else break;
  }
  return col;
}

function stripIndent(line: SourceLine, minCols: number): SourceLine {
  let col = 0;
  let idx = 0;
  while (idx < line.raw.length && col < minCols) {
    if (line.raw[idx] === " ") {
      col++;
      idx++;
    } else if (line.raw[idx] === "\t") {
      col += 4 - (col % 4);
      idx++;
    } else {
      break;
    }
  }
  return {
    lineNum: line.lineNum,
    start: line.start + idx,
    end: line.end,
    raw: line.raw.slice(idx),
  };
}

function parseTableAlignment(delimLine: string): Array<"left" | "right" | "center" | null> {
  let trimmed = delimLine.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => {
    const c = cell.trim();
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return null;
  });
}

function splitTableRowCells(
  line: SourceLine,
  ctx: ParseContext,
): Array<{ raw: string; start: number; end: number }> {
  const s = line.raw;
  let from = 0;
  while (from < s.length && (s[from] === " " || s[from] === "\t")) from++;
  let to = s.length;
  while (to > from && (s[to - 1] === " " || s[to - 1] === "\t")) to--;
  if (s[from] === "|") from++;
  if (to > from && s[to - 1] === "|" && (to - 2 < from || s[to - 2] !== "\\")) to--;

  const cells: Array<{ raw: string; start: number; end: number }> = [];
  let cellStart = from;
  let i = from;
  while (i < to) {
    const ch = s[i]!;
    if (ch === "\\" && i + 1 < to) {
      i += 2;
      continue;
    }
    const mathRange = ctx.math ? ctx.mathByStart.get(line.start + i) : undefined;
    if (mathRange && mathRange.end - line.start <= to) {
      i = mathRange.end - line.start;
      continue;
    }
    if (ch === "|") {
      let cs = cellStart;
      let ce = i;
      while (cs < ce && (s[cs] === " " || s[cs] === "\t")) cs++;
      while (ce > cs && (s[ce - 1] === " " || s[ce - 1] === "\t")) ce--;
      cells.push({
        raw: s.slice(cs, ce).replace(/\\\|/g, "|"),
        start: line.start + cs,
        end: line.start + ce,
      });
      cellStart = i + 1;
    }
    i++;
  }
  let cs = cellStart;
  let ce = to;
  while (cs < ce && (s[cs] === " " || s[cs] === "\t")) cs++;
  while (ce > cs && (s[ce - 1] === " " || s[ce - 1] === "\t")) ce--;
  cells.push({
    raw: s.slice(cs, ce).replace(/\\\|/g, "|"),
    start: line.start + cs,
    end: line.start + ce,
  });
  return cells;
}

const MAX_PARSE_DEPTH = 64;

function parseBlocks(lines: readonly SourceLine[], ctx: ParseContext, depth = 0): LiteContent[] {
  if (depth >= MAX_PARSE_DEPTH) {
    if (lines.length === 0) return [];
    const joined = lines.map((l) => l.raw).join("\n");
    const first = lines[0]!;
    const last = lines[lines.length - 1]!;
    return [
      {
        type: "paragraph",
        children: [{ type: "text", value: joined, position: pos(ctx.lineStarts, first.start, last.end) }],
        position: pos(ctx.lineStarts, first.start, last.end),
      },
    ];
  }
  const out: LiteContent[] = [];
  const noBlockMath = new Set<string>();
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (BLANK_RE.test(line.raw)) {
      i++;
      continue;
    }

    // 1. Indented code block (4+ cols).
    if (indentCols(line.raw) >= 4) {
      const codeLines: string[] = [];
      const startOffset = line.start;
      let lastNonBlank = i;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (BLANK_RE.test(cur.raw)) {
          codeLines.push("");
          i++;
        } else if (indentCols(cur.raw) >= 4) {
          codeLines.push(stripIndent(cur, 4).raw);
          lastNonBlank = i;
          i++;
        } else {
          break;
        }
      }
      while (codeLines.length > 0 && codeLines[codeLines.length - 1] === "") codeLines.pop();
      out.push({
        type: "code",
        lang: null,
        value: codeLines.join("\n"),
        position: pos(ctx.lineStarts, startOffset, lines[lastNonBlank]!.end),
      });
      continue;
    }

    // 2. Codex `::artifact-template{...}` leaf directive.
    if (line.raw.includes("::artifact-template")) {
      const template = parseCodexArtifactTemplateLine(line.raw);
      if (template) {
        out.push({
          type: "paragraph",
          children: [],
          position: pos(ctx.lineStarts, line.start, line.end),
          data: {
            codexArtifactTemplate: template,
            hName: "div",
            hProperties: {
              dataCodexArtifactTemplate: "true",
              dataArtifactKind: template.artifactKind,
              dataDisplayName: template.displayName,
              ...(template.galleryKind === undefined
                ? {}
                : { dataGalleryKind: template.galleryKind }),
              dataSkillDirectory: template.skillDirectory,
              dataSkillName: template.skillName,
            },
          },
        });
        i++;
        continue;
      }
    }

    // 3. Fenced code block.
    const fenceMatch = FENCE_OPEN_RE.exec(line.raw);
    if (fenceMatch && (fenceMatch[1]![0] === "~" || !fenceMatch[2]!.includes("`"))) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2]!.trim().split(/[ \t]/)[0] || null;
      const openIndent = indentCols(line.raw);
      const startOffset = line.start;
      const bodyLines: string[] = [];
      let endOffset = line.end;
      i++;
      while (i < lines.length) {
        const cur = lines[i]!;
        const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(cur.raw);
        if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
          endOffset = cur.end;
          i++;
          break;
        }
        bodyLines.push(openIndent > 0 ? stripIndent(cur, openIndent).raw : cur.raw);
        endOffset = cur.end;
        i++;
      }
      out.push({
        type: "code",
        lang,
        value: bodyLines.join("\n"),
        position: pos(ctx.lineStarts, startOffset, endOffset),
      });
      continue;
    }

    // 4. Display math block (`$$` or `\[` on its own line) when math is enabled.
    if (ctx.math) {
      const mathBlockMatch = /^ {0,3}(\$\$|\\\[)[ \t]*$/.exec(line.raw);
      if (mathBlockMatch && !noBlockMath.has(mathBlockMatch[1]!)) {
        const marker = mathBlockMatch[1]!;
        const closeRe = marker === "$$" ? /^ {0,3}\$\$[ \t]*$/ : /^ {0,3}\\\][ \t]*$/;
        const bodyLines: string[] = [];
        let closeIdx = -1;
        for (let j = i + 1; j < lines.length; j++) {
          if (closeRe.test(lines[j]!.raw)) {
            closeIdx = j;
            break;
          }
          bodyLines.push(lines[j]!.raw);
        }
        if (closeIdx !== -1) {
          out.push({
            type: "math",
            value: bodyLines.join("\n"),
            position: pos(ctx.lineStarts, line.start, lines[closeIdx]!.end),
          });
          i = closeIdx + 1;
          continue;
        }
        noBlockMath.add(marker);
      }
    }

    // 5. Thematic break (must check before list items because `- - -` / `* * *` match both).
    if (THEMATIC_RE.test(line.raw)) {
      out.push({
        type: "thematicBreak",
        position: pos(ctx.lineStarts, line.start, line.end),
      });
      i++;
      continue;
    }

    // 6. ATX heading.
    const atxMatch = ATX_RE.exec(line.raw);
    if (atxMatch) {
      const depth = atxMatch[2]!.length;
      const contentRaw = (atxMatch[4] ?? "").replace(/[ \t]+#+[ \t]*$/, "").replace(/^#+[ \t]*$/, "");
      const contentStart =
        line.start + atxMatch[1]!.length + atxMatch[2]!.length + (atxMatch[3]?.length ?? 0);
      out.push({
        type: "heading",
        depth,
        children:
          contentRaw.length > 0
            ? parseInlines(contentRaw, (idx) => contentStart + idx, ctx, false)
            : [],
        position: pos(ctx.lineStarts, line.start, line.end),
      });
      i++;
      continue;
    }

    // 7. Blockquote.
    if (QUOTE_RE.test(line.raw)) {
      const startOffset = line.start;
      const quotedLines: SourceLine[] = [];
      let endOffset = line.end;
      while (i < lines.length) {
        const cur = lines[i]!;
        const qm = QUOTE_RE.exec(cur.raw);
        if (!qm) break;
        quotedLines.push({
          lineNum: cur.lineNum,
          start: cur.start + qm[0].length,
          end: cur.end,
          raw: cur.raw.slice(qm[0].length),
        });
        endOffset = cur.end;
        i++;
      }
      out.push({
        type: "blockquote",
        children: parseBlocks(quotedLines, ctx, depth + 1),
        position: pos(ctx.lineStarts, startOffset, endOffset),
      });
      continue;
    }

    // 8. HTML comment or HTML block.
    if (HTML_COMMENT_OPEN.test(line.raw)) {
      const startOffset = line.start;
      const parts: string[] = [];
      let endOffset = line.end;
      while (i < lines.length) {
        const cur = lines[i]!;
        parts.push(cur.raw);
        endOffset = cur.end;
        i++;
        if (cur.raw.includes("-->")) break;
      }
      out.push({
        type: "html",
        value: parts.join("\n"),
        position: pos(ctx.lineStarts, startOffset, endOffset),
      });
      continue;
    }
    if (HTML_BLOCK_OPEN.test(line.raw)) {
      const startOffset = line.start;
      const parts: string[] = [];
      let endOffset = line.end;
      while (i < lines.length && !BLANK_RE.test(lines[i]!.raw)) {
        parts.push(lines[i]!.raw);
        endOffset = lines[i]!.end;
        i++;
      }
      out.push({
        type: "html",
        value: parts.join("\n"),
        position: pos(ctx.lineStarts, startOffset, endOffset),
      });
      continue;
    }

    // 9. Footnote definition `[^id]: ...`
    const fnMatch = FOOTNOTE_DEF_RE.exec(line.raw);
    if (fnMatch) {
      const id = normalizeIdentifier(fnMatch[1]!);
      const startOffset = line.start;
      const firstRest: SourceLine = {
        lineNum: line.lineNum,
        start: line.start + fnMatch[0].length,
        end: line.end,
        raw: line.raw.slice(fnMatch[0].length),
      };
      const fnLines: SourceLine[] = [firstRest];
      let endOffset = line.end;
      i++;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (BLANK_RE.test(cur.raw)) {
          // Include blank line only if followed by an indented continuation.
          let k = i + 1;
          while (k < lines.length && BLANK_RE.test(lines[k]!.raw)) k++;
          if (k < lines.length && indentCols(lines[k]!.raw) >= 4) {
            while (i < k) {
              fnLines.push(lines[i]!);
              i++;
            }
            continue;
          }
          break;
        }
        if (indentCols(cur.raw) >= 4) {
          fnLines.push(stripIndent(cur, 4));
          endOffset = cur.end;
          i++;
          continue;
        }
        // Lazy continuation if no block starter and previous line wasn't blank.
        if (
          !BLANK_RE.test(fnLines[fnLines.length - 1]!.raw) &&
          !FOOTNOTE_DEF_RE.test(cur.raw) &&
          !ATX_RE.test(cur.raw) &&
          !THEMATIC_RE.test(cur.raw) &&
          !FENCE_OPEN_RE.test(cur.raw) &&
          !QUOTE_RE.test(cur.raw) &&
          !LIST_ITEM_RE.test(cur.raw) &&
          !HTML_BLOCK_OPEN.test(cur.raw)
        ) {
          fnLines.push(cur);
          endOffset = cur.end;
          i++;
          continue;
        }
        break;
      }
      out.push({
        type: "footnoteDefinition",
        identifier: id,
        children: parseBlocks(fnLines, ctx, depth + 1),
        position: pos(ctx.lineStarts, startOffset, endOffset),
      });
      continue;
    }

    // 10. Link reference definition `[id]: url`.
    const linkDefMatch = LINK_DEF_RE.exec(line.raw);
    if (linkDefMatch) {
      const id = normalizeIdentifier(linkDefMatch[1]!);
      const rawUrl = linkDefMatch[2] ?? linkDefMatch[3] ?? "";
      const url = decodeWindowsPathDestination(rawUrl);
      if (!ctx.definitions.has(id)) ctx.definitions.set(id, url);
      out.push({
        type: "definition",
        identifier: id,
        url,
        position: pos(ctx.lineStarts, line.start, line.end),
      });
      i++;
      continue;
    }

    // 11. List (ordered or unordered).
    const listStartMatch = LIST_ITEM_RE.exec(line.raw);
    if (listStartMatch) {
      const ordered = listStartMatch[3] !== undefined;
      const listStartOffset = line.start;
      const items: LiteListItem[] = [];
      let listEndOffset = line.end;

      while (i < lines.length) {
        const cur = lines[i]!;
        const m = LIST_ITEM_RE.exec(cur.raw);
        if (!m) break;
        const curOrdered = m[3] !== undefined;
        if (curOrdered !== ordered) break;

        const itemStartOffset = cur.start;
        const markerLen = m[0].length;
        const contentIndent = indentCols(m[1]!) + m[2]!.length + (m[5] ? Math.min(m[5].length, 4) : 1);
        let firstRaw = cur.raw.slice(markerLen);
        let firstStart = cur.start + markerLen;
        let checked: boolean | null | undefined;
        const taskMatch = /^\[([ xX])\]([ \t]+|$)/.exec(firstRaw);
        if (taskMatch) {
          checked = taskMatch[1]!.toLowerCase() === "x";
          firstRaw = firstRaw.slice(taskMatch[0].length);
          firstStart += taskMatch[0].length;
        }
        const itemLines: SourceLine[] = [
          { lineNum: cur.lineNum, start: firstStart, end: cur.end, raw: firstRaw },
        ];
        let itemEndOffset = cur.end;
        i++;

        while (i < lines.length) {
          const next = lines[i]!;
          if (BLANK_RE.test(next.raw)) {
            let k = i + 1;
            while (k < lines.length && BLANK_RE.test(lines[k]!.raw)) k++;
            if (k < lines.length && indentCols(lines[k]!.raw) >= contentIndent) {
              while (i < k) {
                itemLines.push(lines[i]!);
                i++;
              }
              continue;
            }
            // Blank line between two list items of same list: end this item, keep loop going.
            if (k < lines.length && LIST_ITEM_RE.test(lines[k]!.raw)) {
              i = k;
            }
            break;
          }
          if (indentCols(next.raw) >= contentIndent) {
            itemLines.push(stripIndent(next, contentIndent));
            itemEndOffset = next.end;
            i++;
            continue;
          }
          if (
            LIST_ITEM_RE.test(next.raw) ||
            ATX_RE.test(next.raw) ||
            THEMATIC_RE.test(next.raw) ||
            FENCE_OPEN_RE.test(next.raw) ||
            QUOTE_RE.test(next.raw) ||
            HTML_BLOCK_OPEN.test(next.raw) ||
            FOOTNOTE_DEF_RE.test(next.raw)
          ) {
            break;
          }
          // Lazy continuation of list item paragraph.
          itemLines.push(next);
          itemEndOffset = next.end;
          i++;
        }

        items.push({
          type: "listItem",
          ...(checked !== undefined ? { checked } : {}),
          children: parseBlocks(itemLines, ctx, depth + 1),
          position: pos(ctx.lineStarts, itemStartOffset, itemEndOffset),
        });
        listEndOffset = itemEndOffset;
      }

      out.push({
        type: "list",
        ordered,
        children: items,
        position: pos(ctx.lineStarts, listStartOffset, listEndOffset),
      });
      continue;
    }

    // 12. GFM table (header + delimiter row + body rows).
    if (line.raw.includes("|") && i + 1 < lines.length && TABLE_DELIM_RE.test(lines[i + 1]!.raw)) {
      const align = parseTableAlignment(lines[i + 1]!.raw);
      const tableStartOffset = line.start;
      const rows: LiteTableRow[] = [];
      const buildRow = (rowLine: SourceLine): LiteTableRow => {
        const rawCells = splitTableRowCells(rowLine, ctx);
        const cells: LiteTableCell[] = rawCells.map((cell) => ({
          type: "tableCell",
          children:
            cell.raw.length > 0
              ? parseInlines(cell.raw, (idx) => cell.start + idx, ctx, false)
              : [],
          position: pos(ctx.lineStarts, cell.start, cell.end),
        }));
        return {
          type: "tableRow",
          children: cells,
          position: pos(ctx.lineStarts, rowLine.start, rowLine.end),
        };
      };
      rows.push(buildRow(line));
      let tableEndOffset = lines[i + 1]!.end;
      i += 2;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (
          BLANK_RE.test(cur.raw) ||
          ATX_RE.test(cur.raw) ||
          THEMATIC_RE.test(cur.raw) ||
          FENCE_OPEN_RE.test(cur.raw) ||
          QUOTE_RE.test(cur.raw) ||
          LIST_ITEM_RE.test(cur.raw) ||
          HTML_BLOCK_OPEN.test(cur.raw) ||
          FOOTNOTE_DEF_RE.test(cur.raw)
        ) {
          break;
        }
        rows.push(buildRow(cur));
        tableEndOffset = cur.end;
        i++;
      }
      out.push({
        type: "table",
        align,
        children: rows,
        position: pos(ctx.lineStarts, tableStartOffset, tableEndOffset),
      });
      continue;
    }

    // 13. Paragraph (or setext heading if followed by `===` / `---`).
    const paraLines: SourceLine[] = [line];
    i++;
    let setextDepth: number | null = null;
    let setextEndOffset = line.end;
    while (i < lines.length) {
      const next = lines[i]!;
      if (SETEXT_RE.test(next.raw)) {
        setextDepth = next.raw.trim()[0] === "=" ? 1 : 2;
        setextEndOffset = next.end;
        i++;
        break;
      }
      if (
        BLANK_RE.test(next.raw) ||
        ATX_RE.test(next.raw) ||
        THEMATIC_RE.test(next.raw) ||
        FENCE_OPEN_RE.test(next.raw) ||
        QUOTE_RE.test(next.raw) ||
        HTML_BLOCK_OPEN.test(next.raw) ||
        HTML_COMMENT_OPEN.test(next.raw) ||
        FOOTNOTE_DEF_RE.test(next.raw) ||
        (ctx.math && /^ {0,3}(\$\$|\\\[)[ \t]*$/.test(next.raw)) ||
        (next.raw.includes("::artifact-template") && parseCodexArtifactTemplateLine(next.raw) !== null)
      ) {
        break;
      }
      const lm = LIST_ITEM_RE.exec(next.raw);
      if (lm) {
        const isOrdered = lm[3] !== undefined;
        const afterMarker = next.raw.slice(lm[0].length);
        if (!BLANK_RE.test(afterMarker) && (!isOrdered || lm[3] === "1")) {
          break;
        }
      }
      paraLines.push(next);
      i++;
    }

    const { joined, toSourceOffset } = joinParagraphLines(paraLines);
    const children = parseInlines(joined, toSourceOffset, ctx, false);
    const paraStart = paraLines[0]!.start;
    const paraEnd = setextDepth !== null ? setextEndOffset : paraLines[paraLines.length - 1]!.end;
    if (setextDepth !== null) {
      out.push({
        type: "heading",
        depth: setextDepth,
        children,
        position: pos(ctx.lineStarts, paraStart, paraEnd),
      });
    } else {
      out.push({
        type: "paragraph",
        children,
        position: pos(ctx.lineStarts, paraStart, paraEnd),
      });
    }
  }

  return out;
}

function joinParagraphLines(paraLines: readonly SourceLine[]): {
  joined: string;
  toSourceOffset: (localIdx: number) => number;
} {
  if (paraLines.length === 1) {
    const only = paraLines[0]!;
    const leadTrim = only.raw.length - only.raw.trimStart().length;
    const base = only.start + leadTrim;
    return {
      joined: only.raw.slice(leadTrim),
      toSourceOffset: (idx) => base + idx,
    };
  }
  const segs: Array<{ localStart: number; localEnd: number; sourceStart: number }> = [];
  let joined = "";
  for (let k = 0; k < paraLines.length; k++) {
    const line = paraLines[k]!;
    const leadTrim = line.raw.length - line.raw.trimStart().length;
    if (k > 0) joined += "\n";
    const localStart = joined.length;
    joined += line.raw.slice(leadTrim);
    segs.push({
      localStart,
      localEnd: joined.length,
      sourceStart: line.start + leadTrim,
    });
  }
  const toSourceOffset = (localIdx: number): number => {
    for (const seg of segs) {
      if (localIdx <= seg.localEnd) {
        return seg.sourceStart + (localIdx - seg.localStart);
      }
    }
    const last = segs[segs.length - 1]!;
    return last.sourceStart + (last.localEnd - last.localStart);
  };
  return { joined, toSourceOffset };
}

function findClosingTicks(text: string, from: number, len: number): number {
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
      let te = i + 1;
      while (te < text.length && text[te] === "`") te++;
      const c = findClosingTicks(text, te, te - i);
      i = c !== -1 ? c : te;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function parseLinkDest(text: string, start: number): { url: string; end: number } | null {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) i++;
  if (i >= text.length) return null;
  if (text[i] === ")") return { url: "", end: i + 1 };

  let rawUrl = "";
  if (text[i] === "<") {
    i++;
    const s = i;
    while (i < text.length && text[i] !== ">" && text[i] !== "\n") {
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (text[i] === "<") return null;
      i++;
    }
    if (text[i] !== ">") return null;
    rawUrl = text.slice(s, i);
    i++;
  } else {
    const s = i;
    let parens = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length && isAsciiPunctuation(text[i + 1])) {
        i += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n" || ch.charCodeAt(0) < 0x20) break;
      if (ch === "(") parens++;
      else if (ch === ")") {
        if (parens === 0) break;
        parens--;
      }
      i++;
    }
    rawUrl = text.slice(s, i);
  }

  let j = i;
  while (j < text.length && (text[j] === " " || text[j] === "\t" || text[j] === "\n")) j++;
  if (text[j] === ")") return { url: decodeWindowsPathDestination(rawUrl), end: j + 1 };
  if (j > i && (text[j] === '"' || text[j] === "'" || text[j] === "(")) {
    const closeCh = text[j] === "(" ? ")" : text[j]!;
    j++;
    while (j < text.length && text[j] !== closeCh) {
      if (text[j] === "\\" && j + 1 < text.length) {
        j += 2;
        continue;
      }
      j++;
    }
    if (text[j] !== closeCh) return null;
    j++;
    while (j < text.length && (text[j] === " " || text[j] === "\t" || text[j] === "\n")) j++;
    if (text[j] === ")") return { url: decodeWindowsPathDestination(rawUrl), end: j + 1 };
  }
  return null;
}

const INLINE_HTML_RE =
  /^(?:<!--[\s\S]*?-->|<[A-Za-z][A-Za-z0-9-]*(?:[ \t\r\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t\r\n]*=[ \t\r\n]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t\r\n]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t\r\n]*>)/;
const AUTOLINK_ANGLE_RE = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/;
const BARE_URL_RE = /^(?:https?:\/\/|www\.)[^\s<]+/i;
const ENTITY_RE = /^&(?:#(?:\d{1,7}|[xX][0-9a-fA-F]{1,6})|[a-zA-Z][a-zA-Z0-9]{1,31});/;

function parseInlines(
  text: string,
  toSourceOffset: (localIdx: number) => number,
  ctx: ParseContext,
  insideLink: boolean,
  depth = 0,
): LiteContent[] {
  if (depth >= MAX_PARSE_DEPTH) {
    return text.length > 0
      ? [{ type: "text", value: text, position: pos(ctx.lineStarts, toSourceOffset(0), toSourceOffset(text.length)) }]
      : [];
  }
  const nodes: LiteContent[] = [];
  let textBuf = "";
  let textStart = -1;
  let textEnd = -1;
  let escapedColonInWord = false;
  // Miss frontiers for O(N) worst-case behavior on repeated unclosed delimiters.
  const noTickLen = new Set<number>();
  let noBracket = false;
  const noMarker = new Set<string>();

  const flushText = () => {
    if (textBuf.length > 0) {
      nodes.push({
        type: "text",
        value: textBuf,
        position: pos(ctx.lineStarts, textStart, textEnd),
      });
      textBuf = "";
      textStart = -1;
      textEnd = -1;
    }
  };

  const pushText = (chunk: string, srcStart: number, srcEnd: number) => {
    if (textBuf.length === 0) textStart = srcStart;
    textBuf += chunk;
    textEnd = srcEnd;
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const srcAt = toSourceOffset(i);

    // 1. Precomputed inline math range at this exact source offset.
    if (ctx.math) {
      const mathRange = ctx.mathByStart.get(srcAt);
      if (mathRange && mathRange.end <= toSourceOffset(text.length)) {
        let j = i;
        while (j < text.length && toSourceOffset(j) < mathRange.end) j++;
        if (toSourceOffset(j) === mathRange.end) {
          flushText();
          nodes.push({
            type: "inlineMath",
            value: mathRange.tex,
            position: pos(ctx.lineStarts, mathRange.start, mathRange.end),
          });
          i = j;
          continue;
        }
      }
    }

    // 2. Hard line break (`  \n` or `\\\n`).
    if (ch === "\\" && text[i + 1] === "\n") {
      flushText();
      nodes.push({ type: "break", position: pos(ctx.lineStarts, srcAt, toSourceOffset(i + 2)) });
      i += 2;
      continue;
    }
    if (ch === " " && text[i + 1] === " ") {
      let sp = i + 2;
      while (sp < text.length && text[sp] === " ") sp++;
      if (text[sp] === "\n") {
        flushText();
        nodes.push({ type: "break", position: pos(ctx.lineStarts, srcAt, toSourceOffset(sp + 1)) });
        i = sp + 1;
        continue;
      }
    }

    // 3. Backslash escape (preserving Windows drive paths!).
    if (ch === "\\" && i + 1 < text.length && isAsciiPunctuation(text[i + 1])) {
      const nextCh = text[i + 1]!;
      const srcNextEnd = toSourceOffset(i + 2);
      if (nextCh === ":") {
        escapedColonInWord = true;
        pushText(":", srcAt, srcNextEnd);
      } else if (!escapedColonInWord && isWindowsPathEscapePrefix(textBuf)) {
        pushText(`\\${nextCh}`, srcAt, srcNextEnd);
      } else {
        pushText(nextCh, srcAt, srcNextEnd);
      }
      i += 2;
      continue;
    }

    if (/\s/.test(ch)) {
      escapedColonInWord = false;
    }

    // 4. Inline code span.
    if (ch === "`") {
      let tickEnd = i + 1;
      while (tickEnd < text.length && text[tickEnd] === "`") tickEnd++;
      const tickLen = tickEnd - i;
      const close = noTickLen.has(tickLen) ? -1 : findClosingTicks(text, tickEnd, tickLen);
      if (close !== -1) {
        flushText();
        let code = text.slice(tickEnd, close - tickLen).replace(/\n/g, " ");
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        nodes.push({
          type: "inlineCode",
          value: code,
          position: pos(ctx.lineStarts, srcAt, toSourceOffset(close)),
        });
        i = close;
        continue;
      }
      noTickLen.add(tickLen);
      pushText(text.slice(i, tickEnd), srcAt, toSourceOffset(tickEnd));
      i = tickEnd;
      continue;
    }

    // 5. Codex inline directives (`:codex-file-citation`, `:codex-followup`).
    if (ch === ":" && text[i + 1] === "c") {
      const directive = parseCodexInlineDirectiveAt(text, i);
      if (directive) {
        const endSrc = toSourceOffset(directive.end);
        if (directive.kind === "file-citation" && !insideLink) {
          flushText();
          nodes.push({
            type: "link",
            url: directive.citation.href,
            children: [{ type: "text", value: directive.citation.label }],
            position: pos(ctx.lineStarts, srcAt, endSrc),
            data: { codexFileCitationMarkdown: directive.markdown },
          });
          i = directive.end;
          continue;
        }
        if (directive.kind === "followup") {
          flushText();
          const labelBase = directive.labelStart;
          nodes.push({
            type: "codexFollowUp",
            children: parseInlines(
              directive.label,
              (idx) => toSourceOffset(labelBase + idx),
              ctx,
              insideLink,
            ),
            position: pos(ctx.lineStarts, srcAt, endSrc),
            data: { codexFollowUp: true, hName: "span" },
          });
          i = directive.end;
          continue;
        }
      }
    }

    // 6. Image `![alt](dest)` or `![alt][ref]`.
    if (ch === "!" && text[i + 1] === "[" && !noBracket) {
      const closeBracket = findMatchingBracket(text, i + 1);
      if (closeBracket === -1) {
        noBracket = true;
      } else {
        const alt = text.slice(i + 2, closeBracket);
        if (text[closeBracket + 1] === "(") {
          const dest = parseLinkDest(text, closeBracket + 2);
          if (dest) {
            flushText();
            nodes.push({
              type: "image",
              url: dest.url,
              alt,
              position: pos(ctx.lineStarts, srcAt, toSourceOffset(dest.end)),
            });
            i = dest.end;
            continue;
          }
        } else if (text[closeBracket + 1] === "[") {
          const refClose = text.indexOf("]", closeBracket + 2);
          if (refClose !== -1) {
            const refId = normalizeIdentifier(
              text.slice(closeBracket + 2, refClose) || alt,
            );
            if (ctx.definitions.has(refId)) {
              flushText();
              nodes.push({
                type: "imageReference",
                identifier: refId,
                position: pos(ctx.lineStarts, srcAt, toSourceOffset(refClose + 1)),
              });
              i = refClose + 1;
              continue;
            }
          }
        }
      }
    }

    // 7. Footnote reference `[^id]` or Link `[label](dest)` / `[label][ref]` / `[label]`.
    if (ch === "[") {
      // Footnote reference `[^id]`
      if (text[i + 1] === "^") {
        const fnRefMatch = /^\[\^((?:[^ \t\n\r\\[\]]|\\[^\r\n])+)\]/.exec(text.slice(i));
        if (fnRefMatch && text[i + fnRefMatch[0].length] !== ":") {
          flushText();
          nodes.push({
            type: "footnoteReference",
            identifier: normalizeIdentifier(fnRefMatch[1]!),
            position: pos(ctx.lineStarts, srcAt, toSourceOffset(i + fnRefMatch[0].length)),
          });
          i += fnRefMatch[0].length;
          continue;
        }
      }

      if (!insideLink && !noBracket) {
        const closeBracket = findMatchingBracket(text, i);
        if (closeBracket === -1) {
          noBracket = true;
        } else {
          const label = text.slice(i + 1, closeBracket);
          const labelBase = i + 1;
          if (text[closeBracket + 1] === "(") {
            const dest = parseLinkDest(text, closeBracket + 2);
            if (dest) {
              flushText();
              nodes.push({
                type: "link",
                url: dest.url,
                children: parseInlines(
                  label,
                  (idx) => toSourceOffset(labelBase + idx),
                  ctx,
                  true,
                  depth + 1,
                ),
                position: pos(ctx.lineStarts, srcAt, toSourceOffset(dest.end)),
              });
              i = dest.end;
              continue;
            }
          } else if (text[closeBracket + 1] === "[") {
            const refClose = text.indexOf("]", closeBracket + 2);
            if (refClose !== -1) {
              const refRaw = text.slice(closeBracket + 2, refClose);
              const refId = normalizeIdentifier(refRaw.length > 0 ? refRaw : label);
              if (ctx.definitions.has(refId)) {
                flushText();
                nodes.push({
                  type: "linkReference",
                  identifier: refId,
                  children: parseInlines(
                    label,
                    (idx) => toSourceOffset(labelBase + idx),
                    ctx,
                    true,
                  ),
                  position: pos(ctx.lineStarts, srcAt, toSourceOffset(refClose + 1)),
                });
                i = refClose + 1;
                continue;
              }
            }
          } else {
            const refId = normalizeIdentifier(label);
            if (ctx.definitions.has(refId)) {
              flushText();
              nodes.push({
                type: "linkReference",
                identifier: refId,
                children: parseInlines(
                  label,
                  (idx) => toSourceOffset(labelBase + idx),
                  ctx,
                  true,
                ),
                position: pos(ctx.lineStarts, srcAt, toSourceOffset(closeBracket + 1)),
              });
              i = closeBracket + 1;
              continue;
            }
          }
        }
      }
    }

    // 8. Angle-bracket autolink or inline HTML tag/comment.
    if (ch === "<") {
      const rest = text.slice(i);
      const autoMatch = AUTOLINK_ANGLE_RE.exec(rest);
      if (autoMatch && !insideLink) {
        flushText();
        const inner = autoMatch[1]!;
        const url = inner.includes(":") ? inner : `mailto:${inner}`;
        const endIdx = i + autoMatch[0].length;
        nodes.push({
          type: "link",
          url,
          children: [
            {
              type: "text",
              value: inner,
              position: pos(ctx.lineStarts, toSourceOffset(i + 1), toSourceOffset(endIdx - 1)),
            },
          ],
          position: pos(ctx.lineStarts, srcAt, toSourceOffset(endIdx)),
        });
        i = endIdx;
        continue;
      }
      const htmlMatch = INLINE_HTML_RE.exec(rest);
      if (htmlMatch) {
        flushText();
        const endIdx = i + htmlMatch[0].length;
        nodes.push({
          type: "html",
          value: htmlMatch[0],
          position: pos(ctx.lineStarts, srcAt, toSourceOffset(endIdx)),
        });
        i = endIdx;
        continue;
      }
    }

    // 9. Bare GFM URL autolink (`https://...`, `http://...`, `www....`), stopping at script punctuation.
    if (
      !insideLink &&
      (ch === "h" || ch === "H" || ch === "w" || ch === "W") &&
      (i === 0 || /[\s(*_~[「『（【《〈"']|[^\x00-\x7f]/.test(text[i - 1]!))
    ) {
      const bareMatch = BARE_URL_RE.exec(text.slice(i));
      if (bareMatch) {
        const len = autolinkLengthAtScriptPunctuation(bareMatch[0]);
        if (len > 4) {
          flushText();
          const label = bareMatch[0].slice(0, len);
          const url = /^www\./i.test(label) ? `http://${label}` : label;
          const endIdx = i + len;
          nodes.push({
            type: "link",
            url,
            children: [
              {
                type: "text",
                value: label,
                position: pos(ctx.lineStarts, srcAt, toSourceOffset(endIdx)),
              },
            ],
            position: pos(ctx.lineStarts, srcAt, toSourceOffset(endIdx)),
          });
          i = endIdx;
          continue;
        }
      }
    }

    // 10. Strikethrough `~~...~~` or `~...~`.
    if (ch === "~" && text[i + 1] === "~" && !noMarker.has("~~")) {
      const close = text.indexOf("~~", i + 2);
      if (close === -1) {
        noMarker.add("~~");
      } else if (close > i + 2 && !/\s/.test(text[i + 2]!) && !/\s/.test(text[close - 1]!)) {
        flushText();
        const innerBase = i + 2;
        nodes.push({
          type: "delete",
          children: parseInlines(
            text.slice(innerBase, close),
            (idx) => toSourceOffset(innerBase + idx),
            ctx,
            insideLink,
            depth + 1,
          ),
          position: pos(ctx.lineStarts, srcAt, toSourceOffset(close + 2)),
        });
        i = close + 2;
        continue;
      }
    }

    // 11. Strong (`**...**`, `__...__`) and emphasis (`*...*`, `_..._`).
    if (ch === "*" || ch === "_") {
      const isDouble = text[i + 1] === ch;
      const markerLen = isDouble ? 2 : 1;
      const marker = isDouble ? ch + ch : ch;
      const prevChar = i > 0 ? text[i - 1] : undefined;
      const nextChar = text[i + markerLen];
      const canOpen =
        !noMarker.has(marker) &&
        nextChar !== undefined &&
        !/\s/.test(nextChar) &&
        (ch === "*" || prevChar === undefined || !/[\p{L}\p{N}]/u.test(prevChar));
      if (canOpen) {
        let searchFrom = i + markerLen;
        let close = -1;
        while (searchFrom < text.length) {
          const idx = text.indexOf(marker, searchFrom);
          if (idx === -1) break;
          if (idx > i + markerLen && text[idx - 1] !== "\\" && !/\s/.test(text[idx - 1]!)) {
            const afterClose = text[idx + markerLen];
            const canClose =
              ch === "*" || afterClose === undefined || !/[\p{L}\p{N}]/u.test(afterClose);
            if (canClose) {
              close = idx;
              break;
            }
          }
          searchFrom = idx + 1;
        }
        if (close === -1) {
          noMarker.add(marker);
        } else {
          flushText();
          const innerBase = i + markerLen;
          nodes.push({
            type: isDouble ? "strong" : "emphasis",
            children: parseInlines(
              text.slice(innerBase, close),
              (idx) => toSourceOffset(innerBase + idx),
              ctx,
              insideLink,
              depth + 1,
            ),
            position: pos(ctx.lineStarts, srcAt, toSourceOffset(close + markerLen)),
          });
          i = close + markerLen;
          continue;
        }
      }
    }

    // 12. HTML character reference.
    if (ch === "&") {
      const ent = ENTITY_RE.exec(text.slice(i));
      if (ent) {
        const decoded = decodeMarkdownString(ent[0]);
        pushText(decoded, srcAt, toSourceOffset(i + ent[0].length));
        i += ent[0].length;
        continue;
      }
    }

    pushText(ch, srcAt, toSourceOffset(i + 1));
    i++;
  }

  flushText();
  return nodes;
}

/**
 * Zero-dependency CommonMark/GFM+Math+Codex+Alerts AST parser for `readAloud` and shared utilities.
 */
export function parseMarkdownLite(
  source: string,
  options: { readonly math?: boolean } = {},
): LiteRoot {
  const math = options.math === true;
  const lineStarts = buildLineStarts(source);
  const lines = splitSourceLines(source);
  const mathByStart = new Map<number, MarkdownMathRange>();
  if (math) {
    for (const range of markdownMathRanges(source)) {
      mathByStart.set(range.start, range);
    }
  }
  const definitions = new Map<string, string>();
  // Pre-collect top-level & quoted link definitions (skipping fenced code blocks) so forward references resolve.
  let openFenceChar = "";
  let openFenceLen = 0;
  for (const line of lines) {
    const stripped = line.raw.replace(/^(?: {0,3}> ?)+/, "");
    if (openFenceChar !== "") {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(stripped);
      if (closeMatch && closeMatch[1]![0] === openFenceChar && closeMatch[1]!.length >= openFenceLen) {
        openFenceChar = "";
        openFenceLen = 0;
      }
      continue;
    }
    const fenceOpen = FENCE_OPEN_RE.exec(stripped);
    if (fenceOpen) {
      openFenceChar = fenceOpen[1]![0]!;
      openFenceLen = fenceOpen[1]!.length;
      continue;
    }
    const m = LINK_DEF_RE.exec(stripped);
    if (m) {
      const id = normalizeIdentifier(m[1]!);
      if (!definitions.has(id)) {
        definitions.set(id, decodeWindowsPathDestination(m[2] ?? m[3] ?? ""));
      }
    }
  }

  const ctx: ParseContext = { source, lineStarts, math, mathByStart, definitions };
  const tree: LiteRoot = {
    type: "root",
    children: parseBlocks(lines, ctx),
    position: pos(lineStarts, 0, source.length),
  };
  remarkGithubAlerts()(tree, source);
  return tree;
}

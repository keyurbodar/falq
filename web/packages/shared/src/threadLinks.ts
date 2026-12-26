import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { decodeMarkdownString } from "./markdownDecode.ts";

import { appUrl, DEFAULT_HOSTED_APP_URL, resolveAppOrigin } from "./connectAuth.ts";
import { UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";
import { parseUrl } from "./url.ts";

export const THREAD_LINK_PROTOCOL = "t3-thread";
const V1_PREFIX = `${THREAD_LINK_PROTOCOL}://v1/`;
const V2_PREFIX = `${THREAD_LINK_PROTOCOL}://v2/`;
// Messages hold links copied from this page's own app as well as from T3's hosted one.
const HOSTED_PREFIXES = [...new Set([DEFAULT_HOSTED_APP_URL, resolveAppOrigin()])]
  .filter((origin) => origin !== "")
  .map((origin) => `${origin}/threads/`);
const hostedPrefixOf = (href: string) => HOSTED_PREFIXES.find((prefix) => href.startsWith(prefix));
const HOSTED_SEGMENT = "[A-Za-z0-9_%-]+(?:\\.+[A-Za-z0-9_%-]+)*";
const HOSTED_LINK = `(?:${HOSTED_PREFIXES.map((prefix) => prefix.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("|")})${HOSTED_SEGMENT}/${HOSTED_SEGMENT}`;
const THREAD_HREF = String.raw`t3-thread:\/\/v[12]\/`;
// Unescaped brackets end a label, so consecutive unclosed brackets cannot restart a long scan.
// Code spans and autolinks bind tighter than brackets, so a label holding ` or < is left to the parser.
const LABEL = String.raw`(?:\\[^\n]|[^\\[\]\n<\`])*`;
const FLAT_LABEL = new RegExp(`^${LABEL}$`);
const LIST_MARKERS = String.raw`(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*`;
const QUOTE_PREFIX = new RegExp(String.raw`^([ \t]*${LIST_MARKERS})(>(?:[ \t]*>)+)`, "gm");
// Move inter-marker spacing before the quote so fence depth matches and offsets stay intact. A label
// may span \r or U+2028, which multiline `^` follows, so labels and output are read from the original.
const threadLinkSource = (markdown: string) =>
  markdown.replace(QUOTE_PREFIX, (_source, indent: string, quote: string) => {
    const markers = quote.replace(/[ \t]/g, "");
    return indent + " ".repeat(quote.length - markers.length) + markers;
  });
// CommonMark fences start on their own line (optional blockquotes, indentation, or list markers)
// and close on a line with at least as many of the same marker; backtick info strings hold no `.
// Quote markers are compared from the first `>`, so lines may indent them differently.
// Space after the markers is matched only after a `>`: two adjacent `[ \t]*` backtrack quadratically.
const AFTER_QUOTE = String.raw`(?:(?<=>)[ \t]*)?`;
const OPENER_LIST_MARKERS = String.raw`(?:(?:[-*+]|\d{1,9}[.)])[ \t]{1,4}(?![ \t]))*`;
const fencedCode = (char: "`" | "~", name: string) => {
  const bq = `${name}Bq`;
  const info = char === "`" ? "[^`\\r\\n]*" : "[^\\r\\n]*";
  const closer = String.raw`[ \t]*\k<${bq}>${AFTER_QUOTE}\k<${name}>${char}*(?!${char})[ \t]*\r?$`;
  return String.raw`^[ \t]*${OPENER_LIST_MARKERS}(?<${bq}>(?:>(?:[ \t]*>)*)?)(?:(?<=>)[ \t]{0,4}(?![ \t])${OPENER_LIST_MARKERS})?(?<${name}>${char}{3,}(?!${char}))${info}(?=\r?$)(?:(?:\r\n?|\n)(?!${closer})[ \t]*\k<${bq}>[^\r\n]*)*(?:(?:\r\n?|\n)${closer})?`;
};
// A code span may wrap lines until its paragraph ends: a blank line, heading, list item, fence, rule,
// setext underline, or deeper blockquote.
const SPAN_BREAK_LINE =
  /[ \t>]*(?:\r?$|#{1,6}(?:[ \t]|\r?$)|(?:[-*+]|\d{1,9}[.)])[ \t]|`{3,}[^`\r\n]*\r?$|~{3,})/my;
const LINE_PREFIX = /([ \t]*)(>|(?:[-*+]|\d{1,9}[.)])[ \t]+)?/y;
const THEMATIC_BREAK = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/;
const SETEXT_UNDERLINE = /^(?:-+|=+)[ \t]*\r?$/;
// Earlier alternatives claim text so later ones cannot match inside it: an escaped character opens
// nothing, code is literal, and a link to anywhere else keeps a thread URL in its label or href.
const ESCAPED_CHARACTER = String.raw`\\[!-/:-@[-\`{-~]`;
const LABEL_MARKER = new RegExp(String.raw`${ESCAPED_CHARACTER}|[[\]\n<\`]`, "g");
// A labeled link's destination may be angle-bracketed, as CommonMark allows: [label](<href>).
const DESTINATION_PADDING = String.raw`[ \t]*(?:(?:\r\n?|\n)[ \t]*)?`;
const DESTINATION_END = String.raw`${DESTINATION_PADDING}\)`;
const PADDED_DESTINATION_END = new RegExp(`^${DESTINATION_END}`);
const THREAD_DESTINATION = String.raw`(?:(?:<(?<angleHref>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>|(?<href>${HOSTED_LINK}))${DESTINATION_END}|(?<customHref>${THREAD_HREF}))`;
const TITLE_BREAK = String.raw`(?:\r\n?|\n)(?![ \t]*(?:\r|\n))`;
const titleChars = (forbidden: string) =>
  String.raw`(?:\\(?:[^\r\n]|(?=\r|\n))|[^${forbidden}\\\r\n]|${TITLE_BREAK})*`;
const LINK_TITLE = String.raw`(?:"${titleChars('"')}"|'${titleChars("'")}'|\(${titleChars("()")}\))`;
const TITLE_SEPARATOR = String.raw`(?=[ \t\r\n])${DESTINATION_PADDING}`;
const LINK_TITLE_END = new RegExp(`^${TITLE_SEPARATOR}${LINK_TITLE}${DESTINATION_END}`);
// GFM autolinks drop these after a URL, so a `?` followed only by them ends a sentence.
const TRAILING_PUNCTUATION = String.raw`?!.,:;*_~'")`;
const LINK_PATTERNS = [
  String.raw`\[(?<label>${LABEL})\]\(${DESTINATION_PADDING}${THREAD_DESTINATION}`,
  // A bare destination is read by readDestination, which balances nested parentheses and escapes.
  String.raw`\[${LABEL}\]\((?:${DESTINATION_PADDING}(?:<[^<>\r\n]*>(?:${TITLE_SEPARATOR}${LINK_TITLE})?${DESTINATION_END}|${LINK_TITLE}${DESTINATION_END}|(?<siteHref>(?=[^\s)])))|${DESTINATION_END})`,
  String.raw`<(?<autolink>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>`,
  // After a URL character the hosted link is part of a longer URL, such as a redirect target. Before
  // one, even past trailing punctuation or an entity GFM drops, the URL runs on past the thread ID.
  String.raw`(?<![A-Za-z0-9%/?#=&@+-])(?<bare>${HOSTED_LINK})(?!(?:[${TRAILING_PUNCTUATION}]|&[A-Za-z]+;)*(?:[\w%/#+=@$-]|&(?![A-Za-z]+;)))`,
].join("|");
const THREAD_LINK = new RegExp(`${ESCAPED_CHARACTER}|${LINK_PATTERNS}`, "gm");
const THREAD_LINK_OUTSIDE_CODE = new RegExp(
  [
    ESCAPED_CHARACTER,
    fencedCode("`", "bt"),
    fencedCode("~", "tl"),
    String.raw`(?<spanTicks>\`+)`,
    LINK_PATTERNS,
  ].join("|"),
  "gm",
);

function codeSpanLines(markdown: string) {
  const lines: Array<{ start: number; depth: number; breaksSpan: boolean }> = [];
  const listIndents: number[] = [];
  let paragraphDepth: number | undefined;
  let start = 0;
  const endings = /\r\n?|\n/g;
  while (start < markdown.length) {
    const ending = endings.exec(markdown);
    const line = markdown.slice(start, ending?.index);
    let offset = 0;
    let depth = 0;
    let hasList = false;
    let listOffset = 0;
    while (offset < line.length) {
      LINE_PREFIX.lastIndex = offset;
      const prefix = LINE_PREFIX.exec(line);
      if (prefix === null) break;
      const indent = prefix[1]!.replace(/\t/g, "    ").length;
      if (
        listOffset === 0 &&
        paragraphDepth === undefined &&
        indent < (listIndents[depth] ?? 0) &&
        line.trim()
      ) {
        listIndents.length = depth;
      }
      const containerIndent = listIndents[depth] ?? 0;
      const continuedIndent = indent >= containerIndent ? containerIndent : 0;
      if (prefix[2] === undefined || indent - continuedIndent > 3) break;
      offset = LINE_PREFIX.lastIndex;
      if (prefix[2] === ">") {
        depth++;
        listOffset = 0;
        if (line[offset] === " " || line[offset] === "\t") offset++;
      } else {
        listOffset += indent + prefix[2]!.replace(/\t/g, "    ").length;
        listIndents[depth] = listOffset;
        hasList = true;
      }
    }
    const content = line.slice(offset);
    const text = content.trimStart();
    const indent = content.slice(0, content.length - text.length).replace(/\t/g, "    ").length;
    const containerIndent = hasList ? 0 : (listIndents[depth] ?? 0);
    const lazy = indent < containerIndent || depth < (paragraphDepth ?? 0);
    // Rules and setext underlines end a paragraph unless indented as code; a lazy line is never an underline.
    const breaksSpan =
      !hasList &&
      (lazy ? indent : indent - containerIndent) <= 3 &&
      (THEMATIC_BREAK.test(text) ||
        (paragraphDepth !== undefined && !lazy && SETEXT_UNDERLINE.test(text)));
    const endsParagraph =
      breaksSpan ||
      /^(?:[ \t\r]*$|[ \t]*#{1,6}(?:[ \t]|$)|[ \t]*`{3,}[^`]*$|[ \t]*~{3,})/.test(content);
    const effectiveDepth = endsParagraph || hasList ? depth : Math.max(depth, paragraphDepth ?? 0);
    lines.push({ start, depth: effectiveDepth, breaksSpan });
    paragraphDepth = endsParagraph ? undefined : effectiveDepth;
    start = ending ? endings.lastIndex : markdown.length;
  }
  return lines;
}

function findCodeSpanEnd(
  markdown: string,
  openIndex: number,
  tickCount: number,
  lines: ReturnType<typeof codeSpanLines>,
  lineIndex: number,
): number {
  const openDepth = lines[lineIndex]!.depth;
  for (let i = openIndex + tickCount; i < markdown.length; i++) {
    if (markdown[i] === "`") {
      let runEnd = i + 1;
      while (markdown[runEnd] === "`") runEnd++;
      if (runEnd - i === tickCount) return runEnd;
      i = runEnd - 1;
    } else if (i + 1 === lines[lineIndex + 1]?.start) {
      lineIndex++;
      SPAN_BREAK_LINE.lastIndex = i + 1;
      const line = lines[lineIndex]!;
      if (SPAN_BREAK_LINE.test(markdown) || line.breaksSpan || line.depth > openDepth) return -1;
    }
  }
  return -1;
}

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

/** A v1 link names no environment; the message's own, or a unique match, stands in. */
export interface ThreadLink {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly hosted?: boolean;
}

// Escapes even URL-safe punctuation, so a sentence's closing period never reads as part of an id.
const hostedSegment = (id: string) =>
  encodeURIComponent(id).replace(
    /[.!~*'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Opens the thread in the app at `origin`, by default the one this page is; see `resolveAppOrigin`. */
export function hostedThreadLink(ref: ScopedThreadRef, origin?: string): string {
  return appUrl(
    `/threads/${hostedSegment(ref.environmentId)}/${hostedSegment(ref.threadId)}`,
    origin,
  );
}

const HOSTED_PATH = new RegExp(`^(${HOSTED_SEGMENT})/(${HOSTED_SEGMENT})$`);

function parseHostedThreadLinkPath(path: string): ThreadLink | null {
  const match = HOSTED_PATH.exec(path);
  if (!match) return null;
  try {
    const environmentId = Option.getOrNull(decodeEnvironmentId(decodeURIComponent(match[1]!)));
    const threadId = Option.getOrNull(decodeThreadId(decodeURIComponent(match[2]!)));
    return environmentId === null || threadId === null
      ? null
      : { environmentId, threadId, hosted: true };
  } catch {
    return null;
  }
}

// First path segments the web app or its server serve as something other than `/$env/$thread`.
const NON_THREAD_SEGMENTS = new Set([
  "api",
  "assets",
  "attachments",
  "draft",
  "mcp",
  "oauth",
  "projects",
  "settings",
]);

function parseAppThreadLink(href: string, appOrigins: ReadonlyArray<string>): ThreadLink | null {
  const url = parseUrl(href);
  // Opaque origins all serialize as "null", so they never name an app.
  if (!url || url.origin === "null" || url.search || url.hash) return null;
  if (!appOrigins.some((origin) => parseUrl(origin)?.origin === url.origin)) return null;
  if (url.pathname.startsWith("/threads/")) {
    return parseHostedThreadLinkPath(url.pathname.slice("/threads/".length));
  }
  const path = url.pathname.slice(1);
  return NON_THREAD_SEGMENTS.has(path.slice(0, path.indexOf("/")))
    ? null
    : parseHostedThreadLinkPath(path);
}

/**
 * The ids as written. Thread ids can hold percent escapes of their own, so they are not decoded,
 * except in a hosted link, which escapes them itself. `appOrigins` are origins serving T3 Code
 * (the page's own, a self-hosted server's), whose thread routes are hosted links too.
 */
export function parseThreadLinkHref(
  href: string,
  appOrigins: ReadonlyArray<string> = [],
): ThreadLink | null {
  const hostedPrefix = hostedPrefixOf(href);
  if (hostedPrefix !== undefined) {
    return parseHostedThreadLinkPath(href.slice(hostedPrefix.length));
  }
  if (appOrigins.length > 0 && /^https?:/i.test(href)) return parseAppThreadLink(href, appOrigins);
  if (href.startsWith(V1_PREFIX)) {
    const threadId = Option.getOrNull(decodeThreadId(href.slice(V1_PREFIX.length)));
    return threadId === null ? null : { environmentId: null, threadId };
  }
  if (!href.startsWith(V2_PREFIX)) return null;
  const path = href.slice(V2_PREFIX.length);
  const slash = path.indexOf("/");
  if (slash < 0) return null;
  const environmentId = Option.getOrNull(decodeEnvironmentId(path.slice(0, slash)));
  const threadId = Option.getOrNull(decodeThreadId(path.slice(slash + 1)));
  return environmentId === null || threadId === null ? null : { environmentId, threadId };
}

function percentDecodedThreadLinkId(threadId: ThreadId): ThreadId | null {
  try {
    const decoded = decodeURIComponent(threadId);
    return decoded === threadId ? null : Option.getOrNull(decodeThreadId(decoded));
  } catch {
    return null;
  }
}

/** The threads a link can name, in its own environment or else the message's: as written, then decoded for custom-scheme links. */
export function threadLinkCandidates(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const environmentId = link.environmentId ?? messageEnvironmentId;
  const written = { environmentId, threadId: link.threadId };
  if (link.hosted) return [written];
  const decodedId = percentDecodedThreadLinkId(link.threadId);
  return decodedId === null ? [written] : [written, { environmentId, threadId: decodedId }];
}

/** A v1 link its message's environment lacks opens a unique match elsewhere; a v2 link never does. */
export function guessThreadLinkRef(
  link: ThreadLink,
  refs: ReadonlyArray<ScopedThreadRef>,
): ScopedThreadRef | null {
  if (link.environmentId !== null) return null;
  const decodedId = percentDecodedThreadLinkId(link.threadId);
  for (const threadId of decodedId === null ? [link.threadId] : [link.threadId, decodedId]) {
    let match: ScopedThreadRef | null = null;
    for (const ref of refs) {
      if (ref.threadId !== threadId) continue;
      if (match !== null) return null;
      match = ref;
    }
    if (match !== null) return match;
  }
  return null;
}

// A Markdown destination cannot hold these verbatim. v2 ids are written unescaped, so those links
// become hosted links, which escape; v1 ids may be escaped because their readers also try decoding.
const UNSAFE_HREF = /[\s<>\\\p{Cc}]/u;

function threadLinkHref({ environmentId, threadId }: ThreadLink): string {
  if (environmentId === null) {
    return V1_PREFIX + (UNSAFE_HREF.test(threadId) ? encodeURIComponent(threadId) : threadId);
  }
  // A v2 link splits at its first slash, so an environment id holding one cannot be written there.
  // Outside a web page the hosted form still needs an origin, or it would not read back.
  return environmentId.includes("/") || UNSAFE_HREF.test(environmentId + threadId)
    ? hostedThreadLink({ environmentId, threadId }, resolveAppOrigin() || DEFAULT_HOSTED_APP_URL)
    : `${V2_PREFIX}${environmentId}/${threadId}`;
}

// A label is plain text, such as a thread's title: escaped, its brackets, backslashes and inline
// markup show as written. A label already written as Markdown is read with `threadLinkLabelText`.
// Renderers keep escapes inside a drive path literally (`remarkKeepWindowsPaths`), so there
// characters are written as character references instead.
const linkLabel = (label: string | undefined) =>
  label
    ?.replace(/\s+/g, " ")
    .trim()
    .replace(/[[\]\\*_`~<&|$]/g, (character, index: number, text: string) =>
      UNFINISHED_DRIVE_PATH.test(text.slice(text.lastIndexOf(" ", index) + 1, index))
        ? `&#${character.charCodeAt(0)};`
        : `\\${character}`,
    );

const LABEL_SYNTAX = /[\\&*_`~<[]/;

function decodeInlineLabel(label: string): string {
  let out = "";
  let i = 0;
  const len = label.length;
  while (i < len) {
    const ch = label[i]!;
    // Hard line break (`\` followed by newline) becomes a space.
    if (ch === "\\" && (label[i + 1] === "\n" || label[i + 1] === "\r")) {
      out += " ";
      i += label[i + 1] === "\r" && label[i + 2] === "\n" ? 3 : 2;
      continue;
    }
    // Backslash escape of ASCII punctuation (kept literal inside a Windows drive path).
    if (ch === "\\" && i + 1 < len && /[!-/:-@[-`{-~]/.test(label[i + 1]!)) {
      const wordStart = label.lastIndexOf(" ", i) + 1;
      if (UNFINISHED_DRIVE_PATH.test(label.slice(wordStart, i))) {
        out += ch;
        i++;
      } else {
        out += label[i + 1]!;
        i += 2;
      }
      continue;
    }
    // Inline code span.
    if (ch === "`") {
      let runEnd = i + 1;
      while (label[runEnd] === "`") runEnd++;
      const tickCount = runEnd - i;
      let close = -1;
      for (let j = runEnd; j < len; j++) {
        if (label[j] === "`") {
          let endTick = j + 1;
          while (label[endTick] === "`") endTick++;
          if (endTick - j === tickCount) {
            close = j;
            break;
          }
          j = endTick - 1;
        }
      }
      if (close !== -1) {
        let code = label.slice(runEnd, close).replace(/\r\n?|\n/g, " ");
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        out += code;
        i = close + tickCount;
        continue;
      }
      out += label.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    // Embedded image `![alt](dest)` -> alt text.
    if (ch === "!" && label[i + 1] === "[") {
      let depth = 0;
      let closeBracket = -1;
      for (let j = i + 2; j < len; j++) {
        if (label[j] === "\\" && j + 1 < len) {
          j++;
          continue;
        }
        if (label[j] === "[") depth++;
        else if (label[j] === "]") {
          if (depth === 0) {
            closeBracket = j;
            break;
          }
          depth--;
        }
      }
      if (closeBracket !== -1 && label[closeBracket + 1] === "(") {
        let pDepth = 0;
        let closeParen = -1;
        for (let j = closeBracket + 2; j < len; j++) {
          if (label[j] === "\\" && j + 1 < len) {
            j++;
            continue;
          }
          if (label[j] === "(") pDepth++;
          else if (label[j] === ")") {
            if (pDepth === 0) {
              closeParen = j;
              break;
            }
            pDepth--;
          }
        }
        if (closeParen !== -1) {
          out += decodeInlineLabel(label.slice(i + 2, closeBracket));
          i = closeParen + 1;
          continue;
        }
      }
    }
    // Emphasis / strong / strikethrough (`*`, `**`, `_`, `__`, `~~`).
    if (ch === "*" || ch === "_" || (ch === "~" && label[i + 1] === "~")) {
      const prev = label[i - 1];
      let runEnd = i + 1;
      while (label[runEnd] === ch) runEnd++;
      const runLen = runEnd - i;
      const intrawordUnderscore =
        ch === "_" && prev !== undefined && /[\p{L}\p{N}]/u.test(prev);
      if (!intrawordUnderscore && runEnd < len && !/\s/.test(label[runEnd]!)) {
        const delim = ch.repeat(runLen);
        let close = -1;
        for (let j = runEnd; j <= len - runLen; j++) {
          if (label[j] === "\\" && j + 1 < len) {
            j++;
            continue;
          }
          if (label.startsWith(delim, j) && !/\s/.test(label[j - 1]!)) {
            const after = label[j + runLen];
            if (ch === "_" && after !== undefined && /[\p{L}\p{N}]/u.test(after)) continue;
            close = j;
            break;
          }
        }
        if (close !== -1) {
          out += decodeInlineLabel(label.slice(runEnd, close));
          i = close + runLen;
          continue;
        }
      }
      out += label.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    // Character reference.
    if (ch === "&") {
      const entity = /^&(?:#(?:[xX][0-9a-fA-F]+|\d+)|[a-zA-Z][a-zA-Z0-9]*);/.exec(label.slice(i));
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

/** A written label as the text a Markdown renderer shows: escapes, entities and emphasis resolved. */
export function threadLinkLabelText(label: string): string {
  if (!LABEL_SYNTAX.test(label)) return label;
  return decodeInlineLabel(label);
}

/** Without a label, an autolink: clients show the thread's current title. */
export function formatThreadLink(ref: ThreadLink, label?: string): string {
  const cleaned = linkLabel(label);
  const href = threadLinkHref(ref);
  const destination = /[()]/.test(href) ? `<${href}>` : href;
  return cleaned ? `[${cleaned}](${destination})` : `<${href}>`;
}

/** What a person copies out of T3 Code: a Markdown link that opens the thread anywhere. */
export function formatHostedThreadLink(
  ref: ScopedThreadRef,
  label: string,
  origin?: string,
): string {
  const href = hostedThreadLink(ref, origin);
  const cleaned = linkLabel(label);
  return cleaned ? `[${cleaned}](${href})` : href;
}

export function hasThreadLinks(markdown: string): boolean {
  return (
    markdown.includes(`${THREAD_LINK_PROTOCOL}://v`) ||
    HOSTED_PREFIXES.some((prefix) => markdown.includes(prefix))
  );
}

/** Every thread the markdown's links can name, so their titles are keyed reads. */
export function threadLinkRefs(
  markdown: string,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const refs = new Map<string, ScopedThreadRef>();
  replaceThreadLinks(markdown, (link) => {
    for (const ref of threadLinkCandidates(link, messageEnvironmentId)) {
      refs.set(`${ref.environmentId}/${ref.threadId}`, ref);
    }
    return undefined;
  });
  return [...refs.values()];
}

const INDENTED_CODE_LINE = /^[ \t>*+\-\d.)]*(?: {4}|\t)/m;
const FENCE_LIKE_LINE = /^[ \t>*+\-\d.)]*(?:`{3}|~{3})/m;
const LIST_ITEM_LINE = /^[ \t>]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|\r?$)/m;
const HTML_BLOCK_START_RE =
  /^ {0,3}<(?:\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\t \r\n/>]|$)|(?:pre|script|style|textarea)(?:[\t \r\n>]|$)|!--|\?|![A-Z]|!\[CDATA\[)/i;
const FENCE_OPEN_SCAN_RE = /^( {0,3})(`{3,}|~{3,})([\s\S]*)$/;
const FENCE_CLOSE_SCAN_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const LIST_PREFIX_SCAN_RE = /^( {0,3})(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
const REFERENCE_DEF_SCAN_RE = /^ {0,3}\[([^\]]+)\]:[ \t]*\S/;

function expandIndentSpaces(line: string): number {
  let spaces = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === " ") spaces += 1;
    else if (ch === "\t") spaces += 4 - (spaces % 4);
    else break;
  }
  return spaces;
}

function mayHaveComplexLabel(markdown: string) {
  if (!markdown.includes("](")) return false;
  const markers = new RegExp(LABEL_MARKER);
  let previousBracket: string | undefined;
  let complex = false;
  for (let match = markers.exec(markdown); match !== null; match = markers.exec(markdown)) {
    const marker = match[0];
    if (marker.length !== 1) continue;
    if (marker === "[" || marker === "]") {
      if (marker === previousBracket) return true;
      if (marker === "]" && markdown[markers.lastIndex] === "(") {
        if (complex) return true;
        previousBracket = undefined;
        continue;
      }
      previousBracket = marker;
    } else if (previousBracket !== undefined) {
      // Line breaks and inline HTML or code can make bracket order alone misleading.
      complex = true;
    }
  }
  return false;
}

function scanSkippedBlockAndCodeRanges(
  markdown: string,
  text: string,
): Array<{ start: number; end: number }> {
  const skipped: Array<{ start: number; end: number }> = [];
  const lines: Array<{ start: number; end: number; text: string }> = [];
  let cursor = 0;
  const endings = /\r\n?|\n/g;
  while (cursor <= markdown.length) {
    const m = endings.exec(markdown);
    const end = m ? m.index : markdown.length;
    lines.push({ start: cursor, end, text: markdown.slice(cursor, end) });
    if (!m) break;
    cursor = endings.lastIndex;
  }

  let openFence: {
    start: number;
    char: string;
    len: number;
    bqDepth: number;
    listIndent: number;
    lastEnd: number;
  } | null = null;
  let inHtmlBlock = false;
  let inParagraph = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const raw = line.text;
    const blank = /^[ \t]*$/.test(raw);

    if (openFence) {
      let pos = 0;
      let bq = 0;
      while (bq < openFence.bqDepth) {
        const m = /^ {0,3}>[ \t]?/.exec(raw.slice(pos));
        if (!m) break;
        pos += m[0].length;
        bq++;
      }
      const restAfterBq = raw.slice(pos);
      const restBlank = /^[ \t]*$/.test(restAfterBq);
      const restSpaces = expandIndentSpaces(restAfterBq);
      if (
        bq < openFence.bqDepth ||
        (!restBlank && openFence.listIndent > 0 && restSpaces < openFence.listIndent)
      ) {
        skipped.push({ start: openFence.start, end: openFence.lastEnd });
        openFence = null;
        i -= 1;
        continue;
      }
      const restForClose =
        openFence.listIndent > 0
          ? restAfterBq.slice(Math.min(openFence.listIndent, restAfterBq.length))
          : restAfterBq;
      const closeMatch = FENCE_CLOSE_SCAN_RE.exec(restForClose);
      if (
        closeMatch &&
        closeMatch[1]![0] === openFence.char &&
        closeMatch[1]!.length >= openFence.len
      ) {
        skipped.push({ start: openFence.start, end: line.end });
        openFence = null;
        inParagraph = false;
        continue;
      }
      openFence.lastEnd = line.end;
      continue;
    }

    if (inHtmlBlock) {
      if (blank) {
        inHtmlBlock = false;
        inParagraph = false;
      }
      continue;
    }

    if (blank) {
      inParagraph = false;
      continue;
    }

    let pos = 0;
    let bqDepth = 0;
    let listIndent = 0;
    for (;;) {
      const bqMatch = /^ {0,3}>[ \t]?/.exec(raw.slice(pos));
      if (bqMatch) {
        pos += bqMatch[0].length;
        bqDepth++;
        listIndent = 0;
        continue;
      }
      const listMatch = LIST_PREFIX_SCAN_RE.exec(raw.slice(pos));
      if (listMatch) {
        pos += listMatch[0].length;
        listIndent += listMatch[0].length;
        continue;
      }
      break;
    }

    const rest = raw.slice(pos);
    const openMatch = FENCE_OPEN_SCAN_RE.exec(rest);
    if (openMatch) {
      const marker = openMatch[2]!;
      if (marker[0] === "~" || !openMatch[3]!.includes("`")) {
        inParagraph = false;
        openFence = {
          start: line.start + pos + openMatch[1]!.length,
          char: marker[0]!,
          len: marker.length,
          bqDepth,
          listIndent,
          lastEnd: line.end,
        };
        continue;
      }
    }

    if (!inParagraph && listIndent === 0 && expandIndentSpaces(rest) >= 4) {
      skipped.push({ start: line.start + pos, end: line.end });
      continue;
    }

    if (!inParagraph && HTML_BLOCK_START_RE.test(rest)) {
      inHtmlBlock = true;
      continue;
    }

    if (!inParagraph && REFERENCE_DEF_SCAN_RE.test(rest)) {
      skipped.push({ start: line.start + pos, end: line.end });
      continue;
    }

    inParagraph = true;
  }

  if (openFence) {
    skipped.push({ start: openFence.start, end: openFence.lastEnd });
  }

  // Scan inline code spans outside skipped blocks.
  const spanLines = codeSpanLines(text);
  let lineIndex = 0;
  let blockIdx = 0;
  const ticks = new RegExp(String.raw`${ESCAPED_CHARACTER}|\`+`, "g");
  for (let match = ticks.exec(text); match !== null; match = ticks.exec(text)) {
    while (blockIdx < skipped.length && skipped[blockIdx]!.end <= match.index) blockIdx++;
    const block = skipped[blockIdx];
    if (block && block.start <= match.index) {
      ticks.lastIndex = block.end;
      continue;
    }
    if (match[0][0] !== "`") continue;
    while (lineIndex + 1 < spanLines.length && spanLines[lineIndex + 1]!.start <= match.index) {
      lineIndex++;
    }
    const spanEnd = findCodeSpanEnd(text, match.index, match[0].length, spanLines, lineIndex);
    if (spanEnd === -1) continue;
    skipped.push({ start: match.index, end: spanEnd });
    ticks.lastIndex = spanEnd;
  }

  skipped.sort((a, b) => a.start - b.start);
  return skipped;
}

function scanComplexLinks(
  markdown: string,
  text: string,
  skippedRanges: ReadonlyArray<{ start: number; end: number }> | undefined,
): Map<number, { end: number; href: string | undefined; label: string }> {
  const links = new Map<number, { end: number; href: string | undefined; label: string }>();
  const spanLines = codeSpanLines(text);
  let lineIndex = 0;
  let skipIdx = 0;
  const len = markdown.length;

  // Track open `[` positions; code spans and autolinks take precedence over brackets.
  const bracketStack: number[] = [];
  for (let i = 0; i < len; i++) {
    while (skippedRanges?.[skipIdx] && skippedRanges[skipIdx]!.end <= i) skipIdx++;
    const skip = skippedRanges?.[skipIdx];
    if (skip && skip.start <= i) {
      i = skip.end - 1;
      bracketStack.length = 0;
      continue;
    }
    const ch = markdown[i]!;
    if (ch === "\\" && i + 1 < len && /[!-/:-@[-`{-~]/.test(markdown[i + 1]!)) {
      i++;
      continue;
    }
    if (ch === "`") {
      let runEnd = i + 1;
      while (markdown[runEnd] === "`") runEnd++;
      while (lineIndex + 1 < spanLines.length && spanLines[lineIndex + 1]!.start <= i) {
        lineIndex++;
      }
      const spanEnd = findCodeSpanEnd(text, i, runEnd - i, spanLines, lineIndex);
      if (spanEnd !== -1) {
        i = spanEnd - 1;
        continue;
      }
      i = runEnd - 1;
      continue;
    }
    if (ch === "<") {
      const autolink = /^<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>/.exec(markdown.slice(i));
      if (autolink) {
        i += autolink[0].length - 1;
        continue;
      }
    }
    if (ch === "[") {
      bracketStack.push(i);
      continue;
    }
    if (ch === "]" && bracketStack.length > 0) {
      const opening = bracketStack.pop()!;
      if (markdown[i + 1] === "(") {
        const label = markdown.slice(opening + 1, i);
        const destStart = i + 2;
        const paddingMatch = new RegExp(`^${DESTINATION_PADDING}`).exec(markdown.slice(destStart));
        const afterPadding = destStart + (paddingMatch ? paddingMatch[0].length : 0);
        let href: string | undefined;
        let end = -1;
        if (markdown[afterPadding] === "<") {
          const closeAngle = markdown.indexOf(">", afterPadding + 1);
          if (closeAngle !== -1 && !/[\r\n<]/.test(markdown.slice(afterPadding + 1, closeAngle))) {
            const afterAngle = markdown.slice(closeAngle + 1);
            const padEnd = PADDED_DESTINATION_END.exec(afterAngle);
            if (padEnd) {
              href = markdown.slice(afterPadding + 1, closeAngle);
              end = closeAngle + 1 + padEnd[0].length;
            }
          }
        } else {
          const fakeMatch = Object.assign([""], {
            index: opening,
            groups: { customHref: "" },
          }) as unknown as RegExpExecArray;
          // Use readDestination logic starting at afterPadding.
          let depth = 0;
          for (let j = afterPadding; j < len; j++) {
            const c = markdown[j]!;
            if (c === "\\" && /[!-/:-@[-`{-~]/.test(markdown[j + 1] ?? "")) j++;
            else if (c === "(" && ++depth > 32) break;
            else if (c === ")" && depth-- === 0) {
              const rawDest = markdown.slice(afterPadding, j);
              href =
                hostedPrefixOf(rawDest) !== undefined
                  ? rawDest.replace(/\\([!-/:-@[-`{-~])/g, "$1")
                  : rawDest.replace(/\\([!-/:-@[-`{-~])/g, "$1");
              end = j + 1;
              break;
            } else if (/[\s\p{Cc}]/u.test(c)) {
              const padding = depth === 0 ? PADDED_DESTINATION_END.exec(markdown.slice(j)) : null;
              if (padding) {
                href = markdown
                  .slice(afterPadding, j)
                  .replace(/\\([!-/:-@[-`{-~])/g, "$1");
                end = j + padding[0].length;
              } else {
                const titleEnd = depth === 0 ? LINK_TITLE_END.exec(markdown.slice(j)) : null;
                if (titleEnd) {
                  href = undefined;
                  end = j + titleEnd[0].length;
                }
              }
              break;
            }
          }
          void fakeMatch;
        }
        if (end !== -1) {
          if (!FLAT_LABEL.test(label)) {
            links.set(opening, { end, href, label });
          }
          // Skip past the link destination, except for images inside outer links (e.g. `[![Logo](logo.png)](url)`).
          if (markdown[opening - 1] !== "!") {
            bracketStack.length = 0;
          }
          i = end - 1;
        }
      }
    }
  }
  return links;
}

// An HTML tag's attribute may hold a backtick, which must not open a code span, or a thread URL,
// which must stay literal. As in CommonMark, escapes and code are read left to right first, so
// only real tags are masked.
const HTML_TAG_SCAN = new RegExp(
  String.raw`${ESCAPED_CHARACTER}|${fencedCode("`", "bt")}|${fencedCode("~", "tl")}|(?<ticks>\`+)|<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>\`]+|'[^']*'|"[^"]*"))?)*\s*\/?>`,
  "gm",
);

// Masks whole tags, keeping offsets, line breaks, and the `<` that ends a bare URL touching one.
function maskHtmlTags(markdown: string) {
  if (!/<[A-Za-z][A-Za-z0-9-]*\s/.test(markdown)) return markdown;
  const pattern = new RegExp(HTML_TAG_SCAN);
  let lines: ReturnType<typeof codeSpanLines> | undefined;
  let lineIndex = 0;
  let masked = "";
  let cursor = 0;
  for (let match = pattern.exec(markdown); match !== null; match = pattern.exec(markdown)) {
    const ticks = match.groups?.ticks;
    if (ticks !== undefined) {
      lines ??= codeSpanLines(markdown);
      while (lineIndex + 1 < lines.length && lines[lineIndex + 1]!.start <= match.index)
        lineIndex++;
      const spanEnd = findCodeSpanEnd(markdown, match.index, ticks.length, lines, lineIndex);
      if (spanEnd !== -1) pattern.lastIndex = spanEnd;
    } else if (match[0].startsWith("<") && (match[0].includes("`") || hasThreadLinks(match[0]))) {
      masked += markdown.slice(cursor, match.index) + match[0].replace(/(?!^)[^\r\n]/g, ";");
      cursor = pattern.lastIndex;
    }
  }
  return masked + markdown.slice(cursor);
}

function listMayAffectCode(markdown: string) {
  // Column-one fences cannot belong to list items. Keep the block scanner for nested fences,
  // code spans that may cross a list boundary, and HTML blocks that may absorb a fence.
  const rest = markdown.replace(/(^|[\r\n])(?:`{3,}|~{3,})/g, "$1");
  return /`|~~~|<(?!t3-thread:\/\/|https?:\/\/)/.test(rest);
}

function parsedLinkSource(markdown: string) {
  const text = maskHtmlTags(markdown);
  const scanCode =
    markdown.includes("]:") ||
    INDENTED_CODE_LINE.test(markdown) ||
    (FENCE_LIKE_LINE.test(markdown) &&
      (text !== markdown || (LIST_ITEM_LINE.test(markdown) && listMayAffectCode(markdown))));
  const scanLabels = mayHaveComplexLabel(markdown);
  const source = threadLinkSource(text);
  if (!scanCode && !scanLabels) {
    return {
      text,
      source,
      links: new Map<number, { end: number; href: string | undefined; label: string }>(),
      skippedRanges: undefined,
    };
  }
  const skippedRanges = scanCode ? scanSkippedBlockAndCodeRanges(markdown, text) : undefined;
  const links = scanLabels
    ? scanComplexLinks(markdown, text, skippedRanges)
    : new Map<number, { end: number; href: string | undefined; label: string }>();
  return { text, source: scanCode ? text : source, links, skippedRanges };
}

function readDestination(markdown: string, match: RegExpExecArray) {
  const start = match.index + match[0].length - (match.groups!.customHref?.length ?? 0);
  for (let i = start, depth = 0; i < markdown.length; i++) {
    const ch = markdown[i]!;
    if (ch === "\\" && /[!-/:-@[-`{-~]/.test(markdown[i + 1] ?? "")) i++;
    // micromark rejects deeper nesting; the cap also bounds rescans of repeated `[x](` openers.
    else if (ch === "(" && ++depth > 32) break;
    else if (ch === ")" && depth-- === 0)
      return { href: markdown.slice(start, i).replace(/\\([!-/:-@[-`{-~])/g, "$1"), end: i + 1 };
    else if (/[\s\p{Cc}]/u.test(ch)) {
      const padding = depth === 0 ? PADDED_DESTINATION_END.exec(markdown.slice(i)) : null;
      if (padding)
        return {
          href: markdown.slice(start, i).replace(/\\([!-/:-@[-`{-~])/g, "$1"),
          end: i + padding[0].length,
        };
      const skip = depth === 0 ? LINK_TITLE_END.exec(markdown.slice(i)) : null;
      return { href: undefined, end: skip ? i + skip[0].length : match.index + 1 };
    }
  }
  return { href: undefined, end: match.index + 1 };
}

/** Rewrites each link outside code `replace` answers for. `label` is a Markdown link's own text. */
export function replaceThreadLinks(
  markdown: string,
  replace: (link: ThreadLink, label: string | undefined) => string | undefined,
): string {
  if (!hasThreadLinks(markdown)) return markdown;
  // A leading BOM is not content: Markdown blocks such as fences start after it.
  if (markdown.startsWith("\uFEFF"))
    return `\uFEFF${replaceThreadLinks(markdown.slice(1), replace)}`;
  // Hermes' matchAll yields matches without `groups`; exec keeps them.
  const { text, source, links, skippedRanges } = parsedLinkSource(markdown);
  const basePattern = skippedRanges ? THREAD_LINK : THREAD_LINK_OUTSIDE_CODE;
  const pattern = new RegExp(
    links.size ? String.raw`${basePattern.source}|\[` : basePattern.source,
    "gm",
  );
  let result = "";
  let cursor = 0;
  let lines: ReturnType<typeof codeSpanLines> | undefined;
  let lineIndex = 0;
  let rangeIndex = 0;
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    while (skippedRanges?.[rangeIndex] && skippedRanges[rangeIndex]!.end <= match.index) {
      rangeIndex++;
    }
    const range = skippedRanges?.[rangeIndex];
    if (range && range.start <= match.index) {
      pattern.lastIndex = range.end;
      continue;
    }
    const spanTicks = match.groups?.spanTicks;
    if (spanTicks !== undefined) {
      lines ??= codeSpanLines(text);
      while (lineIndex + 1 < lines.length && lines[lineIndex + 1]!.start <= match.index)
        lineIndex++;
      const spanEnd = findCodeSpanEnd(text, match.index, spanTicks.length, lines, lineIndex);
      if (spanEnd !== -1) pattern.lastIndex = spanEnd;
      continue;
    }
    const parsed = links.get(match.index);
    let href =
      match.groups?.angleHref ?? match.groups?.href ?? match.groups?.autolink ?? match.groups?.bare;
    if (parsed) ({ href, end: pattern.lastIndex } = parsed);
    else if (match.groups?.customHref)
      ({ href, end: pattern.lastIndex } = readDestination(markdown, match));
    else if (match.groups?.siteHref !== undefined)
      pattern.lastIndex = readDestination(markdown, match).end;
    const link = href === undefined ? null : parseThreadLinkHref(href);
    const flatLabel = match.groups?.label;
    const label =
      parsed?.label ??
      (flatLabel && markdown.slice(match.index + 1, match.index + 1 + flatLabel.length));
    const rewritten = link === null ? undefined : replace(link, label);
    if (rewritten === undefined) continue;
    result += markdown.slice(cursor, match.index) + rewritten;
    cursor = pattern.lastIndex;
  }
  return cursor === 0 ? markdown : result + markdown.slice(cursor);
}

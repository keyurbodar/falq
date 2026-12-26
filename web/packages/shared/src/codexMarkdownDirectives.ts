import {
  resolveCodexArtifactTemplate,
  type CodexArtifactTemplate,
} from "./codexArtifactTemplates.ts";
import {
  codexFileCitationMarkdown,
  resolveCodexFileCitationLink,
  type CodexFileCitationLink,
} from "./codexFileCitations.ts";
import { decodeMarkdownString } from "./markdownDecode.ts";

export const CODEX_FILE_CITATION_NAME = "codex-file-citation";
export const CODEX_FOLLOW_UP_NAME = "codex-followup";
export const CODEX_ARTIFACT_TEMPLATE_NAME = "artifact-template";

export type CodexArtifactTemplateMarkdownSegment =
  | { readonly kind: "markdown"; readonly markdown: string; readonly sourceOffset: number }
  | {
      readonly kind: "artifact-template";
      readonly sourceOffset: number;
      readonly template: CodexArtifactTemplate;
    };

/**
 * Parse `{key="value" key2='value' flag}` directive attribute blocks without external dependencies.
 * Returns `{ attributes, end }` where `end` is the index right after `}`, or `null` if invalid.
 */
export function parseCodexDirectiveAttributes(
  source: string,
  openBraceIndex: number,
): { readonly attributes: Record<string, string | null>; readonly end: number } | null {
  if (source[openBraceIndex] !== "{") return null;
  const attributes: Record<string, string | null> = {};
  let i = openBraceIndex + 1;

  while (i < source.length) {
    while (i < source.length && (source[i] === " " || source[i] === "\t" || source[i] === "\r" || source[i] === "\n")) {
      i++;
    }
    if (i >= source.length) return null;
    if (source[i] === "}") return { attributes, end: i + 1 };

    // Attribute name: `[A-Za-z_][A-Za-z0-9_.-]*` (or `.class` / `#id` shorthand).
    const nameStart = i;
    while (i < source.length && /[A-Za-z0-9_:.-]/.test(source[i]!)) i++;
    if (i === nameStart) return null;
    const name = source.slice(nameStart, i);

    while (i < source.length && (source[i] === " " || source[i] === "\t")) i++;
    if (source[i] !== "=") {
      attributes[name] = "";
      continue;
    }
    i++; // consume `=`
    while (i < source.length && (source[i] === " " || source[i] === "\t")) i++;
    if (i >= source.length) return null;

    const quote = source[i]!;
    if (quote === '"' || quote === "'") {
      i++;
      const valStart = i;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === "\n" || source[i] === "\r") return null;
        i++;
      }
      if (source[i] !== quote) return null;
      // Directives decode HTML character references in attribute values, keeping backslashes literal.
      const rawVal = source.slice(valStart, i);
      attributes[name] = rawVal.includes("&")
        ? decodeMarkdownString(rawVal.replaceAll("\\", "\\\\"))
        : rawVal;
      i++;
    } else {
      const valStart = i;
      while (i < source.length && !/[\s"'=<>`}]/.test(source[i]!)) i++;
      if (i === valStart) return null;
      const rawVal = source.slice(valStart, i);
      attributes[name] = rawVal.includes("&")
        ? decodeMarkdownString(rawVal.replaceAll("\\", "\\\\"))
        : rawVal;
    }
  }
  return null;
}

export type ParsedCodexInlineDirective =
  | {
      readonly kind: "file-citation";
      readonly citation: CodexFileCitationLink;
      readonly markdown: string;
      readonly end: number;
    }
  | {
      readonly kind: "followup";
      readonly label: string;
      readonly labelStart: number;
      readonly labelEnd: number;
      readonly prompt: string;
      readonly end: number;
    };

/**
 * Parse a `:codex-file-citation{...}` or `:codex-followup[label]{prompt="..."}` inline directive
 * starting at `start` (pointing to `:`). Returns `null` if not a valid Codex directive.
 */
export function parseCodexInlineDirectiveAt(
  source: string,
  start: number,
): ParsedCodexInlineDirective | null {
  if (source[start] !== ":" || source[start + 1] === ":") return null;
  if (start > 0 && source[start - 1] === ":") return null;

  if (source.startsWith(CODEX_FILE_CITATION_NAME, start + 1)) {
    let i = start + 1 + CODEX_FILE_CITATION_NAME.length;
    // Optional `[label]`
    if (source[i] === "[") {
      const closeBracket = source.indexOf("]", i + 1);
      if (closeBracket === -1) return null;
      i = closeBracket + 1;
    }
    if (source[i] !== "{") return null;
    const parsed = parseCodexDirectiveAttributes(source, i);
    if (!parsed) return null;
    const citation = resolveCodexFileCitationLink(parsed.attributes);
    if (!citation) return null;
    return {
      kind: "file-citation",
      citation,
      markdown: codexFileCitationMarkdown(citation),
      end: parsed.end,
    };
  }

  if (source.startsWith(CODEX_FOLLOW_UP_NAME, start + 1)) {
    let i = start + 1 + CODEX_FOLLOW_UP_NAME.length;
    if (source[i] !== "[") return null;
    const labelStart = i + 1;
    let depth = 1;
    let j = labelStart;
    while (j < source.length && depth > 0) {
      if (source[j] === "\\" && j + 1 < source.length) {
        j += 2;
        continue;
      }
      if (source[j] === "[") depth++;
      else if (source[j] === "]") depth--;
      if (depth > 0) j++;
    }
    if (depth !== 0) return null;
    const labelEnd = j;
    const label = source.slice(labelStart, labelEnd);
    i = labelEnd + 1;
    if (source[i] !== "{") return null;
    const parsed = parseCodexDirectiveAttributes(source, i);
    if (!parsed) return null;
    const prompt = parsed.attributes.prompt?.trim();
    if (!prompt || !label.trim()) return null;
    return {
      kind: "followup",
      label,
      labelStart,
      labelEnd,
      prompt,
      end: parsed.end,
    };
  }

  return null;
}

/**
 * Parse a `::artifact-template{...}` leaf directive line.
 * Returns the resolved `CodexArtifactTemplate`, or `null` if the line is not a valid directive.
 */
export function parseCodexArtifactTemplateLine(line: string): CodexArtifactTemplate | null {
  const match = /^ {0,3}::artifact-template(?=[[{ \t]|$)/.exec(line);
  if (!match) return null;
  let i = match[0].length;
  if (line[i] === "[") {
    const closeBracket = line.indexOf("]", i + 1);
    if (closeBracket === -1) return null;
    i = closeBracket + 1;
  }
  if (line[i] !== "{") return null;
  const parsed = parseCodexDirectiveAttributes(line, i);
  if (!parsed) return null;
  if (!/^[ \t]*\r?$/.test(line.slice(parsed.end))) return null;
  return resolveCodexArtifactTemplate(parsed.attributes);
}

export function splitCodexArtifactTemplateMarkdown(
  markdown: string,
): ReadonlyArray<CodexArtifactTemplateMarkdownSegment> {
  if (!markdown.includes(`::${CODEX_ARTIFACT_TEMPLATE_NAME}`)) {
    return [{ kind: "markdown", markdown, sourceOffset: 0 }];
  }

  const matches: Array<{
    readonly start: number;
    readonly end: number;
    readonly template: CodexArtifactTemplate;
  }> = [];

  let i = markdown.startsWith("\uFEFF") ? 1 : 0;
  let fenceChar = "";
  let fenceLen = 0;

  while (i < markdown.length) {
    let lineEnd = i;
    while (lineEnd < markdown.length && markdown[lineEnd] !== "\n" && markdown[lineEnd] !== "\r") {
      lineEnd++;
    }
    let nextLine = lineEnd;
    if (nextLine < markdown.length) {
      if (markdown[nextLine] === "\r" && markdown[nextLine + 1] === "\n") nextLine += 2;
      else nextLine += 1;
    }

    const line = markdown.slice(i, lineEnd);
    if (fenceChar) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      i = nextLine;
      continue;
    }

    const open = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (open && (open[1]![0] === "~" || !open[2]!.includes("`"))) {
      fenceChar = open[1]![0]!;
      fenceLen = open[1]!.length;
      i = nextLine;
      continue;
    }

    if (line.includes(`::${CODEX_ARTIFACT_TEMPLATE_NAME}`)) {
      const template = parseCodexArtifactTemplateLine(line);
      if (template) {
        matches.push({ start: i, end: lineEnd, template });
      }
    }

    i = nextLine;
  }

  if (matches.length === 0) {
    return [{ kind: "markdown", markdown, sourceOffset: 0 }];
  }

  const segments: CodexArtifactTemplateMarkdownSegment[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      segments.push({
        kind: "markdown",
        markdown: markdown.slice(cursor, match.start),
        sourceOffset: cursor,
      });
    }
    segments.push({
      kind: "artifact-template",
      sourceOffset: match.start,
      template: match.template,
    });
    cursor = match.end;
  }
  if (cursor < markdown.length) {
    segments.push({ kind: "markdown", markdown: markdown.slice(cursor), sourceOffset: cursor });
  }
  return segments;
}

import { isLocalEditorFileUrl, LOCAL_FILE_LINK_SCHEMES } from "@t3tools/contracts/editor";
import type { Element, ElementContent, Properties, Root, RootContent, Text } from "hast";

import { CODEX_ARTIFACT_TEMPLATE_HAST_PROPERTIES } from "./codexArtifactTemplates.ts";
import {
  isWindowsDrivePathHref,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
  parseMarkdownSandboxFileLink,
} from "./markdownLinks.ts";
import { THREAD_LINK_PROTOCOL } from "./threadLinks.ts";

type MarkdownImageHastNode = {
  type?: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: MarkdownImageHastNode[];
};

function meaningfulHastChildren(node: MarkdownImageHastNode): MarkdownImageHastNode[] {
  return (node.children ?? []).filter(
    (child) => !(child.type === "text" && (child as { value?: string }).value?.trim() === ""),
  );
}

const STANDALONE_IMAGE_BLOCKS = new Set([
  "p",
  "div",
  "li",
  "td",
  "th",
  "figure",
  "center",
  "blockquote",
]);

function soleImageDescendant(node: MarkdownImageHastNode): MarkdownImageHastNode | undefined {
  const children = meaningfulHastChildren(node);
  if (children.length !== 1) return undefined;
  const only = children[0];
  if (only?.type !== "element") return undefined;
  if (only.tagName === "img") return only;
  return only.tagName === "a" ||
    only.tagName === "strong" ||
    only.tagName === "em" ||
    only.tagName === "picture"
    ? soleImageDescendant(only)
    : undefined;
}

const BLOCK_ELEMENTS = new Set([
  ...STANDALONE_IMAGE_BLOCKS,
  "address",
  "article",
  "aside",
  "dd",
  "details",
  "dl",
  "dt",
  "figcaption",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "nav",
  "ol",
  "pre",
  "section",
  "summary",
  "table",
  "ul",
]);

const isBlockOrEdge = (node: MarkdownImageHastNode | undefined) =>
  !node || (node.type === "element" && BLOCK_ELEMENTS.has(node.tagName ?? ""));

// A raw-HTML image block between other blocks sits directly under the root, with no paragraph of
// its own; it is standalone when nothing inline shares its line.
function markRootImageBlocks(root: MarkdownImageHastNode) {
  const children = meaningfulHastChildren(root).filter((child) => child.type !== "comment");
  children.forEach((child, index) => {
    if (isBlockOrEdge(child)) return;
    const image = soleImageDescendant({ children: [child] });
    if (image && isBlockOrEdge(children[index - 1]) && isBlockOrEdge(children[index + 1])) {
      image.properties = { ...image.properties, dataStandalone: true };
    }
  });
}

function markStandaloneImages(node: MarkdownImageHastNode) {
  if (node.type === "root") markRootImageBlocks(node);
  else if (node.tagName && STANDALONE_IMAGE_BLOCKS.has(node.tagName)) {
    const image = soleImageDescendant(node);
    if (image) image.properties = { ...image.properties, dataStandalone: true };
  }
  node.children?.forEach((child) => {
    if (child.type === "element") markStandaloneImages(child);
  });
}

const COLOR_SCHEME_MEDIA =
  /^[\t\n\f\r ]*\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)[\t\n\f\r ]*$/i;
const FIRST_SRCSET_URL = /^[\t\n\f\r ]*([^\t\n\f\r ]+)/;

function normalizeUrlScheme(url: string): string {
  return url.replace(/^(?:https?|file):/i, (scheme) => scheme.toLowerCase());
}

/**
 * The renderer resolves an `<img>`'s `src` (workspace files, host media) but never a `<source>`'s
 * `srcset`, which would load unresolved whenever its media matched. A color-scheme source moves
 * onto the `<img>` for the renderer to pick by theme; every source is then dropped.
 */
function moveColorSchemeSourcesToImage(picture: MarkdownImageHastNode) {
  if (!picture.children) return;
  const image = picture.children.find((child) => child.tagName === "img");
  for (const source of picture.children) {
    if (source.tagName !== "source" || !image) continue;
    const media = source.properties?.media;
    const scheme = typeof media === "string" ? COLOR_SCHEME_MEDIA.exec(media)?.[1] : undefined;
    const srcSet = source.properties?.srcSet;
    const candidate = Array.isArray(srcSet) ? srcSet[0] : srcSet;
    // HTML srcset splits URLs on ASCII whitespace only, so U+00A0 in filenames stays intact.
    const url =
      typeof candidate === "string"
        ? (FIRST_SRCSET_URL.exec(candidate)?.[1]?.replace(/,+$/, "") ?? "")
        : "";
    const key = scheme?.toLowerCase() === "dark" ? "dataDarkSrc" : "dataLightSrc";
    // As in a browser, the first source that matches a scheme is the one shown.
    if (scheme && url && image.properties?.[key] === undefined) {
      // The sanitizer reads a drive letter as a protocol; as a file URL it resolves to the same path.
      const value = isWindowsDrivePathHref(url) ? `file:///${url.replaceAll("\\", "/")}` : url;
      image.properties = { ...image.properties, [key]: value };
    }
  }
  picture.children = picture.children.filter((child) => child.tagName !== "source");
}

export function rehypePreserveImageSourceMeta() {
  return (tree: MarkdownImageHastNode) => {
    const visit = (node: MarkdownImageHastNode) => {
      const src = node.properties?.src;
      const title = node.properties?.title;
      if (node.type === "element" && node.tagName === "picture") {
        moveColorSchemeSourcesToImage(node);
      }
      if (node.type === "element" && node.tagName === "img") {
        node.properties = {
          ...node.properties,
          ...(typeof src === "string" && isWindowsDrivePathHref(src) ? { dataLocalSrc: src } : {}),
          ...(typeof title === "string" ? { dataMarkdownTitle: title } : {}),
        };
        for (const key of ["src", "dataDarkSrc", "dataLightSrc"]) {
          const value = node.properties[key];
          if (typeof value === "string") node.properties[key] = normalizeUrlScheme(value);
        }
      }
      node.children?.forEach(visit);
    };

    visit(tree);
    markStandaloneImages(tree);
  };
}

type PropertyPrimitive = boolean | number | string;
type PropertyDefinition = string | readonly [string, ...ReadonlyArray<PropertyPrimitive | RegExp>];

export interface SanitizeSchema {
  readonly ancestors?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly attributes?: Readonly<Record<string, ReadonlyArray<PropertyDefinition>>>;
  readonly clobber?: ReadonlyArray<string>;
  readonly clobberPrefix?: string;
  readonly protocols?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly required?: Readonly<Record<string, Readonly<Record<string, PropertyPrimitive>>>>;
  readonly strip?: ReadonlyArray<string>;
  readonly tagNames?: ReadonlyArray<string>;
}

const ARIA_ATTRIBUTES = ["ariaDescribedBy", "ariaLabel", "ariaLabelledBy"] as const;
const DEFAULT_HREF_PROTOCOLS = ["http", "https", "irc", "ircs", "mailto", "xmpp"] as const;
const DEFAULT_SRC_PROTOCOLS = ["http", "https"] as const;

const IMAGE_SRC_PROTOCOLS = [...DEFAULT_SRC_PROTOCOLS, "file", "t3-context"];
const NORMALIZED_HREF_SCHEMES = new Set<string>([...DEFAULT_HREF_PROTOCOLS, "file"]);

// The sanitizer compares schemes case-sensitively, so lowercase accepted link schemes first.
function normalizeHrefScheme(href: string): string {
  return href.replace(/^([a-z][a-z0-9+.-]*):/i, (match, scheme: string) => {
    const lower = scheme.toLowerCase();
    return NORMALIZED_HREF_SCHEMES.has(lower) ? `${lower}:` : match;
  });
}

function normalizeLocalFileHref(href: string): string {
  if (/^sandbox:/i.test(href)) {
    return parseMarkdownSandboxFileLink(href) ? href.replace(/^sandbox:/i, "sandbox:") : "";
  }
  // Without a scheme the URL constructor only throws, which costs microseconds per relative link.
  if (!href.includes(":")) return href;
  // The sanitizer reads `.gitignore:3` or `README.md:3` as an unknown URL scheme and drops it;
  // `file:2026/a.md` has an allowed scheme and keeps its target.
  const prefix = /^([^/:]+):\d/.exec(href)?.[1];
  const keepsHref = !prefix || CHAT_MARKDOWN_SANITIZE_SCHEMA.protocols.href.includes(prefix);
  const file = !keepsHref && parseMarkdownFileLink(href);
  if (file) {
    // The parser reads `src\a.ts:3` and `~\a.md:3` with `/`; behind `./` the `\` would stay literal.
    const slashed = href.replace(/^[^:]+/, (path) => path.replace(/\\|%5c/gi, "/"));
    return slashed !== href && !/\\|%5c/i.test(file.path) ? slashed : `./${href}`;
  }
  try {
    const url = new URL(href);
    return isLocalEditorFileUrl(url) ? url.href : href;
  } catch {
    // Not an absolute URL; the sanitizer decides.
    return href;
  }
}

export function rehypeNormalizeLocalFileLinks() {
  return (tree: MarkdownImageHastNode) => {
    const visit = (node: MarkdownImageHastNode) => {
      const href = node.properties?.href;
      if (node.type === "element" && node.tagName === "a" && typeof href === "string") {
        const normalized = normalizeLocalFileHref(normalizeHrefScheme(href));
        if (normalized !== href) node.properties = { ...node.properties, href: normalized };
      }
      node.children?.forEach(visit);
    };

    visit(tree);
  };
}

export const CHAT_MARKDOWN_SANITIZE_SCHEMA = {
  ancestors: {
    tbody: ["table"],
    td: ["table"],
    th: ["table"],
    thead: ["table"],
    tfoot: ["table"],
    tr: ["table"],
  },
  attributes: {
    a: [
      ...ARIA_ATTRIBUTES,
      "dataFootnoteBackref",
      "dataFootnoteRef",
      ["className", "data-footnote-backref"],
      "href",
      "dataPullRequestAutolink",
      "dataBareDrivePath",
    ],
    blockquote: ["cite", "dataAlert"],
    // Fence languages plus the two math classes the web chat's math plugin emits.
    code: [
      ["className", /^language-./, "math-inline", "math-display"],
      "dataCodeMeta",
      "dataInlineCode",
    ],
    del: ["cite"],
    div: ["itemScope", "itemType", ...CODEX_ARTIFACT_TEMPLATE_HAST_PROPERTIES],
    dl: [...ARIA_ATTRIBUTES],
    h2: [["className", "sr-only"]],
    img: [
      ...ARIA_ATTRIBUTES,
      "longDesc",
      "src",
      "dataDarkSrc",
      "dataLightSrc",
      "dataLocalSrc",
      "dataMarkdownTitle",
      "dataStandalone",
    ],
    input: [
      ["disabled", true],
      ["type", "checkbox"],
    ],
    ins: ["cite"],
    li: [["className", "task-list-item"]],
    ol: [...ARIA_ATTRIBUTES, ["className", "contains-task-list"]],
    q: ["cite"],
    section: ["dataFootnotes", ["className", "footnotes"]],
    source: ["srcSet"],
    // Spaces typed at the start of a user's line (keepLeadingWhitespace).
    span: ["dataLeadingWhitespace"],
    summary: [...ARIA_ATTRIBUTES],
    table: [...ARIA_ATTRIBUTES],
    ul: [...ARIA_ATTRIBUTES, ["className", "contains-task-list"]],
    "*": [
      "abbr",
      "accept",
      "acceptCharset",
      "accessKey",
      "action",
      "align",
      "alt",
      "axis",
      "border",
      "cellPadding",
      "cellSpacing",
      "char",
      "charOff",
      "charSet",
      "checked",
      "clear",
      "colSpan",
      "color",
      "cols",
      "compact",
      "coords",
      "dateTime",
      "dir",
      "encType",
      "frame",
      "hSpace",
      "headers",
      "height",
      "hrefLang",
      "htmlFor",
      "id",
      "isMap",
      "itemProp",
      "label",
      "lang",
      "maxLength",
      "media",
      "method",
      "multiple",
      "name",
      "noHref",
      "noShade",
      "noWrap",
      "open",
      "prompt",
      "readOnly",
      "rev",
      "rowSpan",
      "rows",
      "rules",
      "scope",
      "selected",
      "shape",
      "size",
      "span",
      "start",
      "summary",
      "tabIndex",
      "useMap",
      "vAlign",
      "value",
      "width",
    ],
  },
  clobber: ["ariaDescribedBy", "ariaLabelledBy", "id", "name"],
  clobberPrefix: "user-content-",
  protocols: {
    cite: ["http", "https"],
    href: [
      ...DEFAULT_HREF_PROTOCOLS,
      "file",
      "sandbox",
      "t3-citation",
      "t3-context",
      THREAD_LINK_PROTOCOL,
      // Scheme only: the renderer's URL transform checks the rest of the link shape.
      ...LOCAL_FILE_LINK_SCHEMES,
    ],
    longDesc: ["http", "https"],
    src: IMAGE_SRC_PROTOCOLS,
    dataDarkSrc: IMAGE_SRC_PROTOCOLS,
    dataLightSrc: IMAGE_SRC_PROTOCOLS,
  },
  required: {
    input: { disabled: true, type: "checkbox" },
  },
  strip: ["script"],
  tagNames: [
    "a",
    "b",
    "blockquote",
    "br",
    "code",
    "dd",
    "del",
    "details",
    "div",
    "dl",
    "dt",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "img",
    "input",
    "ins",
    "kbd",
    "li",
    "ol",
    "p",
    "picture",
    "pre",
    "q",
    "rp",
    "rt",
    "ruby",
    "s",
    "samp",
    "section",
    "source",
    "span",
    "strike",
    "strong",
    "sub",
    "summary",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "tt",
    "ul",
    "var",
  ],
} satisfies SanitizeSchema;

const ALLOWED_TAG_NAMES = new Set<string>(CHAT_MARKDOWN_SANITIZE_SCHEMA.tagNames);
const STRIPPED_TAG_NAMES = new Set<string>(CHAT_MARKDOWN_SANITIZE_SCHEMA.strip);
const CLOBBER_PROPERTIES = new Set<string>(CHAT_MARKDOWN_SANITIZE_SCHEMA.clobber);
const CLOBBER_PREFIX = CHAT_MARKDOWN_SANITIZE_SCHEMA.clobberPrefix;

const ATTRIBUTE_DEFS_BY_TAG = new Map<string, Map<string, PropertyDefinition>>();
for (const [tag, defs] of Object.entries(CHAT_MARKDOWN_SANITIZE_SCHEMA.attributes)) {
  const byKey = new Map<string, PropertyDefinition>();
  for (const def of defs) {
    const key = typeof def === "string" ? def : def[0];
    if (!byKey.has(key)) byKey.set(key, def);
  }
  ATTRIBUTE_DEFS_BY_TAG.set(tag, byKey);
}
const WILDCARD_ATTRIBUTE_DEFS = ATTRIBUTE_DEFS_BY_TAG.get("*")!;

const PROTOCOLS_BY_PROPERTY = new Map<string, ReadonlyArray<string>>(
  Object.entries(CHAT_MARKDOWN_SANITIZE_SCHEMA.protocols),
);

const ANCESTORS_BY_TAG = new Map<string, ReadonlyArray<string>>(
  Object.entries(CHAT_MARKDOWN_SANITIZE_SCHEMA.ancestors),
);

const REQUIRED_BY_TAG = new Map<string, Readonly<Record<string, PropertyPrimitive>>>(
  Object.entries(CHAT_MARKDOWN_SANITIZE_SCHEMA.required),
);

function hasSafeProtocol(key: string, value: PropertyPrimitive): boolean {
  const protocols = PROTOCOLS_BY_PROPERTY.get(key);
  if (!protocols || protocols.length === 0) return true;

  const url = String(value);
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  const questionMark = url.indexOf("?");
  const numberSign = url.indexOf("#");

  if (
    colon < 0 ||
    (slash > -1 && colon > slash) ||
    (questionMark > -1 && colon > questionMark) ||
    (numberSign > -1 && colon > numberSign)
  ) {
    return true;
  }

  for (const protocol of protocols) {
    if (colon === protocol.length && url.slice(0, protocol.length) === protocol) {
      return true;
    }
  }
  return false;
}

function sanitizePrimitiveProperty(
  definition: PropertyDefinition,
  key: string,
  value: unknown,
): PropertyPrimitive | undefined {
  if (typeof value !== "boolean" && typeof value !== "number" && typeof value !== "string") {
    return undefined;
  }
  if (!hasSafeProtocol(key, value)) return undefined;

  if (typeof definition !== "string" && definition.length > 1) {
    let ok = false;
    for (let index = 1; index < definition.length; index++) {
      const allowed = definition[index]!;
      if (allowed instanceof RegExp) {
        if (allowed.test(String(value))) {
          ok = true;
          break;
        }
      } else if (allowed === value) {
        ok = true;
        break;
      }
    }
    if (!ok) return undefined;
  }

  return CLOBBER_PROPERTIES.has(key) ? `${CLOBBER_PREFIX}${value}` : value;
}

function sanitizePropertyValue(
  definition: PropertyDefinition | undefined,
  key: string,
  value: unknown,
): Properties[string] | undefined {
  if (!definition) return undefined;
  if (Array.isArray(value)) {
    const result: Array<number | string> = [];
    for (const item of value) {
      const safe = sanitizePrimitiveProperty(definition, key, item);
      if (typeof safe === "number" || typeof safe === "string") {
        result.push(safe);
      }
    }
    return result;
  }
  return sanitizePrimitiveProperty(definition, key, value);
}

function sanitizeProperties(tagName: string, raw: unknown): Properties {
  const specific = ATTRIBUTE_DEFS_BY_TAG.get(tagName);
  const result: Properties = {};

  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const unsafe = record[key];
      let safe = sanitizePropertyValue(specific?.get(key), key, unsafe);
      if (safe === undefined) {
        safe = sanitizePropertyValue(WILDCARD_ATTRIBUTE_DEFS.get(key), key, unsafe);
      }
      if (safe !== undefined) {
        result[key] = safe;
      }
    }
  }

  const required = REQUIRED_BY_TAG.get(tagName);
  if (required) {
    for (const key of Object.keys(required)) {
      if (!Object.hasOwn(result, key)) {
        result[key] = required[key];
      }
    }
  }

  return result;
}

function copyPositionAndData<T extends Root | Element | Text>(target: T, source: unknown): T {
  if (!source || typeof source !== "object") return target;
  const record = source as { position?: Root["position"]; data?: unknown };
  const pos = record.position;
  if (
    pos &&
    typeof pos === "object" &&
    pos.start &&
    typeof pos.start.line === "number" &&
    typeof pos.start.column === "number" &&
    pos.end &&
    typeof pos.end.line === "number" &&
    typeof pos.end.column === "number"
  ) {
    target.position = {
      start: {
        line: pos.start.line,
        column: pos.start.column,
        ...(typeof pos.start.offset === "number" ? { offset: pos.start.offset } : {}),
      },
      end: {
        line: pos.end.line,
        column: pos.end.column,
        ...(typeof pos.end.offset === "number" ? { offset: pos.end.offset } : {}),
      },
    };
  }
  if (record.data !== undefined) {
    (target as { data?: unknown }).data = structuredClone(record.data);
  }
  return target;
}

function sanitizeChildren(rawChildren: unknown, stack: string[]): ElementContent[] {
  const results: ElementContent[] = [];
  if (!Array.isArray(rawChildren)) return results;
  for (const child of rawChildren) {
    if (!child || typeof child !== "object") continue;
    const node = child as Record<string, unknown>;
    if (node.type === "text") {
      const value = typeof node.value === "string" ? node.value : "";
      results.push(copyPositionAndData<Text>({ type: "text", value }, node));
    } else if (node.type === "element") {
      const sanitized = sanitizeElement(node, stack);
      if (sanitized === undefined) continue;
      if (Array.isArray(sanitized)) results.push(...sanitized);
      else results.push(sanitized);
    }
  }
  return results;
}

function sanitizeElement(
  unsafe: Record<string, unknown>,
  stack: string[],
): Element | ElementContent[] | undefined {
  const name = typeof unsafe.tagName === "string" ? unsafe.tagName : "";
  stack.push(name);
  const content = sanitizeChildren(unsafe.children, stack);
  const props = sanitizeProperties(name, unsafe.properties);
  stack.pop();

  let safe = name !== "" && name !== "*" && ALLOWED_TAG_NAMES.has(name);
  if (safe) {
    const requiredAncestors = ANCESTORS_BY_TAG.get(name);
    if (requiredAncestors) {
      safe = requiredAncestors.some((ancestor) => stack.includes(ancestor));
    }
  }

  if (!safe) {
    return STRIPPED_TAG_NAMES.has(name) ? undefined : content;
  }

  return copyPositionAndData<Element>(
    {
      type: "element",
      tagName: name,
      properties: props,
      children: content,
    },
    unsafe,
  );
}

/** Sanitizes one tree with the chat's schema, as the last rehype plugin does. */
export const sanitizeChatHast = (tree: Root): Root => {
  const children = sanitizeChildren(tree.children, []) as RootContent[];
  return copyPositionAndData<Root>({ type: "root", children }, tree);
};

export type ChatMarkdownImageProperties = {
  readonly src?: unknown;
  readonly dataLocalSrc?: unknown;
  readonly dataDarkSrc?: unknown;
  readonly dataLightSrc?: unknown;
};

/** Keep the authored path for file links and normalize Windows separators for classification. */
export function chatMarkdownImageSource(
  properties?: ChatMarkdownImageProperties,
  theme?: "dark" | "light",
) {
  const themeSrc =
    theme === undefined
      ? undefined
      : properties?.[theme === "dark" ? "dataDarkSrc" : "dataLightSrc"];
  const localSrc = typeof themeSrc === "string" ? undefined : properties?.dataLocalSrc;
  const source =
    typeof themeSrc === "string"
      ? themeSrc
      : typeof localSrc === "string"
        ? localSrc
        : properties?.src;
  if (typeof source !== "string") return null;
  const authoredSrc = normalizeMarkdownLinkDestination(source);
  return {
    authoredSrc,
    classifiedSrc: typeof localSrc === "string" ? authoredSrc.replaceAll("\\", "/") : authoredSrc,
  };
}

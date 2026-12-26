import type { Element, Nodes, Root } from "hast";
import { toJsxRuntime, type Components } from "hast-util-to-jsx-runtime";
import { urlAttributes } from "html-url-attributes";
import type { ReactElement } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

import { wordsHast, type WordsHastOptions } from "../../markdown/wordsHast";
import { rehypeSpeechOffsets } from "../../speech/rehypeSpeechOffsets";

export type MarkdownUrlTransform = (url: string, key: string, node: Element) => string;

export interface MarkdownParseOptions extends Omit<WordsHastOptions, "cache"> {
  readonly speechOffsets?: boolean;
}

interface MarkdownRendererOptions {
  readonly markdown: MarkdownParseOptions;
  readonly components: Partial<Components>;
  readonly urlTransform: MarkdownUrlTransform;
}

// Elements are immutable, so a remount (a thread switch, a row scrolled back into view)
// reuses one instead of parsing again. Parsing is most of the cost of rendering markdown.
// An element and the hast it keeps hold about 20 bytes per source character, so ~10 MB.
const MAX_CACHED_CHARS = 500_000;
interface Rendered {
  readonly key: string;
  readonly tree: Root;
  element?: ReactElement;
}
const rendered = new Map<string, Rendered>();
let cachedChars = 0;
let nextRendererId = 0;
const addSpeechOffsets = rehypeSpeechOffsets();

// A short block still holds a whole element tree.
const ENTRY_OVERHEAD_CHARS = 200;
const entrySize = (key: string) => key.length + ENTRY_OVERHEAD_CHARS;

function remember(key: string, entry: Rendered) {
  // One huge message would otherwise evict everything else.
  if (entrySize(key) > MAX_CACHED_CHARS / 4) return;
  rendered.set(key, entry);
  cachedChars += entrySize(key);
  for (const oldest of rendered.keys()) {
    if (cachedChars <= MAX_CACHED_CHARS) break;
    rendered.delete(oldest);
    cachedChars -= entrySize(oldest);
  }
}

function cloneHastNode<T extends Nodes>(node: T): T {
  if (node.type === "element") {
    const properties: Element["properties"] = {};
    for (const key in node.properties) {
      const value = node.properties[key];
      properties[key] = Array.isArray(value) ? [...value] : value;
    }
    return {
      ...node,
      properties,
      children: node.children.map((child) => cloneHastNode(child)),
    } as T;
  }
  if (node.type === "root") {
    return {
      ...node,
      children: node.children.map((child) => cloneHastNode(child)),
    } as T;
  }
  return { ...node };
}

/**
 * Copy-on-write URL attribute transform so shared cached HAST trees from `wordsHast` are never
 * mutated in place. Returns the original node reference when nothing changed.
 */
function transformUrlAttributes<T extends Nodes>(
  node: T,
  urlTransform: MarkdownUrlTransform,
): T {
  if (!("children" in node)) return node;

  let nextProperties: Element["properties"] | null = null;
  if (node.type === "element") {
    const { properties } = node;
    for (const key in properties) {
      if (!Object.hasOwn(urlAttributes, key)) continue;
      const tags = urlAttributes[key];
      if (tags === null || tags?.includes(node.tagName)) {
        const current = properties[key];
        const transformed = urlTransform(String(current || ""), key, node);
        if (transformed !== current) {
          if (nextProperties === null) nextProperties = { ...properties };
          nextProperties[key] = transformed;
        }
      }
    }
  }

  let nextChildren: typeof node.children | null = null;
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]!;
    const transformedChild = transformUrlAttributes(child, urlTransform);
    if (transformedChild !== child) {
      if (nextChildren === null) nextChildren = node.children.slice(0, i);
      nextChildren.push(transformedChild);
    } else if (nextChildren !== null) {
      nextChildren.push(child);
    }
  }

  if (nextProperties === null && nextChildren === null) return node;
  if (node.type === "element") {
    return {
      ...node,
      properties: nextProperties ?? node.properties,
      children: (nextChildren ?? node.children) as Element["children"],
    } as T;
  }
  return {
    ...node,
    children: (nextChildren ?? node.children) as Root["children"],
  } as T;
}

/** Renders markdown with Words, keeping one parse cache per option set. */
export function createMarkdownRenderer({
  markdown,
  components,
  urlTransform,
}: MarkdownRendererOptions) {
  const keyPrefix = `${nextRendererId++}\u0000`;

  const parse = (text: string, offset = 0, cache = true): Rendered => {
    // Read Aloud addresses the entire reply, even when this tree covers just one block.
    const key = keyPrefix + offset + "\u0000" + text;
    const cached = rendered.get(key);
    if (cached !== undefined) {
      // Refresh its place in the eviction order.
      rendered.delete(key);
      rendered.set(key, cached);
      return cached;
    }
    let tree = wordsHast(text, cache ? markdown : { ...markdown, cache: false });
    if (markdown.speechOffsets) {
      tree = cloneHastNode(tree);
      addSpeechOffsets(tree, offset);
    }
    tree = transformUrlAttributes(tree, urlTransform);
    return { key, tree };
  };

  return {
    /** A cached entry, or a fresh one that `remember` can keep. Cached trees are shared, so callers must not change them. */
    parse,
    element: (entry: Rendered): ReactElement =>
      (entry.element ??= toJsxRuntime(entry.tree, {
        Fragment,
        components,
        ignoreInvalidStyle: true,
        jsx,
        jsxs,
        passKeys: true,
        passNode: true,
      })),
    remember(entry: Rendered) {
      if (!rendered.has(entry.key)) remember(entry.key, entry);
    },
  };
}

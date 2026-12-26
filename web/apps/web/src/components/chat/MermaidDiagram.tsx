import DOMPurify from "dompurify";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { renderFalqMermaid, resolveFalqEnvironmentTarget, resolveFalqHttpBaseUrl } from "~/state/falqClient";
import type { DiagramType, MathResolver } from "pele/lazy";
import { T, useGT, Var } from "gt-react";
import { type ReactNode, use, useState } from "react";

import { serializeCodeBlockToMarkdown } from "@t3tools/shared/markdownClipboard";
import { Button } from "../ui/button";

const BLOOD_MERMAID_HEADER_RE = /^(?:flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?|pie)\b/i;
const BLOOD_MERMAID_CACHE_MAX = 128;
const bloodMermaidCache = new Map<string, Promise<string | null>>();

function readCurrentMermaidTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

/**
 * Blood 0.0.23 natively renders flowchart/graph, sequenceDiagram, stateDiagram(-v2), and pie into
 * strict XSS-free SVG in <1 ms (with light and dark styles). Diagrams with TeX math (`$$`) or
 * unsupported kinds (gantt, er, class) go straight to lazy `pele`.
 */
export function isBloodSupportedMermaid(source: string): boolean {
  if (source.includes("$$")) return false;
  const lines = source.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("%%")) continue;
    return BLOOD_MERMAID_HEADER_RE.test(line);
  }
  return false;
}

export function clearBloodMermaidCache(): void {
  bloodMermaidCache.clear();
}

export function loadBloodMermaid(
  trimmedSource: string,
  deps?: {
    readonly environmentId?: EnvironmentId | null | undefined;
    readonly theme?: "light" | "dark";
    readonly getHttpBaseUrl?: () => string | null;
    readonly getBearerToken?: () => Promise<string | null>;
    readonly render?: (
      diagram: string,
      options: {
        readonly httpBaseUrl: string;
        readonly token: string | null;
        readonly theme: "light" | "dark";
      },
    ) => Promise<string | null>;
  },
): Promise<string | null> {
  if (!isBloodSupportedMermaid(trimmedSource)) return Promise.resolve(null);
  const theme = deps?.theme ?? readCurrentMermaidTheme();
  const httpBaseUrl =
    deps?.getHttpBaseUrl !== undefined
      ? deps.getHttpBaseUrl()
      : resolveFalqHttpBaseUrl(deps?.environmentId);
  if (httpBaseUrl === null || httpBaseUrl === "") return Promise.resolve(null);
  const cacheKey = `${httpBaseUrl}\0${theme}\0${trimmedSource}`;
  const existing = bloodMermaidCache.get(cacheKey);
  if (existing !== undefined) {
    bloodMermaidCache.delete(cacheKey);
    bloodMermaidCache.set(cacheKey, existing);
    return existing;
  }

  const promise = (async (): Promise<string | null> => {
    try {
      const resolved =
        deps?.getBearerToken !== undefined
          ? { httpBaseUrl, token: await deps.getBearerToken() }
          : await resolveFalqEnvironmentTarget(deps?.environmentId);
      const targetBaseUrl = resolved?.httpBaseUrl ?? httpBaseUrl;
      const token = resolved?.token ?? null;
      if (deps?.render !== undefined) {
        return await deps.render(trimmedSource, { httpBaseUrl: targetBaseUrl, token, theme });
      }
      const reply = await renderFalqMermaid({
        httpBaseUrl: targetBaseUrl,
        token,
        source: trimmedSource,
        theme,
      });
      return reply.ok && reply.svg.trim().length > 0 ? reply.svg : null;
    } catch {
      // 422 / 404 / unsupported / network error -> seamlessly fall back to lazy pele.
      return null;
    }
  })();

  bloodMermaidCache.set(cacheKey, promise);
  while (bloodMermaidCache.size > BLOOD_MERMAID_CACHE_MAX) {
    const oldest = bloodMermaidCache.keys().next();
    if (oldest.done) break;
    bloodMermaidCache.delete(oldest.value);
  }
  return promise;
}

type Pele = typeof import("pele/lazy");
type PeleLoad = { readonly status: "loaded"; readonly pele: Pele } | { readonly status: "failed" };

let coreLoad: Promise<PeleLoad> | null = null;
// Each diagram type is its own chunk, so a chat with one flowchart loads only
// the flowchart parser and layout.
const diagramLoads = new Map<DiagramType, Promise<PeleLoad>>();

function loadCore(): Promise<PeleLoad> {
  coreLoad ??= import("pele/lazy").then(
    (pele): PeleLoad => ({ status: "loaded", pele }),
    (): PeleLoad => ({ status: "failed" }),
  );
  return coreLoad;
}

function loadDiagramType(pele: Pele, type: DiagramType): Promise<PeleLoad> {
  let load = diagramLoads.get(type);
  if (!load) {
    load = pele.load(type).then(
      (): PeleLoad => ({ status: "loaded", pele }),
      (): PeleLoad => ({ status: "failed" }),
    );
    diagramLoads.set(type, load);
  }
  return load;
}

function detectDiagramType(pele: Pele, source: string): DiagramType | null {
  try {
    return pele.detectType(source);
  } catch {
    return null;
  }
}

let mathLoad: Promise<MathResolver | null> | null = null;

function mathFenceMarkdown(tex: string): string {
  let maxTicks = 2;
  for (const match of tex.matchAll(/`+/g)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  const fence = "`".repeat(maxTicks + 1);
  return `${fence}math\n${tex}\n${fence}\n`;
}

// Pele has no typesetter, so $$...$$ labels go through @pierre/words (the same
// WASM math engine chat markdown already bundles), emitting pure SVG.
function loadMath(): Promise<MathResolver | null> {
  mathLoad ??= Promise.all([import("@pierre/words/core"), import("@pierre/words/wasm")]).then(
    ([{ init: initWords, renderToHtml: wordsRenderToHtml }, { default: wordsWasm }]) => {
      try {
        initWords(new WebAssembly.Module(wordsWasm));
      } catch {
        // Already initialized by wordsHast or WebAssembly unavailable.
      }
      const decoder = new TextDecoder();
      const typeset = new Map<string, ReturnType<MathResolver>>();
      // Pele calls this on every layout, including resizes.
      return (tex, size) => {
        const key = `${size}:${tex}`;
        if (typeset.has(key)) return typeset.get(key);
        let markup: ReturnType<MathResolver> = null;
        try {
          const html = decoder.decode(
            wordsRenderToHtml(mathFenceMarkdown(tex), { math: true, escapeHtml: true }),
          );
          const match = /<svg\b[^>]*>[\s\S]*?<\/svg>/.exec(html);
          if (match) {
            const svg = match[0];
            const widthEm = Number(/\bwidth="([\d.]+)em"/.exec(svg)?.[1]);
            const heightEm = Number(/\bheight="([\d.]+)em"/.exec(svg)?.[1]);
            if (
              Number.isFinite(widthEm) &&
              Number.isFinite(heightEm) &&
              widthEm > 0 &&
              heightEm > 0
            ) {
              markup = { svg, width: widthEm * size, height: heightEm * size };
            }
          }
        } catch {
          // Unsupported TeX stays readable as its source.
        }
        typeset.set(key, markup);
        return markup;
      };
    },
    () => null,
  );
  return mathLoad;
}

let purifier: ReturnType<typeof DOMPurify> | null = null;

// Diagrams can come from untrusted PR descriptions. Pele escapes labels and
// links and images are off, so this is defense in depth against anything that
// could navigate, run script, or fetch remote content.
function sanitizeDiagramSvg(svg: string): Node {
  purifier ??= DOMPurify(window);
  const fragment = purifier.sanitize(svg, {
    FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
    FORBID_TAGS: ["a", "image", "foreignObject", "style"],
    USE_PROFILES: { svg: true, svgFilters: true },
    RETURN_DOM_FRAGMENT: true,
  });
  return fragment ?? document.createDocumentFragment();
}

// Pele colors diagrams through these, which a standalone image cannot inherit.
const PELE_COLOR_VARIABLES = [
  "--pele-bg",
  "--pele-fg",
  "--pele-muted",
  "--pele-line",
  "--pele-surface",
  "--pele-surface-alt",
  "--pele-border",
  "--pele-accent",
  "--pele-critical",
  ...Array.from({ length: 8 }, (_, index) => `--pele-series-${index + 1}`),
];

let expandedImageUrl: string | null = null;

/**
 * A blob URL, unlike a data URL, passes the desktop connect-src policy that media
 * save and copy actions fetch through.
 */
function diagramImageUrl(svg: SVGSVGElement): string {
  const element = svg.cloneNode(true) as SVGSVGElement;
  const computed = getComputedStyle(svg);
  for (const name of PELE_COLOR_VARIABLES) {
    const value = computed.getPropertyValue(name).trim();
    if (value) element.style.setProperty(name, value);
  }
  element.style.maxWidth = "none";
  element.style.backgroundColor = getComputedStyle(document.body).backgroundColor;
  if (expandedImageUrl) URL.revokeObjectURL(expandedImageUrl);
  expandedImageUrl = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(element)], { type: "image/svg+xml" }),
  );
  return expandedImageUrl;
}

export function MermaidDiagram({
  source,
  environmentId,
  onExpand,
}: {
  source: string;
  environmentId?: EnvironmentId | null | undefined;
  onExpand: (imageUrl: string) => void;
}) {
  const trimmedSource = source.trim();
  const bloodSvg = isBloodSupportedMermaid(trimmedSource)
    ? use(loadBloodMermaid(trimmedSource, { environmentId }))
    : null;

  if (bloodSvg !== null) {
    const mountBloodSvg = (container: HTMLSpanElement) => {
      container.replaceChildren(sanitizeDiagramSvg(bloodSvg));
      return () => container.replaceChildren();
    };
    return (
      <DiagramFrame source={source} onExpand={onExpand}>
        <span ref={mountBloodSvg} className="flex w-full justify-center" />
      </DiagramFrame>
    );
  }

  return (
    <PeleMermaidDiagram source={source} trimmedSource={trimmedSource} onExpand={onExpand} />
  );
}

function PeleMermaidDiagram({
  source,
  trimmedSource,
  onExpand,
}: {
  source: string;
  trimmedSource: string;
  onExpand: (imageUrl: string) => void;
}) {
  const gt = useGT();
  const [, setAttempt] = useState(0);
  const [renderError, setRenderError] = useState<string | null>(null);
  const core = use(loadCore());
  const type = core.status === "loaded" ? detectDiagramType(core.pele, trimmedSource) : null;
  const load = core.status === "loaded" && type ? use(loadDiagramType(core.pele, type)) : core;
  const math = trimmedSource.includes("$$") ? use(loadMath()) : null;

  // Re-created, and so remounted, whenever the renderer, math support or source changes.
  const mountDiagram = (container: HTMLSpanElement) => {
    if (load.status !== "loaded") return;
    const mounted = load.pele.mount(container, trimmedSource, {
      links: false,
      images: false,
      zoom: false,
      // Keep the author's direction; a wide diagram scales down to fit instead of turning vertical.
      autoDirection: false,
      ...(math ? { math } : {}),
      sanitize: sanitizeDiagramSvg,
      onRender: () => setRenderError(null),
      onError: (error) =>
        setRenderError(
          error instanceof Error ? error.message : gt`The diagram could not be rendered.`,
        ),
    });
    return () => mounted.destroy();
  };

  if (load.status === "failed") {
    return (
      <DiagramError
        message={gt`The diagram renderer failed to load.`}
        source={source}
        onRetry={() => {
          if (core.status === "failed") coreLoad = null;
          if (type) diagramLoads.delete(type);
          setAttempt((attempt) => attempt + 1);
        }}
      />
    );
  }

  return (
    <DiagramFrame source={source} onExpand={onExpand} error={renderError}>
      <span ref={mountDiagram} className="flex w-full justify-center" />
    </DiagramFrame>
  );
}

function DiagramFrame({
  source,
  onExpand,
  error = null,
  children,
}: {
  source: string;
  onExpand: (imageUrl: string) => void;
  error?: string | null;
  children: ReactNode;
}) {
  const gt = useGT();
  return (
    <div
      className="chat-markdown-mermaid overflow-x-auto"
      data-markdown-mermaid=""
      data-markdown-copy={serializeCodeBlockToMarkdown(source, "mermaid")}
    >
      {error ? <DiagramError message={error} source={source} /> : null}
      <button
        type="button"
        aria-label={gt`Expand diagram`}
        hidden={error !== null}
        className="block w-full cursor-zoom-in rounded-md focus-visible:outline-2 focus-visible:outline-ring"
        onClick={(event) => {
          const svg = event.currentTarget.querySelector("svg");
          if (svg) onExpand(diagramImageUrl(svg));
        }}
      >
        {children}
      </button>
    </div>
  );
}

function DiagramError({
  message,
  source,
  onRetry,
}: {
  message: string;
  source: string;
  onRetry?: () => void;
}) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="m-0 text-xs text-destructive">
          <T>
            Unable to render diagram: <Var>{message}</Var>
          </T>
        </p>
        {onRetry ? (
          <Button type="button" variant="ghost" size="xs" onClick={onRetry}>
            <T>Retry</T>
          </Button>
        ) : null}
      </div>
      <pre
        data-thread-find-ignore
        className="mt-2 mb-0 overflow-auto font-mono text-xs whitespace-pre-wrap"
      >
        {source}
      </pre>
    </div>
  );
}

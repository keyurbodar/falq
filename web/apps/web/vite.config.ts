import * as NodeZlib from "node:zlib";

import react from "@vitejs/plugin-react";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import compression from "compression";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig, type Connect, type Plugin } from "vite-plus";
import * as Hash from "effect/Hash";
import pkg from "./package.json" with { type: "json" };
import pdfjsPkg from "pdfjs-dist/package.json" with { type: "json" };

import { precompressPlugin } from "./vite/precompress";
import { serviceWorkerPlugin } from "./vite/service-worker";
import { tailwindPlugins } from "./vite/tailwind";
import { warmBundledDevPlugin } from "./vite/warmBundledDev";
import { formatAppDisplayName, resolveWebAppStageLabel } from "./src/branding.logic";

const port = Number(process.env.PORT ?? 5733);
const host = process.env.HOST?.trim() || "127.0.0.1";
// Where Falq listens; `vp dev` proxies the API and WebSocket there.
const falqApiUrl = process.env.FALQ_API_URL?.trim() || "http://127.0.0.1:8787";
const configuredHostedAppChannel = process.env.VITE_HOSTED_APP_CHANNEL?.trim() || "";
const configuredReleaseChannel = process.env.VITE_RELEASE_CHANNEL?.trim() || "";

const bundledDevEnv = process.env.T3CODE_BUNDLED_DEV?.trim().toLowerCase();
const bundledDev = bundledDevEnv === "1" || bundledDevEnv === "true";

// Bundled dev passes Rolldown `exclude` but not Vite's default `ignored`, so it would watch node_modules.
const rolldownWatchExclude = [/[\\/]node_modules[\\/]/];

const unitTestProject = {
  extends: true,
  resolve: { alias: [{ find: /^gt-react$/, replacement: "gt-react/testing" }] },
  test: {
    name: "unit",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: [
      "./test/i18n.ts",
      "../../packages/shared/src/testing/longTempDir.ts",
      "../../packages/shared/src/testing/providerEnv.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
  },
} satisfies TestProjectInlineConfiguration;

// Hash checkout paths to ports 20000-23999; Vitest's fixed port collides under inherited strictPort.
// Stay below ephemeral ranges: Windows reserves Hyper-V/WSL blocks there and EACCES is not skipped.
const browserTestApiPort = 20_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);

// Requests under this path never answer, so a test can hold a download open without CDP Fetch
// interception (Fetch.enable can reply before the test frame's requests pass through it).
function pendingResponsePlugin(): Plugin {
  return {
    name: "t3code:test-pending-response",
    configureServer(server) {
      server.middlewares.use("/__test-pending/", () => {});
    },
  };
}

const browserTestProject = {
  extends: true,
  plugins: [pendingResponsePlugin()],
  // Pre-bundle lazy browser and worker dependencies to avoid mid-run reloads.
  optimizeDeps: {
    include: [
      "vite-plus/test/browser",
      "@base-ui/react/autocomplete",
      "@effect/vitest",
      "@pierre/diffs/ssr",
      "effect/testing",
      "@noble/ciphers/aes.js",
      "@noble/hashes/hmac.js",
      "@noble/hashes/legacy.js",
      "@noble/hashes/pbkdf2.js",
      "@noble/hashes/sha2.js",
      "@noble/hashes/utils.js",
      "fast-xml-parser",
      "parse5",
      "entities",
      "dompurify",
      "pdfjs-dist",
      "tiff",
    ],
  },
  test: {
    name: "browser",
    include: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: ["./test/browserSetup.ts"],
    api: { port: browserTestApiPort, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
      screenshotFailures: false,
      commands: {
        // Playwright's mouse outlives each test, so whatever mounts under its last
        // position starts hovered. test/browserSetup.ts parks it off the page before each test.
        resetPointer: async ({ page }) => {
          await page.mouse.move(-1, -1);
        },
        // A press held across a render: userEvent only offers whole clicks.
        pointerDown: async ({ page }) => {
          await page.mouse.down();
        },
        pointerUp: async ({ page }) => {
          await page.mouse.up();
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

// Brotli quality 5 encodes in hundreds of ms; default quality 11 would replace transfer stalls with encode stalls.
function devCompressionPlugin(): Plugin {
  return {
    name: "t3code:dev-compression",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(
        compression({
          brotli: { params: { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: 5 } },
        }) as unknown as Connect.NextHandleFunction,
      );
    },
  };
}

// A static import cycle between chunks can run a chunk before the values it imports exist,
// which blanks the app at boot. Fail the build instead of shipping it.
function chunkCycleGuardPlugin(): Plugin {
  return {
    name: "t3code:chunk-cycle-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      const done = new Set<string>();
      const visit = (fileName: string, path: string[]) => {
        if (done.has(fileName)) return;
        const start = path.indexOf(fileName);
        if (start !== -1) {
          this.error(`Chunk import cycle: ${[...path.slice(start), fileName].join(" -> ")}`);
        }
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") return;
        for (const imported of chunk.imports) visit(imported, [...path, fileName]);
        done.add(fileName);
      };
      for (const fileName of Object.keys(bundle)) visit(fileName, []);
    },
  };
}

// Vite emits every `new URL("x.wasm", import.meta.url)` it sees before tree-shaking, so engines we
// never call (Office "lean" and preflight WASM) still ship in every server archive. A hashed name can
// only be loaded by output that spells it; unhashed ones (PDF.js decoders) are looked up by name.
function dropUnreferencedAssetsPlugin(): Plugin {
  return {
    name: "t3code:drop-unreferenced-assets",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const files = Object.values(bundle);
      const candidates = files
        .filter(
          (file) =>
            file.type === "asset" &&
            /\.(?:wasm|m?js)$/.test(file.fileName) &&
            !file.names.some((name) => file.fileName.endsWith(`/${name}`)),
        )
        .map(({ fileName }) => ({
          fileName,
          name: fileName.slice(fileName.lastIndexOf("/") + 1),
          referencedBy: new Set<string>(),
        }));
      if (candidates.length === 0) return;

      // A suffix lookup lets us check each extension occurrence without rescanning the bundle per asset.
      const suffixLength = candidates.reduce(
        (length, { name }) => Math.min(length, name.length),
        12,
      );
      const candidatesBySuffix = new Map<string, typeof candidates>();
      for (const candidate of candidates) {
        const suffix = candidate.name.slice(-suffixLength);
        const matches = candidatesBySuffix.get(suffix);
        if (matches) matches.push(candidate);
        else candidatesBySuffix.set(suffix, [candidate]);
      }

      const decoder = new TextDecoder();
      for (const file of files) {
        const content = file.type === "chunk" ? file.code : file.source;
        if (
          typeof content !== "string" &&
          !/\.(?:m?js|css|html|json|webmanifest)$/.test(file.fileName)
        )
          continue;

        const source = typeof content === "string" ? content : decoder.decode(content);
        for (const match of source.matchAll(/\.(?:wasm|m?js)/g)) {
          const end = match.index + match[0].length;
          const matches = candidatesBySuffix.get(source.substring(end - suffixLength, end));
          for (const candidate of matches ?? []) {
            if (candidate.fileName !== file.fileName && source.endsWith(candidate.name, end)) {
              candidate.referencedBy.add(file.fileName);
            }
          }
        }
      }

      let removed = true;
      while (removed) {
        removed = false;
        for (const candidate of candidates) {
          const referenced = Array.from(candidate.referencedBy).some(
            (fileName) => fileName in bundle,
          );
          if (referenced || !(candidate.fileName in bundle)) continue;
          delete bundle[candidate.fileName];
          delete bundle[`${candidate.fileName}.map`];
          removed = true;
        }
      }
    },
  };
}

// Bundled dev never evicts emitted files from memory (vitejs/vite#23781), so hashed names keep
// a copy of every changed chunk from every rebuild. Fixed names overwrite the previous copy.
function bundledDevStableNamesPlugin(): Plugin {
  return {
    name: "t3code:bundled-dev-stable-names",
    apply: "serve",
    outputOptions: (options) => ({
      ...options,
      chunkFileNames: "assets/[name].js",
      assetFileNames: "assets/[name][extname]",
    }),
  };
}

// Every call site uses @pierre/highlights (PREFERRED_HIGHLIGHTER = "highlights") with only
// `pierre-dark` and `pierre-light` (which `t3-light` derives from), so @pierre/diffs' Shiki
// fallback, @pierre/theming/themes (65 @shikijs/themes + 10 @pierre/theme TextMate JSONs +
// shiki/core), and @pierre/highlights' 65 unused theme loaders are unreachable dead code.
function dropUnusedShikiPlugin(): Plugin {
  const virtualId = "\0falq:shiki-disabled";
  const emptyThemingShikiId = "\0falq:pierre-theming-shiki-disabled";
  const highlightsThemesLoaderRe = /[/\\]@pierre[/\\]highlights[/\\]dist[/\\]themes[/\\]loader\.js$/;
  return {
    name: "falq:drop-unused-shiki",
    enforce: "pre",
    resolveId(source, importer) {
      if (
        (importer?.includes("@pierre/theming") || importer?.includes("@pierre+theming")) &&
        (source === "./collections/shiki.js" ||
          source === "./collections/pierre.js" ||
          source === "shiki/core" ||
          source.startsWith("@shikijs/themes/") ||
          source.startsWith("@pierre/theme/"))
      ) {
        return source === "shiki/core" ? virtualId : emptyThemingShikiId;
      }
      if (
        (importer?.includes("@pierre/diffs") || importer?.includes("@pierre+diffs")) &&
        (source === "@pierre/theming/themes" ||
          source === "./backends/shiki.js" ||
          /^\.\/shiki-[\w-]+\.js$/.test(source) ||
          source === "shiki/langs" ||
          source === "shiki/themes" ||
          source === "shiki/core" ||
          source === "shiki/wasm" ||
          source === "shiki/engine/oniguruma" ||
          source === "shiki/engine/javascript")
      ) {
        return source === "@pierre/theming/themes" ? emptyThemingShikiId : virtualId;
      }
      return null;
    },
    load(id) {
      if (highlightsThemesLoaderRe.test(id)) {
        return `export const themes = {
  "pierre-dark": () => import("@pierre/highlights/themes/pierre-dark"),
  "pierre-light": () => import("@pierre/highlights/themes/pierre-light"),
};
`;
      }
      if (id === emptyThemingShikiId) {
        return `const emptyCollection = {
  getTheme() { return undefined; },
  getThemes() { return []; },
  getThemeNames() { return []; },
  hasTheme() { return false; },
  orderBy() { return emptyCollection; },
  pick() { return emptyCollection; },
  registerInto() {},
};
export const shikiThemes = emptyCollection;
export const pierreThemes = emptyCollection;
export const themes = emptyCollection;
export function createTheme(config) { return config; }
export default {};
`;
      }
      if (id !== virtualId) return null;
      return `export class ShikiHighlighter { static async create() { throw new Error("Shiki disabled; use @pierre/highlights."); } }
export const bundledLanguages = {};
export const bundledThemes = {};
export function normalizeTheme(theme) { return theme; }
export function createHighlighterCore() { throw new Error("Shiki disabled; use @pierre/highlights."); }
export function createCssVariablesTheme() { return {}; }
export function createOnigurumaEngine() { throw new Error("Shiki disabled; use @pierre/highlights."); }
export function createJavaScriptRegexEngine() { throw new Error("Shiki disabled; use @pierre/highlights."); }
export default {};
`;
    },
  };
}

// @pierre/highlights/dist/default.js imports a 404 KB base64-inlined highlights.wasm.mjs,
// which gets duplicated in both the main bundle and the diff worker bundle.
// Replace default.js in production builds so both main and worker fetch + stream-compile the single
// shared content-hashed /assets/highlights-<hash>.wasm asset (precompressed and cached once).
function extractHighlightsWasmPlugin(): Plugin {
  const highlightsDefaultRe = /[/\\]@pierre[/\\]highlights[/\\]dist[/\\]default\.js$/;
  return {
    name: "falq:extract-highlights-wasm",
    apply: "build",
    enforce: "pre",
    load(id) {
      if (!highlightsDefaultRe.test(id)) return null;
      return `import { StreamTokenizer, codeToHtml, codeToTokens, createHighlighter, init, isSupportedLanguage } from "./highlighter.js";
import { LiveTokenizer, tokenNames } from "./live.js";
import "./index.js";
import wasmUrl from "./highlights.wasm?url";

const response = await fetch(wasmUrl);
if (!response.ok) {
  throw new Error(\`Failed to load highlights.wasm: \${response.status} \${response.statusText}\`);
}
const isWasm = response.headers.get("content-type")?.startsWith("application/wasm") ?? false;
const wasmModule = isWasm
  ? await WebAssembly.compileStreaming(response)
  : await WebAssembly.compile(await response.arrayBuffer());
init(wasmModule);

export { LiveTokenizer, StreamTokenizer, codeToHtml, codeToTokens, createHighlighter, init, isSupportedLanguage, tokenNames };
`;
    },
  };
}

// @pierre/words/dist/words.wasm.mjs base64-inlines the 106.8 KB words.wasm binary as 142 KB of JS.
// Replace it in production builds so both wordsHast and MermaidDiagram fetch the single
// content-hashed /assets/words-<hash>.wasm asset (precompressed and cached once).
function extractWordsWasmPlugin(): Plugin {
  const wordsWasmRe = /[/\\]@pierre[/\\]words[/\\]dist[/\\]words\.wasm\.mjs$/;
  return {
    name: "falq:extract-words-wasm",
    apply: "build",
    enforce: "pre",
    load(id) {
      if (!wordsWasmRe.test(id)) return null;
      return `import wasmUrl from "./words.wasm?url";

const response = await fetch(wasmUrl);
if (!response.ok) {
  throw new Error(\`Failed to load words.wasm: \${response.status} \${response.statusText}\`);
}
const bytes = new Uint8Array(await response.arrayBuffer());
export default bytes;
`;
    },
  };
}

// Emits <link rel="modulepreload"> hints for core boot chunks (main, vendor-react, vendor-base-ui,
// runtime, ChatView) so the browser downloads the critical graph in 1 round-trip instead of waiting
// for bootstrap.ts -> import("./main") serially.
function modulePreloadBootChunksPlugin(): Plugin {
  const CORE_BOOT_CHUNK_RE =
    /(?:^|\/)(?:main|vendor-react|vendor-base-ui|runtime|ChatView)(?:-[^/]+)?\.js$/;
  return {
    name: "falq:modulepreload-boot-chunks",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        if (!ctx.bundle || !ctx.path.endsWith("index.html")) return html;
        const hrefs: string[] = [];
        for (const item of Object.values(ctx.bundle)) {
          if (item.type !== "chunk") continue;
          if (!CORE_BOOT_CHUNK_RE.test(item.fileName)) continue;
          const href = `/${item.fileName.replace(/^\/+/, "")}`;
          if (!html.includes(`href="${href}"`) && !hrefs.includes(href)) {
            hrefs.push(href);
          }
        }
        if (hrefs.length === 0) return html;
        return {
          html,
          tags: hrefs.map((href) => ({
            tag: "link",
            attrs: { rel: "modulepreload", crossorigin: "", href },
            injectTo: "head" as const,
          })),
        };
      },
    },
  };
}

// Stamps index.html's title with the name branding.ts resolves once the app
// loads, so a tab opens on the right channel instead of flashing another's.
function bootstrapTitlePlugin(): Plugin {
  let development = false;
  return {
    name: "t3code:bootstrap-title",
    configResolved(config) {
      // The same flag Vite exposes to the app as import.meta.env.DEV.
      development = !config.isProduction;
    },
    transformIndexHtml(html) {
      const stageLabel = resolveWebAppStageLabel({
        hostedAppChannel: configuredHostedAppChannel,
        development,
      });
      const title = formatAppDisplayName({ baseName: "T3 Code", stageLabel });
      return html.replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`);
    },
  };
}

export default defineConfig(({ command, mode }) => {
  return {
    run: {
      tasks: {
        test: {
          command: "vp test run --passWithNoTests --project unit --project browser",
          cache: {
            // Vitest reads and rewrites these caches while running otherwise unchanged tests.
            input: [
              { auto: true },
              "!**/node_modules/.vite/**",
              "!**/node_modules/.vitest-cache/**",
            ],
            output: [],
            untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
          },
        },
      },
    },
    assetsInclude: ["**/*.wasm"],
    plugins: [
      dropUnusedShikiPlugin(),
      extractHighlightsWasmPlugin(),
      extractWordsWasmPlugin(),
      bootstrapTitlePlugin(),
      modulePreloadBootChunksPlugin(),
      devCompressionPlugin(),
      chunkCycleGuardPlugin(),
      dropUnreferencedAssetsPlugin(),
      tanstackRouter({ autoCodeSplitting: true }),
      // Precompute before React Compiler, without loading GT's compiler in dev or tests (generaltranslation/gt#3093).
      command === "build"
        ? import("@generaltranslation/compiler").then(({ vite }) => vite())
        : undefined,
      react({ compiler: true }),
      tailwindPlugins(bundledDev),
      warmBundledDevPlugin(),
      bundledDev ? bundledDevStableNamesPlugin() : undefined,
      serviceWorkerPlugin(),
      precompressPlugin(),
    ],
    optimizeDeps: {
      include: [
        "@pierre/diffs",
        "@pierre/diffs/edit",
        "@pierre/diffs/react",
        "@pierre/diffs/worker/worker.js",
        "@t3tools/client-runtime > @zip.js/zip.js/index-native.cjs",
        "effect/Array",
        "effect/Order",
        "react-dom/client",
      ],
    },
    define: {
      "import.meta.env.VITE_WS_URL": JSON.stringify(process.env.VITE_WS_URL?.trim() ?? ""),
      "import.meta.env.VITE_HTTP_URL": JSON.stringify(process.env.VITE_HTTP_URL?.trim() ?? ""),
      "import.meta.env.VITE_HOSTED_APP_CHANNEL": JSON.stringify(configuredHostedAppChannel),
      "import.meta.env.VITE_RELEASE_CHANNEL": JSON.stringify(configuredReleaseChannel),
      "import.meta.env.APP_VERSION": JSON.stringify(process.env.APP_VERSION?.trim() || pkg.version),
    },
    resolve: {
      tsconfigPaths: true,
      dedupe: ["react", "react-dom"],
    },
    // Dev transforms default to esnext, so Safari gets `using` it cannot parse.
    // Mirror the build's baseline-widely-available list; Oxc lowers `using` for
    // chrome111 (its compat data has no Safari entry, so safari16.4 alone won't).
    oxc: {
      target: ["chrome111", "edge111", "firefox114", "safari16.4", "ios16.4"],
    },
    experimental: {
      bundledDev,
    },
    server: {
      host,
      port,
      strictPort: true,
      // Tailscale-controlled DNS prevents attacker rebinding.
      allowedHosts: [".ts.net"],
      // Warm the module graph before first request to avoid serial import transforms.
      // Bundled dev ignores this; warmBundledDevPlugin handles it there.
      warmup: {
        clientFiles: ["./src/main.tsx"],
      },
      watch: { exclude: rolldownWatchExclude },
      // Tests render against an in-process fake environment; a proxy would route them to a live server.
      ...(mode === "test"
        ? {}
        : {
            proxy: {
              "^/api(?:/|$)": { target: falqApiUrl, changeOrigin: false, ws: true },
              // Extensions' bundles and stylesheets, which the page loads by address.
              "^/extensions/ui(?:/|$)": { target: falqApiUrl, changeOrigin: false },
              "^/ws(?:/|\\?|$)": { target: falqApiUrl, changeOrigin: false, ws: true },
            },
          }),
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      manifest: true,
      sourcemap: false,
      rolldownOptions: {
        input: ["index.html", "epub-preview.html"],
        output: {
          codeSplitting: {
            minSize: 20_000,
            groups: [
              {
                name: "vendor-react",
                test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
                priority: 30,
              },
              {
                name: "vendor-effect",
                test: /[\\/]node_modules[\\/]effect[\\/](?!.*(?:observability[\\/]Otlp|testing))/,
                minShareCount: 2,
                priority: 20,
              },
              {
                name: "vendor-base-ui",
                test: /[\\/]node_modules[\\/]@base-ui[\\/]/,
                minShareCount: 2,
                priority: 10,
              },
            ],
          },
          // PDF.js resolves decoder modules and ICC data relative to wasmUrl.
          assetFileNames: (asset) =>
            asset.originalFileNames.some((path) => /[/\\]pdfjs-dist[/\\]wasm[/\\]/.test(path))
              ? `assets/pdfjs-${pdfjsPkg.version}/[name][extname]`
              : "assets/[name]-[hash][extname]",
        },
      },
    },
    worker: {
      format: "es",
      plugins: () => [
        dropUnusedShikiPlugin(),
        extractHighlightsWasmPlugin(),
        extractWordsWasmPlugin(),
      ],
    },
    test: {
      projects: [defineProject(unitTestProject), defineProject(browserTestProject)],
    },
  };
});

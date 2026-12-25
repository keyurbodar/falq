import {
  getResolvedOrResolveTheme,
  hasResolvedThemes,
  registerCustomTheme,
  resolveTheme,
} from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs/types";
import type { ThemeSyntax } from "@t3tools/shared/themePalettes";
import { type M, mSource, msg } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import type { MessageResolver } from "../i18n/messages";
import {
  getAppliedThemeSyntax,
  notifyThemeSyntaxListeners,
  subscribeToThemeSyntax,
} from "../themePalette";
import {
  DIFF_PARSE_WORKER_NAME,
  FNV_OFFSET_BASIS_32,
  FNV_PRIME_32,
  GIT_IGNORED_WHITESPACE,
  parsePatch,
  type DiffParseJob,
  type DiffParseResponse,
  type ParsedPatchFiles,
} from "./diffParse.worker";
import { READABLE_LIGHT_THEME_NAME } from "./readableSyntaxTheme";

export { GIT_IGNORED_WHITESPACE };

// Light mode uses a darker pierre-light so syntax stays readable on every code surface.
export const DIFF_THEME_NAMES = {
  light: READABLE_LIGHT_THEME_NAME,
  dark: "pierre-dark",
} as const;

export type DiffThemeName = string;

const syntaxThemeNames = new WeakMap<ThemeSyntax, string>();
const registeredSyntaxThemes = new Set<string>();
const loadingSyntaxThemes = new Set<string>();

// Highlights caches a palette by name, and a re-imported theme keeps its id, so the name follows
// the colors.
function syntaxThemeName(theme: "light" | "dark", syntax: ThemeSyntax): string {
  const known = syntaxThemeNames.get(syntax);
  if (known) return known;
  const name = `t3-syntax-${theme}-${fnv1a32(JSON.stringify(syntax)).toString(36)}`;
  syntaxThemeNames.set(syntax, name);
  return name;
}

// Imported syntax colors become a Highlights palette once it resolves; until then code keeps Pierre.
export function resolveDiffThemeName(theme: "light" | "dark"): DiffThemeName {
  const syntax = getAppliedThemeSyntax(theme);
  if (!syntax) return DIFF_THEME_NAMES[theme];
  const name = syntaxThemeName(theme, syntax);
  if (hasResolvedThemes([name], "highlights")) return name;
  if (!registeredSyntaxThemes.has(name)) {
    registeredSyntaxThemes.add(name);
    registerCustomTheme(
      name,
      async () => {
        const base = await getResolvedOrResolveTheme(DIFF_THEME_NAMES[theme], "highlights");
        if (!base.zed) throw new Error(`${DIFF_THEME_NAMES[theme]} has no Highlights palette`);
        const foreground = syntax.foreground?.color;
        return {
          ...base.zed,
          name,
          style: {
            ...base.zed.style,
            ...(foreground ? { "editor.foreground": foreground } : {}),
            syntax,
          },
        };
      },
      "zed",
    );
  }
  if (!loadingSyntaxThemes.has(name)) {
    loadingSyntaxThemes.add(name);
    // A failed load is forgotten, so the next read tries again, as Pierre's own loaders do.
    resolveTheme(name, "highlights")
      .then(notifyThemeSyntaxListeners, (cause: unknown) =>
        console.error(`Could not load the ${name} code theme.`, cause),
      )
      .finally(() => loadingSyntaxThemes.delete(name));
  }
  return DIFF_THEME_NAMES[theme];
}

export function useDiffThemeName(theme: "light" | "dark"): DiffThemeName {
  return useSyncExternalStore(subscribeToThemeSyntax, () => resolveDiffThemeName(theme));
}

export function fnv1a32(
  input: string,
  seed = FNV_OFFSET_BASIS_32,
  multiplier = FNV_PRIME_32,
): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, multiplier) >>> 0;
  }
  return hash >>> 0;
}

export type RenderablePatch =
  | {
      kind: "files";
      files: FileDiffMetadata[];
      sourceFiles: FileDiffMetadata[];
    }
  | {
      kind: "raw";
      text: string;
      reason: string;
    };

export interface DiffLineStat {
  additions: number;
  deletions: number;
}

export function getDiffLineStat(files: ReadonlyArray<FileDiffMetadata>): DiffLineStat {
  return files.reduce<DiffLineStat>(
    (total, file) => {
      for (const hunk of file.hunks) {
        total.additions += hunk.additionLines;
        total.deletions += hunk.deletionLines;
      }

      return total;
    },
    { additions: 0, deletions: 0 },
  );
}

interface RenderablePatchOptions {
  ignoreWhitespace?: boolean;
  /** Compact Pierre source offsets for partial-patch rows; retain collapsedBefore for separators. */
  compactPartialHunkOffsets?: boolean;
}

// The byte budget counts patch text only; the parsed metadata each entry retains adds a multiple of it.
const RENDERABLE_PATCH_CACHE_MAX_ENTRIES = 32;
const RENDERABLE_PATCH_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const RENDERABLE_PATCH_CACHE_MAX_ENTRY_BYTES = RENDERABLE_PATCH_CACHE_MAX_BYTES / 4;

interface CachedRenderablePatch extends DiffParseJob {
  readonly result: Extract<RenderablePatch, { kind: "files" }>;
  readonly bytes: number;
}

const renderablePatchCache: CachedRenderablePatch[] = [];
let renderablePatchCacheBytes = 0;

interface FileDiffEntryMeta {
  readonly fileKey: string;
  readonly fileVersion: number;
}

// Templates are indexed by their shared `hunks` array so shallow clones reuse cached hashes without clone-time writes.
const cachedTemplateByHunks = new WeakMap<FileDiffMetadata["hunks"], FileDiffMetadata>();
const cachedTemplateMeta = new WeakMap<FileDiffMetadata, FileDiffEntryMeta>();
const cachedRenamedTemplateMeta = new WeakMap<FileDiffMetadata, Map<string, FileDiffEntryMeta>>();

// Pierre mutates hydrated FileDiffMetadata in place, so hand callers shallow file copies.
function cloneCachedRenderablePatch(
  result: Extract<RenderablePatch, { kind: "files" }>,
): Extract<RenderablePatch, { kind: "files" }> {
  const source = result.files;
  const files = new Array<FileDiffMetadata>(source.length);
  for (let index = 0; index < source.length; index += 1) {
    files[index] = { ...source[index]! };
  }
  return {
    kind: "files",
    files,
    sourceFiles: result.sourceFiles,
  };
}

function isSameJob(left: DiffParseJob, right: DiffParseJob): boolean {
  return (
    left.cacheScope === right.cacheScope &&
    left.ignoreWhitespace === right.ignoreWhitespace &&
    left.compactPartialHunkOffsets === right.compactPartialHunkOffsets &&
    left.patch === right.patch
  );
}

function lookupCachedRenderablePatch(
  job: DiffParseJob,
): Extract<RenderablePatch, { kind: "files" }> | null {
  const index = renderablePatchCache.findIndex((entry) => isSameJob(entry, job));
  if (index === -1) return null;
  const entry = renderablePatchCache[index]!;
  if (index > 0) {
    renderablePatchCache.splice(index, 1);
    renderablePatchCache.unshift(entry);
  }
  return cloneCachedRenderablePatch(entry.result);
}

function storeCachedRenderablePatch(entry: CachedRenderablePatch): boolean {
  if (entry.bytes > RENDERABLE_PATCH_CACHE_MAX_ENTRY_BYTES) return false;
  while (
    renderablePatchCache.length > 0 &&
    (renderablePatchCache.length >= RENDERABLE_PATCH_CACHE_MAX_ENTRIES ||
      renderablePatchCacheBytes + entry.bytes > RENDERABLE_PATCH_CACHE_MAX_BYTES)
  ) {
    const evicted = renderablePatchCache.pop()!;
    renderablePatchCacheBytes -= evicted.bytes;
  }
  renderablePatchCache.unshift(entry);
  renderablePatchCacheBytes += entry.bytes;
  rememberTemplates(entry.result.files);
  return true;
}

function rememberTemplates(files: ReadonlyArray<FileDiffMetadata>): void {
  for (const file of files) cachedTemplateByHunks.set(file.hunks, file);
}

// Up to this size a patch parses within a frame, so it shows without a trip to the worker.
const SYNC_PARSE_MAX_LENGTH = 40 * 1024;
// Diffing again without whitespace costs lines times edits, so it leaves the page sooner.
const SYNC_WHITESPACE_PARSE_MAX_LENGTH = 8 * 1024;
// How long a parse nobody waits for may hold up the next one before its worker is replaced.
const STALE_PARSE_GRACE_MS = 100;

/** A parse some mounted view waits for or shows; its result outlives the cache's limits. */
interface HeldParse {
  readonly id: number;
  readonly job: DiffParseJob;
  holders: number;
  outcome: ParsedPatchFiles | "failed" | null;
}

const heldParses: HeldParse[] = [];
const parseListeners = new Set<() => void>();
let parseWorker: Worker | null = null;
let parseWorkerUnavailable = false;
let runningParse: HeldParse | null = null;
let nextParseId = 0;

function subscribeToParses(listener: () => void): () => void {
  parseListeners.add(listener);
  return () => parseListeners.delete(listener);
}

function parsesInWorker(job: DiffParseJob): boolean {
  const limit = job.ignoreWhitespace ? SYNC_WHITESPACE_PARSE_MAX_LENGTH : SYNC_PARSE_MAX_LENGTH;
  return job.patch.length > limit && !parseWorkerUnavailable && typeof Worker === "function";
}

function findHeldParse(job: DiffParseJob): HeldParse | undefined {
  return heldParses.find((held) => isSameJob(held.job, job));
}

/** Whether reading the job's result now would not parse a large patch on this thread. */
function isParseReady(job: DiffParseJob): boolean {
  if (!parsesInWorker(job)) return true;
  const held = findHeldParse(job);
  if (held) return held.outcome !== null;
  return renderablePatchCache.some((entry) => isSameJob(entry, job));
}

function finishParse(held: HeldParse, outcome: ParsedPatchFiles | "failed"): void {
  held.outcome = outcome;
  if (outcome !== "failed" && outcome.files.length > 0) {
    rememberTemplates(outcome.files);
    storeCachedRenderablePatch({
      ...held.job,
      result: { kind: "files", files: outcome.files, sourceFiles: outcome.sourceFiles },
      bytes: held.job.patch.length * 2,
    });
  }
  for (const listener of parseListeners) listener();
}

function stopParseWorker(): void {
  parseWorker?.terminate();
  parseWorker = null;
  runningParse = null;
}

function startParseWorker(): Worker | null {
  if (parseWorker) return parseWorker;
  try {
    const worker = new Worker(new URL("./diffParse.worker.ts", import.meta.url), {
      type: "module",
      name: DIFF_PARSE_WORKER_NAME,
    });
    worker.addEventListener("message", ({ data }: MessageEvent<DiffParseResponse>) => {
      const finished = runningParse;
      if (finished?.id !== data.id) return;
      runningParse = null;
      finishParse(finished, "parsed" in data ? data.parsed : "failed");
      runNextParse();
    });
    worker.addEventListener("error", failParseWorker);
    parseWorker = worker;
    return worker;
  } catch {
    failParseWorker();
    return null;
  }
}

/** Without a worker every patch counts as ready, and reading it parses it on this thread. */
function failParseWorker(): void {
  parseWorkerUnavailable = true;
  stopParseWorker();
  for (const listener of parseListeners) listener();
}

function runNextParse(): void {
  if (parseWorkerUnavailable) return;
  const next = heldParses.find((held) => held.outcome === null && held !== runningParse);
  if (!next) return;
  if (runningParse) {
    const stale = runningParse;
    if (stale.holders > 0) return;
    setTimeout(() => {
      if (runningParse !== stale || stale.holders > 0) return;
      stopParseWorker();
      runNextParse();
    }, STALE_PARSE_GRACE_MS);
    return;
  }
  const worker = startParseWorker();
  if (!worker) return;
  runningParse = next;
  worker.postMessage({ id: next.id, job: next.job });
}

/** Parses the job in the worker unless that is done, and keeps the result until released. */
function holdParse(job: DiffParseJob): () => void {
  let held = findHeldParse(job);
  if (!held) {
    if (runningParse && isSameJob(runningParse.job, job)) {
      held = runningParse;
    } else {
      const cached = renderablePatchCache.find((entry) => isSameJob(entry, job));
      nextParseId += 1;
      held = { id: nextParseId, job, holders: 0, outcome: cached?.result ?? null };
    }
    heldParses.push(held);
  }
  const parse = held;
  parse.holders += 1;
  runNextParse();
  return () => {
    parse.holders -= 1;
    // A queued parse is dropped here; one already running gives way when another is waiting.
    if (parse.holders === 0) heldParses.splice(heldParses.indexOf(parse), 1);
  };
}

export function getRenderablePatch(
  patch: string | undefined,
  cacheScope = "diff-panel",
  options: RenderablePatchOptions = {},
  resolve: MessageResolver = mSource,
): RenderablePatch | null {
  if (!patch) return null;

  const job = parseJob(patch, cacheScope, options);
  const cached = lookupCachedRenderablePatch(job);
  if (cached !== null) return cached;

  if (!patch.trim()) return null;

  const held = findHeldParse(job)?.outcome;
  try {
    if (held === "failed") throw new Error("The worker could not parse the patch");
    const { files, sourceFiles } = held ?? parsePatch(job);
    if (files.length > 0) {
      const result: Extract<RenderablePatch, { kind: "files" }> = {
        kind: "files",
        files,
        sourceFiles,
      };
      // Only "files" results are cached; "raw" fallbacks carry locale-dependent strings from `resolve`.
      const stored = storeCachedRenderablePatch({ ...job, result, bytes: patch.length * 2 });
      return stored || held ? cloneCachedRenderablePatch(result) : result;
    }

    return {
      kind: "raw",
      text: patch,
      reason: resolve(msg("Unsupported diff format. Showing raw patch.")),
    };
  } catch {
    return {
      kind: "raw",
      text: patch,
      reason: resolve(msg("Failed to parse patch. Showing raw patch.")),
    };
  }
}

function parseJob(
  patch: string,
  cacheScope: string,
  options: RenderablePatchOptions,
): DiffParseJob {
  return {
    patch,
    cacheScope,
    ignoreWhitespace: options.ignoreWhitespace === true,
    compactPartialHunkOffsets: options.compactPartialHunkOffsets === true,
  };
}

export interface PatchSection {
  readonly key: string;
  readonly relativePath: string;
  readonly diff: string;
}

/**
 * Several patches as one file list. Each file is named from the folder the patches share, so the
 * same path in two repositories stays two files.
 */
export function getRenderablePatchSections(
  sections: ReadonlyArray<PatchSection>,
  cacheScope = "diff-panel",
  options: RenderablePatchOptions = {},
  m: M = mSource,
): RenderablePatch | null {
  const files: FileDiffMetadata[] = [];
  const sourceFiles: FileDiffMetadata[] = [];
  for (const section of sections) {
    const patch = getRenderablePatch(
      section.diff,
      sectionCacheScope(cacheScope, section),
      options,
      m,
    );
    if (patch === null) continue;
    if (patch.kind === "raw") {
      return { ...patch, text: sections.map((entry) => entry.diff).join("\n") };
    }
    const prefix = section.relativePath === "" ? "" : `${section.relativePath}/`;
    const inFolder = (file: FileDiffMetadata): FileDiffMetadata =>
      prefix === ""
        ? file
        : {
            ...file,
            name: `${prefix}${file.name}`,
            ...(file.prevName === undefined ? {} : { prevName: `${prefix}${file.prevName}` }),
          };
    files.push(...patch.files.map(inFolder));
    sourceFiles.push(...patch.sourceFiles.map(inFolder));
  }
  return files.length === 0 ? null : { kind: "files", files, sourceFiles };
}

function sectionCacheScope(cacheScope: string, section: PatchSection): string {
  return `${cacheScope}:${section.key}`;
}

/** What a view shows: one patch, or the sections of several repositories when there are any. */
export interface PatchRequest {
  /** Requests with the same key replace each other: the last one shows until the next is parsed. */
  readonly viewKey: string;
  readonly cacheScope: string;
  readonly patch: string | undefined;
  readonly sections: ReadonlyArray<PatchSection>;
  readonly options: RenderablePatchOptions;
}

export function getRequestedPatch(
  request: PatchRequest,
  resolve: M = mSource,
): RenderablePatch | null {
  return request.sections.length > 0
    ? getRenderablePatchSections(request.sections, request.cacheScope, undefined, resolve)
    : getRenderablePatch(request.patch, request.cacheScope, request.options, resolve);
}

function requestJobs(request: PatchRequest): DiffParseJob[] {
  if (request.sections.length > 0) {
    return request.sections.map((section) =>
      parseJob(section.diff, sectionCacheScope(request.cacheScope, section), {}),
    );
  }
  return request.patch ? [parseJob(request.patch, request.cacheScope, request.options)] : [];
}

function isSameRequest(left: PatchRequest, right: PatchRequest): boolean {
  if (left === right) return true;
  if (
    left.viewKey !== right.viewKey ||
    left.patch !== right.patch ||
    left.sections.length !== right.sections.length ||
    left.sections.some(
      (section, index) => section.relativePath !== right.sections[index]!.relativePath,
    )
  ) {
    return false;
  }
  const rightJobs = requestJobs(right);
  return requestJobs(left).every((job, index) => isSameJob(job, rightJobs[index]!));
}

function holdRequest(request: PatchRequest | null): (() => void) | undefined {
  if (!request) return undefined;
  const releases = requestJobs(request).filter(parsesInWorker).map(holdParse);
  return () => {
    for (const release of releases) release();
  };
}

/**
 * The request to show now, whose patches `getRequestedPatch` can read without parsing a large one
 * on this thread: `next` once it is parsed, until then the last one shown under its `viewKey`, or
 * null. Small patches are ready on the first render.
 */
export function useParsedPatchRequest(next: PatchRequest): PatchRequest | null {
  const [request, setRequest] = useState(next);
  const [shown, setShown] = useState<PatchRequest | null>(null);
  const current = isSameRequest(request, next) ? request : next;
  if (current !== request) setRequest(current);
  const isReady = useSyncExternalStore(subscribeToParses, () =>
    requestJobs(current).every(isParseReady),
  );
  const visible = isReady ? current : shown?.viewKey === current.viewKey ? shown : null;
  if (visible !== shown) setShown(visible);
  // Held apart from the current request, so what shows stays parsed while its successor is not.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the shown patches' parsed files for as long as they show
  useEffect(() => holdRequest(visible), [visible]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the worker parse, and drops it when another request replaces this one
  useEffect(() => holdRequest(current), [current]);
  return visible;
}

/** Uses the parser-decoded filename, including Git's quoted and escaped names. */
export function resolveFileDiffPath(fileDiff: FileDiffMetadata): string {
  return fileDiff.name ?? fileDiff.prevName ?? "";
}

export function resolveFileDiffPreviousPath(fileDiff: FileDiffMetadata): string {
  return fileDiff.prevName ?? fileDiff.name ?? "";
}

/** Includes change type to distinguish deletion/addition pairs for file-to-symlink changes. */
export function buildFileDiffIdentityKey(fileDiff: FileDiffMetadata): string {
  return `${resolveFileDiffPreviousPath(fileDiff)}\u0000${resolveFileDiffPath(fileDiff)}\u0000${fileDiff.type}`;
}

export function buildFileDiffRenderKey(fileDiff: FileDiffMetadata): string {
  const cacheKey = fileDiff.cacheKey;
  if (!cacheKey) return `${fileDiff.prevName ?? "none"}:${fileDiff.name}`;

  return cacheKey.endsWith(":hydrated") ? cacheKey.slice(0, -":hydrated".length) : cacheKey;
}

const HASH_TAG_UNDEFINED = 1;
const HASH_TAG_STRING = 2;
const HASH_TAG_NUMBER = 3;
const HASH_TAG_BOOLEAN = 4;

function mixHashWord(hash: number, word: number): number {
  return Math.imul(hash ^ (word | 0), FNV_PRIME_32) >>> 0;
}

function hashOptionalString(hash: number, value: string | undefined): number {
  if (value === undefined) return mixHashWord(hash, HASH_TAG_UNDEFINED);
  let next = mixHashWord(mixHashWord(hash, HASH_TAG_STRING), value.length);
  for (let index = 0; index < value.length; index += 1) {
    next = Math.imul(next ^ value.charCodeAt(index), FNV_PRIME_32) >>> 0;
  }
  return next;
}

function hashOptionalNumber(hash: number, value: number | undefined): number {
  if (value === undefined) return mixHashWord(hash, HASH_TAG_UNDEFINED);
  return mixHashWord(mixHashWord(hash, HASH_TAG_NUMBER), value);
}

function hashOptionalBoolean(hash: number, value: boolean | undefined): number {
  if (value === undefined) return mixHashWord(hash, HASH_TAG_UNDEFINED);
  return mixHashWord(mixHashWord(hash, HASH_TAG_BOOLEAN), value ? 1 : 0);
}

function matchesCachedTemplateCore(
  fileDiff: FileDiffMetadata,
  template: FileDiffMetadata,
): boolean {
  return (
    fileDiff.lang === template.lang &&
    fileDiff.newObjectId === template.newObjectId &&
    fileDiff.prevObjectId === template.prevObjectId &&
    fileDiff.mode === template.mode &&
    fileDiff.prevMode === template.prevMode &&
    fileDiff.type === template.type &&
    fileDiff.isPartial === template.isPartial &&
    fileDiff.splitLineCount === template.splitLineCount &&
    fileDiff.unifiedLineCount === template.unifiedLineCount &&
    fileDiff.additionLines === template.additionLines &&
    fileDiff.deletionLines === template.deletionLines
  );
}

// Pierre's whole-patch cache key would repaint every file when one changes.
function computeFileDiffContentVersion(fileDiff: FileDiffMetadata): number {
  let hash = FNV_OFFSET_BASIS_32 >>> 0;

  hash = hashOptionalString(hash, fileDiff.name);
  hash = hashOptionalString(hash, fileDiff.prevName);
  hash = hashOptionalString(hash, fileDiff.lang);
  hash = hashOptionalString(hash, fileDiff.newObjectId);
  hash = hashOptionalString(hash, fileDiff.prevObjectId);
  hash = hashOptionalString(hash, fileDiff.mode);
  hash = hashOptionalString(hash, fileDiff.prevMode);
  hash = hashOptionalString(hash, fileDiff.type);
  hash = hashOptionalBoolean(hash, fileDiff.isPartial);
  hash = hashOptionalNumber(hash, fileDiff.splitLineCount);
  hash = hashOptionalNumber(hash, fileDiff.unifiedLineCount);

  hash = mixHashWord(hash, fileDiff.additionLines.length);
  for (const line of fileDiff.additionLines) hash = hashOptionalString(hash, line);
  hash = mixHashWord(hash, fileDiff.deletionLines.length);
  for (const line of fileDiff.deletionLines) hash = hashOptionalString(hash, line);
  hash = mixHashWord(hash, fileDiff.hunks.length);
  for (const hunk of fileDiff.hunks) {
    hash = hashOptionalNumber(hash, hunk.collapsedBefore);
    hash = hashOptionalNumber(hash, hunk.additionStart);
    hash = hashOptionalNumber(hash, hunk.additionCount);
    hash = hashOptionalNumber(hash, hunk.additionLines);
    hash = hashOptionalNumber(hash, hunk.additionLineIndex);
    hash = hashOptionalNumber(hash, hunk.deletionStart);
    hash = hashOptionalNumber(hash, hunk.deletionCount);
    hash = hashOptionalNumber(hash, hunk.deletionLines);
    hash = hashOptionalNumber(hash, hunk.deletionLineIndex);
    hash = hashOptionalString(hash, hunk.hunkContext);
    hash = hashOptionalString(hash, hunk.hunkSpecs);
    hash = hashOptionalNumber(hash, hunk.splitLineStart);
    hash = hashOptionalNumber(hash, hunk.splitLineCount);
    hash = hashOptionalNumber(hash, hunk.unifiedLineStart);
    hash = hashOptionalNumber(hash, hunk.unifiedLineCount);
    hash = hashOptionalBoolean(hash, hunk.noEOFCRAdditions);
    hash = hashOptionalBoolean(hash, hunk.noEOFCRDeletions);
    hash = mixHashWord(hash, hunk.hunkContent.length);
    for (const content of hunk.hunkContent) {
      hash = hashOptionalString(hash, content.type);
      hash = hashOptionalNumber(hash, content.additionLineIndex);
      hash = hashOptionalNumber(hash, content.deletionLineIndex);
      hash = hashOptionalNumber(
        hash,
        content.type === "change" ? content.additions : content.lines,
      );
      hash = hashOptionalNumber(hash, content.type === "change" ? content.deletions : undefined);
    }
  }

  return hash;
}

// Undefined once Pierre has hydrated the clone in place, since its fields no longer match the template.
function cachedFileMeta(fileDiff: FileDiffMetadata): FileDiffEntryMeta | undefined {
  const template = cachedTemplateByHunks.get(fileDiff.hunks);
  if (!template || !matchesCachedTemplateCore(fileDiff, template)) return undefined;
  if (fileDiff.name === template.name && fileDiff.prevName === template.prevName) {
    let meta = cachedTemplateMeta.get(template);
    if (!meta) {
      meta = {
        fileKey: buildFileDiffIdentityKey(template),
        fileVersion: computeFileDiffContentVersion(template),
      };
      cachedTemplateMeta.set(template, meta);
    }
    return meta;
  }
  const nameKey = `${fileDiff.name.length}:${fileDiff.name}:${fileDiff.prevName === undefined ? "u" : `s:${fileDiff.prevName}`}`;
  let byName = cachedRenamedTemplateMeta.get(template);
  if (!byName) {
    byName = new Map();
    cachedRenamedTemplateMeta.set(template, byName);
  }
  let meta = byName.get(nameKey);
  if (!meta) {
    meta = {
      fileKey: buildFileDiffIdentityKey(fileDiff),
      fileVersion: computeFileDiffContentVersion(fileDiff),
    };
    if (byName.size < 16) {
      byName.set(nameKey, meta);
    }
  }
  return meta;
}

const fileEntryCache = new WeakMap<
  FileDiffMetadata,
  { fileDiff: FileDiffMetadata; fileKey: string; fileVersion: number }
>();

export function buildFileDiffContentVersion(fileDiff: FileDiffMetadata): number {
  return cachedFileMeta(fileDiff)?.fileVersion ?? computeFileDiffContentVersion(fileDiff);
}

/** Give repeated blocks independent viewer state without tying identity to patch content. */
export function buildFileDiffEntries(files: ReadonlyArray<FileDiffMetadata>) {
  const occurrences = new Map<string, number>();
  return files.map((fileDiff) => {
    let entry = fileEntryCache.get(fileDiff);
    if (!entry) {
      const meta = cachedFileMeta(fileDiff);
      entry = meta
        ? { fileDiff, fileKey: meta.fileKey, fileVersion: meta.fileVersion }
        : {
            fileDiff,
            fileKey: buildFileDiffIdentityKey(fileDiff),
            fileVersion: computeFileDiffContentVersion(fileDiff),
          };
      fileEntryCache.set(fileDiff, entry);
    }
    const occurrence = occurrences.get(entry.fileKey) ?? 0;
    occurrences.set(entry.fileKey, occurrence + 1);
    return occurrence === 0 ? entry : { ...entry, fileKey: `${entry.fileKey}\u0000${occurrence}` };
  });
}

import { parseDiffFromFile } from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs/types";
import { parsePatchFiles, processFile } from "@pierre/diffs/utils/parsePatchFiles";

// The page imports the parser from here too, for small patches and where there are no workers, so
// this module must stay free of React and of anything that reads the document.

/** Tells the worker from the page, which loads this module without starting a listener. */
export const DIFF_PARSE_WORKER_NAME = "t3-diff-parse";

export interface DiffParseJob {
  readonly patch: string;
  readonly cacheScope: string;
  readonly ignoreWhitespace: boolean;
  readonly compactPartialHunkOffsets: boolean;
}

/** Both lists are empty when the text is not a patch. */
export interface ParsedPatchFiles {
  readonly files: FileDiffMetadata[];
  readonly sourceFiles: FileDiffMetadata[];
}

export type DiffParseResponse =
  | { readonly id: number; readonly parsed: ParsedPatchFiles }
  | { readonly id: number; readonly failed: true };

export const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
export const FNV_PRIME_32 = 0x01000193;
const SECONDARY_HASH_SEED = 0x9e3779b9;
const SECONDARY_HASH_MULTIPLIER = 0x85ebca6b;

function buildPatchCacheKey(patch: string, scope = "diff-panel"): string {
  let primary = FNV_OFFSET_BASIS_32 >>> 0;
  let secondary = SECONDARY_HASH_SEED >>> 0;
  for (let index = 0; index < patch.length; index += 1) {
    const code = patch.charCodeAt(index);
    primary = Math.imul(primary ^ code, FNV_PRIME_32) >>> 0;
    secondary = Math.imul(secondary ^ code, SECONDARY_HASH_MULTIPLIER) >>> 0;
  }
  return `${scope}:${patch.length}:${primary.toString(36)}:${secondary.toString(36)}`;
}

// Only what `git diff -w` ignores: Unicode spaces and the byte-order mark are real changes.
export const GIT_IGNORED_WHITESPACE = /[ \t\r\n]/g;

// A diff costs lines times edits, so a rewritten file would freeze the app. A line that only one
// side has never matches: leaving those lines out and putting them back gives the same rows.
function diffStrippedText(oldText: string, newText: string) {
  const oldLines = oldText.split("\n").slice(0, -1);
  const newLines = newText.split("\n").slice(0, -1);
  const inOld = new Set(oldLines);
  const inNew = new Set(newLines);
  const oldShared = [...oldLines.keys()].filter((index) => inNew.has(oldLines[index]!));
  const newShared = [...newLines.keys()].filter((index) => inOld.has(newLines[index]!));
  const shared = parseDiffFromFile(
    { name: "a", contents: oldShared.map((index) => `${oldLines[index]}\n`).join("") },
    { name: "b", contents: newShared.map((index) => `${newLines[index]}\n`).join("") },
    { context: Infinity, preferredDiffLib: "@pierre/patches" },
  ).hunks[0]?.hunkContent ?? [
    { type: "context", lines: oldShared.length, additionLineIndex: 0, deletionLineIndex: 0 },
  ];
  let patch = `--- a\n+++ b\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n`;
  let oldIndex = 0;
  let newIndex = 0;
  const addChanges = (oldEnd = oldLines.length, newEnd = newLines.length) => {
    while (oldIndex < oldEnd) patch += `-${oldLines[oldIndex++]}\n`;
    while (newIndex < newEnd) patch += `+${newLines[newIndex++]}\n`;
  };
  for (const block of shared) {
    if (block.type === "change") continue;
    for (let line = 0; line < block.lines; line += 1) {
      addChanges(
        oldShared[block.deletionLineIndex + line],
        newShared[block.additionLineIndex + line],
      );
      patch += ` ${oldLines[oldIndex++]}\n`;
      newIndex += 1;
    }
  }
  addChanges();
  return processFile(patch)?.hunks[0];
}

function hideWhitespaceChanges(file: FileDiffMetadata): FileDiffMetadata {
  let splitDelta = 0;
  let unifiedDelta = 0;
  const hunks = file.hunks.map((hunk) => {
    // Re-diffing a one-sided hunk hides nothing but can move changed lines onto repeated context.
    if (hunk.additionLines === 0 || hunk.deletionLines === 0) {
      return {
        ...hunk,
        splitLineStart: hunk.splitLineStart + splitDelta,
        unifiedLineStart: hunk.unifiedLineStart + unifiedDelta,
      };
    }
    const oldContents = file.deletionLines
      .slice(hunk.deletionLineIndex, hunk.deletionLineIndex + hunk.deletionCount)
      .map((line) => `${line.replace(GIT_IGNORED_WHITESPACE, "")}\n`)
      .join("");
    const newContents = file.additionLines
      .slice(hunk.additionLineIndex, hunk.additionLineIndex + hunk.additionCount)
      .map((line) => `${line.replace(GIT_IGNORED_WHITESPACE, "")}\n`)
      .join("");
    const filtered =
      oldContents === newContents ? undefined : diffStrippedText(oldContents, newContents);
    const next = {
      ...hunk,
      additionLines: filtered?.additionLines ?? 0,
      deletionLines: filtered?.deletionLines ?? 0,
      hunkContent: filtered
        ? filtered.hunkContent.map((content) => ({
            ...content,
            additionLineIndex: content.additionLineIndex + hunk.additionLineIndex,
            deletionLineIndex: content.deletionLineIndex + hunk.deletionLineIndex,
          }))
        : [
            {
              type: "context" as const,
              lines: hunk.additionCount,
              additionLineIndex: hunk.additionLineIndex,
              deletionLineIndex: hunk.deletionLineIndex,
            },
          ],
      splitLineStart: hunk.splitLineStart + splitDelta,
      unifiedLineStart: hunk.unifiedLineStart + unifiedDelta,
      splitLineCount: filtered?.splitLineCount ?? hunk.additionCount,
      unifiedLineCount: filtered?.unifiedLineCount ?? hunk.additionCount,
    };
    splitDelta += next.splitLineCount - hunk.splitLineCount;
    unifiedDelta += next.unifiedLineCount - hunk.unifiedLineCount;
    return next;
  });
  return {
    ...file,
    hunks,
    splitLineCount: file.splitLineCount + splitDelta,
    unifiedLineCount: file.unifiedLineCount + unifiedDelta,
    ...(file.cacheKey ? { cacheKey: `${file.cacheKey}:ignore-whitespace` } : {}),
  };
}

function compactPartialHunkOffsets(file: FileDiffMetadata): FileDiffMetadata {
  if (!file.isPartial) return file;

  let splitLineStart = 0;
  let unifiedLineStart = 0;
  const hunks = file.hunks.map((hunk) => {
    const compactHunk = {
      ...hunk,
      splitLineStart,
      unifiedLineStart,
    };
    splitLineStart += hunk.splitLineCount;
    unifiedLineStart += hunk.unifiedLineCount;
    return compactHunk;
  });

  return {
    ...file,
    hunks,
    splitLineCount: splitLineStart,
    unifiedLineCount: unifiedLineStart,
    ...(file.cacheKey ? { cacheKey: `${file.cacheKey}:compact-partial` } : {}),
  };
}

export function parsePatch(job: DiffParseJob): ParsedPatchFiles {
  const parsedPatches = parsePatchFiles(job.patch, {
    cacheKeyPrefix: buildPatchCacheKey(job.patch, job.cacheScope),
  });
  const sourceFiles = parsedPatches.flatMap((parsedPatch) => parsedPatch.files);
  const files = sourceFiles.map((file) => {
    const filtered = job.ignoreWhitespace ? hideWhitespaceChanges(file) : file;
    return job.compactPartialHunkOffsets ? compactPartialHunkOffsets(filtered) : filtered;
  });
  return { files, sourceFiles };
}

if (
  typeof document === "undefined" &&
  typeof self !== "undefined" &&
  self.name === DIFF_PARSE_WORKER_NAME
) {
  self.addEventListener(
    "message",
    ({ data }: MessageEvent<{ readonly id: number; readonly job: DiffParseJob }>) => {
      let response: DiffParseResponse;
      try {
        response = { id: data.id, parsed: parsePatch(data.job) };
      } catch {
        response = { id: data.id, failed: true };
      }
      self.postMessage(response);
    },
  );
}

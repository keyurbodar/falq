import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { type M, mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { getRenderablePatch, resolveFileDiffPath } from "./diffRendering";
import { bloodUnifiedDiff } from "./falqCompute";

const MAX_FALLBACK_EDIT_LENGTH = 1_000;

interface DiffOp {
  readonly kind: " " | "-" | "+";
  readonly line: string;
  readonly noNewline: boolean;
}

function splitDiffLines(text: string): { lines: string[]; trailingNewline: boolean } {
  if (text.length === 0) return { lines: [], trailingNewline: true };
  const trailingNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline };
}

/**
 * Compact Myers line diff used only while `falq-compute.wasm` is still compiling or unavailable
 * (e.g. Node unit tests). Matches `FILE_HEADERS_ONLY` unified diff output.
 */
function fallbackUnifiedDiff(
  oldFileName: string,
  newFileName: string,
  oldStr: string,
  newStr: string,
  context = 3,
): string | null {
  const oldSplit = splitDiffLines(oldStr);
  const newSplit = splitDiffLines(newStr);
  const a = oldSplit.lines;
  const b = newSplit.lines;
  const n = a.length;
  const m = b.length;
  const maxD = Math.min(n + m, MAX_FALLBACK_EDIT_LENGTH);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }
  if (foundD <= 0) return null;

  const ops: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d]!;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && prev[offset + k - 1]! < prev[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = prev[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      ops.push({
        kind: " ",
        line: a[x]!,
        noNewline: x === n - 1 && !oldSplit.trailingNewline && y === m - 1 && !newSplit.trailingNewline,
      });
    }
    if (x === prevX) {
      y--;
      ops.push({ kind: "+", line: b[y]!, noNewline: y === m - 1 && !newSplit.trailingNewline });
    } else {
      x--;
      ops.push({ kind: "-", line: a[x]!, noNewline: x === n - 1 && !oldSplit.trailingNewline });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    ops.push({ kind: " ", line: a[x]!, noNewline: false });
  }
  ops.reverse();

  // Group changed ranges with surrounding context into unified hunks.
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind === " ") continue;
    const start = Math.max(0, i - context);
    const end = Math.min(ops.length, i + context + 1);
    const last = ranges.at(-1);
    if (last && start <= last.end) last.end = end;
    else ranges.push({ start, end });
  }
  if (ranges.length === 0) return null;

  const out = [`--- ${oldFileName}`, `+++ ${newFileName}`];
  let oldLine = 1;
  let newLine = 1;
  let cursor = 0;
  for (const range of ranges) {
    while (cursor < range.start) {
      const op = ops[cursor]!;
      if (op.kind !== "+") oldLine++;
      if (op.kind !== "-") newLine++;
      cursor++;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = range.start; i < range.end; i++) {
      const op = ops[i]!;
      if (op.kind !== "+") oldCount++;
      if (op.kind !== "-") newCount++;
      body.push(`${op.kind}${op.line}`);
      if (op.noNewline) body.push("\\ No newline at end of file");
    }
    const oldStart = oldCount === 0 ? oldLine - 1 : oldLine;
    const newStart = newCount === 0 ? newLine - 1 : newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
    oldLine += oldCount;
    newLine += newCount;
    cursor = range.end;
  }
  return `${out.join("\n")}\n`;
}

type FileChange = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;

function toolCallPatch(
  item: Pick<FileChange, "diffStr" | "fileName" | "changes" | "operation">,
  m: M,
) {
  let patch = item.diffStr;
  if (!patch) return patch;
  const change = item.changes?.[0];
  // Multi-file `Index:` (OpenCode) and `diff --git` (Codex) patches are never raw file contents.
  const multiFilePatch =
    (item.changes?.length ?? 0) > 1 &&
    (patch.startsWith("Index: ") || patch.startsWith("diff --git "));
  const rawFileOperation =
    !multiFilePatch && (change?.operation === "add" || change?.operation === "delete");
  // OpenCode 1 omits lone add/delete changes; OpenCode 2 keeps one `added`/`deleted` entry.
  const added = item.operation === "create";
  const op = added ? "added" : item.operation === "delete" ? "deleted" : "";
  const loneChange = !change || (item.changes?.length === 1 && change.operation === op);
  const header =
    op && loneChange && !patch.includes("\ndiff --git ")
      ? /^Index: [^\r\n]+\r?\n=+\r?\n--- ([^\r\n]+)\r?\n\+\+\+ ([^\r\n]+)(\r?\n|$)/.exec(patch)
      : null;
  if (header) {
    const body = patch.slice(header[0].length);
    const side = header[added ? 2 : 1]!.split("\t")[0]!.trim();
    const isNull = ["/dev/null", '"/dev/null"', "'/dev/null'"].includes(side);
    if (isNull || /^(?:Binary files .+ differ|GIT binary patch)\r?$/m.test(body)) return patch;
    const parsed = getRenderablePatch(patch, "tool-call-format", undefined, m);
    const file = parsed?.kind === "files" && parsed.files.length === 1 ? parsed.files[0] : null;
    const oppositeLines = added ? file?.deletionLines.length : file?.additionLines.length;
    if (file?.type !== "change" || oppositeLines) return patch;
    const eol = header[3] || "\n";
    const [a, b] = [JSON.stringify(`a/${file.name}`), JSON.stringify(`b/${file.name}`)];
    return `diff --git ${a} ${b}${eol}${added ? "new" : "deleted"} file mode 100644${eol}--- ${added ? "/dev/null" : a}${eol}+++ ${added ? b : "/dev/null"}${eol}${body}`;
  }
  if (patch.startsWith("diff --git ") || patch.startsWith("--- ")) {
    if (!rawFileOperation) return patch;
    const parsed = getRenderablePatch(patch, "tool-call-format", undefined, m);
    if (
      parsed?.kind === "files" &&
      parsed.files.every((file) => {
        const path = resolveFileDiffPath(file).replaceAll("\\", "/");
        // A multi-file patch gives an empty added or deleted file a header and no hunk.
        return (
          (file.hunks.length > 0 || (item.changes?.length ?? 0) > 1) &&
          item.changes?.some((recorded) => {
            const recordedPath = recorded.path.replaceAll("\\", "/");
            return (
              (recorded.operation === "add"
                ? file.deletionLines.length === 0
                : recorded.operation === "delete"
                  ? file.additionLines.length === 0
                  : true) &&
              (recordedPath === path || recordedPath.endsWith(`/${path}`))
            );
          })
        );
      })
    )
      return patch;
  }
  // Codex can record added/deleted file contents or bare hunks instead of a complete patch.
  if (rawFileOperation || !patch.trimStart().startsWith("@@ ")) {
    if (!rawFileOperation) return patch;
    const lines = patch.split("\n");
    const hasFinalNewline = patch.endsWith("\n");
    if (hasFinalNewline) lines.pop();
    const added = change.operation === "add";
    const range = `1,${lines.length}`;
    patch = `@@ -${added ? "0,0" : range} +${added ? range : "0,0"} @@\n${lines.map((line) => `${added ? "+" : "-"}${line}`).join("\n")}\n${hasFinalNewline ? "" : "\\ No newline at end of file\n"}`;
  }
  const oldPath = change?.oldPath ?? item.fileName;
  const newPath = change?.path ?? item.fileName;
  const before = change?.operation === "add" ? "/dev/null" : JSON.stringify(`a/${oldPath}`);
  const after = change?.operation === "delete" ? "/dev/null" : JSON.stringify(`b/${newPath}`);
  const mode =
    change?.operation === "add"
      ? "new file mode 100644\n"
      : change?.operation === "delete"
        ? "deleted file mode 100644\n"
        : "";
  return `diff --git ${JSON.stringify(`a/${oldPath}`)} ${JSON.stringify(`b/${newPath}`)}\n${mode}--- ${before}\n+++ ${after}\n${patch.trimStart()}`;
}

// Claude records absolute paths; name files under the workspace relative to it, as other diffs do.
// Only headers change: from the start, `diff --git`, `Index:`, or `---`/`+++` after an empty line.
function relativeHeaderPaths(patch: string | undefined, workspaceRoot: string | undefined) {
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(workspaceRoot ?? "");
  const segments = workspaceRoot?.split(windows ? /[\\/]+/ : /\/+/);
  while (segments?.at(-1) === "") segments.pop();
  if (!patch || !segments?.some(Boolean)) return patch;
  // A matching POSIX header must contain the last workspace segment, raw or Git-quoted.
  const leaf = segments.at(-1)!;
  if (!windows && !patch.includes(leaf) && !patch.includes(JSON.stringify(leaf).slice(1, -1)))
    return patch;
  const separator = windows ? String.raw`[\\/]+` : "/+";
  const headerPrefix = (quoted: boolean) => {
    const root = segments
      .map((segment) => (quoted ? JSON.stringify(segment).slice(1, -1) : segment))
      .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(separator);
    return new RegExp(`^(${quoted ? '"' : ""}(?:[ab]/)?)${root}${separator}`, windows ? "i" : "");
  };
  const rawPrefix = headerPrefix(false);
  const quotedPrefix = headerPrefix(true);
  const relative = (name: string) =>
    name.replace(name.startsWith('"') ? quotedPrefix : rawPrefix, "$1");
  let inHeader = true;
  return patch
    .split("\n")
    .map((line, index, lines) => {
      if (line.startsWith("diff --git ")) {
        inHeader = true;
        // Split the names as Pierre's parser does, so a name containing a space stays whole.
        const names =
          /^diff --git ("a\/(?:[^"\\]|\\.)*"|a\/.+?) ("b\/(?:[^"\\]|\\.)*"|b\/.+?)(\r?)$/.exec(
            line,
          );
        return names ? `diff --git ${relative(names[1]!)} ${relative(names[2]!)}${names[3]}` : line;
      }
      if (line.startsWith("Index: ")) {
        inHeader = true;
        return "Index: " + relative(line.slice("Index: ".length));
      }
      if (line.startsWith("@@")) inHeader = false;
      else if (
        (lines[index - 1] === "" || lines[index - 1] === "\r") &&
        line.startsWith("--- ") &&
        lines[index + 1]?.startsWith("+++ ")
      )
        inHeader = true;
      const name = inHeader ? /^(---|\+\+\+)(\s+)(.*)$/s.exec(line) : null;
      return name ? `${name[1]}${name[2]}${relative(name[3]!)}` : line;
    })
    .join("\n");
}

function recordedText(value: string | undefined) {
  const suffix = "\n… output truncated for transport";
  const truncated = value !== undefined && value.endsWith(suffix);
  return { text: truncated ? value.slice(0, -suffix.length) : value, truncated };
}

export function toolCallDiff(
  item: Pick<FileChange, "diffStr" | "fileName" | "changes" | "oldStr" | "newStr"> &
    Partial<Pick<FileChange, "status" | "operation">>,
  workspaceRoot?: string,
  resolve: MessageResolver = mSource,
) {
  const diff = recordedText(item.diffStr);
  const operation = item.changes?.[0]?.operation;
  const emptyContent = diff.text === "" ? "" : undefined;
  const before = recordedText(item.oldStr ?? (operation === "delete" ? emptyContent : undefined));
  const after = recordedText(item.newStr ?? (operation === "add" ? emptyContent : undefined));
  const truncated = diff.truncated || before.truncated || after.truncated;
  const change = item.changes?.[0];
  const beforeText = before.text;
  const afterText = after.text;
  const canComputeRecordedPatch =
    !diff.text?.trim() &&
    !truncated &&
    item.status === "completed" &&
    (item.changes?.length ?? 0) <= 1 &&
    beforeText !== undefined &&
    afterText !== undefined &&
    beforeText !== afterText;
  const computedPatch =
    canComputeRecordedPatch && beforeText !== undefined && afterText !== undefined
      ? (bloodUnifiedDiff(
          change?.oldPath ?? item.fileName,
          change?.path ?? item.fileName,
          beforeText,
          afterText,
          3,
        ) ??
        fallbackUnifiedDiff(
          change?.oldPath ?? item.fileName,
          change?.path ?? item.fileName,
          beforeText,
          afterText,
          3,
        ))
      : null;
  // A cut inside a later file's header leaves a section without a hunk, which parses as a nameless file.
  let diffText = diff.text;
  if (diff.truncated && diffText && (item.changes?.length ?? 0) > 1) {
    const lastHeader = Math.max(
      diffText.lastIndexOf("\ndiff --git "),
      diffText.lastIndexOf("\nIndex: "),
    );
    if (lastHeader >= 0 && !diffText.includes("\n@@", lastHeader))
      diffText = diffText.slice(0, lastHeader + 1);
  }
  const patch =
    computedPatch && computedPatch.includes("@@")
      ? computedPatch
      : toolCallPatch(
          { ...item, ...(diffText === undefined ? {} : { diffStr: diffText }) },
          resolve,
        );
  return {
    patch: relativeHeaderPaths(patch, workspaceRoot),
    content: patch?.trim()
      ? []
      : [
          { label: resolve(msg("Recorded content before")), text: before.text },
          { label: resolve(msg("Recorded content after")), text: after.text },
        ].filter((entry): entry is { label: string; text: string } => entry.text !== undefined),
    truncated,
  };
}

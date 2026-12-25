/** The files a unified git diff touches. Falq reports changes only as patches. */
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";

export interface FalqPatchFile {
  readonly path: string;
  readonly previousPath: string | null;
  readonly change: "added" | "deleted" | "renamed" | "modified";
  readonly additions: number;
  readonly deletions: number;
}

const stripSide = (token: string) => {
  // Git ends an unquoted path that has spaces with a tab.
  const path = unquoteGitPatchPath(token.replace(/\t$/, ""));
  return path === "/dev/null" ? null : path.replace(/^[ab]\//, "");
};

/** `a/<path> b/<path>` of a header with no other path lines, as for a binary or mode change. */
function headerPath(header: string): string {
  const quoted = /^"(?:[^"\\]|\\.)*" ("(?:[^"\\]|\\.)*")$/.exec(header);
  if (quoted !== null) return stripSide(quoted[1]!) ?? "";
  // Both sides name the same file, so the middle space divides them.
  return stripSide(header.slice((header.length + 1) / 2)) ?? header;
}

export function readFalqPatch(patch: string): ReadonlyArray<FalqPatchFile> {
  const files: Array<{ -readonly [Key in keyof FalqPatchFile]: FalqPatchFile[Key] }> = [];
  // Lines left in the current hunk, so content that looks like a header is not read as one.
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    const file = files.at(-1);
    if (file !== undefined && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith("+")) {
        file.additions += 1;
        newLeft -= 1;
      } else if (line.startsWith("-")) {
        file.deletions += 1;
        oldLeft -= 1;
      } else if (!line.startsWith("\\")) {
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      files.push({
        path: headerPath(line.slice("diff --git ".length)),
        previousPath: null,
        change: "modified",
        additions: 0,
        deletions: 0,
      });
      continue;
    }
    if (file === undefined) continue;
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk !== null) {
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
    } else if (line.startsWith("new file mode")) file.change = "added";
    else if (line.startsWith("deleted file mode")) file.change = "deleted";
    else if (line.startsWith("rename from ")) {
      file.change = "renamed";
      file.previousPath = unquoteGitPatchPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      file.path = unquoteGitPatchPath(line.slice("rename to ".length));
    } else if (line.startsWith("+++ ")) file.path = stripSide(line.slice(4)) ?? file.path;
    else if (line.startsWith("--- ") && file.change === "deleted") {
      file.path = stripSide(line.slice(4)) ?? file.path;
    }
  }
  return files;
}

import { decodeMarkdownString } from "./markdownDecode.ts";
import { UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";
import { isWindowsAbsolutePath } from "./path.ts";

/**
 * CommonMark reads the `\.` in `C:\me\.t3\shot.png` as an escape. Every backslash in a
 * Windows path is a separator, so link, image, and definition destinations that are
 * Windows paths keep their backslashes literal while still decoding HTML character references.
 */
export function decodeWindowsPathDestination(authored: string): string {
  return isWindowsAbsolutePath(authored)
    ? decodeMarkdownString(authored.replaceAll("\\", "\\\\"))
    : decodeMarkdownString(authored);
}

/**
 * Whether a backslash escape right after `prefix` sits inside an unescaped Windows drive path
 * (like `C:\me\.t3`) so the backslash should be preserved as a path separator.
 */
export function isWindowsPathEscapePrefix(prefix: string): boolean {
  const wsMatch = /[\s](?=[^\s]*$)/.exec(prefix);
  const word = wsMatch ? prefix.slice(wsMatch.index + 1) : prefix;
  return UNFINISHED_DRIVE_PATH.test(word);
}

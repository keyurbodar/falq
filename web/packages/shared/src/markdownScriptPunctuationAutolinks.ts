import { scriptPunctuationAfterAscii } from "./markdownLinks.ts";

/**
 * Compute the effective length of a bare GFM autolink (`https://...` or `www....`),
 * stopping before Chinese, Japanese, or Arabic script punctuation that follows an ASCII prefix
 * and trimming GFM trailing punctuation (keeping balanced closing parentheses).
 */
export function autolinkLengthAtScriptPunctuation(rawUrl: string): number {
  const scriptAt = scriptPunctuationAfterAscii(rawUrl);
  const candidate = scriptAt >= 0 ? rawUrl.slice(0, scriptAt) : rawUrl;
  let length = candidate.search(/[!"'),*.:;?_~]*$/);
  if (length < 0) length = candidate.length;
  const opens = candidate.split("(").length - 1;
  let closes = candidate.slice(0, length).split(")").length - 1;
  while (candidate[length] === ")" && closes < opens) {
    length++;
    closes++;
  }
  return length;
}

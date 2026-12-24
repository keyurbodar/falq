import githubShortcodes from "emojibase-data/en/shortcodes/github.json" with { type: "json" };

/**
 * The first definition of each label in a body, each on one line so it stands outside the quote or
 * list it was written in, as the client's Markdown parser reads them.
 */
export type FindReferenceDefinitions = (body: string) => ReadonlyArray<string>;
let githubEmojiByAlias: ReadonlyMap<string, string> | undefined;
const githubEmojiAlias = /:([a-z\d_+-]+)(?=:)/gu;
// emojibase leaves U+FE0F off a single symbol that shows as text without it.
const textSymbol = /^\P{Emoji_Presentation}$/u;

/** GitHub's `:alias:` emoji in `text`; a colon closes one alias only, so `:tada:tada:` has one. */
export function githubEmojiAliases(
  text: string,
): ReadonlyArray<{ readonly index: number; readonly text: string; readonly emoji: string }> {
  githubEmojiByAlias ??= new Map(
    Object.entries(githubShortcodes).flatMap(([hexcode, aliases]) => {
      const symbol = String.fromCodePoint(
        ...hexcode.split("-").map((hex) => Number.parseInt(hex, 16)),
      );
      const emoji = textSymbol.test(symbol) ? `${symbol}\uFE0F` : symbol;
      return [aliases].flat().map((alias) => [alias, emoji] as const);
    }),
  );
  const found: { index: number; text: string; emoji: string }[] = [];
  let end = 0;
  for (const match of text.matchAll(githubEmojiAlias)) {
    const emoji = githubEmojiByAlias.get(match[1]!);
    if (emoji === undefined || match.index < end) continue;
    end = match.index + match[0].length + 1;
    found.push({ index: match.index, text: `${match[0]}:`, emoji });
  }
  return found;
}

export function expandGithubEmojiAliases(text: string): string {
  let expanded = "";
  let start = 0;
  for (const alias of githubEmojiAliases(text)) {
    expanded += text.slice(start, alias.index) + alias.emoji;
    start = alias.index + alias.text.length;
  }
  return start === 0 ? text : expanded + text.slice(start);
}

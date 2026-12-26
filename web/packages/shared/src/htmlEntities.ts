const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  AMP: "&",
  lt: "<",
  LT: "<",
  gt: ">",
  GT: ">",
  quot: '"',
  QUOT: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  COPY: "\u00a9",
  reg: "\u00ae",
  REG: "\u00ae",
  trade: "\u2122",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  laquo: "\u00ab",
  raquo: "\u00bb",
  times: "\u00d7",
  divide: "\u00f7",
  plusmn: "\u00b1",
  deg: "\u00b0",
  middot: "\u00b7",
  bull: "\u2022",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  sect: "\u00a7",
  para: "\u00b6",
  micro: "\u00b5",
  frac12: "\u00bd",
  frac14: "\u00bc",
  frac34: "\u00be",
  sup1: "\u00b9",
  sup2: "\u00b2",
  sup3: "\u00b3",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  zwnj: "\u200c",
  zwj: "\u200d",
  lrm: "\u200e",
  rlm: "\u200f",
  shy: "\u00ad",
  rarr: "\u2192",
  larr: "\u2190",
  uarr: "\u2191",
  darr: "\u2193",
  harr: "\u2194",
  le: "\u2264",
  ge: "\u2265",
  ne: "\u2260",
  NotEqualTilde: "\u2242\u0338",
  infin: "\u221e",
  minus: "\u2212",
};

// HTML5 numeric character reference remapping for C1 controls 0x80..0x9F (Windows-1252).
const WINDOWS_1252_C1: Readonly<Record<number, number>> = {
  0x80: 0x20ac,
  0x82: 0x201a,
  0x83: 0x0192,
  0x84: 0x201e,
  0x85: 0x2026,
  0x86: 0x2020,
  0x87: 0x2021,
  0x88: 0x02c6,
  0x89: 0x2030,
  0x8a: 0x0160,
  0x8b: 0x2039,
  0x8c: 0x0152,
  0x8e: 0x017d,
  0x91: 0x2018,
  0x92: 0x2019,
  0x93: 0x201c,
  0x94: 0x201d,
  0x95: 0x2022,
  0x96: 0x2013,
  0x97: 0x2014,
  0x98: 0x02dc,
  0x99: 0x2122,
  0x9a: 0x0161,
  0x9b: 0x203a,
  0x9c: 0x0153,
  0x9e: 0x017e,
  0x9f: 0x0178,
};

function decodeNumericCodePoint(code: number): string {
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return "\ufffd";
  }
  const mapped = WINDOWS_1252_C1[code] ?? code;
  return String.fromCodePoint(mapped);
}

let domTextarea: HTMLTextAreaElement | undefined;
let domAttrHost: HTMLDivElement | undefined;

function decodeTextTokenInDom(token: string): string {
  if (typeof document === "undefined") return token;
  domTextarea ??= document.createElement("textarea");
  domTextarea.innerHTML = token;
  return domTextarea.value;
}

function decodeStrictTokenInDom(token: string): string {
  if (typeof document === "undefined") return token;
  domAttrHost ??= document.createElement("div");
  domAttrHost.innerHTML = `<i a="${token}"></i>`;
  return (domAttrHost.firstChild as Element | null)?.getAttribute("a") ?? token;
}

const STRICT_ENTITY_RE = /&(?:#(?:[xX]([0-9a-fA-F]+)|(\d+))|([a-zA-Z][a-zA-Z0-9]*));/g;
const HTML_ENTITY_RE = /&(?:#(?:[xX]([0-9a-fA-F]+)|(\d+));?|([a-zA-Z][a-zA-Z0-9]*);?)/g;

/** Decodes HTML5 character references in text content (including legacy semicolon-less entities). */
export function decodeHtmlText(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    HTML_ENTITY_RE,
    (match, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
      if (hex !== undefined) return decodeNumericCodePoint(Number.parseInt(hex, 16));
      if (dec !== undefined) return decodeNumericCodePoint(Number.parseInt(dec, 10));
      if (name !== undefined && match.endsWith(";") && Object.hasOwn(NAMED_ENTITIES, name)) {
        return NAMED_ENTITIES[name]!;
      }
      return decodeTextTokenInDom(match);
    },
  );
}

/** Decodes HTML5 character references in an attribute value (keeps `&copy=` and `&notit;` literal). */
export function decodeHtmlAttribute(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    HTML_ENTITY_RE,
    (
      match,
      hex: string | undefined,
      dec: string | undefined,
      name: string | undefined,
      offset: number,
      source: string,
    ) => {
      if (hex !== undefined) return decodeNumericCodePoint(Number.parseInt(hex, 16));
      if (dec !== undefined) return decodeNumericCodePoint(Number.parseInt(dec, 10));
      if (!match.endsWith(";")) {
        const next = source[offset + match.length];
        if (next !== undefined && /[a-zA-Z0-9=]/.test(next)) return match;
        return decodeStrictTokenInDom(match);
      }
      if (name !== undefined && Object.hasOwn(NAMED_ENTITIES, name)) {
        return NAMED_ENTITIES[name]!;
      }
      return decodeStrictTokenInDom(match);
    },
  );
}

/** Decodes only semicolon-terminated HTML5 character references (matches `entities`' `decodeHTMLStrict`). */
export function decodeHtmlStrict(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    STRICT_ENTITY_RE,
    (match, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
      if (hex !== undefined) return decodeNumericCodePoint(Number.parseInt(hex, 16));
      if (dec !== undefined) return decodeNumericCodePoint(Number.parseInt(dec, 10));
      if (name !== undefined && Object.hasOwn(NAMED_ENTITIES, name)) {
        return NAMED_ENTITIES[name]!;
      }
      return decodeStrictTokenInDom(match);
    },
  );
}

export type HtmlEntityDecodeMode = "strict" | "attribute" | "text";

/** Decodes HTML5 character references in strict, attribute, or text mode. */
export function decodeHtmlEntities(input: string, mode: HtmlEntityDecodeMode = "strict"): string {
  switch (mode) {
    case "strict":
      return decodeHtmlStrict(input);
    case "attribute":
      return decodeHtmlAttribute(input);
    case "text":
      return decodeHtmlText(input);
  }
}

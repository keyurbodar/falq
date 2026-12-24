// oxlint-disable effecttsgo/global-date -- Usage windows are calendar days in the viewer's zone, derived from wall-clock "now" via Intl.

let integerFormatter: Intl.NumberFormat | undefined;

function getIntegerFormatter(): Intl.NumberFormat {
  return (integerFormatter ??= new Intl.NumberFormat("en-US"));
}

// Clients pass their UI locale; English (and the server, which passes none) keeps en-US.
function formatLocale(locale: string | undefined): string {
  return locale === undefined || locale === "en" ? "en-US" : locale;
}

export function formatMalformedUsageWarning(count: number): string {
  return `${count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.`;
}

const TOKEN_SUFFIXES = ["K", "M", "B", "T"] as const;

export function formatTokens(value: number, locale?: string): string {
  if (Math.abs(Math.round(value)) < 1e3) return getIntegerFormatter().format(Math.round(value));
  let unit = 0;
  // Choose the unit after rounding, so 999,999 reads 1M rather than 1000K.
  while (Math.abs(value) / 1e3 ** (unit + 1) >= 999.5 && unit < TOKEN_SUFFIXES.length - 1) {
    unit += 1;
  }
  const abs = Math.abs(value) / 1e3 ** (unit + 1);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  // Round the count itself half-up: toFixed rounds the binary value, and Hermes on iOS
  // rounds Intl.NumberFormat half-even.
  const rounded =
    (Math.sign(value) * Math.round(Math.abs(value) / 10 ** (3 * (unit + 1) - digits))) /
    10 ** digits;
  return `${trim(rounded, digits, formatLocale(locale))}${TOKEN_SUFFIXES[unit]}`;
}

const tokenFormatters = new Map<string, Intl.NumberFormat>();

function tokenFormatter(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}:${digits}`;
  let formatter = tokenFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
    tokenFormatters.set(key, formatter);
  }
  return formatter;
}

function trim(value: number, digits: number, locale: string): string {
  const fixed = value.toFixed(digits).replace(/\.0+$/, "");
  if (locale === "en-US") return fixed;
  return tokenFormatter(locale, fixed.includes(".") ? digits : 0).format(Number(fixed));
}

// Even en-CA can put the month first, depending on the runtime's locale data.
export function formatUsageDay(formatter: Intl.DateTimeFormat, at: Date | number): string {
  const parts = formatter.formatToParts(at);
  const year = parts.find((part) => part.type === "year")!.value;
  const month = parts.find((part) => part.type === "month")!.value;
  const day = parts.find((part) => part.type === "day")!.value;
  return `${year}-${month}-${day}`;
}

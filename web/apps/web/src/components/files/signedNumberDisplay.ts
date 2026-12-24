// Adapted from opencode (MIT). Copyright (c) 2025 opencode. See LICENSE.opencode.
/**
 * Whether a numeric cell's signed text can skip TSV formula escaping: one number with an optional
 * currency, exponent and unit. The file chooses the text, so "+1+1" or "-A1" stays escaped.
 */
export function isSignedNumberDisplay(text: string): boolean {
  return /^[-+][\s\p{Sc}]*\.?\d(?:[\d\s.,]|(?<=\d)['’٬٫](?=\d))*(?:e[-+]?\d+)?(?:[%\p{L}\p{Sc}][\s%\p{L}\p{Sc}]*)?$/iu.test(
    text,
  );
}

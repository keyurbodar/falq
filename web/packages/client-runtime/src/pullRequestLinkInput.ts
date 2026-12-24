import { sourceControlClients } from "./sourceControlClients.ts";

const PULL_REQUEST_NUMBER_PATTERN = /^#?(\d+)$/;

export function parsePullRequestReference(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const argument = sourceControlClients.definitions
    .map((definition) => definition.checkoutCommandArgument(trimmed))
    .find((value) => value !== null);
  const normalizedInput = argument?.replace(/^(["'])((?:(?!\1)\S)+)\1$/u, "$2") ?? trimmed;
  if (normalizedInput.length === 0) {
    return null;
  }

  if (
    sourceControlClients.definitions.some((definition) =>
      definition.isChangeRequestReference(normalizedInput),
    ) &&
    sourceControlClients.parseChangeRequestUrl(normalizedInput) !== null
  ) {
    return normalizedInput;
  }

  const numberMatch = PULL_REQUEST_NUMBER_PATTERN.exec(normalizedInput);
  if (numberMatch?.[1]) {
    const number = Number(numberMatch[1]);
    return Number.isSafeInteger(number) && number > 0 ? numberMatch[1] : null;
  }

  return null;
}

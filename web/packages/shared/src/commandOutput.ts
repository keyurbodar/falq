import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

import { isObject } from "./isObject.ts";

type CommandExecutionItem = Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;

// Only nightlies 20261003.2610 to 20261004.2644 stored raw Claude Bash envelopes; rows carry no
// build stamp, so start time is the only discriminator. The cutoff leaves nightly laggards four days.
const CLAUDE_RAW_BASH_RESULT_CUTOFF = Date.parse("2026-10-08T00:00:00Z");

function decodeClaudeBashResult(output: string): { stdout: string; stderr: string } | null {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return null;
  }
  if (!isObject(value) || typeof value.interrupted !== "boolean") return null;
  const { stdout, stderr } = value;
  return typeof stdout === "string" && typeof stderr === "string" ? { stdout, stderr } : null;
}

function storesRawClaudeBashResult(item: CommandExecutionItem): boolean {
  return (
    item.nativeItemRef?.driver === "claudeAgent" &&
    (item.startedAt ?? item.updatedAt).epochMilliseconds < CLAUDE_RAW_BASH_RESULT_CUTOFF
  );
}

/** The output a command row shows: the stored bytes, except early Claude rows' raw Bash envelopes. */
export function commandItemOutput(item: CommandExecutionItem): string | undefined {
  const output = item.output;
  if (output === undefined || !storesRawClaudeBashResult(item)) return output;
  if (!output.trimStart().startsWith('{"stdout"')) return output;
  const parsed = decodeClaudeBashResult(output);
  if (parsed === null) return output;
  const out = parsed.stdout.trim().length > 0 ? parsed.stdout : "";
  const err = parsed.stderr.trim().length > 0 ? parsed.stderr : "";
  return out.length > 0 && err.length > 0 && !out.endsWith("\n") ? `${out}\n${err}` : out + err;
}

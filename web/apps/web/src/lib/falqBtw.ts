import { makeFalqClient } from "@t3tools/client-runtime/falq";
import * as Effect from "effect/Effect";

export interface FalqBtwCommand {
  readonly question: string;
}

export interface FalqBtwAnswer {
  readonly topicId: string;
  readonly turnId: string;
  readonly answer: string;
  readonly injectText: string;
  readonly status: string;
  readonly error: string;
}

const FALQ_BTW_COMMAND_RE = /^\/btw(?:[^\S\n]+\/btw)*(?=\s|$)[^\S\n]*([\s\S]*)$/i;

/**
 * Matches `/btw <question>` (excluding `/side`). Returns `{ question }` when matched, or `null`.
 */
export function parseFalqBtwCommand(text: string): FalqBtwCommand | null {
  const match = FALQ_BTW_COMMAND_RE.exec(text.trim());
  if (!match) return null;
  return { question: match[1]?.trim() ?? "" };
}

/**
 * Invokes Falq's ephemeral `POST /api/v1/threads/{id}/btw` endpoint without mutating parent
 * thread history.
 */
export async function askFalqBtw(input: {
  readonly httpBaseUrl: string;
  readonly token?: string | null;
  readonly threadId: string;
  readonly question: string;
  readonly model?: string | undefined;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<FalqBtwAnswer> {
  const client = makeFalqClient({
    httpBaseUrl: input.httpBaseUrl,
    token: input.token ?? null,
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  const reply = await Effect.runPromise(
    client.askBtw(input.threadId, {
      question: input.question,
      ...(input.model ? { model: input.model } : {}),
    }),
  );
  return {
    topicId: reply.topic_id,
    turnId: reply.turn_id,
    answer: reply.result?.answer ?? "",
    injectText: reply.result?.inject_text ?? "",
    status: reply.result?.status ?? "complete",
    error: reply.error,
  };
}

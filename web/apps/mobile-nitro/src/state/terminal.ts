import { useAtomValue } from "@effect/atom-react";
import {
  combineTerminalSessionState,
  createTerminalEnvironmentAtoms,
  EMPTY_TERMINAL_BUFFER_STATE,
  EMPTY_TERMINAL_SESSION_STATE,
  type KnownTerminalSession,
  type TerminalSessionState,
} from "@falq/client-runtime/state/terminal";
import {
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  sessionGrantsScope,
} from "@falq/contracts/auth";
import { type EnvironmentId, ThreadId } from "@falq/contracts/baseSchemas";
import type { TerminalAttachInput } from "@falq/contracts/terminal";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { resolveMobileTerminalAccess } from "../falq/MobileOsBanners.tsx";
import { m } from "../i18n/messages.ts";
import { environmentPresentations } from "./environments.ts";
import { useOptionalAtomValue } from "./optionalAtom.ts";
import { environmentSession } from "./server.ts";

export const terminalEnvironment = createTerminalEnvironmentAtoms(connectionAtomRuntime);

const NO_RESULT = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("nitro:terminal:none"),
);

/** apps/mobile's useEnvironmentQuery, for the terminal's attach and metadata feeds. */
function useResult<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null) {
  const result = useAtomValue(atom ?? NO_RESULT);
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: result._tag === "Failure" ? terminalErrorText(result.cause) : null,
    isPending: atom !== null && result.waiting,
  };
}

function terminalErrorText(cause: Cause.Cause<unknown>): string {
  if (Cause.hasInterruptsOnly(cause)) return m(msg("The connection dropped before this finished."));
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : m(msg("The environment request failed."));
}

function useMobileTerminalAccess(environmentId: EnvironmentId | null) {
  const sessionResult = useOptionalAtomValue(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const prepared = useOptionalAtomValue(
    environmentId === null ? null : environmentSession.preparedConnectionValueAtom(environmentId),
  );
  const presentation = useOptionalAtomValue(
    environmentId === null ? null : environmentPresentations.presentationAtom(environmentId),
  );
  if (environmentId === null) {
    return { canRead: false, canOperate: false };
  }
  const session = sessionResult === null ? null : AsyncResult.getOrElse(sessionResult, () => null);
  const preparedConn = prepared === null ? null : Option.getOrNull(prepared);
  const sessionStateTag =
    sessionResult === null
      ? "Initial"
      : sessionResult._tag === "Success"
        ? "Success"
        : sessionResult._tag === "Failure"
          ? "Failure"
          : AsyncResult.isWaiting(sessionResult)
            ? "Waiting"
            : "Initial";
  const hasBearerAuth = Boolean(
    preparedConn &&
      "bearerToken" in preparedConn &&
      typeof preparedConn.bearerToken === "string" &&
      preparedConn.bearerToken.trim().length > 0,
  );
  const isFalqTransport = preparedConn?.transport === "falq";
  const connectionPhase = presentation?.connection.phase ?? null;
  const resolved = resolveMobileTerminalAccess({
    sessionStateTag,
    sessionAuthenticated: session?.authenticated === true,
    sessionGrantsRead: session !== null && sessionGrantsScope(session, AuthTerminalReadScope),
    sessionGrantsOperate: session !== null && sessionGrantsScope(session, AuthTerminalOperateScope),
    connectionPhase,
    hasPreparedConnection: preparedConn !== null,
    isFalqTransport,
    hasBearerAuth,
  });
  return { canRead: resolved.canRead, canOperate: resolved.canOperate };
}

/** apps/mobile's useAttachedTerminalSession, streaming only: output goes to the native view. */
export function useAttachedTerminalSession(input: {
  readonly environmentId: EnvironmentId | null;
  readonly terminal: TerminalAttachInput | null;
}): TerminalSessionState {
  const { canRead, canOperate } = useMobileTerminalAccess(input.environmentId);
  const attach = useResult(
    input.environmentId !== null && input.terminal !== null
      ? canOperate
        ? terminalEnvironment.attach({ environmentId: input.environmentId, input: input.terminal })
        : canRead
          ? terminalEnvironment.observe({
              environmentId: input.environmentId,
              input: { threadId: input.terminal.threadId, terminalId: input.terminal.terminalId },
            })
          : null
      : null,
  );
  const metadata = useResult(
    input.environmentId === null || !canRead
      ? null
      : terminalEnvironment.metadata({ environmentId: input.environmentId, input: null }),
  );

  return useMemo(() => {
    if (input.environmentId === null || input.terminal === null) {
      return EMPTY_TERMINAL_SESSION_STATE;
    }
    const summary =
      metadata.data?.find(
        (terminal) =>
          terminal.threadId === input.terminal?.threadId &&
          terminal.terminalId === input.terminal?.terminalId,
      ) ?? null;
    const state = combineTerminalSessionState(summary, attach.data ?? EMPTY_TERMINAL_BUFFER_STATE);
    return attach.error === null ? state : { ...state, error: attach.error, status: "error" };
  }, [attach.data, attach.error, input.environmentId, input.terminal, metadata.data]);
}

/** The thread's terminals the environment reports, by terminal id; null until they load. */
export function useKnownTerminalSessions(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}) {
  const { canRead } = useMobileTerminalAccess(input.environmentId);
  const metadata = useResult(
    input.environmentId === null || !canRead
      ? null
      : terminalEnvironment.metadata({ environmentId: input.environmentId, input: null }),
  );
  const { environmentId, threadId } = input;
  const sessions = useMemo((): ReadonlyArray<KnownTerminalSession> | null => {
    if (environmentId === null || metadata.data === null || metadata.error !== null) {
      return null;
    }
    return metadata.data
      .filter((summary) => threadId === null || summary.threadId === threadId)
      .map((summary) => ({
        target: {
          environmentId,
          threadId: ThreadId.make(summary.threadId),
          terminalId: summary.terminalId,
        },
        state: combineTerminalSessionState(summary, EMPTY_TERMINAL_BUFFER_STATE),
      }))
      .sort((left, right) =>
        left.target.terminalId.localeCompare(right.target.terminalId, undefined, {
          numeric: true,
        }),
      );
  }, [environmentId, threadId, metadata.data, metadata.error]);
  return { sessions, isPending: metadata.isPending, error: metadata.error };
}

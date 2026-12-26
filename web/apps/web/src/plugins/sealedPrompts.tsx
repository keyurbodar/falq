import {
  secretRequestAnswerInput,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestPrivacyNote,
  secretRequestReasonParts,
  type SecretRequestItem,
  type SecretRequestReply,
} from "@t3tools/client-runtime/secret-request";
import { scopedThreadKey, parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import { useAtomValue } from "@t3tools/client-runtime/reactive/react";
import * as Option from "effect/Option";
import { Atom } from "@t3tools/client-runtime/reactive";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import {
  APPROVAL_PRESENTATION,
  DEFAULT_APPROVAL_OPTIONS,
} from "~/components/chat/approvalPresentation";
import { NO_SOURCES, useSecretRequestSources } from "~/components/chat/useSecretRequestSources";
import { Button } from "~/components/ui/button";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import {
  childThreadApprovalsAtom,
  environmentThreadDetails,
  threadEnvironment,
} from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useThreadPopout } from "~/threadPopoutStore";

import { useHasExtensions } from "./hostOutlets";
import type { SealedAction } from "./sealedDialog";
import { useSealedDecision } from "./sealedHosts";
import { drawnText } from "./sealedText";

// While extensions run, the approvals and secret requests of the threads on screen are asked in the
// sealed dialog. This is mounted beside it, so it also asks when an extension replaced the chat.

function createStore<Value>(initial: Value) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    read: () => value,
    set: (next: Value) => {
      value = next;
      for (const listener of Array.from(listeners)) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

interface ShownThread {
  readonly key: string;
  readonly view: Window;
}

const shownThreads = createStore<readonly ShownThread[]>([]);

/** Says that this chat is on screen, so its thread's requests are asked in its window. */
export function useShownThread(threadRef: ScopedThreadRef | null): void {
  const view = useOwnerWindow();
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lists the mounted chat for the prompts outside its tree
  useEffect(() => {
    if (key === null) return;
    const shown: ShownThread = { key, view };
    shownThreads.set([...shownThreads.read(), shown]);
    return () => shownThreads.set(shownThreads.read().filter((other) => other !== shown));
  }, [key, view]);
}

/** Requests that are not asked right now: put off by the user, or answered and on their way. */
const resting = createStore<ReadonlySet<string>>(new Set());

function setResting(key: string, rests: boolean): void {
  if (resting.read().has(key) === rests) return;
  const next = new Set(resting.read());
  if (rests) next.add(key);
  else next.delete(key);
  resting.set(next);
}

/** Names a request among all environments': an approval by its request id, a secret by its item. */
export const sealedRequestKey = (environmentId: EnvironmentId, id: string): string =>
  `${environmentId}\u0000${id}`;

/** Stands where the chat's own controls were. All it can do is open the sealed dialog again. */
export function SealedRequestNotice({ requestKey }: { readonly requestKey: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
      <span>
        <T>Asked in a protected dialog while extensions run</T>
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => setResting(requestKey, false)}
      >
        <T>Review</T>
      </Button>
    </div>
  );
}

type OpenRequest =
  | {
      readonly kind: "approval";
      readonly key: string;
      readonly thread: ScopedThreadRef;
      /** The thread that asks, when it is a subagent's of the one on screen. */
      readonly from: string | null;
      readonly approval: ThreadPendingApproval;
    }
  | {
      readonly kind: "secret";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly item: SecretRequestItem;
    };

const contentOf = (request: OpenRequest) =>
  request.kind === "approval" ? request.approval : request.item;

/** By thread keys, one to a line. */
const openRequestsAtom = Atom.family((threadKeys: string) => {
  let previous: readonly OpenRequest[] = [];
  return Atom.make((get) => {
    const found = new Map<string, OpenRequest>();
    const add = (request: OpenRequest) => {
      if (!found.has(request.key)) found.set(request.key, request);
    };
    for (const threadKey of threadKeys === "" ? [] : threadKeys.split("\n")) {
      const thread = parseScopedThreadKey(threadKey);
      if (thread === null) continue;
      const { environmentId } = thread;
      const addApproval = (
        from: string | null,
        asking: ScopedThreadRef,
        approval: ThreadPendingApproval,
      ) =>
        add({
          kind: "approval",
          key: sealedRequestKey(asking.environmentId, approval.requestId),
          thread: asking,
          from,
          approval,
        });
      for (const approval of get(environmentThreadDetails.pendingRequestsAtom(thread))?.approvals ??
        []) {
        addApproval(null, thread, approval);
      }
      for (const child of get(childThreadApprovalsAtom(thread))) {
        addApproval(child.title, child.thread, child.approval);
      }
      const projection = Option.getOrNull(get(environmentThreadDetails.stateAtom(thread)).data);
      for (const { item, visibility } of projection?.visibleTurnItems ?? []) {
        // A request inherited from another thread can only be answered there.
        if (item.type !== "secret_request" || item.secretStatus !== "pending") continue;
        if (visibility !== "local") continue;
        add({
          kind: "secret",
          key: sealedRequestKey(environmentId, item.id),
          environmentId,
          item,
        });
      }
    }
    const next = Array.from(found.values());
    // The projection changes with every streamed word; what is asked rarely does.
    const same =
      next.length === previous.length &&
      next.every((request, index) => {
        const before = previous[index];
        return before?.key === request.key && contentOf(before) === contentOf(request);
      });
    if (!same) previous = next;
    return previous;
  });
});

/** Mounted once in each window, beside its `SealedSecurityDialogHost`. */
export function SealedThreadPrompts() {
  return useHasExtensions() ? <OpenPrompts /> : null;
}

function OpenPrompts() {
  const view = useOwnerWindow();
  const target = useThreadRouteTarget();
  const routeRef = view === window && target?.kind === "server" ? target.threadRef : null;
  const poppedOut = useThreadPopout(routeRef) !== undefined;
  const shown = useSyncExternalStore(shownThreads.subscribe, shownThreads.read);
  const keys = new Set(shown.filter((entry) => entry.view === view).map(({ key }) => key));
  // An extension can keep the chat from mounting, but not from being where the user is.
  if (routeRef !== null && !poppedOut) keys.add(scopedThreadKey(routeRef));
  const requests = useAtomValue(openRequestsAtom(Array.from(keys).toSorted().join("\n")));
  return requests.map((request) =>
    request.kind === "approval" ? (
      <ApprovalPrompt key={request.key} request={request} />
    ) : (
      <SecretPrompt key={request.key} request={request} />
    ),
  );
}

/** Whether to ask now, and how to put it off, send it off or ask again with what went wrong. */
function usePromptState(key: string) {
  const rests = useSyncExternalStore(resting.subscribe, () => resting.read().has(key));
  const [round, setRound] = useState<{ readonly count: number; readonly error: string | null }>({
    count: 0,
    error: null,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a request put off is asked again when its thread is next opened
  useEffect(() => () => setResting(key, false), [key]);
  return {
    asks: !rests,
    id: `${key}:${round.count}`,
    error: round.error,
    rest: () => setResting(key, true),
    askAgain: (error: string | null) => {
      setRound(({ count }) => ({ count: count + 1, error }));
      setResting(key, false);
    },
  };
}

const LATER = "later";
const lines = (...parts: ReadonlyArray<string | null | undefined>) =>
  parts.filter((part) => part !== null && part !== undefined && part !== "").join("\n");

function ApprovalPrompt({
  request: { key, thread, from, approval },
}: {
  readonly request: Extract<OpenRequest, { kind: "approval" }>;
}) {
  const gt = useGT();
  const m = useMessages();
  const prompt = usePromptState(key);
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const canRemember = useEnvironmentScope(thread.environmentId, AuthSettingsWriteScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });

  // Provider options carry server-authored labels; only the built-in defaults are translated.
  const all: ReadonlyArray<ProviderApprovalOption> =
    approval.options ??
    DEFAULT_APPROVAL_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const offered = all.filter(({ scope }) => scope !== "project" || canRemember);
  // The plain yes comes last, where a dialog has its main button.
  const options = [
    ...offered.filter(({ decision }) => decision !== "decline" && decision !== "accept"),
    ...offered.filter(({ decision }) => decision === "decline"),
    ...offered.filter(({ decision }) => decision === "accept"),
  ];
  const labelOf = (option: ProviderApprovalOption) =>
    option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label;
  const { pushHooks } = approval;
  const label = m(
    pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : APPROVAL_PRESENTATION[approval.requestKind].label,
  );

  useSealedDecision(
    prompt.asks && canOperate && approval.responseCapability === "live"
      ? {
          id: prompt.id,
          surface: "security.approval",
          title: label,
          description: lines(
            from === null ? null : gt`Asked by ${{ title: from }}`,
            approval.appName,
            pushHooks ? m(PUSH_HOOKS_APPROVAL_QUESTION) : null,
            approval.reason,
            approval.fullAccessOverride
              ? fullAccessOverrideExplanation(approval.fullAccessOverride, m)
              : null,
          ),
          detail: pushHooks
            ? pushHooksApprovalRows(pushHooks, m)
                .map((row) =>
                  drawnText(lines([row.label, row.name].filter(Boolean).join(" "), row.code), gt),
                )
                .join("\n")
            : drawnText(approval.detail || label, gt),
          items: options.flatMap((option) =>
            option.warning ? [`${labelOf(option)}: ${option.warning}`] : [],
          ),
          ...(prompt.error === null ? {} : { error: prompt.error }),
          actions: [
            { id: LATER, label: gt`Not now` },
            ...options.map((option, index): SealedAction => ({
              id: String(index),
              label: labelOf(option),
              ...(option.decision === "accept" ? { tone: "primary" } : {}),
            })),
          ],
          dismissAction: LATER,
        }
      : null,
    async ({ action }) => {
      prompt.rest();
      const option = action === LATER ? undefined : options[Number(action)];
      if (option === undefined) return;
      const result = await respond({
        environmentId: thread.environmentId,
        input: {
          threadId: thread.threadId,
          requestId: approval.requestId,
          decision: option.decision,
        },
      });
      if (result._tag === "Success") return;
      const failure = isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result);
      prompt.askAgain(
        failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
      );
    },
  );
  return null;
}

const fieldName = (index: number) => `field-${index}`;

function SecretPrompt({
  request: { key, environmentId, item },
}: {
  readonly request: Extract<OpenRequest, { kind: "secret" }>;
}) {
  const gt = useGT();
  const m = useMessages();
  const prompt = usePromptState(key);
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  // A reference answers one value, so a request with fields is always typed.
  const configuredSources = useSecretRequestSources(environmentId);
  const sources = item.fields === undefined ? configuredSources : NO_SOURCES;
  const [sourceId, setSourceId] = useState<string | null>(null);
  const source = sources.find(({ id }) => id === sourceId) ?? null;
  const inputs = secretRequestInputs(item, m);
  const reason = secretRequestReasonParts(item);

  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null) {
      prompt.askAgain(
        reply.type === "reference" ? reply.source.invalidReferenceMessage : gt`Enter a value.`,
      );
      return;
    }
    const result = await answer({ environmentId, input });
    if (result._tag === "Success") return;
    prompt.askAgain(
      secretRequestFailureMessage(
        isAtomCommandInterrupted(result) ? undefined : squashAtomCommandFailure(result),
        m,
      ),
    );
  };

  useSealedDecision(
    prompt.asks
      ? {
          id: prompt.id,
          surface: "security.secret",
          title: item.label,
          description: lines(
            `${reason.before}${reason.link?.host ?? ""}${reason.after}`,
            secretRequestPrivacyNote(item, m),
          ),
          ...(reason.link === null ? {} : { link: reason.link.href }),
          ...(prompt.error === null ? {} : { error: prompt.error }),
          fields:
            source === null
              ? inputs.map((input, index) => ({
                  name: fieldName(index),
                  label: input.label,
                  placeholder: input.placeholder,
                  optional: input.optional,
                  secret: input.secret,
                }))
              : [
                  {
                    name: fieldName(0),
                    label: source.label,
                    placeholder: source.referencePlaceholder,
                    secret: false,
                  },
                ],
          actions: [
            { id: LATER, label: gt`Not now` },
            { id: "decline", label: gt`Decline` },
            ...(source === null
              ? sources.map(({ id, label }) => ({
                  id: `source:${id}`,
                  label: gt`Use ${{ source: label }}`,
                }))
              : [{ id: "typed", label: gt`Type it instead` }]),
            { id: "save", label: gt`Save securely`, tone: "primary" },
          ],
          dismissAction: LATER,
        }
      : null,
    ({ action, values }) => {
      prompt.rest();
      if (action === LATER) return;
      if (action === "decline") {
        void send({ type: "decline" });
      } else if (action !== "save") {
        setSourceId(action === "typed" ? null : action.slice("source:".length));
        prompt.askAgain(null);
      } else if (source !== null) {
        void send({ type: "reference", source, reference: values[fieldName(0)] ?? "" });
      } else {
        void send({
          type: "save",
          values: Object.fromEntries(
            inputs.map((input, index) => [input.key, values[fieldName(index)] ?? ""]),
          ),
        });
      }
    },
  );
  return null;
}

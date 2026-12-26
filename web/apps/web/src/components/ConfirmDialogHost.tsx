import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";

import { confirmDialogsFor } from "../confirmDialog";
import { useOwnerWindow } from "../lib/ownerWindow";
import { useNeedsSealedPrompts } from "../plugins/hostOutlets";
import { useSealedDecision } from "../plugins/sealedHosts";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogAction,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { ScrollArea } from "./ui/scroll-area";
import type { MessageResolver } from "../i18n/messages";

type ConfirmationCopy = {
  readonly title: string;
  readonly description: string | null;
};

// LocalApi.confirm takes one string; translated questions may end in a full-width mark.
const QUESTION_MARK = /[?？]/;
// Avoid splitting on ASCII `?` inside URLs (e.g. `https://example.com?foo=bar`).
const SENTENCE_QUESTION_MARK = /？|\?(?=\s|$)/;

export function resolveConfirmDialogCopy(
  message: string,
  resolve: MessageResolver,
): ConfirmationCopy {
  const normalizedMessage = message.trim();
  const lines = normalizedMessage.split("\n");
  const questionLineIndex = lines.findIndex((line) => QUESTION_MARK.test(line.trim().slice(-1)));

  if (questionLineIndex >= 0) {
    const title = lines[questionLineIndex]!.trim();
    const description = lines
      .filter((_, index) => index !== questionLineIndex)
      .join("\n")
      .trim();
    return { title, description: description || null };
  }

  const questionMarkIndex = normalizedMessage.search(SENTENCE_QUESTION_MARK);
  if (questionMarkIndex >= 0) {
    return {
      title: normalizedMessage.slice(0, questionMarkIndex + 1).trim(),
      description: normalizedMessage.slice(questionMarkIndex + 1).trim() || null,
    };
  }

  return {
    title: resolve(msg("Confirm action")),
    description: normalizedMessage || resolve(msg("This action requires your confirmation.")),
  };
}

export function ConfirmDialogHost() {
  const m = useMessages();
  const queue = confirmDialogsFor(useOwnerWindow());
  const state = useSyncExternalStore(queue.subscribe, queue.read, queue.read);

  const hasExtensions = useNeedsSealedPrompts();
  const sealed = hasExtensions && state.status !== "idle" && state.sealed;

  const copy = resolveConfirmDialogCopy(state.status === "idle" ? "" : state.message, m);
  const confirmVariant = state.status === "idle" ? "default" : state.variant;
  const focusConfirm = state.status !== "idle" && state.initialFocus === "confirm";
  const details = state.status === "idle" ? null : state.details;
  const onCancel = () => queue.respond(state, false);
  const onConfirm = () => queue.respond(state, true);

  if (sealed) return <SealedConfirmation queue={queue} state={state} copy={copy} />;

  return (
    <AlertDialog
      open={state.status === "confirming"}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) queue.completeClose(state);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader className={details ? "shrink-0" : undefined}>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          {copy.description ? (
            <AlertDialogDescription className="whitespace-pre-line">
              {copy.description}
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {details ? (
          <ScrollArea scrollFade>
            <div className="px-6 pb-4">{details}</div>
          </ScrollArea>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          {focusConfirm && confirmVariant === "default" ? (
            <AlertDialogAction onClick={onConfirm}>
              <T>Confirm</T>
            </AlertDialogAction>
          ) : (
            <Button variant={confirmVariant} onClick={onConfirm}>
              <T>Confirm</T>
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** The question while extensions run, where none of them can hide, restyle or press it. */
function SealedConfirmation({
  queue,
  state,
  copy,
}: {
  readonly queue: ReturnType<typeof confirmDialogsFor>;
  readonly state: ReturnType<ReturnType<typeof confirmDialogsFor>["read"]>;
  readonly copy: ConfirmationCopy;
}) {
  const gt = useGT();
  useSealedDecision(
    state.status === "confirming"
      ? {
          id: `confirm:${state.id}`,
          surface: "security.permission",
          title: copy.title,
          ...(copy.description === null ? {} : { description: copy.description }),
          ...(state.detailsText === undefined ? {} : { detail: state.detailsText }),
          actions: [
            { id: "cancel", label: gt`Cancel` },
            {
              id: "confirm",
              label: gt`Confirm`,
              tone: state.variant === "destructive" ? "danger" : "primary",
            },
          ],
          dismissAction: "cancel",
        }
      : null,
    ({ action }) => queue.respond(state, action === "confirm"),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets the queue outside React go on: a sealed dialog has no closing animation to wait for
  useEffect(() => {
    if (state.status === "closing") queue.completeClose(state);
  }, [queue, state]);
  return null;
}

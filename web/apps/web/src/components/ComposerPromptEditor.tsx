import { collectInlineContextIds } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  type ComponentType,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "~/lib/utils";
import { readPastedComposerClipboard } from "./composerInlineTokenPaste";
import type {
  ComposerCitationCommentRequest,
  ComposerPromptEditorHandle,
  ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

export type {
  ComposerCitationCommentRequest,
  ComposerPromptEditorHandle,
  ComposerPromptEditorProps,
};

let loadedEditor: ComponentType<ComposerPromptEditorProps> | null = null;
let editorPromise: Promise<ComponentType<ComposerPromptEditorProps>> | null = null;

function loadTiptapEditor(): Promise<ComponentType<ComposerPromptEditorProps>> {
  if (!editorPromise) {
    editorPromise = import("./ComposerPromptEditorTiptap")
      .then((mod) => {
        loadedEditor = mod.ComposerPromptEditorTiptap;
        return loadedEditor;
      })
      .catch((error: unknown) => {
        // Clear cached failure so subsequent mount/focus attempts can retry.
        editorPromise = null;
        throw error;
      });
  }
  return editorPromise;
}

type PendingFocus =
  | { readonly kind: "focus" }
  | { readonly kind: "focusAt"; readonly cursor: number }
  | { readonly kind: "focusAtEnd" };

/**
 * Zero-jump lazy wrapper around `ComposerPromptEditorTiptap`.
 *
 * Paints a pixel-identical `<textarea>` shell immediately while the TipTap/ProseMirror chunk loads,
 * forwarding all keystrokes, pastes, focus, and selection into the controlled prompt state so zero
 * input is dropped when TipTap mounts.
 */
export function ComposerPromptEditor(props: ComposerPromptEditorProps) {
  const [EditorComponent, setEditorComponent] =
    useState<ComponentType<ComposerPromptEditorProps> | null>(() => loadedEditor);

  const innerEditorRef = useRef<ComposerPromptEditorHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const latestPropsRef = useRef(props);
  latestPropsRef.current = props;

  const hadFocusRef = useRef(false);
  const lastSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const pendingFocusRef = useRef<PendingFocus | null>(null);
  const pendingSelectionRef = useRef<{ value: string; start: number; end: number } | null>(null);
  const pendingCitationRef = useRef<ComposerCitationCommentRequest | null>(null);

  const mountedRef = useRef(true);
  const loadRequestedRef = useRef(false);
  const triggerLoad = () => {
    if (loadRequestedRef.current || EditorComponent) return;
    loadRequestedRef.current = true;
    void loadTiptapEditor()
      .then((Comp) => {
        if (mountedRef.current) {
          setEditorComponent(() => Comp);
        }
      })
      .catch(() => {
        // Stay on the functional textarea shell; next interaction/mount will retry.
        loadRequestedRef.current = false;
      });
  };
  const triggerLoadRef = useRef(triggerLoad);
  triggerLoadRef.current = triggerLoad;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (EditorComponent) return;
    if (typeof window === "undefined") return;
    if (typeof window.requestIdleCallback === "function") {
      const idleId = window.requestIdleCallback(() => triggerLoadRef.current(), {
        timeout: 2500,
      });
      return () => {
        window.cancelIdleCallback(idleId);
      };
    }
    const timerId = window.setTimeout(() => triggerLoadRef.current(), 2500);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [EditorComponent]);

  // Hand off buffered focus, selection, and citation requests the instant TipTap mounts.
  useLayoutEffect(() => {
    if (!EditorComponent) return;
    const handle = innerEditorRef.current;
    if (!handle) return;

    const pendingSelection = pendingSelectionRef.current;
    pendingSelectionRef.current = null;
    if (pendingSelection) {
      handle.requestSelectionRange(pendingSelection.value, {
        start: pendingSelection.start,
        end: pendingSelection.end,
      });
    }

    const pendingFocus = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (pendingFocus) {
      if (pendingFocus.kind === "focus") {
        handle.focus();
      } else if (pendingFocus.kind === "focusAt") {
        handle.focusAt(pendingFocus.cursor);
      } else {
        handle.focusAtEnd();
      }
      hadFocusRef.current = false;
    } else if (hadFocusRef.current) {
      hadFocusRef.current = false;
      const sel = lastSelectionRef.current;
      if (sel && sel.start !== sel.end) {
        handle.requestSelectionRange(latestPropsRef.current.value, sel);
        handle.focus();
      } else {
        handle.focusAt(sel?.end ?? latestPropsRef.current.cursor);
      }
    }

    const pendingCitation = pendingCitationRef.current;
    pendingCitationRef.current = null;
    if (pendingCitation) {
      handle.requestCitationComment(pendingCitation);
    }
  }, [EditorComponent]);

  useImperativeHandle(
    props.editorRef,
    () => ({
      focus: () => {
        if (innerEditorRef.current) {
          innerEditorRef.current.focus();
          return;
        }
        pendingFocusRef.current = { kind: "focus" };
        textareaRef.current?.focus();
        triggerLoadRef.current();
      },
      focusAt: (cursor) => {
        if (innerEditorRef.current) {
          innerEditorRef.current.focusAt(cursor);
          return;
        }
        pendingFocusRef.current = { kind: "focusAt", cursor };
        const el = textareaRef.current;
        if (el) {
          el.focus();
          const clamped = Math.max(0, Math.min(cursor, el.value.length));
          el.setSelectionRange(clamped, clamped);
          lastSelectionRef.current = { start: clamped, end: clamped };
        }
        triggerLoadRef.current();
      },
      focusAtEnd: () => {
        if (innerEditorRef.current) {
          innerEditorRef.current.focusAtEnd();
          return;
        }
        pendingFocusRef.current = { kind: "focusAtEnd" };
        const el = textareaRef.current;
        if (el) {
          el.focus();
          const end = el.value.length;
          el.setSelectionRange(end, end);
          lastSelectionRef.current = { start: end, end };
        }
        triggerLoadRef.current();
      },
      pasteAtCodeBlockEnd: (text) => innerEditorRef.current?.pasteAtCodeBlockEnd(text) ?? false,
      readSelectionRange: () => {
        if (innerEditorRef.current) {
          return innerEditorRef.current.readSelectionRange();
        }
        const el = textareaRef.current;
        if (el) {
          return {
            start: el.selectionStart ?? latestPropsRef.current.cursor,
            end: el.selectionEnd ?? latestPropsRef.current.cursor,
          };
        }
        const c = latestPropsRef.current.cursor;
        return { start: c, end: c };
      },
      captureAttachmentInsertion: () => innerEditorRef.current?.captureAttachmentInsertion(),
      waitForComposition: (signal) => innerEditorRef.current?.waitForComposition(signal),
      requestSelectionRange: (value, range) => {
        if (innerEditorRef.current) {
          innerEditorRef.current.requestSelectionRange(value, range);
          return;
        }
        pendingSelectionRef.current = { value, ...range };
        const el = textareaRef.current;
        if (el && el.value === value) {
          el.setSelectionRange(range.start, range.end);
          lastSelectionRef.current = range;
        }
        triggerLoadRef.current();
      },
      requestCitationComment: (request) => {
        if (innerEditorRef.current) {
          innerEditorRef.current.requestCitationComment(request);
          return;
        }
        pendingCitationRef.current = request;
        triggerLoadRef.current();
      },
      readSnapshot: () => {
        if (innerEditorRef.current) {
          return innerEditorRef.current.readSnapshot();
        }
        const current = latestPropsRef.current;
        const el = textareaRef.current;
        const value = el ? el.value : current.value;
        const cursor = el ? (el.selectionEnd ?? current.cursor) : current.cursor;
        return {
          value,
          cursor,
          expandedCursor: cursor,
          contextIds: collectInlineContextIds(value),
        };
      },
      isCaretOnVisualEdge: (edge) => {
        if (innerEditorRef.current) {
          return innerEditorRef.current.isCaretOnVisualEdge(edge);
        }
        const current = latestPropsRef.current;
        const el = textareaRef.current;
        const value = el ? el.value : current.value;
        if (value.length === 0) return true;
        const pos = el ? (el.selectionEnd ?? current.cursor) : current.cursor;
        return edge === "start" ? !value.slice(0, pos).includes("\n") : !value.slice(pos).includes("\n");
      },
    }),
    [],
  );

  if (EditorComponent) {
    return <EditorComponent {...props} editorRef={innerEditorRef} />;
  }

  const {
    value,
    contextRecords,
    disabled,
    workspaceUnavailable,
    placeholder,
    placeholderSuffix,
    ariaLabel,
    suggestionListId,
    activeSuggestionId,
    containerClassName,
    className,
    placeholderClassName,
    onChange,
    onVisibleSelectionChange,
    onCommandKeyDown,
    onPageScrollKeyUp,
    onPageScrollRelease,
    onPaste,
  } = props;

  return (
    <div
      className={cn(
        "relative grid grid-cols-[minmax(0,1fr)] font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)",
        containerClassName,
      )}
    >
      <div className="col-start-1 row-start-1">
        <textarea
          ref={textareaRef}
          rows={1}
          value={value}
          readOnly={disabled}
          data-testid="composer-editor"
          data-composer-rich-text={props.richTextEnabled ? "true" : "false"}
          role="textbox"
          aria-multiline="true"
          aria-label={ariaLabel}
          aria-readonly={disabled ? "true" : undefined}
          aria-placeholder={placeholder}
          aria-autocomplete={!disabled && suggestionListId ? "list" : undefined}
          aria-haspopup={!disabled && suggestionListId ? "listbox" : undefined}
          aria-controls={
            !disabled && suggestionListId && activeSuggestionId ? suggestionListId : undefined
          }
          aria-activedescendant={
            !disabled && suggestionListId && activeSuggestionId ? activeSuggestionId : undefined
          }
          data-workspace-unavailable={workspaceUnavailable ? "true" : undefined}
          className={cn(
            "composer-tiptap -m-1 block max-h-52 min-h-[round(up,calc(2lh+--spacing(2)),1px)] w-[calc(100%+--spacing(2))] resize-none overflow-y-auto border-0 p-1 whitespace-pre-wrap wrap-break-word bg-transparent leading-relaxed text-foreground focus:outline-none [field-sizing:content]",
            className,
          )}
          onFocus={() => {
            hadFocusRef.current = true;
            triggerLoad();
          }}
          onPointerDown={() => {
            triggerLoad();
          }}
          onClick={() => {
            triggerLoad();
          }}
          onBlur={() => {
            hadFocusRef.current = false;
            onPageScrollRelease?.();
          }}
          onChange={(event) => {
            triggerLoad();
            const el = event.currentTarget;
            const nextValue = el.value;
            const nextCursor = el.selectionEnd ?? nextValue.length;
            lastSelectionRef.current = {
              start: el.selectionStart ?? nextCursor,
              end: nextCursor,
            };
            onChange(
              nextValue,
              nextCursor,
              nextCursor,
              false,
              collectInlineContextIds(nextValue),
              true,
              false,
            );
          }}
          onSelect={(event) => {
            const el = event.currentTarget;
            const start = el.selectionStart ?? 0;
            const end = el.selectionEnd ?? start;
            lastSelectionRef.current = { start, end };
            onVisibleSelectionChange?.();
          }}
          onKeyDown={(event) => {
            triggerLoad();
            if (
              event.key === "Control" ||
              event.key === "Meta" ||
              event.key === "Alt" ||
              event.key === "Shift"
            ) {
              onPageScrollRelease?.();
            }
            if (onCommandKeyDown?.(event.key, event.nativeEvent, false)) {
              event.preventDefault();
            }
          }}
          onKeyUp={(event) => onPageScrollKeyUp?.(event.key)}
          onPaste={(event) => {
            triggerLoad();
            onPaste(event, (plainTextOnly) =>
              readPastedComposerClipboard(event.clipboardData, plainTextOnly),
            );
          }}
        />
      </div>
      {value.length === 0 && contextRecords.size === 0 && placeholder ? (
        <div
          dir="auto"
          className={cn(
            "pointer-events-none relative col-start-1 row-start-1 select-none text-start leading-relaxed wrap-break-word text-placeholder",
            placeholderClassName,
          )}
        >
          {placeholder}
          {placeholderSuffix}
        </div>
      ) : null}
    </div>
  );
}

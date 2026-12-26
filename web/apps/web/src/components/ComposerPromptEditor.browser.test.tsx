import "../index.css";
import { createRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import {
  ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditor";

describe("ComposerPromptEditor lazy hydration", () => {
  it("hydrates TipTap seamlessly without losing keystrokes or focus", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();

    function Harness() {
      const [value, setValue] = useState("");
      const [cursor, setCursor] = useState(0);
      return (
        <ComposerPromptEditor
          value={value}
          cursor={cursor}
          contextRecords={new Map()}
          skills={[]}
          disabled={false}
          placeholder="Ask anything..."
          editorRef={editorRef}
          onChange={(nextValue, nextCursor) => {
            setValue(nextValue);
            setCursor(nextCursor);
          }}
          onPaste={vi.fn()}
        />
      );
    }

    await using _screen = await render(<Harness />);

    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    const initialHeight = editor.element().getBoundingClientRect().height;

    editorRef.current?.focus();
    await userEvent.type(editor, "hello world");

    // Wait for TipTap ProseMirror to finish hydrating (replaces <textarea> with contenteditable div).
    await vi.waitFor(
      () => {
        const el = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
        expect(el?.tagName).toBe("DIV");
        expect(el?.getAttribute("contenteditable")).toBe("true");
      },
      { timeout: 10_000 },
    );

    const hydratedEl = document.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
    expect(hydratedEl.textContent).toContain("hello world");
    expect(editorRef.current?.readSnapshot().value).toBe("hello world");
    expect(hydratedEl.getBoundingClientRect().height).toBe(initialHeight);
  });
});

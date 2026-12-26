import { describe, expect, it } from "vite-plus/test";

import { installGlobalDropGuard, shouldPreventGlobalDropNavigation } from "./globalDropGuard";

function createDragEvent(
  type: "dragover" | "drop",
  options: {
    types?: string[];
    filesCount?: number;
    defaultPrevented?: boolean;
    target?: EventTarget | null;
  } = {},
): DragEvent {
  const dataTransfer = {
    types: options.types ?? [],
    files: { length: options.filesCount ?? 0 },
    dropEffect: "copy",
  };
  const event = new Event(type, { cancelable: true }) as Event & {
    dataTransfer: typeof dataTransfer;
  };
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer, configurable: true });
  if (options.target !== undefined) {
    Object.defineProperty(event, "target", { value: options.target, configurable: true });
  }
  if (options.defaultPrevented) {
    event.preventDefault();
  }
  return event as unknown as DragEvent;
}

describe("globalDropGuard", () => {
  it("prevents default on dragover and drop when carrying files", () => {
    const target = new EventTarget();
    const dispose = installGlobalDropGuard(target as unknown as Window);
    try {
      const dragover = createDragEvent("dragover", { types: ["Files"] });
      target.dispatchEvent(dragover);
      expect(dragover.defaultPrevented).toBe(true);
      expect(dragover.dataTransfer?.dropEffect).toBe("none");

      const drop = createDragEvent("drop", { types: ["Files"], filesCount: 1 });
      target.dispatchEvent(drop);
      expect(drop.defaultPrevented).toBe(true);
    } finally {
      dispose();
    }
  });

  it("prevents default on external URI drags outside editable inputs", () => {
    const target = new EventTarget();
    const dispose = installGlobalDropGuard(target as unknown as Window);
    try {
      const drop = createDragEvent("drop", { types: ["text/uri-list"] });
      target.dispatchEvent(drop);
      expect(drop.defaultPrevented).toBe(true);
    } finally {
      dispose();
    }
  });

  it("does not prevent default for plain text drags without files or URIs", () => {
    const drop = createDragEvent("drop", { types: ["text/plain"] });
    expect(shouldPreventGlobalDropNavigation(drop)).toBe(false);
  });

  it("allows URI drops into editable text inputs and file drops into file inputs", () => {
    const textInput = { tagName: "INPUT", type: "text" } as unknown as EventTarget;
    expect(
      shouldPreventGlobalDropNavigation(
        createDragEvent("drop", { types: ["text/uri-list"], target: textInput }),
      ),
    ).toBe(false);

    // Dropping a file on a text input still navigates browsers unless prevented.
    expect(
      shouldPreventGlobalDropNavigation(
        createDragEvent("drop", { types: ["Files"], target: textInput }),
      ),
    ).toBe(true);

    const fileInput = { tagName: "INPUT", type: "file" } as unknown as EventTarget;
    expect(
      shouldPreventGlobalDropNavigation(
        createDragEvent("drop", { types: ["Files"], target: fileInput }),
      ),
    ).toBe(false);
  });

  it("does not override already-handled events and cleans up on dispose", () => {
    const target = new EventTarget();
    const dispose = installGlobalDropGuard(target as unknown as Window);

    const handled = createDragEvent("dragover", { types: ["Files"], defaultPrevented: true });
    expect(shouldPreventGlobalDropNavigation(handled)).toBe(false);

    dispose();
    const afterDispose = createDragEvent("drop", { types: ["Files"] });
    target.dispatchEvent(afterDispose);
    expect(afterDispose.defaultPrevented).toBe(false);
  });
});

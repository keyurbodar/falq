const NAVIGATION_DROP_MIME_TYPES = new Set([
  "Files",
  "text/uri-list",
  "application/x-moz-file",
]);

function isFileInput(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as { tagName?: unknown; type?: unknown };
  return (
    typeof candidate.tagName === "string" &&
    candidate.tagName.toUpperCase() === "INPUT" &&
    typeof candidate.type === "string" &&
    candidate.type.toLowerCase() === "file"
  );
}

function isEditableTextTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as {
    tagName?: unknown;
    type?: unknown;
    isContentEditable?: unknown;
  };
  if (candidate.isContentEditable === true) return true;
  if (typeof candidate.tagName !== "string") return false;
  const tag = candidate.tagName.toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const inputType = typeof candidate.type === "string" ? candidate.type.toLowerCase() : "text";
    return inputType !== "file" && inputType !== "button" && inputType !== "submit";
  }
  return false;
}

function readDataTransferTypes(dataTransfer: DataTransfer | null | undefined): string[] {
  if (!dataTransfer) return [];
  const raw = dataTransfer.types;
  if (!raw) return [];
  try {
    return Array.from(raw);
  } catch {
    return [];
  }
}

export function shouldPreventGlobalDropNavigation(event: DragEvent): boolean {
  if (event.defaultPrevented) return false;
  const dataTransfer = event.dataTransfer;
  if (!dataTransfer) return false;

  const types = readDataTransferTypes(dataTransfer);
  const hasFiles =
    types.includes("Files") ||
    types.includes("application/x-moz-file") ||
    (dataTransfer.files !== undefined && dataTransfer.files.length > 0);
  const hasExternalUri = types.some((type) => NAVIGATION_DROP_MIME_TYPES.has(type));
  if (!hasFiles && !hasExternalUri) return false;

  // Native file inputs handle dropped files directly without navigating the page.
  if (hasFiles && isFileInput(event.target)) return false;

  // Allow dropping plain URLs/links into editable text fields without blocking native paste/drop.
  if (!hasFiles && isEditableTextTarget(event.target)) return false;

  return true;
}

/**
 * Installs window-level `dragover` and `drop` guards so dropping files or external links
 * anywhere outside dedicated drop targets (header, sidebar, dialogs, split panes, empty routes,
 * or Linux/Wayland drags) never navigates or reloads the tab.
 */
export function installGlobalDropGuard(target: Pick<Window, "addEventListener" | "removeEventListener"> = window): () => void {
  const onDragOver = (event: Event) => {
    const dragEvent = event as DragEvent;
    if (!shouldPreventGlobalDropNavigation(dragEvent)) return;
    dragEvent.preventDefault();
    if (dragEvent.dataTransfer) {
      try {
        dragEvent.dataTransfer.dropEffect = "none";
      } catch {
        // Some synthetic or restricted DataTransfer objects disallow mutating dropEffect.
      }
    }
  };

  const onDrop = (event: Event) => {
    const dragEvent = event as DragEvent;
    if (!shouldPreventGlobalDropNavigation(dragEvent)) return;
    dragEvent.preventDefault();
  };

  target.addEventListener("dragover", onDragOver);
  target.addEventListener("drop", onDrop);

  return () => {
    target.removeEventListener("dragover", onDragOver);
    target.removeEventListener("drop", onDrop);
  };
}

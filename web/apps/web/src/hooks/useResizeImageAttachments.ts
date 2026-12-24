import * as Schema from "effect/Schema";
import { readLocalStorageValue } from "./useLocalStorage";

const RESIZE_IMAGE_ATTACHMENTS_KEY = "t3code.resizeImageAttachments";
export const DEFAULT_RESIZE_IMAGE_ATTACHMENTS = true;

export function readResizeImageAttachments(): boolean {
  return readLocalStorageValue(
    RESIZE_IMAGE_ATTACHMENTS_KEY,
    DEFAULT_RESIZE_IMAGE_ATTACHMENTS,
    Schema.Boolean,
  );
}

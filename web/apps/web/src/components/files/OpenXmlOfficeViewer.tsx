import type { OfficePreviewKind } from "@t3tools/shared/filePreview";
import { useEffect } from "react";

import { FileSurfaceNotice } from "./fileSurfaceChrome";
import type { OfficeFileSource } from "./officePreviewProtocol";

export default function OfficeViewer(
  props: OfficeFileSource & {
    readonly kind: Extract<OfficePreviewKind, "docx" | "xlsx" | "pptx">;
  },
) {
  useEffect(() => {
    props.onLoad?.();
  }, [props.src]);

  return (
    <FileSurfaceNotice
      message={`Inline ${props.kind.toUpperCase()} preview is disabled. Download or open this file in another app.`}
    />
  );
}

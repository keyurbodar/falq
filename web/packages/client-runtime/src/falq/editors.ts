import type { EditorId } from "@t3tools/contracts/editor";

/** The command Falq starts for each editor of the app it can open. */
export const FALQ_EDITORS: Readonly<Partial<Record<EditorId, string>>> = {
  cursor: "cursor",
  vscode: "code",
  vscodium: "codium",
  zed: "zed",
  antigravity: "antigravity",
};
export const FALQ_EDITOR_IDS = Object.keys(FALQ_EDITORS) as ReadonlyArray<EditorId>;

import { describe, expect, it } from "vite-plus/test";
import { PROJECT_ICON_CATEGORIES, filterProjectIconNames } from "../projectIconOptions";
import { lucideIconByName, lucideIconNames } from "./lucideIconByName";

describe("lucideIconByName", () => {
  it("resolves every curated category icon synchronously", () => {
    const categoryIcons = PROJECT_ICON_CATEGORIES.flatMap((category) => category.icons);
    for (const name of categoryIcons) {
      expect(lucideIconByName(name), `missing curated icon: ${name}`).toBeDefined();
    }
  });

  it("supports kebab-case, lowercase, and PascalCase lookups and returns undefined for unknown names", () => {
    const folderCode = lucideIconByName("folder-code");
    expect(folderCode).toBeDefined();
    expect(lucideIconByName("FolderCode")).toBe(folderCode);
    expect(lucideIconByName("FOLDER-CODE")).toBe(folderCode);

    expect(lucideIconByName("definitely-not-a-real-icon")).toBeUndefined();
  });

  it("supports searching curated icons via filterProjectIconNames", () => {
    expect(lucideIconNames.length).toBeGreaterThanOrEqual(100);
    expect(filterProjectIconNames("terminal")).toContain("terminal");
    expect(filterProjectIconNames("git")).toContain("git-branch");
  });
});

import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  validateDeclarativePanel,
  type DeclarativePanelDocument,
  type PanelValidationReport,
} from "@falq/client-runtime/plugins";
import {
  auditMobileLayout,
  MOBILE_FRAME_WIDTH,
  type MobileLayoutAuditReport,
} from "@falq/mobile-preview-shim";

export type FixtureMode = "web" | "mobile";
export type FixtureThemeOption = "dark" | "light" | "both";
export type ResolvedFixtureTheme = "dark" | "light";

export interface FixtureRenderContext {
  readonly theme: ResolvedFixtureTheme;
  readonly width: number;
  readonly mode: FixtureMode;
}

export interface FixtureInteractionStep {
  readonly kind: "click" | "type" | "wait";
  readonly selector?: string;
  readonly value?: string;
  readonly timeoutMs?: number;
}

export interface FixtureDefinitionInput {
  readonly id?: string;
  readonly title?: string;
  readonly mode?: FixtureMode;
  readonly width?: number;
  readonly theme?: FixtureThemeOption;
  readonly tags?: readonly string[];
  readonly panel?: DeclarativePanelDocument;
  readonly render: (ctx: FixtureRenderContext) => ReactElement;
  readonly interact?: (ctx: FixtureRenderContext) => readonly FixtureInteractionStep[] | Promise<void> | void;
}

export interface ComponentFixture {
  readonly id: string;
  readonly title: string;
  readonly mode: FixtureMode;
  readonly width: number;
  readonly theme: FixtureThemeOption;
  readonly tags: readonly string[];
  readonly panel?: DeclarativePanelDocument;
  readonly render: (ctx: FixtureRenderContext) => ReactElement;
  readonly interact?: (ctx: FixtureRenderContext) => readonly FixtureInteractionStep[] | Promise<void> | void;
}

export interface FixtureFilter {
  readonly mode?: FixtureMode;
  readonly query?: string;
  readonly tag?: string;
  readonly theme?: FixtureThemeOption;
}

export interface FixtureSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: FixtureMode;
  readonly width: number;
  readonly theme: FixtureThemeOption;
  readonly tags: readonly string[];
  readonly hasPanel: boolean;
}

export interface FixtureThemeCheckResult {
  readonly theme: ResolvedFixtureTheme;
  readonly passed: boolean;
  readonly html: string;
  readonly byteLength: number;
  readonly runtimeErrors: readonly string[];
  readonly mobileAudit?: MobileLayoutAuditReport;
}

export interface FixtureCheckResult {
  readonly id: string;
  readonly title: string;
  readonly mode: FixtureMode;
  readonly width: number;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly panelReport?: PanelValidationReport;
  readonly themes: readonly FixtureThemeCheckResult[];
}

function slugifyId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "fixture";
}

let autoFixtureCounter = 0;

export function defineFixture(input: FixtureDefinitionInput): ComponentFixture {
  const mode: FixtureMode = input.mode ?? "web";
  const defaultWidth = mode === "mobile" ? MOBILE_FRAME_WIDTH : 1024;
  const width = input.width ?? defaultWidth;
  const theme: FixtureThemeOption = input.theme ?? "both";
  const id =
    input.id && input.id.trim().length > 0
      ? input.id.trim()
      : input.title && input.title.trim().length > 0
        ? slugifyId(input.title)
        : `fixture-${++autoFixtureCounter}`;
  const title = input.title && input.title.trim().length > 0 ? input.title.trim() : id;

  return {
    id,
    title,
    mode,
    width,
    theme,
    tags: input.tags ? [...input.tags] : [],
    ...(input.panel !== undefined ? { panel: input.panel } : {}),
    render: input.render,
    ...(input.interact !== undefined ? { interact: input.interact } : {}),
  };
}

export class FixtureRegistry {
  readonly #fixtures = new Map<string, ComponentFixture>();

  constructor(initial?: readonly ComponentFixture[]) {
    if (initial) {
      for (const fixture of initial) {
        this.register(fixture);
      }
    }
  }

  register(fixture: ComponentFixture): this {
    this.#fixtures.set(fixture.id, fixture);
    return this;
  }

  get(id: string): ComponentFixture | undefined {
    return this.#fixtures.get(id);
  }

  has(id: string): boolean {
    return this.#fixtures.has(id);
  }

  all(): readonly ComponentFixture[] {
    return [...this.#fixtures.values()];
  }

  list(filter?: FixtureFilter): readonly FixtureSummary[] {
    return listFixtures(this.all(), filter);
  }
}

export function listFixtures(
  fixtures: readonly ComponentFixture[] | FixtureRegistry,
  filter?: FixtureFilter,
): readonly FixtureSummary[] {
  const source = fixtures instanceof FixtureRegistry ? fixtures.all() : fixtures;
  const query = filter?.query?.trim().toLowerCase() ?? "";
  const tag = filter?.tag?.trim().toLowerCase() ?? "";

  const out: FixtureSummary[] = [];
  for (const fixture of source) {
    if (filter?.mode && fixture.mode !== filter.mode) continue;
    if (filter?.theme && filter.theme !== "both" && fixture.theme !== "both" && fixture.theme !== filter.theme) {
      continue;
    }
    if (tag && !fixture.tags.some((t) => t.toLowerCase() === tag)) continue;
    if (query) {
      const hay = `${fixture.id} ${fixture.title} ${fixture.tags.join(" ")}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }
    out.push({
      id: fixture.id,
      title: fixture.title,
      mode: fixture.mode,
      width: fixture.width,
      theme: fixture.theme,
      tags: fixture.tags,
      hasPanel: fixture.panel !== undefined,
    });
  }
  return out;
}

function resolveThemes(requested: FixtureThemeOption): readonly ResolvedFixtureTheme[] {
  if (requested === "both") return ["dark", "light"];
  return [requested];
}

export function runFixtureCheck(
  fixture: ComponentFixture,
  options?: { readonly theme?: FixtureThemeOption },
): FixtureCheckResult {
  const startedAt = performance.now();
  const themesToRun = resolveThemes(options?.theme ?? fixture.theme);

  const panelReport =
    fixture.panel !== undefined ? validateDeclarativePanel(fixture.panel) : undefined;

  const themeResults: FixtureThemeCheckResult[] = [];
  for (const resolvedTheme of themesToRun) {
    const ctx: FixtureRenderContext = {
      theme: resolvedTheme,
      width: fixture.width,
      mode: fixture.mode,
    };
    const runtimeErrors: string[] = [];
    let html = "";
    let mobileAudit: MobileLayoutAuditReport | undefined;

    try {
      const element = fixture.render(ctx);
      html = renderToStaticMarkup(element);
      if (fixture.mode === "mobile") {
        mobileAudit = auditMobileLayout(element, {
          width: fixture.width,
          appearance: resolvedTheme,
        });
      }
    } catch (err: unknown) {
      runtimeErrors.push(err instanceof Error ? err.message : String(err));
    }

    const themePassed =
      runtimeErrors.length === 0 &&
      html.length > 0 &&
      (mobileAudit === undefined || mobileAudit.passed);

    themeResults.push({
      theme: resolvedTheme,
      passed: themePassed,
      html,
      byteLength: Buffer.byteLength(html, "utf8"),
      runtimeErrors,
      ...(mobileAudit !== undefined ? { mobileAudit } : {}),
    });
  }

  const passed =
    (panelReport === undefined || panelReport.ok) &&
    themeResults.every((result) => result.passed);

  return {
    id: fixture.id,
    title: fixture.title,
    mode: fixture.mode,
    width: fixture.width,
    passed,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    ...(panelReport !== undefined ? { panelReport } : {}),
    themes: themeResults,
  };
}

export function wrapFixtureHtmlDocument(
  fixture: ComponentFixture,
  themeResult: FixtureThemeCheckResult,
): string {
  const bg = themeResult.theme === "dark" ? "#0B0D12" : "#F7F8FA";
  const fg = themeResult.theme === "dark" ? "#F3F5F8" : "#0F172A";
  return [
    "<!doctype html>",
    `<html lang="en" data-theme="${themeResult.theme}" data-mode="${fixture.mode}">`,
    "<head>",
    '<meta charset="utf-8" />',
    `<meta name="viewport" content="width=${fixture.width}, initial-scale=1" />`,
    `<title>${fixture.title} (${themeResult.theme})</title>`,
    `<style>html,body{margin:0;padding:0;background:${bg};color:${fg};font-family:system-ui,-apple-system,sans-serif;}</style>`,
    "</head>",
    `<body><div id="fixture-root" style="width:${fixture.width}px">${themeResult.html}</div></body>`,
    "</html>",
  ].join("\n");
}

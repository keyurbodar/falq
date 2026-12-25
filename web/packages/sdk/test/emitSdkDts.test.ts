import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { emitSdkDts } from "../scripts/emit-sdk-dts.ts";
import * as Sdk from "../src/index.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const packageRoot = NodePath.resolve(import.meta.dirname, "..");

const GOOD_EXTENSION = `
import { definePlugin, Slots, Tokens } from "@falq/sdk";

export default definePlugin((sdk) => {
  sdk.wrap(Tokens.ChatMessageFooter, ({ BuiltIn, message }) => (
    <div title={message.id}><BuiltIn /></div>
  ), { priority: 5 });
  sdk.replace(Tokens.WorkspaceLayout, ({ threads, renderThread, BuiltIn }) =>
    threads.length > 1 ? <>{threads.map(({ id }) => <div key={id}>{renderThread(id)}</div>)}</> : <BuiltIn />);
  sdk.registerToolCard("bash", ({ outputText }) => <pre>{outputText}</pre>);
  sdk.registerSlot(Slots.StatusBarRight, ({ threadId }) => <span>{threadId}</span>, { order: 10 });
  sdk.registerCommand({ id: "open", title: "Open", run: async () => sdk.rpc<{ ok: boolean }>("open", { a: 1 }) });
  const { Badge, Button, Code, Dialog, Markdown, Popover, Tabs, Tooltip } = sdk.ui;
  sdk.registerPage("/p/ui", () => (
    <Dialog open onOpenChange={(open) => void open} title="Demo" footer={<Button size="sm">OK</Button>}>
      <Tabs tabs={[{ id: "a", title: "A", content: <Badge variant="info">1</Badge> }]} />
      <Popover trigger={<Button variant="ghost" aria-label="More" />} side="top">Hi</Popover>
      <Tooltip content="Help"><span>?</span></Tooltip>
      <Markdown text="**hi**" lineBreaks />
      <Code code="const a = 1;" language="ts" />
    </Dialog>
  ));
  const slot = sdk.pageSlot("count", 0);
  slot.set(slot.get() + 1);
  return () => slot.clear();
});
`;

// Each line is wrong in a way only the emitted types can tell.
const BAD_EXTENSION = `
import { definePlugin, Slots, Tokens } from "@falq/sdk";

export default definePlugin((sdk) => {
  sdk.wrap(Tokens.ChatMessage, ({ nope }) => <div>{nope}</div>);
  sdk.wrap(Tokens.ChatMessage, () => null, { key: "bash" });
  sdk.registerSlot(Slots.ComposerMentions, () => null);
  sdk.pageSlot("handler", () => {});
  sdk.registerPage("/p/bad", () => <sdk.ui.Button variant="loud" />);
});
`;

let directory: string;
let source: string;

beforeAll(async () => {
  // Inside the package, so that React's types resolve as they do for the SDK itself.
  await NodeFS.mkdir(NodePath.join(packageRoot, "dist"), { recursive: true });
  directory = await NodeFS.mkdtemp(NodePath.join(packageRoot, "dist/dts-test-"));
  source = await emitSdkDts(NodePath.join(directory, "sdk.d.ts"));
}, 60_000);

afterAll(() => NodeFS.rm(directory, { recursive: true, force: true }));

async function typecheckExtension(name: string, code: string): Promise<string> {
  await NodeFS.writeFile(NodePath.join(directory, `${name}.tsx`), code);
  const tsconfig = NodePath.join(directory, `${name}.tsconfig.json`);
  await NodeFS.writeFile(
    tsconfig,
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        jsx: "react-jsx",
        module: "Preserve",
        moduleResolution: "Bundler",
        target: "ESNext",
        lib: ["ESNext", "DOM", "DOM.Iterable"],
        types: [],
        paths: { "@falq/sdk": ["./sdk.d.ts"] },
      },
      files: [`${name}.tsx`],
    }),
  );
  const bin = NodePath.join(packageRoot, "node_modules/.bin/effect-tsgo");
  return execFile(bin, ["tsc", "-p", tsconfig]).then(
    ({ stdout }) => stdout,
    (error: { stdout?: string }) => error.stdout ?? String(error),
  );
}

describe("sdk.d.ts", () => {
  it("is one file that imports only React", () => {
    expect(source.length).toBeGreaterThan(10_000);
    const imports = Array.from(source.matchAll(/from\s+"([^"]+)"/g), ([, name]) => name);
    expect(new Set(imports)).toEqual(new Set(["react"]));
  });

  it("declares everything the module exports at run time", () => {
    for (const name of Object.keys(Sdk)) {
      expect(source).toMatch(new RegExp(`export declare (?:const|function|class) ${name}\\b`));
    }
  });

  it("declares sdk.ui", () => {
    expect(source).toMatch(/readonly ui: FalqUi;/);
    for (const name of [
      "Button",
      "Badge",
      "Tabs",
      "Dialog",
      "Popover",
      "Tooltip",
      "Markdown",
      "Code",
      "Portal",
    ]) {
      expect(source).toMatch(new RegExp(`readonly ${name}: ComponentType<${name}Props>;`));
    }
  });

  it("does not show the host's side", () => {
    expect(source).not.toContain("HostBridge");
  });

  it("type-checks a real extension, and catches a wrong one", async () => {
    const [good, bad] = await Promise.all([
      typecheckExtension("good", GOOD_EXTENSION),
      typecheckExtension("bad", BAD_EXTENSION),
    ]);
    expect(good).toBe("");
    const lines = Array.from(bad.matchAll(/bad\.tsx[(:](\d+)/g), ([, line]) => Number(line));
    expect(Array.from(new Set(lines))).toEqual([5, 6, 7, 8, 9]);
  }, 60_000);
});

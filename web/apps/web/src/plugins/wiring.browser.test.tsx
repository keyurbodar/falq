import { Slots, type TokenComponentProps, Tokens, type WorkspaceLayoutProps } from "@falq/sdk";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as Context from "effect/Context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import "~/index.css";
import { useRightPanelStore } from "~/rightPanelStore";

import {
  ENVIRONMENT_ID,
  type FakeDriver,
  type FakeThread,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act } from "../../test/render";
import { CommandScope } from "./keybindings";
import { setAppPluginRuntimeForTests, setExtensionsSettled } from "./appRuntime";
import { requestSealedDecision } from "./sealedHosts";
import { serveExtensions, type Setup } from "./serveExtensions";

// The socket is the only fake layer, and the server's extension list.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const path = (thread: string) => `/${ENVIRONMENT_ID}/${thread}`;
const thread = (id: string) => page.elementLocator(paneOf(id));
function paneOf(id: string): Element {
  const pane = document.querySelector(`[data-thread-pane="${id}"]`);
  if (!pane) throw new Error(`No pane shows ${id}`);
  return pane;
}

// Wide enough for the sidebar beside the chat; on a phone the composer rests collapsed.
beforeEach(() => page.viewport(1280, 800));

afterEach(() => {
  setAppPluginRuntimeForTests(null);
  setExtensionsSettled(false);
});

/** Everything an outlet could leave in the page, past the overlay's empty host. */
const TRACES =
  "[data-falq-outlet]:not([data-falq-outlet=overlay]), [data-workspace-layout], [data-thread-pane], [data-app-status-bar], [data-extension-panel-tab], [data-plugin-page]";

/** The page's elements without what differs from one mount to the next. */
function structure(root: Element = document.body): string {
  const copy = root.cloneNode(true) as Element;
  for (const node of copy.querySelectorAll("script, style, [data-falq-outlet]")) node.remove();
  const lines: string[] = [];
  const visit = (element: Element, depth: number) => {
    lines.push(`${" ".repeat(depth)}${element.tagName} ${element.getAttribute("class") ?? ""}`);
    for (const child of element.children) visit(child, depth + 1);
  };
  visit(copy, 0);
  return lines.join("\n");
}

it("draws the app untouched while no extension is enabled", async () => {
  using server = serveExtensions({});
  await using _app = await openApp(path("alpha"));
  await expect.element(page.getByText("alpha: question 1").first()).toBeVisible();
  await expect.poll(() => server.asked.length).toBe(1);

  expect(document.querySelectorAll(TRACES)).toHaveLength(0);
  expect(document.documentElement.hasAttribute("data-status-bar")).toBe(false);
  expect(document.querySelector("[data-falq-outlet=overlay]")?.childElementCount).toBe(0);
  expect(server.imported).toEqual([]);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("draws the same elements where every surface is wrapped by an extension that adds nothing", async () => {
  const passThrough: Setup = (sdk) => {
    sdk.wrap(Tokens.ShellApp, ({ BuiltIn }) => <BuiltIn />);
    sdk.wrap(Tokens.Sidebar, ({ BuiltIn }) => <BuiltIn />);
    sdk.wrap(Tokens.SidebarRow, ({ BuiltIn }) => <BuiltIn />);
    sdk.wrap(Tokens.Header, ({ BuiltIn }) => <BuiltIn />);
    sdk.wrap(Tokens.ChatTranscript, ({ BuiltIn }) => <BuiltIn />);
    sdk.wrap(Tokens.ChatMessage, ({ BuiltIn }) => <BuiltIn />);
    sdk.wrap(Tokens.ChatMessageFooter, ({ BuiltIn }) => <BuiltIn />);
    sdk.wrap(Tokens.ChatComposer, ({ BuiltIn }) => <BuiltIn />);
    sdk.wrap(Tokens.ChatComposerFooter, ({ BuiltIn }) => <BuiltIn />);
    sdk.wrap(Tokens.MessagePart, ({ BuiltIn }) => <BuiltIn />, { key: "*" });
    sdk.wrap(Tokens.CodeBlock, ({ BuiltIn }) => <BuiltIn />, { key: "*" });
  };
  const readChat = async () => {
    await expect.element(page.getByText("alpha: question 1").first()).toBeVisible();
    await expect.element(page.getByTestId("composer-editor")).toBeVisible();
    const parts = ["[data-app-sidebar]", "[data-chat-header]", "[data-chat-composer-overlay]"].map(
      (selector) => document.querySelector(selector),
    );
    const rows = [...document.querySelectorAll("[data-timeline-row-id]")];
    expect(parts.every(Boolean)).toBe(true);
    expect(rows.length).toBeGreaterThan(1);
    return [...parts, ...rows].map((element) => structure(element as Element));
  };
  let plain: readonly string[];
  {
    using _server = serveExtensions({});
    await using _app = await openApp(path("alpha"));
    plain = await readChat();
  }
  using server = serveExtensions({ wraps: passThrough });
  await using _app = await openApp(path("alpha"));
  await expect.poll(() => server.runtime.registry.inspect().extensions.length).toBe(1);
  await expect.poll(readChat).toEqual(plain);
  expect(server.reports).toEqual([]);
});

function Tiles({ renderThread }: WorkspaceLayoutProps) {
  return (
    <div data-testid="tiles" style={{ display: "flex", width: "100%", height: "100%" }}>
      {["alpha", "beta"].map((id) => (
        <div key={id} style={{ display: "flex", flex: 1, minWidth: 0 }}>
          {renderThread(id)}
        </div>
      ))}
    </div>
  );
}

it("a tiling layout shows two live threads side by side, each with its own draft", async () => {
  await page.viewport(1600, 900);
  using server = serveExtensions({
    tiles: (sdk) => {
      sdk.replace(Tokens.WorkspaceLayout, Tiles);
    },
  });
  await using _app = await openApp(path("alpha"));
  await expect.element(page.getByTestId("tiles")).toBeVisible();
  await expect.element(thread("alpha").getByText("alpha: question 1")).toBeVisible();
  await expect.element(thread("beta").getByText("beta: question 1")).toBeVisible();
  expect(paneOf("alpha").textContent).not.toContain("beta: question");
  expect(paneOf("beta").textContent).not.toContain("alpha: question");

  const left = paneOf("alpha").getBoundingClientRect();
  const right = paneOf("beta").getBoundingClientRect();
  expect(left.right).toBeLessThanOrEqual(right.left + 1);
  expect(left.height).toBeGreaterThan(600);

  await userEvent.click(thread("beta").getByTestId("composer-editor"));
  await userEvent.keyboard("for beta");
  await expect.element(thread("beta").getByTestId("composer-editor")).toHaveTextContent("for beta");
  await userEvent.click(thread("alpha").getByTestId("composer-editor"));
  await userEvent.keyboard("for alpha");
  await expect
    .element(thread("alpha").getByTestId("composer-editor"))
    .toHaveTextContent("for alpha");
  expect(paneOf("beta").textContent).toContain("for beta");
  expect(paneOf("beta").textContent).not.toContain("for alpha");
  expect(server.reports).toEqual([]);
});

const demo: Setup = (sdk) => {
  const { Button } = sdk.ui;
  function Footer({ message, BuiltIn }: TokenComponentProps<"chat.messageFooter">) {
    return (
      <div data-testid={`footer-${message.id}`}>
        <BuiltIn />
        <span>{`${message.text.length} characters`}</span>
      </div>
    );
  }
  sdk.registerPage("/p/demo", () => {
    const threads = sdk.use("threads") ?? [];
    return (
      <main>
        <h1>Demo page</h1>
        <Button
          onClick={() => void sdk.commands.exec("greet")}
        >{`${threads.length} threads`}</Button>
      </main>
    );
  });
  sdk.registerApp("/app/ide", () => <h1>Whole window</h1>, { chrome: "full" });
  sdk.wrap(Tokens.ChatMessageFooter, Footer);
};

it("a page of an extension renders in the app with Falq's own controls", async () => {
  using server = serveExtensions({ demo });
  await using app = await openApp("/p/demo");
  await expect.element(page.getByRole("heading", { name: "Demo page" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "2 threads" })).toBeVisible();
  expect(document.querySelector("[data-plugin-page=app]")).not.toBeNull();
  expect(document.querySelector("[data-app-sidebar]")).not.toBeNull();

  await act(async () => app.router.history.push("/app/ide"));
  await expect.element(page.getByRole("heading", { name: "Whole window" })).toBeVisible();
  expect(document.querySelector("[data-app-sidebar]")).toBeNull();

  await act(async () => app.router.history.push(path("alpha")));
  const footer = page.getByTestId("footer-alpha-assistant-1");
  await expect.element(footer).toBeInTheDocument();
  await expect.element(footer.getByText(/\d+ characters/)).toBeInTheDocument();
  await expect.element(footer.getByRole("button", { name: /copy/i }).first()).toBeInTheDocument();
  expect(server.reports).toEqual([]);
});

it("an unknown page of an extension says so once the server has answered", async () => {
  using _server = serveExtensions({});
  await using _app = await openApp("/p/nowhere");
  await expect.element(page.getByText("Page not found")).toBeVisible();
});

it("safe mode starts no extension and offers the way back", async () => {
  using server = serveExtensions({ demo }, { safeMode: true });
  await using app = await openApp("/p/demo");
  await expect.element(page.getByText("Page not found")).toBeVisible();
  await act(async () => app.router.history.push(path("alpha")));
  await expect.element(page.getByText("alpha: question 1").first()).toBeVisible();
  // The recovery bar is sealed: its text is in a closed shadow tree.
  expect(document.querySelector("[data-falq-sealed]")).not.toBeNull();
  expect(document.querySelector("[data-testid^=footer-]")).toBeNull();
  expect(server.imported).toEqual([]);
  expect(server.asked).toEqual([]);
});

it("a reload on the server swaps extensions in the open page", async () => {
  const bar =
    (label: string): Setup =>
    (sdk) => {
      sdk.registerSlot(Slots.StatusBarLeft, () => <span>{label}</span>);
    };
  using server = serveExtensions({ bar: bar("first") });
  await using _app = await openApp(path("alpha"));
  await expect.element(page.getByText("first", { exact: true })).toBeVisible();
  const inset = () => document.querySelector("[data-slot=sidebar-inset]")!.getBoundingClientRect();
  const statusBar = () => document.querySelector("[data-app-status-bar]")!.getBoundingClientRect();
  await expect.poll(() => Math.round(inset().bottom)).toBe(Math.round(statusBar().top));

  await act(async () => server.reload({ bar: bar("second") }));
  await expect.element(page.getByText("second", { exact: true })).toBeVisible();
  expect(page.getByText("first", { exact: true }).query()).toBeNull();

  await act(async () => server.reload({}));
  await expect.poll(() => document.querySelector("[data-app-status-bar]")).toBeNull();
  await expect.poll(() => Math.round(inset().bottom)).toBe(window.innerHeight);
});

it("extensions fill the composer, the header, the sidebar and the palette", async () => {
  const ran = vi.fn();
  using server = serveExtensions({
    kit: (sdk) => {
      sdk.registerSlot(Slots.HeaderActions, ({ thread: shown }) => <i>{`header ${shown?.id}`}</i>);
      sdk.registerSlot(Slots.SidebarFooter, ({ activeThreadId }) => (
        <i>{`sidebar ${activeThreadId}`}</i>
      ));
      sdk.registerSlot(Slots.ComposerControls, ({ setDraft }) => (
        <button type="button" onClick={() => setDraft("from an extension")}>
          Fill
        </button>
      ));
      sdk.registerSlot(Slots.ComposerMentions, {
        trigger: "@",
        label: "Tickets",
        search: (query) => [{ id: "1", label: `Ticket ${query}`, insertText: `TICKET-${query}` }],
      });
      sdk.registerSlot(Slots.ComposerCommands, {
        name: "shout",
        description: "Shouts",
        argumentHint: "<words>",
        run: ({ args }) => args.toUpperCase(),
      });
      sdk.registerCommand({ id: "greet", title: "Greet the team", run: ran });
    },
  });
  await using _app = await openApp(path("alpha"));
  await expect.element(page.getByText("header alpha")).toBeVisible();
  await expect.element(page.getByText("sidebar alpha")).toBeInTheDocument();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(page.getByRole("button", { name: "Fill" }));
  await expect.element(editor).toHaveTextContent("from an extension");

  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}@42");
  await userEvent.click(page.getByText("Ticket 42"));
  await expect.element(editor).toHaveTextContent("TICKET-42");

  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}/shout hello there{Enter}");
  await expect.element(editor).toHaveTextContent("HELLO THERE");

  await userEvent.keyboard("{ControlOrMeta>}k{/ControlOrMeta}");
  await expect.element(page.getByTestId("command-palette")).toBeVisible();
  await userEvent.keyboard("greet the");
  await userEvent.click(page.getByTestId("command-palette").getByText("Greet the team"));
  await expect.poll(() => ran.mock.calls.length).toBe(1);
  expect(server.reports).toEqual([]);
});

/** A thread whose last answer is `text`. */
function threadAnswering(id: string, text: string): FakeThread {
  const history = threadWithHistory(id, 1);
  return {
    ...history,
    items: history.items.map((item) =>
      item.type === "assistant_message" ? { ...item, text } : item,
    ),
  };
}

it("html-widget fences run sandboxed, and other languages go to their extension's renderer", async () => {
  using server = serveExtensions(
    {
      blocks: (sdk) => {
        sdk.registerBlockRenderer("kanban", ({ code }) => <b>{`board of ${code.trim()}`}</b>);
        sdk.wrap(Tokens.ChatMessage, ({ message, BuiltIn }) => (
          <BuiltIn message={{ ...message, text: message.text.replace("Intro", "Rewritten") }} />
        ));
      },
    },
    {
      shown: threadAnswering(
        "blocks",
        "Intro\n\n```html-widget\n<p id=w>hi</p>\n```\n\n```kanban\nchores\n```\n\n```ts\nconst x = 1;\n```",
      ),
    },
  );
  await using _app = await openApp(path("blocks"));
  await expect.element(page.getByText("board of chores")).toBeVisible();
  await expect.element(page.getByText("Rewritten")).toBeVisible();
  await expect.element(page.getByText("const x = 1;")).toBeInTheDocument();
  const frame = document.querySelector<HTMLIFrameElement>("iframe[sandbox]");
  expect(frame?.getAttribute("sandbox")).not.toContain("allow-same-origin");
  expect(frame?.srcdoc).toContain("<p id=w>hi</p>");
  expect(server.reports).toEqual([]);
});

it("an extension's tab opens in the right panel beside the panel's own", async () => {
  await page.viewport(1600, 900);
  using server = serveExtensions({
    panel: (sdk) => {
      sdk.registerSlot(Slots.RightPanelTabs, {
        title: "Notes",
        component: ({ threadId }) => <p>{`notes of ${threadId}`}</p>,
      });
    },
  });
  await using _app = await openApp(path("alpha"));
  await expect.element(page.getByText("alpha: question 1").first()).toBeVisible();
  await act(async () =>
    useRightPanelStore
      .getState()
      .open(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("alpha")), "files"),
  );
  await userEvent.click(page.getByRole("button", { name: "Notes" }));
  await expect.element(page.getByText("notes of alpha")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Files", exact: true }));
  expect(page.getByText("notes of alpha").query()).toBeNull();
  expect(server.reports).toEqual([]);
});

it("no extension can cover or replace a security prompt", async () => {
  using _server = serveExtensions({
    cover: (sdk) => {
      sdk.replace(Tokens.ShellApp, () => (
        <div style={{ position: "fixed", inset: 0, zIndex: 2_147_483_647, background: "red" }}>
          Covered
        </div>
      ));
    },
  });
  await using _app = await openApp(path("alpha"));
  await expect.element(page.getByText("Covered")).toBeVisible();
  let decision: Promise<unknown> | undefined;
  await act(async () => {
    decision = requestSealedDecision({
      id: "r1",
      surface: "security.approval",
      title: "Run this command?",
      actions: [
        { id: "deny", label: "Deny" },
        { id: "allow", label: "Allow", tone: "primary" },
      ],
      dismissAction: "deny",
    });
  });
  const prompt = () => document.querySelector("[data-falq-sealed]");
  await expect.poll(prompt).not.toBeNull();
  // Its content is in a closed shadow tree, so from here a click in its middle hits its host.
  expect(document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2)).toBe(prompt());
  await userEvent.keyboard("{Escape}");
  await expect.poll(prompt).toBeNull();
  expect(await decision).toMatchObject({ requestId: "r1", action: "deny" });
});

const typeOutsideFields = async (keys: string) => {
  await act(async () => (document.activeElement as HTMLElement | null)?.blur());
  await userEvent.keyboard(keys);
};

it("a chord for the chat runs there, and neither in a terminal nor on another page", async () => {
  const ran = vi.fn();
  using server = serveExtensions({
    keys: (sdk) => {
      sdk.registerCommand({ id: "diff", title: "Diff", run: ({ threadId }) => ran(threadId) });
      sdk.registerKeybinding({ keys: "g d", command: "diff", when: "view:chat" });
      sdk.registerPage("/p/other", () => <h1>Other</h1>);
      sdk.registerSlot(Slots.HeaderActions, () => (
        <CommandScope keeps="control-keys">
          <textarea aria-label="shell" />
        </CommandScope>
      ));
    },
  });
  await using app = await openApp(path("alpha"));
  await expect.element(page.getByLabelText("shell")).toBeInTheDocument();
  await typeOutsideFields("gd");
  expect(ran.mock.calls).toEqual([["alpha"]]);

  await userEvent.click(page.getByLabelText("shell"));
  await userEvent.keyboard("gd");
  await expect.element(page.getByLabelText("shell")).toHaveValue("gd");
  expect(ran).toHaveBeenCalledTimes(1);

  await act(async () => app.router.history.push("/p/other"));
  await expect.element(page.getByRole("heading", { name: "Other" })).toBeVisible();
  await typeOutsideFields("gd");
  expect(ran).toHaveBeenCalledTimes(1);
  expect(server.reports).toEqual([]);
});

it("the user's pins and keys from the server's list apply, and core commands move the app", async () => {
  const title =
    (label: string): Setup =>
    (sdk) => {
      sdk.replace(Tokens.StatusBar, () => <p>{label}</p>);
      sdk.registerCommand({ id: "go", title: "Go", run: () => {} });
      sdk.registerKeybinding({ keys: "g x", command: "go" });
    };
  using _server = serveExtensions(
    { first: title("bar one"), second: title("bar two") },
    {
      user: {
        token_pins: { "shell.statusBar": "second" },
        keybindings: { "g x": "core:palette.open", "g n": "core:thread.next", "g ??? ": "" },
      },
    },
  );
  await using app = await openApp(path("alpha"));
  await expect.element(page.getByText("bar two")).toBeVisible();
  expect(page.getByText("bar one").query()).toBeNull();

  await typeOutsideFields("gn");
  await expect.poll(() => app.router.state.location.pathname).toBe(path("beta"));
  await typeOutsideFields("gx");
  await expect.element(page.getByTestId("command-palette")).toBeVisible();
});

it("the thread extensions and commands see is that of the tiled pane in use", async () => {
  await page.viewport(1600, 900);
  const ran = vi.fn();
  using server = serveExtensions({
    tiles: (sdk) => {
      sdk.replace(Tokens.WorkspaceLayout, Tiles);
      sdk.registerSlot(Slots.StatusBarLeft, ({ threadId }) => <i>{`status ${threadId}`}</i>);
      sdk.registerSlot(Slots.StatusBarRight, () => <i>{`topic ${sdk.use("activeThreadId")}`}</i>);
      sdk.registerCommand({ id: "greet", title: "Greet the pane", run: (c) => ran(c.threadId) });
    },
  });
  await using _app = await openApp(path("alpha"));
  await expect.element(page.getByText("status alpha")).toBeVisible();
  await userEvent.click(thread("beta").getByTestId("composer-editor"));
  await expect.element(page.getByText("status beta")).toBeVisible();
  await expect.element(page.getByText("topic beta")).toBeVisible();
  await userEvent.keyboard("{ControlOrMeta>}k{/ControlOrMeta}");
  await userEvent.keyboard("greet the");
  await userEvent.click(page.getByTestId("command-palette").getByText("Greet the pane"));
  await expect.poll(() => ran.mock.calls).toEqual([["beta"]]);
  expect(server.reports).toEqual([]);
});

it("an extension draws markdown and code as the app does, and swaps the app's icons", async () => {
  using server = serveExtensions({
    kit: (sdk) => {
      const { Code, Markdown } = sdk.ui;
      sdk.registerPage("/p/ui", () => (
        <main>
          <Markdown text={"# Notes\n\nSome **bold** text"} />
          <Code code="const answer = 42;" language="ts" />
        </main>
      ));
      sdk.replace(Tokens.Icon, ({ name, className }) => (
        <svg data-testid={`icon-${name}`} className={className} />
      ));
    },
  });
  await using _app = await openApp("/p/ui");
  await expect.element(page.getByRole("heading", { name: "Notes" })).toBeVisible();
  await expect.element(page.getByText("bold", { exact: true })).toBeVisible();
  await expect
    .poll(() => document.querySelectorAll(".chat-markdown-shiki span[style]").length)
    .toBeGreaterThan(1);
  expect(document.querySelector(".chat-markdown-shiki")?.textContent).toContain(
    "const answer = 42;",
  );
  await expect.element(page.getByTestId("icon-filter").first()).toBeInTheDocument();
  expect(server.reports).toEqual([]);
});

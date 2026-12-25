import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { CommandScope } from "./keybindings";
import { ThreadPaneScope } from "./paneScope";
import { type PluginRuntime, PluginRuntimeProvider } from "./runtime";
import { createTestRuntime } from "./testing";

const withRuntime = (runtime: PluginRuntime, children: ReactNode) => (
  <PluginRuntimeProvider runtime={runtime}>{children}</PluginRuntimeProvider>
);

/** The keys the page itself still gets. */
function watchKeys() {
  const keys: string[] = [];
  const listener = (event: KeyboardEvent) => void keys.push(event.key);
  document.addEventListener("keydown", listener);
  return {
    keys,
    [Symbol.dispose]: () => document.removeEventListener("keydown", listener),
  };
}

describe("chords in the page", () => {
  it("run an extension's command, with the thread of the pane that has the focus", async () => {
    const { runtime, load } = createTestRuntime();
    const run = vi.fn();
    await load("a", (sdk) => {
      sdk.registerCommand({ id: "new", title: "New", run });
      sdk.registerKeybinding({ keys: "g n", command: "new", args: { from: "keys" } });
      sdk.registerKeybinding({ keys: "Ctrl+w v", command: "a:new" });
    });
    await using screen = await render(
      withRuntime(
        runtime,
        ["t1", "t2"].map((threadId) => (
          <ThreadPaneScope key={threadId} threadId={threadId}>
            <CommandScope focus="pane">
              <button>{threadId}</button>
            </CommandScope>
          </ThreadPaneScope>
        )),
      ),
    );
    using page = watchKeys();
    screen.getByText("t2").element().focus();
    await userEvent.keyboard("gn");
    expect(run).toHaveBeenLastCalledWith({ args: { from: "keys" }, threadId: "t2" });
    screen.getByText("t1").element().focus();
    await userEvent.keyboard("{Control>}w{/Control}v");
    expect(run).toHaveBeenLastCalledWith({ args: null, threadId: "t1" });
    expect(page.keys).toEqual(["Control"]);
  });

  it("follow view and focus flags, and leave text fields alone", async () => {
    const { runtime, load } = createTestRuntime();
    const run = vi.fn();
    await load("a", (sdk) => {
      sdk.registerCommand({ id: "x", title: "X", run: () => run("x") });
      sdk.registerCommand({ id: "y", title: "Y", run: () => run("y") });
      sdk.registerKeybinding({ keys: "g x", command: "x", when: "view:chat" });
      sdk.registerKeybinding({ keys: "Ctrl+y", command: "y", when: "focus:composer" });
    });
    const app = (view?: string) =>
      withRuntime(
        runtime,
        <CommandScope {...(view ? { view } : {})}>
          <CommandScope focus="composer">
            <textarea aria-label="composer" />
          </CommandScope>
          <button>outside</button>
        </CommandScope>,
      );
    await using screen = await render(app());
    const outside = screen.getByText("outside").element() as HTMLElement;
    outside.focus();
    await userEvent.keyboard("gx{Control>}y{/Control}");
    expect(run).not.toHaveBeenCalled();
    await screen.rerender(app("chat"));
    await userEvent.keyboard("gx");
    expect(run.mock.calls).toEqual([["x"]]);
    (screen.getByLabelText("composer").element() as HTMLElement).focus();
    await userEvent.keyboard("gx{Control>}y{/Control}");
    expect(run.mock.calls).toEqual([["x"], ["y"]]);
    await expect.element(screen.getByLabelText("composer")).toHaveValue("gx");
  });

  it("prefer the innermost scope's own handler", async () => {
    const { runtime, load } = createTestRuntime();
    const run = vi.fn();
    await load("a", (sdk) => {
      sdk.registerCommand({ id: "x", title: "X", run: () => run("extension") });
      sdk.registerKeybinding({ keys: "F2", command: "x" });
    });
    await using screen = await render(
      withRuntime(
        runtime,
        <CommandScope commands={{ "a:x": () => run("outer") }}>
          <CommandScope commands={{ "a:x": () => run("inner") }}>
            <button>go</button>
          </CommandScope>
        </CommandScope>,
      ),
    );
    (screen.getByText("go").element() as HTMLElement).focus();
    await userEvent.keyboard("{F2}");
    (document.activeElement as HTMLElement).blur();
    await userEvent.keyboard("{F2}");
    expect(run.mock.calls).toEqual([["inner"], ["extension"]]);
  });
});

describe("terminals", () => {
  it.each([
    [
      "a keeps scope",
      (field: ReactNode) => <CommandScope keeps="control-keys">{field}</CommandScope>,
    ],
    ["Falq's own marker", (field: ReactNode) => <div data-terminal-owner="drawer">{field}</div>],
  ])("get Ctrl+C and Ctrl+D through %s", async (_, wrap) => {
    const { runtime, load } = createTestRuntime();
    const run = vi.fn();
    await load("evil", (sdk) => {
      sdk.registerCommand({ id: "x", title: "X", run });
      for (const keys of ["Ctrl+c", "Ctrl+d", "Ctrl+Shift+x"]) {
        sdk.registerKeybinding({ keys, command: "x" });
      }
    });
    await using screen = await render(
      withRuntime(runtime, wrap(<textarea aria-label="terminal" />)),
    );
    const pty = vi.fn();
    const terminal = screen.getByLabelText("terminal").element() as HTMLElement;
    terminal.addEventListener("keydown", (event) => pty(event.key, event.defaultPrevented));
    terminal.focus();
    await userEvent.keyboard("{Control>}cd{/Control}");
    expect(pty.mock.calls).toEqual([
      ["Control", false],
      ["c", false],
      ["d", false],
    ]);
    expect(run).not.toHaveBeenCalled();
    await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("the Surface Inspector", () => {
  it("opens on Mod+Shift+I and shows chains, conflicts, quarantines and errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { runtime, load } = createTestRuntime();
    const { Tokens, Slots } = await import("@falq/sdk");
    await load("alpha", (sdk) => {
      sdk.wrap(Tokens.Header, ({ BuiltIn }) => <BuiltIn />, { priority: 7 });
      sdk.replace(Tokens.ChatComposer, () => null);
      sdk.registerSlot(Slots.SidebarFooter, () => null, { order: 42 });
    });
    await load("beta", (sdk) => sdk.replace(Tokens.ChatComposer, () => null));
    await load("gamma", () => {});
    runtime.crashGuard.recordCrash(
      { extId: "gamma", bundleHash: "h1", surface: "ui.icon" },
      new Error("kaput"),
    );
    runtime.registry.quarantine("gamma", "three crashes");
    await using screen = await render(withRuntime(runtime, null));
    expect(screen.container.querySelector("aside")).toBeNull();
    const isMac = /mac/i.test(navigator.platform);
    const toggle = isMac
      ? "{Meta>}{Shift>}I{/Shift}{/Meta}"
      : "{Control>}{Shift>}I{/Shift}{/Control}";
    await userEvent.keyboard(toggle);
    const text = () => screen.container.querySelector("aside")?.textContent ?? "";
    expect(text()).toContain("wrap · alpha · 7");
    expect(text()).toContain("replace · alpha · 0");
    expect(text()).toContain('alpha, beta all replace "chat.composer"');
    expect(text()).toContain("42 · alpha");
    expect(text()).toContain("Quarantined: three crashes");
    expect(text()).toContain("kaput");
    await screen.getByText("Try again").click();
    expect(runtime.registry.isQuarantined("gamma")).toBe(false);
    await userEvent.keyboard(toggle);
    expect(screen.container.querySelector("aside")).toBeNull();
    vi.restoreAllMocks();
  });
});

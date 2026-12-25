import {
  type FalqPluginSdk,
  Slots,
  StatusBarItem,
  type ThreadSummary,
  TitleBarItem,
  TitleBarTitle,
  Tokens,
  type WorkspaceLayoutProps,
} from "@falq/sdk";
import { Component, type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { PluginRouteOutlet, SlotOutlet, TokenOutlet } from "./outlets";
import { createPaneRenderers, usePaneScope, usePaneThreadId } from "./paneScope";
import { PortalOutlet, TitleOutlet } from "./portals";
import { type PluginRuntime, PluginRuntimeProvider } from "./runtime";
import { BuiltInHeader, Counter, createTestRuntime, headerProps } from "./testing";

// React prints every error a boundary catches.
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

const withRuntime = (runtime: PluginRuntime, children: ReactNode) => (
  <PluginRuntimeProvider runtime={runtime}>{children}</PluginRuntimeProvider>
);
const SlotA = () => <Counter name="slot a" />;
const SlotB = () => <Counter name="slot b" />;
const PageA = () => <Counter name="page a" />;
const header = <TokenOutlet token={Tokens.Header} props={headerProps} builtIn={BuiltInHeader} />;

describe("TokenOutlet", () => {
  it("adds nothing to the page while no extension is loaded", async () => {
    const { runtime } = createTestRuntime();
    await using plain = await render(<BuiltInHeader {...headerProps} />);
    await using outlet = await render(withRuntime(runtime, header));
    await using bare = await render(header);
    const overlay = '<div data-falq-outlet="overlay" style="display: contents;"></div>';
    expect(outlet.container.innerHTML).toBe(plain.container.innerHTML + overlay);
    expect(bare.container.innerHTML).toBe(plain.container.innerHTML);
  });

  it("nests wraps around the replacement, and passes changed props down", async () => {
    const { runtime, load } = createTestRuntime();
    await load("inner", (sdk) =>
      sdk.wrap(Tokens.Header, ({ BuiltIn }) => (
        <i>
          <BuiltIn />
        </i>
      )),
    );
    await load("outer", (sdk) =>
      sdk.wrap(
        Tokens.Header,
        ({ BuiltIn, title }) => (
          <b>
            <BuiltIn title={`${title}!`} />
          </b>
        ),
        { priority: 10 },
      ),
    );
    await load("base", (sdk) =>
      sdk.replace(Tokens.Header, ({ BuiltIn, title }) => (
        <u>
          {title}
          <BuiltIn title="own" />
        </u>
      )),
    );
    await using screen = await render(withRuntime(runtime, <main>{header}</main>));
    expect(screen.container.querySelector("main")?.innerHTML).toBe(
      "<b><i><u>Falq!<h1>own</h1></u></i></b>",
    );
  });

  it("keeps what is below a layer mounted while props change", async () => {
    const { runtime, load } = createTestRuntime();
    await load("a", (sdk) =>
      sdk.wrap(Tokens.Header, ({ BuiltIn, title }) => (
        <div title={title}>
          <BuiltIn />
        </div>
      )),
    );
    const Own = ({ title }: { readonly title: string }) => (
      <>
        <Counter name="own" />
        <p>{title}</p>
      </>
    );
    const stable = (title: string) =>
      withRuntime(
        runtime,
        <TokenOutlet token={Tokens.Header} props={{ ...headerProps, title }} builtIn={Own} />,
      );
    await using screen = await render(stable("one"));
    await screen.getByRole("button").click();
    await screen.rerender(stable("two"));
    await expect.element(screen.getByRole("button")).toHaveTextContent("own 1");
    await expect.element(screen.getByText("two")).toBeInTheDocument();
  });

  it("falls to the next layer when one throws, and reports it", async () => {
    const { runtime, load, reports } = createTestRuntime();
    await load("good", (sdk) =>
      sdk.wrap(Tokens.Header, ({ BuiltIn }) => (
        <i>
          <BuiltIn />
        </i>
      )),
    );
    await load("bad", (sdk) =>
      sdk.wrap(
        Tokens.Header,
        () => {
          throw new Error("boom");
        },
        { priority: 1 },
      ),
    );
    await using screen = await render(withRuntime(runtime, <main>{header}</main>));
    expect(screen.container.querySelector("main")?.innerHTML).toBe("<i><h1>Falq</h1></i>");
    runtime.reporter.flush();
    expect(reports).toHaveBeenCalledWith(
      expect.objectContaining({
        extId: "bad",
        bundleHash: "h1",
        surface: "shell.header",
        message: "boom",
      }),
    );
  });

  it("falls from a crashed exact renderer to the wildcard, then to Falq's own", async () => {
    const { runtime, load } = createTestRuntime();
    const Throws = () => {
      throw new Error("boom");
    };
    const card = (
      <TokenOutlet
        token={Tokens.ToolCard}
        tokenKey="bash"
        props={{ toolName: "bash", toolCallId: "1", threadId: "t", status: "running", input: null }}
        builtIn={() => <>own</>}
      />
    );
    await load("exact", (sdk) => sdk.registerToolCard("bash", Throws));
    await load("any", (sdk) => sdk.registerToolCard("*", () => <>wildcard</>));
    await using screen = await render(withRuntime(runtime, <main>{card}</main>));
    await expect.element(screen.getByRole("main")).toHaveTextContent("wildcard");
    await act(() => load("any", (sdk) => sdk.registerToolCard("*", Throws), { hash: "h2" }));
    await expect.element(screen.getByRole("main")).toHaveTextContent("own");
  });

  it("does not blame an extension for Falq's own crash", async () => {
    const { runtime, load } = createTestRuntime();
    await load("a", (sdk) =>
      sdk.wrap(Tokens.Header, ({ BuiltIn }) => (
        <i>
          <BuiltIn />
        </i>
      )),
    );
    class AppBoundary extends Component<{ children: ReactNode }, { message?: string }> {
      override state: { message?: string } = {};
      static getDerivedStateFromError = (error: Error) => ({ message: error.message });
      override render = () => this.state.message ?? this.props.children;
    }
    const Broken = (): ReactNode => {
      throw new Error("host bug");
    };
    await using screen = await render(
      withRuntime(
        runtime,
        <main>
          <AppBoundary>
            <TokenOutlet token={Tokens.Header} props={headerProps} builtIn={Broken} />
          </AppBoundary>
        </main>,
      ),
    );
    await expect.element(screen.getByRole("main")).toHaveTextContent("host bug");
    expect(runtime.reporter.getRecent()).toEqual([]);
  });
});

describe("quarantine and recovery", () => {
  it("stops an extension at its third crash, and lets it back in on retry", async () => {
    const { runtime, load } = createTestRuntime();
    let broken = true;
    await load("flaky", (sdk) => {
      sdk.wrap(Tokens.Header, ({ BuiltIn }) => {
        if (broken) throw new Error("boom");
        return (
          <i>
            <BuiltIn />
          </i>
        );
      });
      sdk.registerSlot(Slots.SidebarFooter, () => <span>footer</span>);
    });
    const slot = (
      <SlotOutlet
        slot={Slots.SidebarFooter}
        props={{ activeThreadId: null, openThread: () => {} }}
      />
    );
    const show = (outlets: number) =>
      withRuntime(
        runtime,
        <main>
          {Array.from({ length: outlets }, (_, index) => (
            <div key={index}>{header}</div>
          ))}
          {slot}
        </main>,
      );
    await using screen = await render(show(2));
    expect(runtime.registry.isQuarantined("flaky")).toBe(false);
    await expect.element(screen.getByText("footer")).toBeInTheDocument();

    await screen.rerender(show(3));
    expect(runtime.registry.isQuarantined("flaky")).toBe(true);
    // All of it is off, not only what crashed.
    expect(screen.container.querySelector("main")?.innerHTML).toBe(
      "<div><h1>Falq</h1></div>".repeat(3),
    );

    broken = false;
    await act(() => runtime.registry.retry("flaky"));
    expect(screen.container.querySelectorAll("i")).toHaveLength(3);
  });

  it("starts an extension's slots and pages afresh when it is applied again, and no other's", async () => {
    const { runtime, load } = createTestRuntime();
    const fill =
      (name: string) =>
      (sdk: FalqPluginSdk): void => {
        // The same component each time, so only its key can remount it.
        sdk.registerSlot(Slots.Overlays, name === "a" ? SlotA : SlotB);
        if (name === "a") sdk.registerPage("/p/a", PageA);
      };
    await load("a", fill("a"));
    await load("b", fill("b"));
    await using screen = await render(withRuntime(runtime, <PluginRouteOutlet path="/p/a" />));
    for (const name of ["slot a", "slot b", "page a"]) await screen.getByText(`${name} 0`).click();
    await act(() => load("a", fill("a"), { priority: 1 }));
    await expect.element(screen.getByText("slot a 0")).toBeInTheDocument();
    await expect.element(screen.getByText("page a 0")).toBeInTheDocument();
    await expect.element(screen.getByText("slot b 1")).toBeInTheDocument();
  });

  it("does not retry a crashed layer because its parent rendered again", async () => {
    const { runtime, load } = createTestRuntime();
    const attempt = vi.fn();
    await load("bad", (sdk) =>
      sdk.wrap(Tokens.Header, () => {
        attempt();
        throw new Error("boom");
      }),
    );
    const show = (title: string) =>
      withRuntime(
        runtime,
        <TokenOutlet
          token={Tokens.Header}
          props={{ ...headerProps, title }}
          builtIn={BuiltInHeader}
        />,
      );
    await using screen = await render(show("one"));
    const attempts = attempt.mock.calls.length;
    await screen.rerender(show("two"));
    expect(attempt).toHaveBeenCalledTimes(attempts);
    await expect.element(screen.getByText("two")).toBeInTheDocument();
    // A swap to fixed code is what recovers it.
    await act(() =>
      load("bad", (sdk) => sdk.wrap(Tokens.Header, () => <p>fixed</p>), { hash: "h2" }),
    );
    await expect.element(screen.getByText("fixed")).toBeInTheDocument();
  });
});

describe("a tiling Tokens.WorkspaceLayout", () => {
  const thread = (id: string): ThreadSummary => ({
    id,
    title: id,
    projectId: null,
    status: "idle",
    updatedAtMs: 0,
    unread: false,
    pinned: false,
    archived: false,
  });

  // Stands in for Falq's chat: it reads its thread from the pane, never from its props.
  function HostThread() {
    const threadId = usePaneThreadId("route-thread");
    const paneId = usePaneScope()?.paneId;
    const [draft, setDraft] = useState("");
    return (
      <section aria-label={`chat ${threadId}`} data-pane={paneId}>
        <input
          aria-label={`draft ${threadId}`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      </section>
    );
  }

  const layoutProps: WorkspaceLayoutProps = {
    threads: ["a", "b", "c"].map(thread),
    activeThreadId: "a",
    openThread: () => {},
    ...createPaneRenderers({
      renderThread: () => <HostThread />,
      renderDiff: () => <HostThread />,
    }),
    renderTerminal: (id) => <div>terminal {id}</div>,
    renderFile: (path) => <div>file {path}</div>,
    renderPage: (route) => <div>page {route}</div>,
  };
  const layout = (
    <TokenOutlet
      token={Tokens.WorkspaceLayout}
      props={layoutProps}
      builtIn={() => (
        <main>
          <HostThread />
        </main>
      )}
    />
  );

  it("shows three threads at once, each with its own scope and draft", async () => {
    const { runtime, load } = createTestRuntime();
    await load("tiler", (sdk) =>
      sdk.replace(Tokens.WorkspaceLayout, ({ threads, renderThread, renderTerminal }) => (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr" }}>
          {threads.map(({ id }) => (
            <div key={id}>{renderThread(id)}</div>
          ))}
          {renderTerminal("t1")}
        </div>
      )),
    );
    await using screen = await render(withRuntime(runtime, layout));
    const panes = Array.from(screen.container.querySelectorAll("section"));
    expect(panes.map((pane) => pane.ariaLabel)).toEqual(["chat a", "chat b", "chat c"]);
    expect(new Set(panes.map((pane) => pane.dataset.pane)).size).toBe(3);
    await screen.getByLabelText("draft b").fill("only b");
    await expect.element(screen.getByLabelText("draft a")).toHaveValue("");
    await expect.element(screen.getByLabelText("draft b")).toHaveValue("only b");
    await expect.element(screen.getByLabelText("draft c")).toHaveValue("");
    await expect.element(screen.getByText("terminal t1")).toBeInTheDocument();
  });

  it("falls back to Falq's own layout when the tiler throws", async () => {
    const { runtime, load } = createTestRuntime();
    await load("tiler", (sdk) =>
      sdk.replace(Tokens.WorkspaceLayout, ({ threads, renderThread }) => (
        <div>
          {threads.map(({ id }) => (
            <div key={id}>{renderThread(id)}</div>
          ))}
          {(() => {
            throw new Error("bad split");
          })()}
        </div>
      )),
    );
    await using screen = await render(withRuntime(runtime, layout));
    // Outside a pane, the route's thread is the current one again.
    await expect.element(screen.getByRole("main")).toBeInTheDocument();
    expect(
      Array.from(screen.container.querySelectorAll("section"), (pane) => pane.ariaLabel),
    ).toEqual(["chat route-thread"]);
  });
});

describe("slots, portals, routes and modals", () => {
  it("draw slot entries in order, and drop only the one that crashes", async () => {
    const { runtime, load } = createTestRuntime();
    await load("a", (sdk) => {
      sdk.registerSlot(Slots.StatusBarRight, ({ threadId }) => <b>late {threadId}</b>);
      sdk.registerSlot(Slots.StatusBarRight, () => <b>early</b>, { order: 1 });
      sdk.registerSlot(Slots.StatusBarRight, () => {
        throw new Error("boom");
      });
    });
    await using screen = await render(
      withRuntime(
        runtime,
        <footer>
          <SlotOutlet slot={Slots.StatusBarRight} props={{ threadId: "t1" }} />
        </footer>,
      ),
    );
    expect(screen.container.querySelector("footer")?.innerHTML).toBe("<b>early</b><b>late t1</b>");
  });

  it("put bar items in their bar, and take them out again", async () => {
    const { runtime } = createTestRuntime();
    const app = (titles: readonly string[]) =>
      withRuntime(
        runtime,
        <>
          <header>
            <TitleOutlet>Falq</TitleOutlet>
            <PortalOutlet name="titleBar.right" />
          </header>
          <footer>
            <PortalOutlet name="statusBar.left" />
          </footer>
          {titles.map((title) => (
            <TitleBarTitle key={title}>{title}</TitleBarTitle>
          ))}
          {titles.length > 0 && (
            <>
              <TitleBarItem>item</TitleBarItem>
              <StatusBarItem side="left">status</StatusBarItem>
            </>
          )}
        </>,
      );
    await using screen = await render(app([]));
    const text = (selector: string) => screen.container.querySelector(selector)?.textContent;
    expect([text("header"), text("footer")]).toEqual(["Falq", ""]);
    await screen.rerender(app(["One", "Two"]));
    expect([text("header"), text("footer")]).toEqual(["Twoitem", "status"]);
    await screen.rerender(app(["One"]));
    expect(text("header")).toBe("Oneitem");
    await screen.rerender(app([]));
    expect([text("header"), text("footer")]).toEqual(["Falq", ""]);
  });

  it("draw a page with its params, and the fallback for other paths", async () => {
    const { runtime, load } = createTestRuntime();
    await load("a", (sdk) =>
      sdk.registerPage("/p/item/:id", ({ params }) => <p>item {params.id}</p>),
    );
    const at = (path: string) =>
      withRuntime(runtime, <PluginRouteOutlet path={path} notFound={<p>not found</p>} />);
    await using screen = await render(at("/p/item/7"));
    await expect.element(screen.getByText("item 7")).toBeInTheDocument();
    await screen.rerender(at("/p/other"));
    await expect.element(screen.getByText("not found")).toBeInTheDocument();
    // A page added later shows up without navigating.
    await act(() => load("b", (sdk) => sdk.registerPage("/p/other", () => <p>now here</p>)));
    await expect.element(screen.getByText("now here")).toBeInTheDocument();
  });

  it("open a modal with props and close it", async () => {
    const { runtime, load } = createTestRuntime();
    let open = (_name: string) => {};
    await load("a", (sdk) => {
      const modal = sdk.registerModal<{ name: string }>("hello", ({ name, close }) => (
        <button onClick={close}>bye {name}</button>
      ));
      open = (name) => modal.open({ name });
    });
    await using _screen = await render(withRuntime(runtime, null));
    await act(() => open("Ada"));
    const button = document.querySelector<HTMLButtonElement>('[role="dialog"] button');
    expect(button?.textContent).toBe("bye Ada");
    await act(() => button?.click());
    expect(runtime.registry.getOpenModals()).toEqual([]);
  });
});

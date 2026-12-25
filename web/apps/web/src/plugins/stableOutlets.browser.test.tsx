import { type SidebarProps, Tokens, type WorkspaceLayoutProps } from "@falq/sdk";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import "~/index.css";

import type * as Context from "effect/Context";
import { ENVIRONMENT_ID, type FakeDriver } from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act, render } from "../../test/render";
import { setAppPluginRuntimeForTests, setExtensionsSettled } from "./appRuntime";
import { StableOutlet, TokenOutlet } from "./outlets";
import { type PluginRuntime, PluginRuntimeProvider } from "./runtime";
import { serveExtensions, type Setup } from "./serveExtensions";
import { createTestRuntime } from "./testing";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  vi.restoreAllMocks();
  setAppPluginRuntimeForTests(null);
  setExtensionsSettled(false);
});

let mountCount = 0;
let unmountCount = 0;
beforeEach(() => {
  mountCount = 0;
  unmountCount = 0;
});

/** Has state in React, in refs and in the DOM, all of which a remount loses. */
function Stateful({ label = "host" }: { readonly label?: string }) {
  const [clicks, setClicks] = useState(0);
  const renders = useRef(0);
  useEffect(() => {
    mountCount += 1;
    return () => void (unmountCount += 1);
  }, []);
  return (
    <section aria-label={label}>
      <button
        onClick={() => {
          renders.current += 1;
          setClicks(clicks + 1);
        }}
      >{`clicks ${clicks}`}</button>
      <input aria-label="draft" />
      <div data-testid="scroller" style={{ height: 50, overflow: "auto" }}>
        <div style={{ height: 500 }}>long</div>
      </div>
    </section>
  );
}

const sidebarProps: SidebarProps = {
  threads: [],
  projects: [],
  activeThreadId: null,
  collapsed: false,
  setCollapsed: () => {},
  openThread: () => {},
  newThread: () => {},
};
const layoutProps: WorkspaceLayoutProps = {
  threads: [],
  activeThreadId: "a",
  openThread: () => {},
  renderThread: (id) => <p>thread {id}</p>,
  renderTerminal: () => null,
  renderDiff: () => null,
  renderFile: () => null,
  renderPage: () => null,
};

const withRuntime = (runtime: PluginRuntime, children: ReactNode) => (
  <PluginRuntimeProvider runtime={runtime}>{children}</PluginRuntimeProvider>
);
const surfaces = [
  {
    name: "Tokens.Sidebar",
    token: Tokens.Sidebar,
    outlet: (
      <StableOutlet
        token={Tokens.Sidebar}
        render={() => <Stateful />}
        layers={(draw) => draw(sidebarProps)}
      />
    ),
  },
  {
    name: "Tokens.WorkspaceLayout",
    token: Tokens.WorkspaceLayout,
    outlet: (
      <TokenOutlet
        token={Tokens.WorkspaceLayout}
        props={layoutProps}
        builtIn={() => <Stateful />}
      />
    ),
  },
] as const;

/** Leaves a click, a draft, a scroll position and the focus behind, to be found again later. */
async function use(screen: Awaited<ReturnType<typeof render>>) {
  await screen.getByRole("button").click();
  await screen.getByLabelText("draft").fill("kept");
  screen.getByTestId("scroller").element().scrollTop = 120;
  return () => {
    expect(screen.container.querySelectorAll("section")).toHaveLength(1);
    expect(screen.getByRole("button").element().textContent).toBe("clicks 1");
    const draft = screen.getByLabelText("draft").element() as HTMLInputElement;
    expect(draft.value).toBe("kept");
    expect(document.activeElement).toBe(draft);
    expect(screen.getByTestId("scroller").element().scrollTop).toBe(120);
    expect({ mountCount, unmountCount }).toEqual({ mountCount: 1, unmountCount: 0 });
  };
}

describe.each(surfaces)("$name", ({ token, outlet }) => {
  // The same setup whichever of the two tokens it is for.
  const target = token as typeof Tokens.Sidebar;

  it("keeps Falq's surface mounted while extensions come, change, reload and go", async () => {
    const { runtime, load } = createTestRuntime();
    // An outlet notices extensions that load after it is on screen.
    await using screen = await render(withRuntime(runtime, <main>{outlet}</main>));
    const expectKept = await use(screen);

    await act(() =>
      load("a", (sdk) =>
        sdk.wrap(target, ({ BuiltIn, ...props }) => (
          <div data-testid="a">
            <BuiltIn {...props} />
          </div>
        )),
      ),
    );
    expect(page.getByTestId("a").element().contains(document.activeElement)).toBe(true);
    expectKept();

    await act(() =>
      load("b", (sdk) =>
        sdk.replace(target, ({ BuiltIn }) => (
          <div data-testid="b">
            <BuiltIn collapsed />
          </div>
        )),
      ),
    );
    expect(page.getByTestId("b").element().contains(document.activeElement)).toBe(true);
    expectKept();

    await act(() =>
      load("a", (sdk) => sdk.wrap(target, ({ BuiltIn }) => <BuiltIn />), { hash: "h2" }),
    );
    expect(page.getByTestId("a").query()).toBeNull();
    expectKept();

    await act(() => runtime.loader.apply([]));
    expect(page.getByTestId("b").query()).toBeNull();
    expectKept();
  });

  it("keeps it when the extension around it crashes", async () => {
    const { runtime, load, reports } = createTestRuntime();
    await using screen = await render(withRuntime(runtime, outlet));
    const expectKept = await use(screen);
    await act(() =>
      load("bad", (sdk) =>
        sdk.wrap(target, () => {
          throw new Error("boom");
        }),
      ),
    );
    expectKept();
    runtime.reporter.flush();
    expect(reports).toHaveBeenCalledWith(expect.objectContaining({ extId: "bad" }));
  });

  it("unmounts it while a replacement leaves it out, and mounts it again after", async () => {
    const { runtime, load } = createTestRuntime();
    await using screen = await render(withRuntime(runtime, outlet));
    await act(() => load("own", (sdk) => sdk.replace(target, () => <p>own</p>)));
    expect(screen.container.textContent).toBe("own");
    await expect.poll(() => unmountCount).toBe(1);
    await act(() => runtime.loader.apply([]));
    await expect.element(screen.getByRole("button")).toBeVisible();
    expect({ mountCount, unmountCount }).toEqual({ mountCount: 2, unmountCount: 1 });
  });
});

describe("props an extension changes on the way to a stable surface", () => {
  const Threads = ({ activeThreadId }: WorkspaceLayoutProps) => {
    if (activeThreadId === "crash") throw new Error("bad id");
    return <Stateful label={`active ${activeThreadId}`} />;
  };
  const outlet = (activeThreadId: string) => (
    <TokenOutlet
      token={Tokens.WorkspaceLayout}
      props={{ ...layoutProps, activeThreadId }}
      builtIn={Threads}
    />
  );

  it("reach it, follow the app's own, and go when the extension does", async () => {
    const { runtime, load } = createTestRuntime();
    await using screen = await render(withRuntime(runtime, outlet("a")));
    const label = () => screen.container.querySelector("section")?.ariaLabel;
    await act(() =>
      load("x", (sdk) =>
        sdk.wrap(Tokens.WorkspaceLayout, ({ BuiltIn, activeThreadId }) => (
          <BuiltIn activeThreadId={`${activeThreadId}!`} />
        )),
      ),
    );
    expect(label()).toBe("active a!");
    await screen.rerender(withRuntime(runtime, outlet("b")));
    expect(label()).toBe("active b!");
    await act(() => runtime.loader.apply([]));
    expect(label()).toBe("active b");
    expect(unmountCount).toBe(0);
  });

  it("are the extension's fault when they crash it, and it comes back with Falq's", async () => {
    const { runtime, load, reports } = createTestRuntime();
    await using screen = await render(withRuntime(runtime, outlet("a")));
    await act(() =>
      load("x", (sdk) =>
        sdk.wrap(Tokens.WorkspaceLayout, ({ BuiltIn }) => (
          <div data-testid="x">
            <BuiltIn activeThreadId="crash" />
          </div>
        )),
      ),
    );
    await expect.element(screen.getByLabelText("active a")).toBeVisible();
    expect(screen.getByTestId("x").query()).toBeNull();
    runtime.reporter.flush();
    expect(reports).toHaveBeenCalledWith(
      expect.objectContaining({ extId: "x", message: "bad id" }),
    );
  });

  it("each go to their own copy when a layer draws it twice", async () => {
    const { runtime, load } = createTestRuntime();
    await using screen = await render(withRuntime(runtime, outlet("a")));
    await act(() =>
      load("x", (sdk) =>
        sdk.wrap(Tokens.WorkspaceLayout, ({ BuiltIn }) => (
          <>
            <BuiltIn />
            <BuiltIn activeThreadId="second" />
          </>
        )),
      ),
    );
    expect(
      Array.from(screen.container.querySelectorAll("section"), (section) => section.ariaLabel),
    ).toEqual(["active a", "active second"]);
    expect(unmountCount).toBe(0);
  });
});

it("the app's sidebar and chat stay in place when extensions arrive after them", async () => {
  await page.viewport(1280, 800);
  using server = serveExtensions({});
  await using _app = await openApp(`/${ENVIRONMENT_ID}/alpha`);
  await expect.element(page.getByText("alpha: question 1").first()).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("half a thought");
  const parts = () =>
    ["[data-app-sidebar] ul", "[data-chat-column]", "[data-testid=composer-editor]"].map(
      (selector) => document.querySelector(selector),
    );
  const before = parts();
  expect(before.every(Boolean)).toBe(true);
  const notes: Setup = (sdk) => {
    sdk.wrap(Tokens.Sidebar, ({ BuiltIn, ...props }) => <BuiltIn {...props} />);
  };
  const tiling: Setup = (sdk) => {
    sdk.replace(Tokens.WorkspaceLayout, ({ BuiltIn }) => (
      <div data-testid="tiling" style={{ display: "flex", flex: 1, minWidth: 0 }}>
        <BuiltIn />
      </div>
    ));
  };
  await act(async () => server.reload({ notes, tiling }));
  await expect.element(page.getByTestId("tiling")).toBeVisible();
  // The very same elements, not equal ones.
  parts().forEach((part, index) => expect(part).toBe(before[index]));
  await userEvent.keyboard(" more");
  await expect.element(editor).toHaveTextContent("half a thought more");

  await act(async () => server.reload({}));
  await expect.poll(() => page.getByTestId("tiling").query()).toBeNull();
  parts().forEach((part, index) => expect(part).toBe(before[index]));
  expect(server.reports).toEqual([]);
});

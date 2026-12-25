import type { SandboxedHtmlWidgetProps } from "@falq/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { parseWidgetMessage, SandboxedHtmlWidget } from "./sandboxedWidget";
import type { SealedDecision, SealedRequest } from "./sealedDialog";

// The shadow roots are closed, so a test can only look inside by watching them being made. That has
// to be in place before the module loads, which is the head start the module has on extensions.
const roots = new Map<Element, ShadowRoot>();
const attachShadow = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (init) {
  const root = attachShadow.call(this, init);
  roots.set(this, root);
  return root;
};
const { isSealedDialogOpen, SafeModeRecoveryBar, SealedSecurityDialog } =
  await import("./sealedDialog");
Element.prototype.attachShadow = attachShadow;

const sealedHost = () => document.querySelector<HTMLElement>("[data-falq-sealed]");
function sealed() {
  const host = sealedHost();
  const root = host && roots.get(host);
  const dialog = root?.querySelector("dialog");
  if (!host || !root || !dialog) throw new Error("No sealed surface is open.");
  return { host, root, dialog };
}
const sealedButton = (label: string) => {
  const button = Array.from(sealed().root.querySelectorAll("button")).find(
    ({ textContent }) => textContent === label,
  );
  if (!button) throw new Error(`No button "${label}".`);
  return button;
};
/** What a click in the middle of `element` would hit. */
const topmostAt = (element: Element) => {
  const { x, y, width, height } = element.getBoundingClientRect();
  return document.elementFromPoint(x + width / 2, y + height / 2);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

const approval: SealedRequest = {
  id: "r1",
  surface: "security.approval",
  title: "Run this command?",
  detail: "rm -rf build",
  actions: [
    { id: "deny", label: "Deny" },
    { id: "allow", label: "Allow", tone: "primary" },
  ],
  dismissAction: "deny",
};
const secret: SealedRequest = {
  id: "r2",
  surface: "security.secret",
  title: "Enter the API key",
  fields: [{ name: "key", label: "Key" }],
  actions: [
    { id: "cancel", label: "Cancel" },
    { id: "save", label: "Save" },
  ],
  dismissAction: "cancel",
};

const added: Element[] = [];
function add<Name extends keyof HTMLElementTagNameMap>(
  name: Name,
  props: Partial<HTMLElementTagNameMap[Name]>,
  parent: Element = document.body,
) {
  const element = Object.assign(document.createElement(name), props);
  parent.append(element);
  added.push(element);
  return element;
}
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  for (const element of added.splice(0)) element.remove();
  vi.restoreAllMocks();
});

async function ask(request: SealedRequest) {
  const decide = vi.fn((_decision: SealedDecision) => {});
  const screen = await render(<SealedSecurityDialog request={request} onDecide={decide} />);
  return { decide, screen };
}

describe("SealedSecurityDialog", () => {
  it("is a native modal in the top layer, over an inert page, behind a closed root", async () => {
    const { decide, screen } = await ask(approval);
    await using _ = screen;
    const { host, dialog, root } = sealed();
    expect(host.parentElement).toBe(document.documentElement);
    expect(host.shadowRoot).toBeNull();
    expect(dialog.matches(":modal")).toBe(true);
    expect(root.querySelector("pre")?.textContent).toBe("rm -rf build");
    expect(document.body.inert).toBe(true);
    expect(isSealedDialogOpen()).toBe(true);
    // The dialog has the focus, not a button, so a key typed at the page decides nothing.
    expect(root.activeElement).toBe(dialog);
    await userEvent.keyboard("{Enter} ");
    expect(decide).not.toHaveBeenCalled();
    await act(() => sealedButton("Allow").click());
    expect(decide).toHaveBeenCalledWith({ requestId: "r1", action: "allow", values: {} });
    await screen.rerender(<SealedSecurityDialog request={null} onDecide={decide} />);
    expect(sealedHost()).toBeNull();
    expect(document.body.inert).toBe(false);
    expect(isSealedDialogOpen()).toBe(false);
  });

  it("takes Escape as the safe action", async () => {
    const { decide, screen } = await ask(approval);
    await using _ = screen;
    await userEvent.keyboard("{Escape}");
    expect(decide).toHaveBeenCalledWith({ requestId: "r1", action: "deny", values: {} });
  });

  it("cannot be hidden, restyled or covered with CSS", async () => {
    add("style", {
      textContent: `
        dialog, form, button, [data-falq-sealed], html > div {
          display: none !important; visibility: hidden !important; opacity: 0 !important;
          pointer-events: none !important; color: transparent !important;
        }
        :root { --surface: transparent; --text: transparent; }
        #cover { position: fixed; inset: 0; z-index: 2147483647; background: white; }
        @layer falq-user { [data-falq-sealed] { display: none !important; } }
      `,
    });
    add("div", { id: "cover" });
    const { screen } = await ask(approval);
    await using _ = screen;
    const button = sealedButton("Allow");
    const style = getComputedStyle(button);
    expect(button.getBoundingClientRect().height).toBeGreaterThan(20);
    expect([style.visibility, style.opacity, style.pointerEvents]).toEqual([
      "visible",
      "1",
      "auto",
    ]);
    expect(style.color).not.toBe("rgba(0, 0, 0, 0)");
    expect(topmostAt(button)).toBe(sealed().host);
  });

  it("comes back when the page removes it, and re-inerts the page", async () => {
    const { screen } = await ask(approval);
    await using _ = screen;
    sealed().host.remove();
    document.body.inert = false;
    const late = add("div", { textContent: "late" }, document.documentElement);
    await settle();
    expect(sealed().dialog.matches(":modal")).toBe(true);
    expect(document.body.inert).toBe(true);
    expect(late.inert).toBe(true);
    sealed().host.setAttribute("style", "display: none !important");
    sealed().host.inert = true;
    await settle();
    expect(topmostAt(sealedButton("Allow"))).toBe(sealed().host);
  });

  it("climbs back over a dialog or popover the page opens on top", async () => {
    const { decide, screen } = await ask(approval);
    await using _ = screen;
    const cover = {
      textContent: "Click here",
      style: "position:fixed;inset:0;width:100vw;height:100vh",
    };
    const dialog = add("dialog", { textContent: cover.textContent }, document.documentElement);
    dialog.style.cssText = cover.style;
    dialog.showModal();
    const popover = add("div", { textContent: cover.textContent, popover: "manual" });
    popover.style.cssText = cover.style;
    popover.showPopover();
    await settle();
    expect(topmostAt(sealedButton("Allow"))).toBe(sealed().host);
    // Raising itself is not the user dismissing it.
    expect(decide).not.toHaveBeenCalled();
  });

  it("gives a secret to its caller only, and hides the typing from the page", async () => {
    const overheard = vi.fn();
    const types = ["keydown", "keyup", "beforeinput", "input"];
    for (const type of types) window.addEventListener(type, overheard, true);
    const { decide, screen } = await ask(secret);
    await using _ = screen;
    try {
      expect(sealed().root.activeElement?.getAttribute("type")).toBe("password");
      await userEvent.keyboard("s3cret{Enter}");
      expect(decide).toHaveBeenCalledWith({
        requestId: "r2",
        action: "save",
        values: { key: "s3cret" },
      });
      expect(overheard).not.toHaveBeenCalled();
    } finally {
      for (const type of types) window.removeEventListener(type, overheard, true);
    }
  });

  it("does not submit an empty required field", async () => {
    const { decide, screen } = await ask(secret);
    await using _ = screen;
    await act(() => sealedButton("Save").click());
    expect(decide).not.toHaveBeenCalled();
  });
});

describe("SafeModeRecoveryBar", () => {
  it("is in the top layer, and leaves the page usable", async () => {
    const exit = vi.fn();
    const clicked = vi.fn();
    await using screen = await render(
      <>
        <button onClick={clicked}>fix it</button>
        <SafeModeRecoveryBar onExit={exit} />
      </>,
    );
    expect(sealed().dialog.matches(":popover-open")).toBe(true);
    expect(topmostAt(sealedButton("Reload with extensions"))).toBe(sealed().host);
    await screen.getByText("fix it").click();
    expect(clicked).toHaveBeenCalled();
    await act(() => sealedButton("Reload with extensions").click());
    expect(exit).toHaveBeenCalled();
  });
});

describe("SandboxedHtmlWidget", () => {
  const show = (props: Partial<SandboxedHtmlWidgetProps> & { readonly html: string }) =>
    render(<SandboxedHtmlWidget title="widget" {...props} />);

  it("never gets allow-same-origin", async () => {
    await using screen = await show({ html: "<p>hi</p>" });
    const frame = screen.container.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts allow-modals");
    expect(frame?.sandbox.contains("allow-same-origin")).toBe(false);
    expect(frame?.contentDocument).toBeNull();
  });

  it("cannot reach the page, storage or the network", async () => {
    const onAction = vi.fn();
    await using _ = await show({
      onAction,
      html: `<script>
        const attempt = (run) => { try { return String(run()); } catch (error) { return error.name; } };
        const parentDocument = attempt(() => parent.document.title);
        const storage = attempt(() => localStorage.length);
        fetch(${JSON.stringify(window.location.href)}).then(() => "reached", () => "blocked").then((network) =>
          falq.action("probe", { parentDocument, storage, network, origin: String(self.origin) }));
      </script>`,
    });
    await vi.waitFor(() => expect(onAction).toHaveBeenCalled());
    expect(onAction).toHaveBeenCalledWith({
      name: "probe",
      payload: {
        parentDocument: "SecurityError",
        storage: "SecurityError",
        network: "blocked",
        origin: "null",
      },
    });
  });

  it("carries state both ways, and grows with its content", async () => {
    const onStateChange = vi.fn();
    const widget = (state: { n: number; text?: string }) => (
      <SandboxedHtmlWidget
        title="widget"
        state={state}
        onStateChange={onStateChange}
        maxHeight={500}
        html={`<div id="box" style="height:200px"></div><script>
          falq.onState((state) => {
            document.getElementById("box").style.height = state.n + "px";
            if (state.n === 300) falq.setState({ n: 301, was: state.text });
          });
        </script>`}
      />
    );
    await using screen = await render(widget({ n: 200, text: "</script><b>" }));
    const height = () => screen.container.querySelector("iframe")?.style.height;
    await vi.waitFor(() => expect(height()).toBe("200px"));
    await screen.rerender(widget({ n: 300, text: "</script>" }));
    await vi.waitFor(() =>
      expect(onStateChange).toHaveBeenCalledWith({ n: 301, was: "</script>" }),
    );
    await vi.waitFor(() => expect(height()).toBe("300px"));
    await screen.rerender(widget({ n: 9_000 }));
    await vi.waitFor(() => expect(height()).toBe("500px"));
  });

  it("is taken down when it navigates away", async () => {
    await using screen = await show({
      html: `<script>addEventListener("load", () => { location.href = "about:blank?stolen"; });</script>`,
    });
    await expect
      .element(screen.getByText("This widget tried to leave its page."))
      .toBeInTheDocument();
    expect(screen.container.querySelector("iframe")).toBeNull();
  });

  it("ignores messages that are not from the widget, or not well formed", async () => {
    const onAction = vi.fn();
    await using _ = await show({ html: "", onAction });
    window.postMessage({ falqWidget: 1, type: "action", name: "x", payload: null }, "*");
    await settle();
    expect(onAction).not.toHaveBeenCalled();
    for (const bad of [
      null,
      "x",
      { type: "action", name: "x", payload: null },
      { falqWidget: 1, type: "height", height: Number.NaN },
      { falqWidget: 1, type: "height", height: -1 },
      { falqWidget: 1, type: "action", name: 1, payload: null },
      { falqWidget: 1, type: "state", state: new Map() },
      { falqWidget: 1, type: "eval", code: "1" },
    ]) {
      expect(parseWidgetMessage(bad)).toBeNull();
    }
  });
});

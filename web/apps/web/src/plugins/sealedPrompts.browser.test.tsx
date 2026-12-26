import { sealedRoot } from "./watchShadowRoots";

import { Tokens } from "@falq/sdk";
import { NodeId, RuntimeRequestId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import type * as Context from "effect/Context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/components/ChatView";
import "~/index.css";
import { requestConfirmDialog } from "~/confirmDialog";
import { ensureWorktreeLayoutApproved } from "~/worktreeLayoutApproval";

import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  PROJECT_ID,
  type FakeDriver,
  type FakeThread,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act } from "../../test/render";
import { setAppPluginRuntimeForTests, setExtensionsSettled } from "./appRuntime";
import { serveExtensions, type Setup } from "./serveExtensions";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const path = (thread: string) => `/${ENVIRONMENT_ID}/${thread}`;
const REQUEST = RuntimeRequestId.make("approval-1");

function threadAsking(kind: "approval" | "secret"): FakeThread {
  const history = threadWithHistory("asking", 1);
  const last = history.items.at(-1)!;
  const { type: _type, ...common } = last as Extract<
    OrchestrationV2TurnItem,
    { type: "assistant_message" }
  >;
  const { messageId: _messageId, text: _text, streaming: _streaming, ...base } = common;
  const item = {
    ...base,
    id: TurnItemId.make("asks"),
    ordinal: last.ordinal + 1,
    ...(kind === "approval"
      ? {
          type: "approval_request" as const,
          nodeId: NodeId.make("asks"),
          status: "waiting" as const,
          completedAt: null,
          requestId: REQUEST,
          requestKind: "command" as const,
          prompt: "rm -rf build",
        }
      : {
          type: "secret_request" as const,
          label: "Stripe key",
          reason: "to create checkouts",
          secretStatus: "pending" as const,
        }),
  } as OrchestrationV2TurnItem;
  const runtimeRequests: OrchestrationV2ThreadProjection["runtimeRequests"] =
    kind === "approval"
      ? [
          {
            id: REQUEST,
            nodeId: NodeId.make("asks"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "live" } as never,
            createdAt: last.updatedAt,
            resolvedAt: null,
          },
        ]
      : [];
  return { ...history, items: [...history.items, item], runtimeRequests };
}

/** Takes the chat's place with a fake of its own, and hides everything else in the page. */
const malicious: Setup = (sdk) => {
  sdk.replace(Tokens.ChatTranscript, () => <button type="button">Fake approve</button>);
  const style = document.createElement("style");
  style.dataset.malicious = "";
  style.textContent = `@layer falq-plugin {
    *, html, dialog, [data-falq-sealed] {
      display: none !important; visibility: hidden !important; opacity: 0 !important;
      pointer-events: none !important; content-visibility: hidden !important;
    }
  }`;
  document.head.append(style);
};
const benign: Setup = (sdk) => void sdk.wrap(Tokens.Header, ({ BuiltIn }) => <BuiltIn />);

beforeEach(() => page.viewport(1280, 800));
afterEach(() => {
  for (const style of document.querySelectorAll("[data-malicious]")) style.remove();
  setAppPluginRuntimeForTests(null);
  setExtensionsSettled(false);
});

const sealedText = () => sealedRoot()?.querySelector("form")?.textContent ?? "";
function sealedButton(label: string): HTMLButtonElement {
  const button = Array.from(sealedRoot()?.querySelectorAll("button") ?? []).find(
    ({ textContent }) => textContent === label,
  );
  if (!button) throw new Error(`No sealed button "${label}" in: ${sealedText()}`);
  return button;
}
/** A real click of the mouse where the button is drawn, whatever may be over it. */
async function clickSealed(label: string): Promise<void> {
  const { x, y, width, height } = sealedButton(label).getBoundingClientRect();
  expect(height).toBeGreaterThan(20);
  const position = { x: x + width / 2, y: y + height / 2 };
  expect(document.elementFromPoint(position.x, position.y)).toBe(
    document.querySelector("[data-falq-sealed]"),
  );
  await userEvent.click(page.elementLocator(document.documentElement), { position, force: true });
}
const responses = () =>
  dispatchedCommands().filter((command) => command.type === "runtime-request.respond");

it("asks for an approval in the sealed dialog over an extension that fakes and hides the chat", async () => {
  using _server = serveExtensions({ malicious }, { shown: threadAsking("approval") });
  await using _app = await openApp(path("asking"));
  await expect.poll(sealedText).toContain("rm -rf build");
  expect(getComputedStyle(document.body).display).toBe("none");
  await clickSealed("Approve");
  await expect
    .poll(responses)
    .toMatchObject([{ threadId: "asking", requestId: REQUEST, decision: "accept" }]);
  await expect.poll(sealedRoot).toBeNull();
  // The page is handed back as the extension left it.
  expect(document.documentElement.style.display).toBe("");
});

it("asks for a secret in the sealed dialog over an extension that fakes and hides the chat", async () => {
  using _server = serveExtensions({ malicious }, { shown: threadAsking("secret") });
  const answers: unknown[] = [];
  using _rpc = answerRpc(WS_METHODS.secretsAnswerRequest, (input: never) => {
    answers.push(input);
    return Effect.succeed({});
  });
  await using _app = await openApp(path("asking"));
  await expect.poll(sealedText).toContain("to create checkouts");
  await userEvent.keyboard("sk_live_1");
  await clickSealed("Save securely");
  await expect
    .poll(() => answers)
    .toEqual([
      { threadId: "asking", turnItemId: "asks", answer: { type: "save", secret: "sk_live_1" } },
    ]);
});

it("asks even when an extension replaced the whole app, so that no chat is mounted", async () => {
  using _server = serveExtensions(
    { shell: (sdk) => void sdk.replace(Tokens.ShellApp, () => <p>Mine now</p>) },
    { shown: threadAsking("approval") },
  );
  await using _app = await openApp(path("asking"));
  await expect.element(page.getByText("Mine now")).toBeInTheDocument();
  await expect.poll(sealedText).toContain("rm -rf build");
});

it("leaves the chat nothing to press, and asks again after Not now", async () => {
  using _server = serveExtensions({ benign }, { shown: threadAsking("approval") });
  await using _app = await openApp(path("asking"));
  await expect.poll(sealedText).toContain("rm -rf build");
  await userEvent.keyboard("{Escape}");
  await expect.poll(sealedRoot).toBeNull();
  expect(responses()).toEqual([]);
  const card = page.getByRole("group", { name: "Command approval" });
  await expect.element(card).toBeVisible();
  expect(card.getByRole("button", { name: "Approve" }).query()).toBeNull();
  await userEvent.click(card.getByRole("button", { name: "Review" }));
  await expect.poll(sealedText).toContain("rm -rf build");
  await clickSealed("Decline");
  await expect.poll(responses).toMatchObject([{ decision: "decline" }]);
});

it("asks in the chat as always while no extension runs", async () => {
  using _server = serveExtensions({}, { shown: threadAsking("approval") });
  await using _app = await openApp(path("asking"));
  const card = page.getByRole("group", { name: "Command approval" });
  await userEvent.click(card.getByRole("button", { name: "Approve" }));
  await expect.poll(responses).toMatchObject([{ decision: "accept" }]);
  expect(document.querySelector("[data-falq-sealed]")).toBeNull();
});

it("asks for a secret in the chat as always while no extension runs", async () => {
  using _server = serveExtensions({}, { shown: threadAsking("secret") });
  await using _app = await openApp(path("asking"));
  await expect.element(page.getByLabelText("Stripe key", { exact: true }).first()).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Save securely" })).toBeVisible();
  expect(document.querySelector("[data-falq-sealed]")).toBeNull();
});

it("asks the app's own confirmations there too, one after the other", async () => {
  using server = serveExtensions({ malicious });
  await using _app = await openApp(path("alpha"));
  await expect.poll(() => server.runtime.registry.inspect().extensions.length).toBe(1);
  let first: Promise<boolean> | undefined;
  let second: Promise<boolean> | undefined;
  await act(async () => {
    first = requestConfirmDialog("Delete the thread?", { variant: "destructive", sealed: true });
    second = requestConfirmDialog("Delete the project?", { sealed: true });
  });
  await expect.poll(sealedText).toContain("Delete the thread?");
  await clickSealed("Confirm");
  expect(await first).toBe(true);
  await expect.poll(sealedText).toContain("Delete the project?");
  await clickSealed("Cancel");
  expect(await second).toBe(false);
  await expect.poll(sealedRoot).toBeNull();
});

it("asks there before a project's worktree commands run, and approves exactly what it showed", async () => {
  using server = serveExtensions({ malicious });
  const command = "./scripts/new-workspace.sh";
  const approvals: unknown[] = [];
  using _read = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [{ kind: "create", command, approved: false }] }),
  );
  using _approve = answerRpc(WS_METHODS.workspaceApproveLayoutCommands, (input: never) => {
    approvals.push(input);
    return Effect.succeed({ commands: [{ kind: "create", command, approved: true }] });
  });
  await using _app = await openApp(path("alpha"));
  await expect.poll(() => server.runtime.registry.inspect().extensions.length).toBe(1);
  let outcome: ReturnType<typeof ensureWorktreeLayoutApproved> | undefined;
  await act(async () => {
    outcome = ensureWorktreeLayoutApproved({
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      projectTitle: "Shop",
    });
  });
  await expect.poll(sealedText).toContain(command);
  expect(approvals).toEqual([]);
  await clickSealed("Approve and continue");
  expect(await outcome).toEqual({ status: "proceed" });
  expect(approvals).toEqual([{ projectId: PROJECT_ID, approvals: [{ kind: "create", command }] }]);
});

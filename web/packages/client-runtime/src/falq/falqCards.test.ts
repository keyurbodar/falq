import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderThreadId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { RpcSession } from "../rpc/session.ts";
import { subagentRequest } from "../state/threadShell.ts";
import { FalqTestServer, threadRow, turnEnd, turnItem } from "./falqTestServer.ts";
import {
  connect,
  driverLayer,
  eventually,
  followShell,
  T1,
  turnRow,
} from "./falqTestSession.ts";
import { falqMachineEnvironmentId } from "./machines.ts";
import { falqDescriptor } from "./mapping.ts";
import { falqQuestionAnswer, sessionCapabilitiesFor } from "./thread.ts";
import { decodeFalqEvent } from "./wire.ts";

const TURN = "turn:t1:m1";
const T2 = ThreadId.make("t2");

const withSession = <A, E>(
  server: FalqTestServer,
  body: (session: RpcSession) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { session } = yield* connect;
      return yield* body(session);
    }),
  ).pipe(Effect.provide(driverLayer(server)));

const assertProjectionEncodes = (projection: OrchestrationV2ThreadProjection) => {
  const encoded = Schema.encodeUnknownExit(OrchestrationV2ThreadProjection)(projection);
  expect(encoded._tag === "Failure" ? String(encoded.cause) : "").toBe("");
};

const findItem = <T extends OrchestrationV2TurnItem["type"]>(
  projection: OrchestrationV2ThreadProjection,
  type: T,
): Extract<OrchestrationV2TurnItem, { readonly type: T }> | undefined =>
  projection.turnItems.find(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: T }> => item.type === type,
  );

describe("Phase 1A — Atomic Multi-Field Secret Card", () => {
  it.live("projects rich multi-field secret_requested and submits all field values or decline", () => {
    const server = new FalqTestServer();
    server.pending = [turnRow(TURN)];
    server.timeline.set("t1", [turnItem(TURN, "user", "login")]);
    server.cards = [
      {
        thread_id: "t1",
        turn_id: TURN,
        call_id: "sec-multi",
        kind: "secret",
        payload_json: JSON.stringify({
          key: "STRIPE_CREDENTIALS",
          prompt: "Provide credentials from https://dashboard.stripe.com/apikeys",
          url: "https://dashboard.stripe.com/apikeys",
          placeholder: "sk_live_...",
          delivery: "file",
          fields: [
            {
              name: "email",
              label: "Account email",
              placeholder: "you@example.com",
              secret: false,
              optional: false,
            },
            {
              name: "api_key",
              label: "Secret key",
              placeholder: "sk_live_...",
              secret: true,
            },
            {
              name: "org_id",
              optional: true,
            },
          ],
        }),
      } as never,
    ];
    server.on("POST /api/v1/threads/t1/secret", () => ({ ok: true }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const projection = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: T1,
        });
        assertProjectionEncodes(projection);
        const card = findItem(projection, "secret_request");
        expect(card).toBeDefined();
        expect(card).toMatchObject({
          type: "secret_request",
          label: "STRIPE_CREDENTIALS",
          reason: "Provide credentials from https://dashboard.stripe.com/apikeys",
          url: "https://dashboard.stripe.com/apikeys",
          placeholder: "sk_live_...",
          delivery: "file",
          secretStatus: "pending",
          fields: [
            {
              name: "email",
              label: "Account email",
              placeholder: "you@example.com",
              secret: false,
              optional: false,
            },
            {
              name: "api_key",
              label: "Secret key",
              placeholder: "sk_live_...",
              secret: true,
              optional: false,
            },
            {
              name: "org_id",
              label: "org_id",
              secret: true,
              optional: true,
            },
          ],
        });

        // Submit multi-field values — MUST send ALL field values, not just the first!
        yield* session.client[WS_METHODS.secretsAnswerRequest]({
          threadId: T1,
          turnItemId: card!.id,
          answer: {
            type: "save",
            values: { email: "ops@acme.io", api_key: "sk_live_abc123" },
          },
        });
        expect(server.requested("POST /api/v1/threads/t1/secret").map((r) => r.body)).toEqual([
          {
            call_id: "sec-multi",
            key: "STRIPE_CREDENTIALS",
            value: "",
            values: { email: "ops@acme.io", api_key: "sk_live_abc123" },
          },
        ]);

        const afterSave = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: T1,
        });
        expect(findItem(afterSave, "secret_request")?.secretStatus).toBe("saved");

        // Live second secret card -> decline sends declined: true, value: ""
        server.publish("thread:t1", "secret_requested", {
          thread_id: "t1",
          turn_id: TURN,
          call_id: "sec-decline",
          key: "GITHUB_TOKEN",
          prompt: "Need GitHub token",
          delivery: "vault",
        });
        yield* eventually(() => {
          // wait for WS event delivery
        });
        let declinedItem: Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }> | undefined;
        yield* eventually(async () => {
          const next = await Effect.runPromise(
            session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: T1 }),
          );
          declinedItem = next.turnItems.find(
            (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }> =>
              item.type === "secret_request" && item.label === "GITHUB_TOKEN",
          );
          expect(declinedItem?.secretStatus).toBe("pending");
          expect(declinedItem?.delivery).toBeUndefined();
        });

        yield* session.client[WS_METHODS.secretsAnswerRequest]({
          threadId: T1,
          turnItemId: declinedItem!.id,
          answer: { type: "decline" },
        });
        expect(server.requested("POST /api/v1/threads/t1/secret").at(-1)?.body).toEqual({
          call_id: "sec-decline",
          key: "GITHUB_TOKEN",
          value: "",
          declined: true,
        });
        const afterDecline = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection](
          { threadId: T1 },
        );
        const resolvedDecline = afterDecline.turnItems.find(
          (item) => item.type === "secret_request" && item.label === "GITHUB_TOKEN",
        );
        expect(resolvedDecline?.type === "secret_request" ? resolvedDecline.secretStatus : "").toBe(
          "declined",
        );
      }),
    );
  });
});

describe("Phase 1B & 1C — Multi-Question Wizard + Rich Approval Details", () => {
  it.live("preserves multiSelect, header, option descriptions and round-trips answers_json", () => {
    const server = new FalqTestServer();
    server.pending = [turnRow(TURN)];
    server.timeline.set("t1", [turnItem(TURN, "user", "configure deploy")]);
    const formJson = JSON.stringify({
      message: "Configure deployment options",
      fields: [
        {
          name: "regions",
          title: "Regions",
          description: "Pick target regions",
          kind: "MultiChoice",
          required: true,
          options: [
            { value: "us-east", label: "US East", description: "Virginia low-latency" },
            { value: "eu-west", label: "EU West", description: "Dublin GDPR region" },
          ],
        },
        {
          name: "tier",
          header: "Compute Tier",
          description: "Select instance sizing",
          kind: "SingleChoice",
          allow_custom: true,
          options: [
            { value: "small", label: "Small", description: "2 vCPU / 4 GB" },
            { value: "large", label: "Large", description: "8 vCPU / 32 GB" },
          ],
        },
      ],
    });
    server.cards = [
      {
        thread_id: "t1",
        turn_id: TURN,
        call_id: "q-wizard",
        kind: "question",
        payload_json: JSON.stringify({ question: formJson, options: [] }),
      } as never,
    ];
    server.on("POST /api/v1/threads/t1/answer", () => ({ ok: true }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const projection = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: T1,
        });
        assertProjectionEncodes(projection);
        const inputCard = findItem(projection, "user_input_request");
        expect(inputCard).toBeDefined();
        expect(inputCard?.questions).toEqual([
          {
            id: "regions",
            header: "Regions",
            question: "Configure deployment options\n\nPick target regions",
            options: [
              { label: "US East", description: "Virginia low-latency", value: "us-east" },
              { label: "EU West", description: "Dublin GDPR region", value: "eu-west" },
            ],
            multiSelect: true,
            allowCustomAnswer: false,
            required: true,
          },
          {
            id: "tier",
            header: "Compute Tier",
            question: "Select instance sizing",
            options: [
              { label: "Small", description: "2 vCPU / 4 GB", value: "small" },
              { label: "Large", description: "8 vCPU / 32 GB", value: "large" },
            ],
            multiSelect: false,
            allowCustomAnswer: true,
            required: false,
          },
        ]);

        const answers = { regions: ["us-east", "eu-west"], tier: "large" };
        expect(falqQuestionAnswer(formJson, answers)).toEqual({
          answer: JSON.stringify(answers),
          answers_json: JSON.stringify(answers),
        });

        yield* session.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "runtime-request.respond",
          commandId: CommandId.make("cmd-q-wizard"),
          threadId: T1,
          requestId: RuntimeRequestId.make("q-wizard"),
          answers,
        });

        expect(server.requested("POST /api/v1/threads/t1/answer").map((r) => r.body)).toEqual([
          {
            call_id: "q-wizard",
            answer: JSON.stringify(answers),
            answers_json: JSON.stringify(answers),
          },
        ]);
      }),
    );
  });

  it.live("prefers explicit request_kind on confirm_requested and keeps heuristic fallback", () => {
    const server = new FalqTestServer();
    server.pending = [turnRow(TURN)];
    server.timeline.set("t1", [turnItem(TURN, "user", "apply changes")]);
    server.cards = [
      {
        thread_id: "t1",
        turn_id: TURN,
        call_id: "app-explicit",
        kind: "approval",
        payload_json: JSON.stringify({
          tool: "custom_patch_tool",
          args_json: JSON.stringify({ path: "src/app.ts" }),
          request_kind: "file-change",
        }),
      } as never,
      {
        thread_id: "t1",
        turn_id: TURN,
        call_id: "app-push-hooks",
        kind: "approval",
        payload_json: JSON.stringify({
          tool: "git_push",
          args_json: JSON.stringify({
            branch: "main",
            files: [".git/hooks/pre-push"],
            commands: [{ name: "lint", command: "bun run lint" }],
          }),
          request_kind: "push-hooks",
        }),
      } as never,
      {
        thread_id: "t1",
        turn_id: TURN,
        call_id: "app-heuristic",
        kind: "approval",
        payload_json: JSON.stringify({
          tool: "read_file",
          args_json: JSON.stringify({ path: "README.md" }),
        }),
      } as never,
    ];

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const projection = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: T1,
        });
        assertProjectionEncodes(projection);
        const approvals = projection.turnItems.filter(
          (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }> =>
            item.type === "approval_request",
        );
        expect(approvals.map((a) => [a.requestId, a.requestKind])).toEqual([
          ["app-explicit", "file-change"],
          ["app-push-hooks", "command"],
          ["app-heuristic", "file-read"],
        ]);
        expect(approvals[1]?.pushHooks).toEqual({
          branch: "main",
          files: [".git/hooks/pre-push"],
          commands: [{ name: "lint", command: "bun run lint" }],
        });
      }),
    );
  });
});

describe("Phase 2A — Proposed Plan Card", () => {
  it.live("renders live proposed_plan event and stored proposed_plan turn item after reload", () => {
    const server = new FalqTestServer();
    server.pending = [turnRow(TURN)];
    server.timeline.set("t1", [turnItem(TURN, "user", "plan the migration")]);

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: T1 });

        const planPayload = {
          thread_id: "t1",
          turn_id: TURN,
          plan_id: "plan-42",
          title: "Migration Plan",
          markdown: "# Migration Plan\n\n1. Add schema\n2. Cut over",
          open: false,
        };
        server.publish("thread:t1", "proposed_plan", planPayload);
        server.publish("app:events", "proposed_plan", planPayload);

        yield* eventually(async () => {
          const next = await Effect.runPromise(
            session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: T1 }),
          );
          assertProjectionEncodes(next);
          const plan = findItem(next, "proposed_plan");
          expect(plan).toMatchObject({
            type: "proposed_plan",
            planId: "plan-42",
            title: "Migration Plan",
            markdown: "# Migration Plan\n\n1. Add schema\n2. Cut over",
            streaming: false,
            status: "completed",
          });
        });

        yield* eventually(() => {
          const latest = shell.items.findLast(
            (item) =>
              (item.kind === "thread.updated" && item.thread.id === "t1") ||
              item.kind === "snapshot",
          );
          const threadShell =
            latest?.kind === "thread.updated"
              ? latest.thread
              : latest?.kind === "snapshot"
                ? latest.snapshot.threads.find((t) => t.id === "t1")
                : undefined;
          expect(threadShell?.hasActionableProposedPlan).toBe(true);
        });
      }),
    );
  });

  it.live("restores proposed_plan from stored turn_items after reload", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1", { has_proposed_plan: true })];
    server.timeline.set("t1", [
      turnItem(TURN, "user", "plan it"),
      turnItem(TURN, "proposed_plan", "# Stored Plan\n\n- Step 1", {
        id: "plan-item-1",
        meta_json: JSON.stringify({ plan_id: "plan-stored", title: "Stored Plan", open: false }),
      }),
      turnEnd(TURN, "Ready for review."),
    ]);

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const projection = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: T1,
        });
        assertProjectionEncodes(projection);
        expect(findItem(projection, "proposed_plan")).toMatchObject({
          type: "proposed_plan",
          planId: "plan-stored",
          title: "Stored Plan",
          markdown: "# Stored Plan\n\n- Step 1",
          streaming: false,
        });
      }),
    );
  });
});

describe("Phase 2B — Child Subagent Approval & Secret Bubbling", () => {
  it("advertises approvalsCanOriginateFromSubagents on session capabilities", () => {
    expect(
      sessionCapabilitiesFor(ProviderDriverKind.make("claude")).approvals
        .approvalsCanOriginateFromSubagents,
    ).toBe(true);
  });

  it.live("bubbles bootstrap and live child approvals/secrets onto child shell for ChildThreadApprovals", () => {
    const server = new FalqTestServer();
    server.threads = [threadRow("t1"), threadRow("t2", { title: "Worker Subagent" })];
    server.subagents = [
      { task_id: "t2", parent_thread_id: "t1", prompt: "run tests", status: "running" },
    ];
    server.pending = [turnRow("turn:t2:m1", { thread_id: "t2" })];
    server.timeline.set("t2", [turnItem("turn:t2:m1", "user", "run tests")]);
    server.cards = [
      {
        thread_id: "t2",
        turn_id: "turn:t2:m1",
        call_id: "child-app-1",
        kind: "approval",
        payload_json: JSON.stringify({
          tool: "bash",
          args_json: JSON.stringify({ command: "rm -rf build" }),
          request_kind: "command",
        }),
      } as never,
    ];

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const shell = yield* followShell(session);
        const latestChildShell = (): OrchestrationV2ThreadShell | undefined => {
          for (let i = shell.items.length - 1; i >= 0; i -= 1) {
            const item = shell.items[i]!;
            if (item.kind === "thread.updated" && item.thread.id === "t2") return item.thread;
            if (item.kind === "snapshot") {
              const found = item.snapshot.threads.find((t) => t.id === "t2");
              if (found) return found;
            }
          }
          return undefined;
        };

        yield* eventually(() => {
          const child = latestChildShell();
          expect(child?.lineage.parentThreadId).toBe("t1");
          expect(child?.lineage.relationshipToParent).toBe("subagent");
          expect(child?.status).toBe("waiting");
          expect(child?.pendingRuntimeRequest).toMatchObject({
            id: "child-app-1",
            kind: "command",
          });
          // Exactly what ChildThreadApprovals / childThreadInputsAtom checks!
          expect(subagentRequest(child!)).toBe("approval");
        });

        // Opening child projection exposes the live approval runtimeRequest.
        const childProjection = yield* session.client[
          ORCHESTRATION_V2_WS_METHODS.getThreadProjection
        ]({ threadId: T2 });
        assertProjectionEncodes(childProjection);
        expect(childProjection.runtimeRequests).toMatchObject([
          { id: "child-app-1", kind: "command", status: "pending" },
        ]);

        // Resolve bootstrap approval, then verify live confirm_requested & secret_requested on child!
        server.publish("app:events", "request_resolved", {
          thread_id: "t2",
          turn_id: "turn:t2:m1",
          call_id: "child-app-1",
          kind: "approval",
        });
        yield* eventually(() => {
          expect(latestChildShell()?.pendingRuntimeRequest).toBeNull();
        });

        server.publish("app:events", "confirm_requested", {
          thread_id: "t2",
          turn_id: "turn:t2:m1",
          call_id: "child-app-2",
          tool: "write_file",
          args_json: JSON.stringify({ path: "foo.ts" }),
          request_kind: "file-change",
        });
        yield* eventually(() => {
          const child = latestChildShell();
          expect(child?.pendingRuntimeRequest).toMatchObject({
            id: "child-app-2",
            kind: "file-change",
          });
          expect(subagentRequest(child!)).toBe("approval");
        });

        server.publish("app:events", "secret_requested", {
          thread_id: "t2",
          turn_id: "turn:t2:m1",
          call_id: "child-sec-1",
          key: "NPM_TOKEN",
          prompt: "Need npm token",
        });
        yield* eventually(() => {
          const child = latestChildShell();
          expect(child?.pendingRuntimeRequest).toMatchObject({
            id: "child-sec-1",
            kind: "user_input",
            userOnly: true,
          });
          expect(subagentRequest(child!)).toBe("user_input");
        });
      }),
    );
  });
});

describe("Phase 3A — Machine Link Request Card", () => {
  it("advertises peerLinks capability on falqDescriptor", () => {
    const desc = falqDescriptor("https://falq.test/", {
      status: "ok",
      engine: "blood",
      version: "2.0.0",
    });
    expect(desc.capabilities.peerLinks).toBe(true);
  });

  it.live("projects link_request, lists Falq machines, answers via peerLinksAnswerRequest and handles card_resolved", () => {
    const server = new FalqTestServer();
    server.machines = [
      {
        id: "local",
        name: "Local",
        endpoint: "",
        status: "online",
        enabled: true,
        updated_at: 1_000,
      },
      {
        id: "vps-1",
        name: "Production VPS",
        endpoint: "https://vps.tailnet.ts.net",
        status: "online",
        enabled: true,
        updated_at: 2_000,
      },
      {
        id: "gpu-box",
        name: "GPU Box",
        endpoint: "https://gpu.tailnet.ts.net",
        status: "offline",
        enabled: true,
        updated_at: 2_000,
      },
      {
        id: "disabled-box",
        name: "Disabled",
        endpoint: "",
        status: "offline",
        enabled: false,
        updated_at: 2_000,
      },
    ];
    server.pending = [turnRow(TURN)];
    server.timeline.set("t1", [turnItem(TURN, "user", "link my vps")]);
    server.cards = [
      {
        thread_id: "t1",
        turn_id: TURN,
        call_id: "link-1",
        kind: "link",
        payload_json: JSON.stringify({
          url: "https://vps.tailnet.ts.net",
          reason: "Run builds on your VPS",
          hint: "vps",
          requested_access: "auto",
        }),
      } as never,
    ];
    server.on("POST /api/v1/threads/t1/link-answer", () => ({
      ok: true,
      status: "linked",
      linked_environment_id: falqMachineEnvironmentId("vps-1"),
      linked_label: "Production VPS",
      linked_access: "auto",
    }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const listed = yield* session.client[WS_METHODS.peerLinksList]({});
        expect(listed.links.map((l) => [l.environmentId, l.label, l.status])).toEqual([
          [falqMachineEnvironmentId("vps-1"), "Production VPS", "reachable"],
          [falqMachineEnvironmentId("gpu-box"), "GPU Box", "unreachable"],
        ]);
        const names = yield* session.client[WS_METHODS.peerLinksNames]({});
        expect(names.links).toEqual([
          { environmentId: falqMachineEnvironmentId("vps-1"), label: "Production VPS" },
          { environmentId: falqMachineEnvironmentId("gpu-box"), label: "GPU Box" },
        ]);

        const projection = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: T1,
        });
        assertProjectionEncodes(projection);
        const card = findItem(projection, "link_request");
        expect(card).toMatchObject({
          type: "link_request",
          url: "https://vps.tailnet.ts.net",
          reason: "Run builds on your VPS",
          hint: "vps",
          requestedAccess: "auto",
          linkStatus: "pending",
        });

        yield* session.client[WS_METHODS.peerLinksAnswerRequest]({
          threadId: T1,
          turnItemId: card!.id,
          answer: {
            type: "link",
            environmentId: falqMachineEnvironmentId("vps-1"),
            label: "Production VPS",
            urls: ["https://vps.tailnet.ts.net"],
            access: "auto",
            pairingCode: "PAIR-1234",
          },
        });
        expect(server.requested("POST /api/v1/threads/t1/link-answer").map((r) => r.body)).toEqual([
          {
            call_id: "link-1",
            type: "link",
            environment_id: "vps-1",
            label: "Production VPS",
            urls: ["https://vps.tailnet.ts.net"],
            access: "auto",
            pairing_code: "PAIR-1234",
          },
        ]);

        const afterAnswer = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: T1,
        });
        assertProjectionEncodes(afterAnswer);
        expect(findItem(afterAnswer, "link_request")).toMatchObject({
          type: "link_request",
          linkStatus: "linked",
          linkedEnvironmentId: falqMachineEnvironmentId("vps-1"),
          linkedLabel: "Production VPS",
          linkedAccess: "auto",
        });

        // Live link_requested + card_resolved failure flow
        server.publish("thread:t1", "link_requested", {
          thread_id: "t1",
          turn_id: TURN,
          call_id: "link-2",
          reason: "Link backup machine",
          hint: "backup",
        });
        server.publish("thread:t1", "card_resolved", {
          thread_id: "t1",
          turn_id: TURN,
          call_id: "link-2",
          kind: "link",
          status: "failed",
          failure: "Pairing code expired",
        });
        yield* eventually(async () => {
          const next = await Effect.runPromise(
            session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: T1 }),
          );
          assertProjectionEncodes(next);
          const failed = next.turnItems.find(
            (item) => item.type === "link_request" && item.reason === "Link backup machine",
          );
          expect(failed).toMatchObject({
            type: "link_request",
            linkStatus: "failed",
            failure: "Pairing code expired",
          });
        });
      }),
    );
  });
});

describe("Phase 3B — Thread Handoff Request Card", () => {
  it.live("projects handoff_request distinct from harness handoff and wires options/start/cancel", () => {
    const server = new FalqTestServer();
    server.machines = [
      {
        id: "vps-1",
        name: "Production VPS",
        endpoint: "https://vps.tailnet.ts.net",
        status: "online",
        enabled: true,
        updated_at: 2_000,
      },
    ];
    server.pending = [turnRow(TURN)];
    server.timeline.set("t1", [turnItem(TURN, "user", "move this thread to my vps")]);
    server.cards = [
      {
        thread_id: "t1",
        turn_id: TURN,
        call_id: "ho-1",
        kind: "handoff",
        payload_json: JSON.stringify({
          environment_id: falqMachineEnvironmentId("vps-1"),
          label: "Production VPS",
          project_id: "proj-remote",
          continuation_prompt: "Continue running integration tests",
        }),
      } as never,
    ];
    server.on("POST /api/v1/threads/t1/handoff-answer", ({ body }) => {
      const b = body as Record<string, unknown>;
      return {
        ok: true,
        status: b.status,
        accepted_environment_id: falqMachineEnvironmentId("vps-1"),
        accepted_label: "Production VPS",
        accepted_handoff_id: b.handoff_id,
      };
    });

    return withSession(server, (session) =>
      Effect.gen(function* () {
        const opts = yield* session.client[WS_METHODS.threadHandoffOptions]({ threadId: T1 });
        expect(opts.options).toEqual([
          {
            environmentId: falqMachineEnvironmentId("vps-1"),
            label: "Production VPS",
            projectId: null,
            reason: null,
          },
        ]);

        const projection = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: T1,
        });
        assertProjectionEncodes(projection);
        const card = findItem(projection, "handoff_request");
        expect(card).toMatchObject({
          type: "handoff_request",
          environmentId: falqMachineEnvironmentId("vps-1"),
          label: "Production VPS",
          projectId: ProjectId.make("proj-remote"),
          continuationPrompt: "Continue running integration tests",
          handoffStatus: "pending",
        });

        const started = yield* session.client[WS_METHODS.threadHandoffStart]({
          threadId: T1,
          environmentId: falqMachineEnvironmentId("vps-1"),
          projectId: ProjectId.make("proj-remote"),
          turnItemId: card!.id,
        });
        expect(started).toMatchObject({
          state: "pending",
          environmentId: falqMachineEnvironmentId("vps-1"),
          label: "Production VPS",
          projectId: ProjectId.make("proj-remote"),
          continuationPrompt: "Continue running integration tests",
        });

        const afterAccept = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: T1,
        });
        assertProjectionEncodes(afterAccept);
        expect(findItem(afterAccept, "handoff_request")).toMatchObject({
          type: "handoff_request",
          handoffStatus: "accepted",
          acceptedEnvironmentId: falqMachineEnvironmentId("vps-1"),
          acceptedLabel: "Production VPS",
          acceptedHandoffId: started.handoffId,
        });

        // Second handoff card declined via threadHandoffCancel
        server.publish("thread:t1", "handoff_requested", {
          thread_id: "t1",
          turn_id: TURN,
          call_id: "ho-2",
          environment_id: EnvironmentId.make("falq-machine:vps-1"),
          label: "Production VPS",
        });
        let secondId: TurnItemId | undefined;
        yield* eventually(async () => {
          const next = await Effect.runPromise(
            session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: T1 }),
          );
          const second = next.turnItems.find(
            (item) => item.type === "handoff_request" && item.handoffStatus === "pending",
          );
          secondId = second?.id;
          expect(secondId).toBeDefined();
        });

        yield* session.client[WS_METHODS.threadHandoffCancel]({
          threadId: T1,
          turnItemId: secondId!,
        });
        expect(server.requested("POST /api/v1/threads/t1/handoff-answer").at(-1)?.body).toEqual({
          call_id: "ho-2",
          status: "declined",
          declined: true,
        });
        const afterDecline = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection](
          { threadId: T1 },
        );
        expect(
          afterDecline.turnItems.filter((item) => item.type === "handoff_request").map((i) =>
            i.type === "handoff_request" ? i.handoffStatus : "",
          ),
        ).toEqual(["accepted", "declined"]);
      }),
    );
  });
});

describe("Phase 3C — MCP Sign-In Card", () => {
  it("decodes mcp_sign_in_requested wire event cleanly", () => {
    expect(
      decodeFalqEvent("mcp_sign_in_requested", {
        thread_id: "t1",
        turn_id: TURN,
        call_id: "mcp-1",
        server: "linear",
        requested: true,
      }),
    ).toEqual({
      event: "mcp_sign_in_requested",
      data: {
        thread_id: "t1",
        turn_id: TURN,
        call_id: "mcp-1",
        server: "linear",
        requested: true,
      },
    });
  });

  it.live("projects system_notice with mcpSignIn + non-null providerThreadId and backs gateway/OAuth RPCs", () => {
    const server = new FalqTestServer();
    server.pending = [turnRow(TURN)];
    server.timeline.set("t1", [turnItem(TURN, "user", "connect linear")]);
    server.on("GET /api/v1/mcp/gateway", () => ({
      enabled: true,
      servers: [
        {
          name: "linear",
          summary: "https://mcp.linear.app/sse",
          sign_in: "signed-out",
          icon: "data:image/png;base64,AAAA",
        },
        {
          name: "github",
          summary: "https://api.githubcopilot.com/mcp",
          sign_in: "signed-in",
        },
      ],
    }));
    server.on("POST /api/v1/mcp/linear/oauth/start", () => ({
      ok: true,
      authorize_url: "https://linear.app/oauth/authorize?state=xyz",
      state: "xyz",
      error: "",
    }));
    server.on("POST /api/v1/mcp/linear/oauth/complete", () => ({
      ok: true,
      signed_in_at: "2026-12-26T17:00:00.000Z",
      error: "",
    }));

    return withSession(server, (session) =>
      Effect.gen(function* () {
        yield* session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: T1 });
        server.publish("thread:t1", "mcp_sign_in_requested", {
          thread_id: "t1",
          turn_id: TURN,
          call_id: "mcp-1",
          server: "linear",
          requested: true,
        });

        yield* eventually(async () => {
          const next = await Effect.runPromise(
            session.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: T1 }),
          );
          assertProjectionEncodes(next);
          const notice = findItem(next, "system_notice");
          expect(notice).toMatchObject({
            type: "system_notice",
            level: "info",
            mcpSignIn: { server: "linear", requested: true },
          });
          // Critical: TimelineWorkEntryRow requires non-null providerThreadId to mount McpSignInCard!
          expect(notice?.providerThreadId).not.toBeNull();
        });

        const gateway = yield* session.client[WS_METHODS.mcpGatewayServers]({});
        expect(gateway).toEqual({
          enabled: true,
          servers: [
            {
              name: "linear",
              summary: "https://mcp.linear.app/sse",
              signIn: "signed-out",
              icon: "data:image/png;base64,AAAA",
            },
            {
              name: "github",
              summary: "https://api.githubcopilot.com/mcp",
              signIn: "signed-in",
            },
          ],
        });

        const started = yield* session.client[WS_METHODS.providerMcpSignInStart]({
          threadId: T1,
          providerThreadId: ProviderThreadId.make("falq:t1"),
          server: "linear",
        });
        expect(started).toEqual({
          authorizationUrl: "https://linear.app/oauth/authorize?state=xyz",
          signedInAt: null,
        });

        const completed = yield* session.client[WS_METHODS.providerMcpSignInComplete]({
          threadId: T1,
          providerThreadId: ProviderThreadId.make("falq:t1"),
          server: "linear",
          callbackUrl: "http://127.0.0.1:4321/callback?code=abc&state=xyz",
        });
        expect(completed).toEqual({ signedInAt: "2026-12-26T17:00:00.000Z" });
        expect(server.requested("POST /api/v1/mcp/linear/oauth/complete").map((r) => r.body)).toEqual([
          { callback_url: "http://127.0.0.1:4321/callback?code=abc&state=xyz" },
        ]);

        // Also verify mcpGatewaySignInStart & mcpGatewaySignInComplete hit the same Blood endpoints
        const gwStart = yield* session.client[WS_METHODS.mcpGatewaySignInStart]({
          server: "linear",
        });
        expect(gwStart).toEqual({
          authorizationUrl: "https://linear.app/oauth/authorize?state=xyz",
        });
        const gwComplete = yield* session.client[WS_METHODS.mcpGatewaySignInComplete]({
          server: "linear",
          callbackUrl: "http://127.0.0.1:4321/callback?code=def&state=xyz",
        });
        expect(gwComplete).toEqual({ signedInAt: "2026-12-26T17:00:00.000Z" });
      }),
    );
  });
});

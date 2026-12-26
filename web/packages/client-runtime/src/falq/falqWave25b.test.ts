import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  FALQ_CHAT_THUMBNAIL_MAX_EDGE,
  falqBlobPath,
  falqBlobThumbnailUrl,
  makeFalqClient,
} from "./client.ts";
import { FalqTestServer, projectRow, threadRow } from "./falqTestServer.ts";
import { falqEnvironmentId } from "./mapping.ts";
import { makeFalqTransport } from "./session.ts";
import { falqStoreOf } from "./registry.ts";

describe("Wave 25B — 0-RTT __FALQ_BOOT__, markdown render-batch, workspace previews, symbols, blob ?max_edge=", () => {
  it.live("Item #4: serverInlinedBoot hydrates FalqStore synchronously on frame 1, skips GET /api/v1/bootstrap, and syncs /ws deltas from epoch/sequence", () => {
    const server = new FalqTestServer();
    server.epoch = "ep-boot";
    let bootstrapHits = 0;
    server.on("GET /api/v1/bootstrap", () => {
      bootstrapHits += 1;
      return {
        epoch: "ep-live",
        sequence: 99,
        projects: [],
        threads: [],
      };
    });

    const httpBaseUrl = "https://falq-boot.test";
    const envId = falqEnvironmentId(httpBaseUrl, "env-boot-1");
    const transport = makeFalqTransport({
      bearerToken: Effect.succeed(Option.none()),
      fetch: server.fetch,
      webSocket: server.webSocket,
      storage: null,
      serverInlinedBoot: () => ({
        epoch: "ep-boot",
        sequence: 0,
        environment_id: "env-boot-1",
        hostname: "boot-host",
        version: "0.0.25",
        os: "linux",
        settings_json: JSON.stringify({ wordWrap: true }),
        projects: [projectRow("p-boot", { cwd: "/repo/boot" })],
        threads: [threadRow("t-boot", { cwd: "/repo/boot", title: "Boot Thread" })],
        models: [
          {
            id: "claude-opus-4-6",
            provider: "anthropic",
            display_name: "Claude Opus 4.6",
            owned_by: "anthropic",
            context_length: 200_000,
            reasoning_efforts: ["low", "high"],
          },
        ],
        harnesses: [
          {
            id: "claude",
            driver: "claude",
            binary: "claude",
            installed: true,
            path: "/usr/bin/claude",
          },
        ],
        pending_turns: [
          {
            id: "turn:t-boot:op1",
            thread_id: "t-boot",
            op_id: "op1",
            phase: "running",
            prompt: "hello",
            pending_call_id: "",
            error_msg: "",
            created_at: 1_000,
            updated_at: 1_000,
          },
        ],
        pending_requests: [],
        extensions: { epoch: 3, token_pins: {}, keybindings: {}, extensions: [] },
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const prepared = yield* transport.prepare({
          _tag: "PrimaryConnectionTarget",
          environmentId: envId,
          label: "Boot",
          httpBaseUrl,
          wsBaseUrl: "wss://falq-boot.test",
        });
        const session = yield* transport.connect(prepared);
        yield* session.ready;

        // 0-RTT: GET /api/v1/bootstrap was skipped!
        expect(bootstrapHits).toBe(0);

        const store = falqStoreOf(envId);
        expect(store).toBeDefined();
        expect(store?.epoch).toBe("ep-boot");
        expect(store?.projects().map((p) => p.id)).toEqual(["p-boot"]);
        expect(store?.threads().map((t) => t.id)).toEqual(["t-boot"]);
        expect(store?.cursors.get("app:events")).toEqual({ epoch: "ep-boot", offset: 0 });

        // Live WS delta after initial cursor still applies cleanly!
        server.publish("app:events", "thread_updated", {
          thread: threadRow("t-delta", { cwd: "/repo/boot", title: "Delta Thread" }),
        });
        yield* Effect.sleep("20 millis");
        expect(store?.thread("t-delta")?.title).toBe("Delta Thread");
      }),
    );
  });

  it.live("Item #4 fallback: absent serverInlinedBoot falls back to hotSnapshot + GET /api/v1/bootstrap", () => {
    const server = new FalqTestServer();
    server.epoch = "ep-live-2";
    let bootstrapHits = 0;
    server.on("GET /api/v1/bootstrap", () => {
      bootstrapHits += 1;
      return {
        epoch: "ep-live-2",
        sequence: 7,
        projects: [projectRow("p-live", { cwd: "/repo/live" })],
        threads: [threadRow("t-live", { cwd: "/repo/live" })],
      };
    });

    const httpBaseUrl = "https://falq-fallback.test";
    const envId = falqEnvironmentId(httpBaseUrl, "env-fb-1");
    const transport = makeFalqTransport({
      bearerToken: Effect.succeed(Option.none()),
      fetch: server.fetch,
      webSocket: server.webSocket,
      storage: null,
      serverInlinedBoot: () => null,
      hotSnapshot: {
        read: () => ({
          epoch: "ep-old",
          sequence: 2,
          projects: [projectRow("p-cached", { cwd: "/repo/cached" })],
          threads: [],
          threadBranches: {},
          branchPrs: {},
        }),
        save: () => undefined,
      },
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const prepared = yield* transport.prepare({
          _tag: "PrimaryConnectionTarget",
          environmentId: envId,
          label: "Fallback",
          httpBaseUrl,
          wsBaseUrl: "wss://falq-fallback.test",
        });
        const session = yield* transport.connect(prepared);
        yield* session.ready;

        expect(bootstrapHits).toBe(1);
        const store = falqStoreOf(envId);
        expect(store?.epoch).toBe("ep-live-2");
        expect(store?.projects().map((p) => p.id)).toEqual(["p-live"]);
      }),
    );
  });

  it.live("Item #2: markdownRenderBatch decodes batch HTML replies and degrades to FalqUnsupportedError on 404", () => {
    const server = new FalqTestServer();
    server.on("POST /api/v1/markdown/render-batch", ({ body }) => {
      const payload = body as { items: Array<{ id: string; markdown: string }> };
      return {
        ok: true,
        items: payload.items.map((item) => ({
          id: item.id,
          ok: true,
          html: `<p>${item.markdown}</p>`,
          title: item.id,
          excerpt: item.markdown.slice(0, 20),
        })),
      };
    });
    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });
    const legacyServer = new FalqTestServer();
    legacyServer.on(
      "POST /api/v1/markdown/render-batch",
      () => new Response("not found", { status: 404 }),
    );
    const legacyClient = makeFalqClient({
      httpBaseUrl: "https://falq-legacy.test",
      fetch: legacyServer.fetch,
    });

    return Effect.gen(function* () {
      const reply = yield* client.markdownRenderBatch([
        { id: "m1", markdown: "Hello" },
        { id: "m2", markdown: "World" },
      ]);
      expect(reply.ok).toBe(true);
      expect(reply.items).toHaveLength(2);
      expect(reply.items[0]?.html).toBe("<p>Hello</p>");
      expect(reply.items[1]?.id).toBe("m2");

      const unsupported = yield* Effect.flip(
        legacyClient.markdownRenderBatch([{ id: "m1", markdown: "x" }]),
      );
      expect(unsupported._tag).toBe("FalqUnsupportedError");
    });
  });

  it.live("Item #5 & #8: workspacePreviewDocument, PdfMeta, PdfPageUrl, Parquet, BinaryInfo, and Symbols decode cleanly and degrade on 404/405", () => {
    const server = new FalqTestServer();
    server.on("GET /api/v1/projects/p1/workspace/preview/document", () => ({
      ok: true,
      path: "docs/report.xlsx",
      format: "xlsx",
      title: "Q4 Report",
      sheets: [
        {
          name: "Summary",
          headers: ["Metric", "Value"],
          rows: [["ARR", "100"]],
          total_rows: 1,
          truncated: false,
        },
      ],
    }));
    server.on("GET /api/v1/projects/p1/workspace/preview/pdf/meta", ({ url }) => {
      const q = new URL(url).searchParams.get("query");
      return {
        ok: true,
        path: "docs/spec.pdf",
        page_count: 48,
        size_bytes: 12_000_000,
        title: "Spec",
        encrypted: false,
        matches: q ? [{ page: 7, count: 2, excerpt: `...${q}...` }] : [],
      };
    });
    server.on("GET /api/v1/projects/p1/workspace/preview/parquet", () => ({
      ok: true,
      path: "data/events.parquet",
      row_count: 500_000,
      row_group_count: 2,
      size_bytes: 8_388_608,
      created_by: "parquet-rs",
      columns: [
        {
          name: "user_id",
          physical_type: "INT64",
          logical_type: "INTEGER",
          nullable: false,
          null_count: 0,
          min_value: "1",
          max_value: "99999",
        },
      ],
      row_groups: [{ index: 0, row_count: 250_000, total_byte_size: 4_194_304, compressed_bytes: 1_200_000 }],
    }));
    server.on("GET /api/v1/projects/p1/workspace/preview/binary-info", () => ({
      ok: true,
      path: "build/libfoo.so",
      format: "ELF",
      arch: "x86_64",
      bits: 64,
      endian: "little",
      file_type: "shared_object",
      entry_point: "0x1040",
      size_bytes: 65_536,
      sections: [{ name: ".text", size: 4096, offset: 4096, address: "0x1000", flags: "AX" }],
      libraries: ["libc.so.6", "libm.so.6"],
    }));
    server.on("GET /api/v1/projects/p1/workspace/symbols", () => ({
      ok: true,
      path: "src/main.rs",
      symbols: [
        { name: "main", kind: "function", path: "src/main.rs", line: 10, end_line: 25 },
        { name: "Config", kind: "struct", path: "src/main.rs", line: 1, end_line: 8 },
      ],
      truncated: false,
    }));

    const client = makeFalqClient({ httpBaseUrl: "https://falq.test", fetch: server.fetch });
    const legacyServer = new FalqTestServer();
    legacyServer.on(
      "GET /api/v1/projects/p1/workspace/preview/document",
      () => new Response("", { status: 404 }),
    );
    legacyServer.on(
      "GET /api/v1/projects/p1/workspace/preview/pdf/meta",
      () => new Response("", { status: 405 }),
    );
    legacyServer.on(
      "GET /api/v1/projects/p1/workspace/preview/parquet",
      () => new Response("", { status: 404 }),
    );
    legacyServer.on(
      "GET /api/v1/projects/p1/workspace/preview/binary-info",
      () => new Response("", { status: 404 }),
    );
    legacyServer.on(
      "GET /api/v1/projects/p1/workspace/symbols",
      () => new Response("", { status: 404 }),
    );
    const legacy = makeFalqClient({ httpBaseUrl: "https://falq-old.test", fetch: legacyServer.fetch });

    return Effect.gen(function* () {
      const doc = yield* client.workspacePreviewDocument("p1", "docs/report.xlsx");
      expect(doc.format).toBe("xlsx");
      expect(doc.sheets[0]?.rows).toEqual([["ARR", "100"]]);

      const pdfMeta = yield* client.workspacePreviewPdfMeta("p1", "docs/spec.pdf", {
        query: "protocol",
      });
      expect(pdfMeta.page_count).toBe(48);
      expect(pdfMeta.size_bytes).toBe(12_000_000);
      expect(pdfMeta.matches).toEqual([{ page: 7, count: 2, snippet: "...protocol..." }]);

      const pageUrl = client.workspacePreviewPdfPageUrl("p1", "docs/spec.pdf", 7, "/repo");
      expect(pageUrl).toBe(
        "https://falq.test/api/v1/projects/p1/workspace/preview/pdf/page/7?path=docs%2Fspec.pdf&cwd=%2Frepo",
      );

      const parquet = yield* client.workspacePreviewParquet("p1", "data/events.parquet");
      expect(parquet.row_count).toBe(500_000);
      expect(parquet.columns[0]?.min_value).toBe("1");
      expect(parquet.columns[0]?.max_value).toBe("99999");

      const bin = yield* client.workspacePreviewBinaryInfo("p1", "build/libfoo.so");
      expect(bin.format).toBe("ELF");
      expect(bin.arch).toBe("x86_64");
      expect(bin.sections[0]?.name).toBe(".text");
      expect(bin.libraries).toEqual(["libc.so.6", "libm.so.6"]);

      const syms = yield* client.workspaceSymbols("p1", "src/main.rs");
      expect(syms.symbols.map((s) => `${s.kind}:${s.name}:${s.line}`)).toEqual([
        "function:main:10",
        "struct:Config:1",
      ]);

      // All 5 endpoints degrade gracefully to FalqUnsupportedError on 404/405:
      expect((yield* Effect.flip(legacy.workspacePreviewDocument("p1", "docs/report.xlsx")))._tag).toBe(
        "FalqUnsupportedError",
      );
      expect((yield* Effect.flip(legacy.workspacePreviewPdfMeta("p1", "docs/spec.pdf")))._tag).toBe(
        "FalqUnsupportedError",
      );
      expect((yield* Effect.flip(legacy.workspacePreviewParquet("p1", "data/events.parquet")))._tag).toBe(
        "FalqUnsupportedError",
      );
      expect((yield* Effect.flip(legacy.workspacePreviewBinaryInfo("p1", "build/libfoo.so")))._tag).toBe(
        "FalqUnsupportedError",
      );
      expect((yield* Effect.flip(legacy.workspaceSymbols("p1", "src/main.rs")))._tag).toBe(
        "FalqUnsupportedError",
      );
    });
  });

  it("Item #5: falqBlobPath and falqBlobThumbnailUrl append ?max_edge=1600 only on Falq raw blob URLs", () => {
    expect(falqBlobPath("blob-1")).toBe("/api/v1/blobs/blob-1/raw");
    expect(falqBlobPath("blob-1", { maxEdge: FALQ_CHAT_THUMBNAIL_MAX_EDGE })).toBe(
      "/api/v1/blobs/blob-1/raw?max_edge=1600",
    );
    expect(falqBlobThumbnailUrl("https://falq.test/api/v1/blobs/abc/raw")).toBe(
      "https://falq.test/api/v1/blobs/abc/raw?max_edge=1600",
    );
    expect(falqBlobThumbnailUrl("/api/v1/blobs/abc/raw")).toBe(
      "/api/v1/blobs/abc/raw?max_edge=1600",
    );
    expect(falqBlobThumbnailUrl("https://falq.test/api/v1/blobs/abc/raw?max_edge=800")).toBe(
      "https://falq.test/api/v1/blobs/abc/raw?max_edge=800",
    );
    expect(falqBlobThumbnailUrl("blob:https://falq.test/1234")).toBe(
      "blob:https://falq.test/1234",
    );
    expect(falqBlobThumbnailUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    expect(falqBlobThumbnailUrl("https://example.com/photo.png")).toBe(
      "https://example.com/photo.png",
    );
  });
});

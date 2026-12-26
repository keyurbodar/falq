import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { FalqStore } from "./store.ts";
import {
  decodeFalqEvent,
  parseFalqBootstrap,
  parseFalqGitDiff,
  parseFalqHarnessCatalog,
  parseFalqMermaidReply,
  parseFalqWorkspaceArchivePreview,
  parseFalqWorkspaceCsvPreview,
  parseFalqWorkspaceEntriesBatch,
  parseFalqWorkspaceSyntaxTokens,
  readJsonRecord,
  readJsonStrings,
  tryDecode,
} from "./wire.ts";

describe("pure-TS falq wire decoders (zero effect/Schema on hot paths)", () => {
  it("has zero effect/Schema imports in wire.ts, socket.ts, client.ts, and store.ts", () => {
    for (const file of ["wire.ts", "socket.ts", "client.ts", "store.ts"]) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      expect(source).not.toMatch(/from\s+["']effect\/Schema/);
    }
  });

  it("decodes valid live WS events and normalizes defaults", () => {
    const delta = decodeFalqEvent("text_delta", { text: "hello" });
    expect(delta).toEqual({ event: "text_delta", data: { text: "hello" } });

    const settled = decodeFalqEvent("turn_settled", {
      turn_id: "turn:t1:1",
      phase: "done",
    });
    expect(settled).toEqual({
      event: "turn_settled",
      data: {
        turn_id: "turn:t1:1",
        thread_id: "",
        phase: "done",
        text: "",
        error: "",
        completed_at: 0,
        has_proposed_plan: false,
      },
    });

    const vcs = decodeFalqEvent("vcs_status_changed", {
      cwd: "/repo",
      branch: "main",
      refs_revision: "42",
    });
    expect(vcs?.event).toBe("vcs_status_changed");
    if (vcs?.event === "vcs_status_changed") {
      expect(vcs.data.refs_revision).toBe("42");
      expect(vcs.data.files).toEqual([]);
    }
  });

  it("rejects malformed and unknown WS events safely without throwing", () => {
    expect(decodeFalqEvent("unknown_event", { foo: "bar" })).toBeNull();
    expect(decodeFalqEvent("text_delta", { text: 123 })).toBeNull();
    expect(decodeFalqEvent("tool_started", { name: "bash" })).toBeNull(); // missing required call_id
    expect(decodeFalqEvent("turn_settled", null)).toBeNull();
    expect(decodeFalqEvent("thread_updated", { thread: "not-an-object" })).toBeNull();
    expect(tryDecode(parseFalqBootstrap, { epoch: 123 })).toBeNull();
  });

  it("decodes JSON record and string-array helpers defensively", () => {
    expect(readJsonRecord('{"a":1,"b":"x"}')).toEqual({ a: 1, b: "x" });
    expect(readJsonRecord("{}")).toEqual({});
    expect(readJsonRecord("[1,2]")).toEqual({});
    expect(readJsonRecord("not-json")).toEqual({});

    expect(readJsonStrings('["a","b"]')).toEqual(["a", "b"]);
    expect(readJsonStrings("[]")).toEqual([]);
    expect(readJsonStrings('[1,"b"]')).toEqual([]);
    expect(readJsonStrings("not-json")).toEqual([]);
  });

  it("decodes Blood 0.0.23 Mermaid, workspace preview, syntax, and git diff payloads", () => {
    expect(parseFalqMermaidReply({ ok: true, svg: "<svg></svg>" })).toEqual({
      ok: true,
      svg: "<svg></svg>",
      error: "",
    });
    expect(
      parseFalqWorkspaceArchivePreview({
        path: "bundle.zip",
        format: "zip",
        entries: [{ name: "a/b.txt", size: 12, compressed_size: 8, is_dir: false }],
        total_entries: 1,
        total_uncompressed_bytes: 12,
        truncated: false,
      }),
    ).toEqual({
      ok: true,
      path: "bundle.zip",
      format: "zip",
      entries: [
        { name: "a/b.txt", path: "a/b.txt", size: 12, compressed_size: 8, is_dir: false, mtime_ms: 0 },
      ],
      total_entries: 1,
      total_uncompressed_bytes: 12,
      truncated: false,
      error: "",
    });
    expect(
      parseFalqWorkspaceCsvPreview({
        path: "data.csv",
        delimiter: ",",
        headers: ["id", "name"],
        rows: [["1", "alpha"]],
        offset: 0,
        returned: 1,
        has_more: true,
        total_bytes: 4096,
      }),
    ).toEqual({
      ok: true,
      path: "data.csv",
      delimiter: ",",
      headers: ["id", "name"],
      rows: [["1", "alpha"]],
      offset: 0,
      returned: 1,
      has_more: true,
      total_bytes: 4096,
      total_rows: 1,
      truncated: true,
      error: "",
    });
    expect(
      parseFalqWorkspaceSyntaxTokens({
        lang: "typescript",
        supported: true,
        kinds: ["keyword", "ident"],
        lines: [[[0, 5, 0], [6, 9, 1]]],
      }),
    ).toEqual({
      ok: true,
      lang: "typescript",
      supported: true,
      kinds: ["keyword", "ident"],
      lines: [[{ kind: "keyword", start: 0, end: 5 }, { kind: "ident", start: 6, end: 9 }]],
      error: "",
    });
    expect(
      parseFalqGitDiff({ ok: true, patch: "diff --git", patch_hash: "abc123" }),
    ).toEqual({
      ok: true,
      patch: "diff --git",
      truncated: false,
      patch_hash: "abc123",
      error: "",
    });
  });

  it("decodes exact Blood workspace entries batch wire JSON (`items`) and falls back to `directories`", () => {
    const batch = parseFalqWorkspaceEntriesBatch({
      ok: true,
      items: [
        {
          path: "src",
          ok: true,
          entries: [
            { name: "main.ts", path: "src/main.ts", kind: "file", ignored: false },
            { name: "lib", path: "src/lib", kind: "dir" },
          ],
          truncated: false,
          error: "",
        },
        {
          path: "missing",
          ok: false,
          entries: [],
          truncated: false,
          error: "not found",
        },
      ],
    });
    expect(batch.ok).toBe(true);
    expect(batch.items).toHaveLength(2);
    expect(batch.items[0]).toEqual({
      path: "src",
      ok: true,
      entries: [
        { name: "main.ts", path: "src/main.ts", kind: "file", ignored: false },
        { name: "lib", path: "src/lib", kind: "dir" },
      ],
      truncated: false,
      error: "",
    });
    expect(batch.items[1]).toEqual({
      path: "missing",
      ok: false,
      entries: [],
      truncated: false,
      error: "not found",
    });
    // `directories` exposes only successful items so callers don't cache errored paths.
    expect(batch.directories).toHaveLength(1);
    expect(batch.directories[0]!.path).toBe("src");

    // Legacy `directories` fallback still works.
    const legacy = parseFalqWorkspaceEntriesBatch({
      directories: [
        {
          path: "pkg",
          entries: [{ name: "a.ts", path: "pkg/a.ts", kind: "file" }],
          truncated: false,
        },
      ],
    });
    expect(legacy.ok).toBe(true);
    expect(legacy.directories).toHaveLength(1);
    expect(legacy.items).toHaveLength(1);
    expect(legacy.items[0]!.ok).toBe(true);
  });

  it("decodes exact Blood HarnessCatalogReply top-level `skills` and normalizes `agy` -> `antigravity` in FalqStore", () => {
    const catalog = parseFalqHarnessCatalog({
      cwd: "/repo/app",
      skills: [
        {
          name: "review-pr",
          description: "Review pull requests",
          path: "/repo/app/.skills/review-pr/SKILL.md",
          scope: "project",
          source: "workspace",
          kind: "skill",
          input_hint: "<pr-number>",
        },
      ],
      harness_commands: {
        agy: [{ name: "plan", description: "Plan work", input_hint: "<goal>" }],
        claude: [{ name: "compact", description: "Compact thread" }],
      },
    });
    expect(catalog.cwd).toBe("/repo/app");
    expect(catalog.skills).toEqual([
      {
        name: "review-pr",
        description: "Review pull requests",
        path: "/repo/app/.skills/review-pr/SKILL.md",
        scope: "project",
        source: "workspace",
        kind: "skill",
        input_hint: "<pr-number>",
      },
    ]);
    expect(catalog.harness_commands?.agy).toHaveLength(1);

    const store = new FalqStore(
      {
        environmentId: EnvironmentId.make("env-test"),
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.1.0",
        capabilities: { repositoryIdentity: true },
      },
      () => 1_700_000_000_000,
    );
    store.applyBootstrap(
      parseFalqBootstrap({
        epoch: "e1",
        sequence: 1,
        harnesses: [
          { id: "antigravity", driver: "antigravity", installed: true, path: "/bin/agy" },
          { id: "claude", driver: "claude", installed: true, path: "/bin/claude" },
        ],
      }),
    );
    store.setWorkspaceCatalog("/repo/app", catalog);

    const config = store.config();
    const agyProvider = config.providers.find((p) => p.instanceId === "antigravity");
    expect(agyProvider).toBeDefined();
    const agySnapshot = agyProvider?.workspaceSnapshots?.find((s) => s.cwd === "/repo/app");
    expect(agySnapshot).toBeDefined();
    expect(agySnapshot?.skills).toEqual([
      {
        name: "review-pr",
        path: "/repo/app/.skills/review-pr/SKILL.md",
        enabled: true,
        description: "Review pull requests",
        scope: "project",
      },
    ]);
    expect(agySnapshot?.slashCommands?.some((c) => c.name === "plan")).toBe(true);
  });

  it("decodes 10,000 text_delta frames well within budget", () => {
    const start = performance.now();
    let count = 0;
    for (let i = 0; i < 10_000; i += 1) {
      if (decodeFalqEvent("text_delta", { text: "token " }) !== null) count += 1;
    }
    const elapsedMs = performance.now() - start;
    expect(count).toBe(10_000);
    expect(elapsedMs).toBeLessThan(250);
  });
});

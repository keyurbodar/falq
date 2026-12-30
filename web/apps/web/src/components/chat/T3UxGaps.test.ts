import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@pierre/diffs/worker/worker.js?worker", () => ({
  default: class MockDiffsWorker {},
}));

const SRC_ROOT = path.resolve(import.meta.dirname, "../..");

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, relPath), "utf8");
}

describe("WT-GAP-WEB-UX: 5 Remaining Pi Roam Chrome Outlets", () => {
  it("exports all 5 chrome outlets from plugins/shellOutlets.tsx", async () => {
    const mod = await import("../../plugins/shellOutlets");
    expect(typeof mod.RailViewOutlet).toBe("function");
    expect(typeof mod.RailFootOutlet).toBe("function");
    expect(typeof mod.TitleBarViewOutlet).toBe("function");
    expect(typeof mod.PaneTabOutlet).toBe("function");
    expect(typeof mod.SessionStripViewOutlet).toBe("function");
  });

  it("mounts all 5 outlets in Sidebar, ChatView, and RightPanelTabs", () => {
    const sidebar = readSrc("components/Sidebar.tsx");
    expect(sidebar).toContain("<RailViewOutlet>");
    expect(sidebar).toContain("<RailFootOutlet>");

    const chatView = readSrc("components/ChatView.tsx");
    expect(chatView).toContain("<TitleBarViewOutlet");
    expect(chatView).toContain("<SessionStripViewOutlet />");

    const rightPanelTabs = readSrc("components/RightPanelTabs.tsx");
    expect(rightPanelTabs).toContain("<PaneTabOutlet");
  });
});

describe("WT-GAP-WEB-UX: MissingDirectoryBanner Recovery UI", () => {
  it("exports MissingDirectoryBanner and directory API helpers without window.prompt", async () => {
    const mod = await import("../MissingDirectoryBanner");
    expect(typeof mod.MissingDirectoryBanner).toBe("function");
    expect(typeof mod.fetchDirectoryStatus).toBe("function");
    expect(typeof mod.recoverDirectory).toBe("function");

    const source = readSrc("components/MissingDirectoryBanner.tsx");
    expect(source).not.toMatch(/\bwindow\.prompt\s*\(/);
    expect(source).toContain("Recreate Folder");
    expect(source).toContain("Relocate Folder");

    const chatView = readSrc("components/ChatView.tsx");
    expect(chatView).toContain("<MissingDirectoryBanner");
  });

  it("queries /api/v1/projects/directory-status and detects missing folders", async () => {
    const { fetchDirectoryStatus } = await import("../MissingDirectoryBanner");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({ exists: false, path: "/tmp/deleted-repo" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const status = await fetchDirectoryStatus("/tmp/deleted-repo", {
      baseUrl: "http://127.0.0.1:8787/",
      bearerToken: "tok-123",
      fetchFn: fetchMock,
    });

    expect(status).toEqual({ exists: false, missing: true, path: "/tmp/deleted-repo" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      "http://127.0.0.1:8787/api/v1/projects/directory-status?path=%2Ftmp%2Fdeleted-repo",
    );
    expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer tok-123");
  });

  it("posts recreate and relocate actions to /api/v1/projects/recover-directory", async () => {
    const { recoverDirectory } = await import("../MissingDirectoryBanner");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, path: "/tmp/deleted-repo" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, path: "/tmp/deleted-repo", new_path: "/tmp/moved-repo" }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );

    const recreate = await recoverDirectory({
      action: "recreate",
      path: "/tmp/deleted-repo",
      projectId: "proj-1",
      connection: { baseUrl: "http://127.0.0.1:8787", fetchFn: fetchMock },
    });
    expect(recreate).toEqual({ ok: true, action: "recreate", path: "/tmp/deleted-repo" });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      action: "recreate",
      path: "/tmp/deleted-repo",
      project_id: "proj-1",
    });

    const relocate = await recoverDirectory({
      action: "relocate",
      path: "/tmp/deleted-repo",
      newPath: "/tmp/moved-repo",
      projectId: "proj-1",
      connection: { baseUrl: "http://127.0.0.1:8787", fetchFn: fetchMock },
    });
    expect(relocate).toEqual({
      ok: true,
      action: "relocate",
      path: "/tmp/deleted-repo",
      newPath: "/tmp/moved-repo",
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      action: "relocate",
      path: "/tmp/deleted-repo",
      new_path: "/tmp/moved-repo",
      project_id: "proj-1",
    });
  });
});

describe("WT-GAP-WEB-UX: ProposedPlanCard Inline Actions", () => {
  it("supports inline Approve, Reject, and Edit actions with zero window.prompt", async () => {
    const mod = await import("./ProposedPlanCard");
    expect(mod.ProposedPlanCard).toBeDefined();

    const source = readSrc("components/chat/ProposedPlanCard.tsx");
    expect(source).not.toMatch(/\bwindow\.prompt\s*\(/);
    expect(source).toContain("onApprove");
    expect(source).toContain("onReject");
    expect(source).toContain("onEdit");
    expect(source).toContain("data-plan-reject-form");
    expect(source).toContain("data-plan-edit-form");
    expect(source).toContain("data-plan-status");
  });
});

describe("WT-GAP-WEB-UX: GoalPursuitCard", () => {
  it("exports GoalPursuitCard and mounts it in ChatView", async () => {
    const mod = await import("./GoalPursuitCard");
    expect(typeof mod.GoalPursuitCard).toBe("function");
    expect(typeof mod.normalizeGoalPursuitState).toBe("function");

    const chatView = readSrc("components/ChatView.tsx");
    expect(chatView).toContain("<GoalPursuitCard");
  });

  it("normalizes goal_update, goal_state, and FalqGoal payloads across all statuses", async () => {
    const { normalizeGoalPursuitState } = await import("./GoalPursuitCard");

    expect(normalizeGoalPursuitState(null)).toBeNull();
    expect(normalizeGoalPursuitState({})).toBeNull();

    const active = normalizeGoalPursuitState({
      goal: {
        title: "Ship Web UX gaps",
        status: "active",
        iteration: 2,
        max_iterations: 5,
        criteria: [
          { id: "c1", label: "Mount outlets", done: true },
          { id: "c2", label: "Pass build", done: false },
        ],
        last_check: "Unit tests green",
      },
    });
    expect(active).toEqual({
      title: "Ship Web UX gaps",
      status: "active",
      iteration: 2,
      maxIterations: 5,
      criteria: [
        { id: "c1", label: "Mount outlets", done: true },
        { id: "c2", label: "Pass build", done: false },
      ],
      lastCheck: "Unit tests green",
    });

    expect(
      normalizeGoalPursuitState({ objective: "Paused goal", status: "paused", checks: 3 }),
    ).toMatchObject({ title: "Paused goal", status: "paused", iteration: 3 });

    expect(
      normalizeGoalPursuitState({ title: "Done goal", status: "completed" }),
    ).toMatchObject({ title: "Done goal", status: "completed" });

    expect(
      normalizeGoalPursuitState({ title: "Failed goal", status: "failed" }),
    ).toMatchObject({ title: "Failed goal", status: "failed" });
  });
});

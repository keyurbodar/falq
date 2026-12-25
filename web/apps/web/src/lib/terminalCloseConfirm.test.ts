import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { confirmMock, settingsMock, hydrateMock } = vi.hoisted(() => {
  const confirmMock = vi.fn<(message: string, options?: unknown) => Promise<boolean>>();
  return {
    confirmMock,
    settingsMock: { confirmTerminalClose: false },
    hydrateMock: vi.fn<() => Promise<void>>(),
  };
});

vi.mock("~/hooks/useSettings", () => ({
  getClientSettings: () => settingsMock,
  ensureClientSettingsHydrated: () => hydrateMock(),
}));

vi.mock("~/confirmDialog", () => ({
  requestConfirmDialog: confirmMock,
}));

import { confirmTerminalClose, isTerminalCloseConfirmPending } from "./terminalCloseConfirm";

describe("terminal close confirmation", () => {
  beforeEach(() => {
    settingsMock.confirmTerminalClose = false;
    hydrateMock.mockReset();
    hydrateMock.mockResolvedValue(undefined);
    confirmMock.mockReset();
  });

  it("closes idle terminals immediately by default without prompting", async () => {
    const view = {} as Window;
    settingsMock.confirmTerminalClose = false;

    await expect(
      confirmTerminalClose(["Terminal 1"], view, { hasRunningSubprocess: false }),
    ).resolves.toBe(true);
    await expect(
      confirmTerminalClose(["Terminal 1", "Terminal 2"], view, { hasRunningSubprocess: false }),
    ).resolves.toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(isTerminalCloseConfirmPending(view)).toBe(false);
  });

  it("prompts when a terminal has a running subprocess even when idle confirmation is off", async () => {
    const view = {} as Window;
    settingsMock.confirmTerminalClose = false;
    confirmMock.mockResolvedValue(false);

    await expect(
      confirmTerminalClose(["term-2"], view, { hasRunningSubprocess: true }),
    ).resolves.toBe(false);
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(isTerminalCloseConfirmPending(view)).toBe(false);
  });

  it("prompts for idle terminals when user explicitly enabled confirmTerminalClose", async () => {
    const view = {} as Window;
    settingsMock.confirmTerminalClose = true;
    confirmMock.mockResolvedValue(false);

    await expect(
      confirmTerminalClose(["Terminal 1"], view, { hasRunningSubprocess: false }),
    ).resolves.toBe(false);
    expect(confirmMock).toHaveBeenCalledOnce();
  });
});

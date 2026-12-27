import { preloadFalqCompute } from "~/lib/falqCompute";

export function preloadThreadTerminalDrawer(): void {
  preloadFalqCompute();
  void import("../chat/ChatTerminalDrawers");
  void import("../PersistentThreadTerminals");
  void import("../ThreadTerminalDrawer");
}

export function preloadChatRightPanel(): void {
  void import("../chat/ChatRightPanel");
  void import("../RightPanelTabs");
  void import("../PersistentThreadTerminals");
}

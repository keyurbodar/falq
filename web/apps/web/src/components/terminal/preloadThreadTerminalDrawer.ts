import { preloadFalqCompute } from "~/lib/falqCompute";

export function preloadThreadTerminalDrawer(): void {
  preloadFalqCompute();
  void import("../ThreadTerminalDrawer");
}

import type {
  DeviceAccessorySource,
  DeviceModelSource,
} from "@t3tools/client-runtime/device/model";
import type { DevicePlatform } from "@t3tools/contracts/device";

export function deviceModel(_platform: DevicePlatform, _name: string): DeviceModelSource | null {
  return null;
}

export function deviceKeyboard(
  _platform: DevicePlatform,
  _name: string,
): DeviceAccessorySource | null {
  return null;
}

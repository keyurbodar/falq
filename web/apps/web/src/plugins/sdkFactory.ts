import {
  type CommandRunner,
  createWebPluginSdk,
  type ExtensionRegistrations,
  type ExtensionTransport,
  type PageSlotStore,
  type TopicStore,
} from "@falq/client-runtime/plugins";
import type { FalqPluginSdk, UseTopic } from "@falq/sdk";

import { pluginUi } from "./ui";

export interface SdkServices {
  readonly transport: ExtensionTransport;
  readonly topics: TopicStore;
  readonly useTopic: UseTopic;
  readonly pageSlots: PageSlotStore;
  readonly commands: CommandRunner;
}

export function createPluginSdk(
  registrations: ExtensionRegistrations,
  services: SdkServices,
): FalqPluginSdk {
  return createWebPluginSdk(registrations, { ...services, ui: pluginUi });
}

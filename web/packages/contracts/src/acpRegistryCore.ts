import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const ACP_REGISTRY_CDN_HOSTNAME = "cdn.agentclientprotocol.com";
const ACP_REGISTRY_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export function officialAcpRegistryIconUrlForAgentId(
  agentId: string | null | undefined,
): string | null {
  if (agentId === null || agentId === undefined || !ACP_REGISTRY_AGENT_ID_PATTERN.test(agentId)) {
    return null;
  }
  return `https://${ACP_REGISTRY_CDN_HOSTNAME}/registry/v1/latest/${agentId}.svg`;
}

export function resolveOfficialAcpRegistryIconUrl(icon: string | null | undefined): string | null {
  if (!icon) return null;
  try {
    const url = new URL(icon);
    if (
      url.protocol !== "https:" ||
      url.hostname !== ACP_REGISTRY_CDN_HOSTNAME ||
      url.port !== "" ||
      url.username !== "" ||
      url.password !== ""
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export const AcpRegistryUrl = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isMaxLength(2_048)))();

export const AcpRegistryProbeText = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(256)))();

export const AcpRegistryUrlAuthAction = /* @__PURE__ */ (() =>
  Schema.Struct({
    elicitationId: AcpRegistryProbeText,
    url: AcpRegistryUrl,
    message: Schema.String.check(Schema.isMaxLength(1_024)),
    createdAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
    expiresAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  }))();
export type AcpRegistryUrlAuthAction = typeof AcpRegistryUrlAuthAction.Type;

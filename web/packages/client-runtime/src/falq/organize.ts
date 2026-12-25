/**
 * How the user arranged a thread in the sidebar. Falq's rows have no columns for it, so it travels
 * as one tag among the thread's own, which the app does not show as a tag.
 */
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { FalqThread } from "./wire.ts";

const PREFIX = "falq:organize=";

const Organization = Schema.Struct({
  /** Sort keys within the pinned threads and the active ones. */
  pin: Schema.optionalKey(Schema.String),
  active: Schema.optionalKey(Schema.String),
  /** When the thread was kept from settling by itself. */
  autoSettleOffAt: Schema.optionalKey(Schema.Number),
  group: Schema.optionalKey(ThreadGroup),
  /** When the thread was last put in its place, settled and so on; its row keeps no such times. */
  activeAt: Schema.optionalKey(Schema.Number),
  settledAt: Schema.optionalKey(Schema.Number),
  unsettledAt: Schema.optionalKey(Schema.Number),
  snoozedAt: Schema.optionalKey(Schema.Number),
});
export type FalqOrganization = typeof Organization.Type;

const decodeTags = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));
const OrganizationJson = Schema.fromJsonString(Organization);
const decodeOrganization = Schema.decodeUnknownOption(OrganizationJson);
const encodeOrganization = Schema.encodeSync(OrganizationJson);

type Tagged = Pick<FalqThread, "tags_json">;

const storedTags = (row: Tagged): ReadonlyArray<string> =>
  Option.getOrElse(decodeTags(row.tags_json), () => []);

/** The tags the user gave the thread. */
export const falqTags = (row: Tagged): ReadonlyArray<string> =>
  storedTags(row).filter((tag) => !tag.startsWith(PREFIX));

export function falqOrganization(row: Tagged): FalqOrganization {
  const stored = storedTags(row).find((tag) => tag.startsWith(PREFIX));
  return stored === undefined
    ? {}
    : Option.getOrElse(decodeOrganization(stored.slice(PREFIX.length)), () => ({}));
}

/** The row's `tags_json` with other tags or another arrangement; an undefined field is dropped. */
export function falqTagsJson(
  row: Tagged,
  change: {
    readonly tags?: ReadonlyArray<string>;
    readonly organize?: { readonly [K in keyof FalqOrganization]: FalqOrganization[K] | undefined };
  },
): string {
  const organization = Object.fromEntries(
    Object.entries({ ...falqOrganization(row), ...change.organize }).filter(
      ([, value]) => value !== undefined,
    ),
  ) as FalqOrganization;
  return JSON.stringify([
    ...(change.tags ?? falqTags(row)),
    ...(Object.keys(organization).length === 0
      ? []
      : [`${PREFIX}${encodeOrganization(organization)}`]),
  ]);
}

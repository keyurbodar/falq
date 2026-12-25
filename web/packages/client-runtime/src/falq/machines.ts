/**
 * The other machines a Falq server runs threads on, as environments of their own. All of them are
 * reached through the one server: a virtual environment has no connection, only a machine's id to
 * send along.
 */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { FalqMachine } from "./wire.ts";

/** The machine Falq itself runs on. */
export const FALQ_LOCAL_MACHINE = "local";

const PREFIX = "falq-machine:";

export const isLocalFalqMachine = (machineId: string | null | undefined): boolean =>
  machineId == null || machineId === "" || machineId === FALQ_LOCAL_MACHINE;

export const falqMachineEnvironmentId = (machineId: string): EnvironmentId =>
  EnvironmentId.make(`${PREFIX}${machineId}`);

export const isFalqMachineEnvironmentId = (environmentId: string): boolean =>
  falqMachineIdOf(environmentId) !== null;

/** The machine a virtual environment stands for, or null when it stands for none. */
export function falqMachineIdOf(environmentId: string): string | null {
  const id = environmentId.startsWith(PREFIX) ? environmentId.slice(PREFIX.length).trim() : "";
  return id === "" ? null : id;
}

const ONLINE = new Set(["online", "connected", "ready"]);
export const isFalqMachineOnline = ({ status }: Pick<FalqMachine, "status">): boolean =>
  ONLINE.has(status.trim().toLowerCase());

export interface FalqMachineEnvironment {
  readonly environmentId: EnvironmentId;
  readonly machineId: string;
  readonly label: string;
  readonly online: boolean;
}

/** `machines` as environments, without the server's own and the ones switched off. */
export const falqMachineEnvironments = (
  machines: ReadonlyArray<FalqMachine>,
): ReadonlyArray<FalqMachineEnvironment> =>
  machines.flatMap((machine) =>
    isLocalFalqMachine(machine.id) || !machine.enabled
      ? []
      : [
          {
            environmentId: falqMachineEnvironmentId(machine.id),
            machineId: machine.id,
            label: machine.name.trim() || machine.id,
            online: isFalqMachineOnline(machine),
          },
        ],
  );

/** The `machine_id` field of a request, left out for the server's own machine. */
export const falqMachineField = (
  machineId: string | null | undefined,
): { readonly machine_id?: string } =>
  isLocalFalqMachine(machineId) ? {} : { machine_id: machineId as string };

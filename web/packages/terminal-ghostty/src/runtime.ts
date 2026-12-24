export interface BloodVtRun {
  readonly s: number;
  readonly e: number;
  readonly t: string;
  readonly fg: readonly [1, number] | readonly [2, number, number, number] | null;
  readonly bg: readonly [1, number] | readonly [2, number, number, number] | null;
  readonly a: number;
}

export interface BloodVtLine {
  readonly w: boolean;
  readonly runs: readonly BloodVtRun[];
}

export interface BloodVtSnapshotJson {
  readonly rows: number;
  readonly cols: number;
  readonly alt: boolean;
  readonly cx: number;
  readonly cy: number;
  readonly cv: boolean;
  readonly cb: boolean;
  readonly sb: number;
  readonly lines: readonly BloodVtLine[];
}

export interface BloodVtBackend {
  ensureReady: () => Promise<boolean>;
  vtNew: (rows: number, cols: number) => bigint;
  vtFeed: (handle: bigint, data: string | Uint8Array) => void;
  vtResize: (handle: bigint, rows: number, cols: number) => void;
  vtReset: (handle: bigint) => void;
  vtSnapshot: (handle: bigint) => BloodVtSnapshotJson | null;
  vtFree: (handle: bigint) => void;
}

let registeredBackend: BloodVtBackend | null = null;

export function registerBloodVtBackend(backend: BloodVtBackend): void {
  registeredBackend = backend;
}

export class GhosttyRuntime {
  readonly backend: BloodVtBackend | null;

  private constructor(backend: BloodVtBackend | null) {
    this.backend = backend;
  }

  static async load(): Promise<GhosttyRuntime> {
    if (registeredBackend) {
      await registeredBackend.ensureReady();
    }
    return new GhosttyRuntime(registeredBackend);
  }
}

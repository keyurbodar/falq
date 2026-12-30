declare module "ffi-rs" {
  export const DataType: {
    readonly I32: number;
    readonly U32: number;
    readonly BigInt: number;
    readonly U8Array: number;
    readonly WString: number;
    readonly [key: string]: number;
  };
  export function open(options: { readonly library: string; readonly path: string }): void;
  export function load(options: {
    readonly library: string;
    readonly funcName: string;
    readonly retType: number;
    readonly paramsType: ReadonlyArray<number>;
    readonly paramsValue: ReadonlyArray<unknown>;
  }): unknown;
}

declare module "koffi" {
  export interface KoffiFunction {
    readonly async: (...args: ReadonlyArray<unknown>) => void;
    (...args: ReadonlyArray<unknown>): unknown;
  }
  export interface KoffiLibrary {
    func(
      convention: string,
      name: string,
      retType: string,
      paramTypes: ReadonlyArray<string>,
    ): KoffiFunction;
  }
  export function load(path: string): KoffiLibrary;
}

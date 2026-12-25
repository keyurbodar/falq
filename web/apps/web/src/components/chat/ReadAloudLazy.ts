type ReadAloudModule = typeof import("../../speech/readAloud");
type ReadAloudHighlightModule = typeof import("../../speech/readAloudHighlight");

export interface LoadedReadAloud {
  readonly readAloud: ReadAloudModule;
  readonly highlight: ReadAloudHighlightModule;
}

let loaded: LoadedReadAloud | null = null;
let loading: Promise<LoadedReadAloud> | null = null;

export function getLoadedReadAloud(): LoadedReadAloud | null {
  return loaded;
}

export function loadReadAloud(): Promise<LoadedReadAloud> {
  if (loaded) return Promise.resolve(loaded);
  loading ??= Promise.all([
    import("../../speech/readAloud"),
    import("../../speech/readAloudHighlight"),
  ])
    .then(([readAloud, highlight]) => {
      loaded = { readAloud, highlight };
      return loaded;
    })
    .catch((err) => {
      loading = null;
      throw err;
    });
  return loading;
}

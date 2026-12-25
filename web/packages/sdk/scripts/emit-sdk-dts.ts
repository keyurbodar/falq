// oxlint-disable effecttsgo/node-builtin-import -- a build script that reads and writes real files.
/**
 * Emits one self-contained `sdk.d.ts` from `src/index.ts`, for extension folders to type-check
 * against. Only `react` stays an import. Run with `bun run generate-dts [out-file]`.
 */
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { build } from "vite-plus/pack";

const packageRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);

const BANNER = `// Generated from @falq/sdk by scripts/emit-sdk-dts.ts. Do not edit.\n`;

export async function emitSdkDts(outFile: string): Promise<string> {
  const outDir = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "falq-sdk-dts-"));
  try {
    await build({
      config: false,
      cwd: packageRoot,
      entry: { sdk: "src/index.ts" },
      outDir,
      format: "esm",
      platform: "neutral",
      logLevel: "error",
      // The per-file emitter: tsconfig's isolatedDeclarations keeps the source valid for it.
      dts: { oxc: {}, emitDtsOnly: true, sourcemap: false },
      deps: { neverBundle: ["react"] },
    });
    const emitted = (await NodeFS.readdir(outDir)).filter((file) => /\.d\.m?ts$/.test(file));
    const [file] = emitted;
    if (file === undefined || emitted.length > 1) {
      throw new Error(
        `Expected one bundled declaration file, got: ${emitted.join(", ") || "none"}`,
      );
    }
    const source = BANNER + (await NodeFS.readFile(NodePath.join(outDir, file), "utf8"));
    await NodeFS.mkdir(NodePath.dirname(outFile), { recursive: true });
    await NodeFS.writeFile(outFile, source);
    return source;
  } finally {
    await NodeFS.rm(outDir, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1];
if (invokedPath && NodePath.resolve(invokedPath) === NodeURL.fileURLToPath(import.meta.url)) {
  const outFile = NodePath.resolve(process.argv[2] ?? NodePath.join(packageRoot, "dist/sdk.d.ts"));
  const source = await emitSdkDts(outFile);
  console.log(`Wrote ${outFile} (${source.length} characters)`);
}

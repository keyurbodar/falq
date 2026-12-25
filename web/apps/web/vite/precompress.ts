import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import type { Plugin } from "vite-plus";

const COMPRESSIBLE = /\.(?:m?js|css|svg|wasm|json|woff2|html)$/;
const MIN_BYTES = 1024;

/** Writes `.br` and `.gz` siblings into the build output, so the server never compresses at request time. */
export function precompressPlugin(): Plugin {
  let outDir = "";
  let failed = false;
  return {
    name: "falq:precompress",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      outDir = NodePath.resolve(config.root, config.build.outDir);
    },
    buildEnd(error) {
      failed = error !== undefined;
    },
    closeBundle: {
      order: "post",
      sequential: true,
      handler() {
        if (failed || !NodeFS.existsSync(outDir)) return;
        const total = { files: 0, raw: 0, br: 0, gz: 0 };
        for (const entry of NodeFS.readdirSync(outDir, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile() || !COMPRESSIBLE.test(entry.name)) continue;
          // Build metadata the server reads itself, never a served asset.
          if (NodePath.basename(entry.parentPath) === ".vite") continue;
          const file = NodePath.join(entry.parentPath, entry.name);
          const source = NodeFS.readFileSync(file);
          if (source.length <= MIN_BYTES) continue;
          const br = NodeZlib.brotliCompressSync(source, {
            params: {
              [NodeZlib.constants.BROTLI_PARAM_QUALITY]: 9,
              [NodeZlib.constants.BROTLI_PARAM_SIZE_HINT]: source.length,
            },
          });
          const gz = NodeZlib.gzipSync(source, { level: 9 });
          NodeFS.writeFileSync(`${file}.br`, br);
          NodeFS.writeFileSync(`${file}.gz`, gz);
          total.files += 1;
          total.raw += source.length;
          total.br += br.length;
          total.gz += gz.length;
        }
        const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(2)} MB`;
        this.info(
          `precompressed ${total.files} files: ${mb(total.raw)} raw, ${mb(total.br)} br, ${mb(total.gz)} gz`,
        );
      },
    },
  };
}

import { describe, expect, it } from "vite-plus/test";

import { countLineBreaks, downloadText, type Downloaded } from "./fullFileText";
import { RENDERED_MAX_LINES } from "./largeTextProtocol";

const encoder = new TextEncoder();

async function downloadChunks(chunks: ReadonlyArray<Uint8Array>): Promise<Downloaded> {
  const fetchImpl: typeof fetch = () =>
    Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(chunk.slice());
            }
            controller.close();
          },
        }),
      ),
    );
  let last: Downloaded | undefined;
  for await (const snapshot of downloadText("http://localhost/assets/file.ts", { fetchImpl })) {
    last = snapshot;
  }
  if (!last) throw new Error("Expected at least one downloaded snapshot");
  return last;
}

const download = (file: Uint8Array) => downloadChunks([file]);

describe("downloadText", () => {
  it("stops at the first text past the lines the main thread can lay out", async () => {
    const file = await download(encoder.encode("\n".repeat(RENDERED_MAX_LINES + 10)));
    expect(file.lines).toBeGreaterThan(RENDERED_MAX_LINES);
  });

  it("reads GBK split across chunks whole, and other text that is not UTF-8 as before", async () => {
    const read = (...chunks: Array<ArrayLike<number>>) =>
      downloadChunks(chunks.map((chunk) => Uint8Array.from(chunk)));
    expect((await read([0x41, 0xd6], [0xd0, 0xce, 0xc4, 0x0a])).text).toBe("A中文\n");
    expect((await read([0x63, 0x61, 0x66, 0xe9, 0x20, 0x78])).text).toBe("caf\uFFFD x");
  });
});

describe("countLineBreaks", () => {
  it("counts a CRLF split across chunks once", () => {
    expect(countLineBreaks("a\r") + countLineBreaks("\nb\nc", true)).toBe(2);
    expect(countLineBreaks("a\r\nb\rc\n")).toBe(3);
  });
});

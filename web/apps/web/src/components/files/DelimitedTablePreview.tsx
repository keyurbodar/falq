import { makeFalqClient } from "@t3tools/client-runtime/falq";
import * as Effect from "effect/Effect";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";

import { readPrimaryBearerToken } from "~/environments/primary/accessKey";
import { readPrimaryEnvironmentTarget } from "~/environments/primary/target";
import { FileSurfaceLoading } from "./fileSurfaceChrome";
import { PREVIEW_PAGE_ROWS } from "./largeTextProtocol";
import VirtualTablePreview from "./VirtualTablePreview";

const LargeTextViewer = lazy(() => import("./LargeTextViewer"));

interface ServerCsvState {
  readonly headers: ReadonlyArray<string>;
  readonly totalRows: number;
  readonly columns: number;
  readonly pages: ReadonlyMap<number, ReadonlyArray<ReadonlyArray<string>>>;
}

export function DelimitedTablePreview(props: {
  readonly name: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly delimiter: "," | "\t";
  readonly projectId?: string | null | undefined;
  readonly relativePath?: string | undefined;
}) {
  const [serverCsv, setServerCsv] = useState<ServerCsvState | null>(null);
  const [serverFailed, setServerFailed] = useState(false);
  const inflightPagesRef = useRef(new Set<number>());

  const canUseServerCsv =
    props.truncated &&
    !serverFailed &&
    typeof props.projectId === "string" &&
    props.projectId !== "" &&
    typeof props.relativePath === "string" &&
    props.relativePath !== "";

  const fetchServerPage = useCallback(
    async (page: number, projectId: string, relativePath: string, signal?: AbortSignal) => {
      if (inflightPagesRef.current.has(page)) return;
      const httpBaseUrl = readPrimaryEnvironmentTarget()?.target.httpBaseUrl ?? null;
      if (httpBaseUrl === null || httpBaseUrl === "") {
        setServerFailed(true);
        return;
      }
      inflightPagesRef.current.add(page);
      try {
        const token = await readPrimaryBearerToken();
        const client = makeFalqClient({ httpBaseUrl, token });
        const reply = await Effect.runPromise(
          client.workspaceCsvPreview(
            projectId,
            relativePath,
            page * PREVIEW_PAGE_ROWS,
            PREVIEW_PAGE_ROWS,
          ),
        );
        if (signal?.aborted) return;
        if (!reply.ok) {
          if (page === 0) setServerFailed(true);
          return;
        }
        setServerCsv((prev) => {
          const pages = new Map(prev?.pages ?? []);
          pages.set(page, reply.rows);
          const headers = prev?.headers.length ? prev.headers : reply.headers;
          const widest = Math.max(
            prev?.columns ?? 1,
            headers.length,
            ...reply.rows.map((r) => r.length),
          );
          return {
            headers,
            totalRows: Math.max(prev?.totalRows ?? 0, reply.total_rows, reply.offset + reply.rows.length),
            columns: widest,
            pages,
          };
        });
      } catch {
        if (!signal?.aborted && page === 0) setServerFailed(true);
      } finally {
        inflightPagesRef.current.delete(page);
      }
    },
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch initial Blood server CSV preview page for large truncated workspace CSVs.
  useEffect(() => {
    if (!canUseServerCsv || !props.projectId || !props.relativePath) return;
    const controller = new AbortController();
    void fetchServerPage(0, props.projectId, props.relativePath, controller.signal);
    return () => {
      controller.abort();
      inflightPagesRef.current.clear();
    };
  }, [canUseServerCsv, props.projectId, props.relativePath, fetchServerPage]);

  if (serverCsv !== null && props.projectId && props.relativePath) {
    const projectId = props.projectId;
    const relativePath = props.relativePath;
    return (
      <VirtualTablePreview
        name={props.name}
        count={serverCsv.totalRows}
        columns={serverCsv.columns}
        header={serverCsv.headers.length > 0 ? serverCsv.headers : undefined}
        getRows={(page) => serverCsv.pages.get(page)}
        loadPage={(page) => {
          if (!serverCsv.pages.has(page)) {
            void fetchServerPage(page, projectId, relativePath);
          }
        }}
      />
    );
  }

  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <LargeTextViewer key={props.name} {...props} />
    </Suspense>
  );
}

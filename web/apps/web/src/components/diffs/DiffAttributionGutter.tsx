import {
  type AttributionLineRange,
  type FalqClient,
  makeFalqClient,
} from "@falq/client-runtime/falq";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { BotIcon, UserIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { resolveFalqEnvironmentTarget } from "~/state/falqClient";

export interface DiffAttributionGutterProps {
  readonly threadId?: string;
  readonly filePath?: string;
  readonly cwd?: string;
  readonly environmentId?: EnvironmentId | null;
  readonly client?: FalqClient;
  readonly ranges?: ReadonlyArray<AttributionLineRange>;
  readonly className?: string;
}

export function DiffAttributionGutter({
  threadId,
  filePath,
  cwd,
  environmentId,
  client: injectedClient,
  ranges: initialRanges,
  className = "",
}: DiffAttributionGutterProps) {
  const [ranges, setRanges] = useState<ReadonlyArray<AttributionLineRange>>(initialRanges ?? []);

  useEffect(() => {
    if (initialRanges) {
      setRanges(initialRanges);
      return;
    }
    if (!threadId && !filePath && !cwd) return;
    let cancelled = false;
    void (async () => {
      try {
        const client =
          injectedClient ??
          (await (async () => {
            const target = await resolveFalqEnvironmentTarget(environmentId);
            return target ? makeFalqClient(target) : null;
          })());
        if (!client || cancelled) return;
        const res = await Effect.runPromise(
          client.reviewAttributionGet({
            ...(threadId ? { thread_id: threadId } : {}),
            ...(filePath ? { file_path: filePath } : {}),
            ...(cwd ? { cwd } : {}),
          }),
        );
        if (cancelled) return;
        const rawRanges = res.ranges ?? res.attributions;
        if (Array.isArray(rawRanges)) {
          setRanges(rawRanges as AttributionLineRange[]);
        }
      } catch {
        // Quietly hide attribution gutter when backend has no attribution data
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [threadId, filePath, cwd, environmentId, injectedClient, initialRanges]);

  const stats = useMemo(() => {
    let aiLines = 0;
    let humanLines = 0;
    let mixedLines = 0;
    for (const r of ranges) {
      const count = Math.max(1, r.end_line - r.start_line + 1);
      if (r.origin === "ai") aiLines += count;
      else if (r.origin === "mixed") mixedLines += count;
      else humanLines += count;
    }
    const total = aiLines + humanLines + mixedLines;
    const aiPct = total > 0 ? Math.round((aiLines / total) * 100) : 0;
    const humanPct = total > 0 ? Math.round((humanLines / total) * 100) : 0;
    return { aiLines, humanLines, mixedLines, total, aiPct, humanPct };
  }, [ranges]);

  if (stats.total === 0) return null;

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/15 px-3 py-1 text-[11px] text-muted-foreground ${className}`}
      aria-label="AI vs Human line attribution"
    >
      <div className="flex items-center gap-3">
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-1 rounded-full bg-violet-400" />
          <BotIcon className="h-3 w-3 text-violet-400" />
          <span>
            AI {stats.aiLines}L ({stats.aiPct}%)
          </span>
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-1 rounded-full bg-emerald-400" />
          <UserIcon className="h-3 w-3 text-emerald-400" />
          <span>
            Human {stats.humanLines}L ({stats.humanPct}%)
          </span>
        </span>
        {stats.mixedLines > 0 && (
          <span className="inline-flex items-center gap-1">
            <span className="h-2.5 w-1 rounded-full bg-amber-400" />
            <span>Mixed {stats.mixedLines}L</span>
          </span>
        )}
      </div>
      {/* Mini proportional gutter bar */}
      <div className="flex h-1.5 w-28 overflow-hidden rounded-full bg-muted">
        {stats.aiLines > 0 && (
          <div
            className="h-full bg-violet-400"
            style={{ width: `${(stats.aiLines / stats.total) * 100}%` }}
            title={`AI-written: ${stats.aiLines} lines`}
          />
        )}
        {stats.mixedLines > 0 && (
          <div
            className="h-full bg-amber-400"
            style={{ width: `${(stats.mixedLines / stats.total) * 100}%` }}
            title={`Mixed: ${stats.mixedLines} lines`}
          />
        )}
        {stats.humanLines > 0 && (
          <div
            className="h-full bg-emerald-400"
            style={{ width: `${(stats.humanLines / stats.total) * 100}%` }}
            title={`Human-written: ${stats.humanLines} lines`}
          />
        )}
      </div>
    </div>
  );
}

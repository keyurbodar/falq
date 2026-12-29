import {
  type FalqClient,
  makeFalqClient,
  type WorktreePortEntry,
} from "@falq/client-runtime/falq";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { ExternalLinkIcon, RadioIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { resolveFalqEnvironmentTarget } from "~/state/falqClient";

export interface WorktreePortBadgesProps {
  readonly cwd?: string;
  readonly worktreePath?: string;
  readonly projectId?: string;
  readonly environmentId?: EnvironmentId | null;
  readonly client?: FalqClient;
  readonly ports?: ReadonlyArray<WorktreePortEntry>;
  readonly onOpenPort?: (url: string, entry: WorktreePortEntry) => void;
  readonly className?: string;
}

export function WorktreePortBadges({
  cwd,
  worktreePath,
  projectId,
  environmentId,
  client: injectedClient,
  ports: initialPorts,
  onOpenPort,
  className = "",
}: WorktreePortBadgesProps) {
  const [ports, setPorts] = useState<ReadonlyArray<WorktreePortEntry>>(initialPorts ?? []);

  useEffect(() => {
    if (initialPorts) {
      setPorts(initialPorts);
      return;
    }
    if (!cwd && !worktreePath && !projectId) return;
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
          client.worktreePortsList({
            ...(cwd ? { cwd } : {}),
            ...(worktreePath ? { worktree_path: worktreePath } : {}),
            ...(projectId ? { project_id: projectId } : {}),
          }),
        );
        if (!cancelled && Array.isArray(res.ports)) {
          setPorts(res.ports as WorktreePortEntry[]);
        }
      } catch {
        // Quietly hide when port discovery is unavailable
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cwd, worktreePath, projectId, environmentId, injectedClient, initialPorts]);

  if (ports.length === 0) return null;

  return (
    <div className={`flex flex-wrap items-center gap-1.5 ${className}`}>
      {ports.map((entry) => {
        const url =
          entry.url ||
          `${entry.protocol === "https" ? "https" : "http"}://${entry.host || "localhost"}:${entry.port}`;
        return (
          <a
            key={`${entry.host ?? "localhost"}:${entry.port}`}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (onOpenPort) {
                e.preventDefault();
                onOpenPort(url, entry);
              }
            }}
            className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300 transition-colors hover:bg-emerald-500/20"
            title={`${entry.process ?? "Server"} listening on ${url}`}
          >
            <RadioIcon className="h-2.5 w-2.5 animate-pulse" />
            <span>:{entry.port}</span>
            {entry.label || entry.process ? (
              <span className="font-sans text-[10px] opacity-80">
                {entry.label ?? entry.process}
              </span>
            ) : null}
            <ExternalLinkIcon className="h-2.5 w-2.5 opacity-70" />
          </a>
        );
      })}
    </div>
  );
}

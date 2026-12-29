import {
  type FalqClient,
  makeFalqClient,
  type SessionSearchHit,
} from "@falq/client-runtime/falq";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  GitBranchIcon,
  SearchIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { resolveFalqEnvironmentTarget } from "~/state/falqClient";

export interface SessionSearchModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly environmentId?: EnvironmentId | null;
  readonly client?: FalqClient;
  readonly onJumpToThread?: (hit: SessionSearchHit) => void;
}

export function SessionSearchModal({
  open,
  onClose,
  environmentId,
  client: injectedClient,
  onJumpToThread,
}: SessionSearchModalProps) {
  const [query, setQuery] = useState("");
  const [harness, setHarness] = useState("");
  const [projectId, setProjectId] = useState("");
  const [branch, setBranch] = useState("");
  const [hits, setHits] = useState<ReadonlyArray<SessionSearchHit>>([]);
  const [loading, setLoading] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runSearch = useCallback(async () => {
    const q = query.trim();
    if (!q) {
      setHits([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const client =
        injectedClient ??
        (await (async () => {
          const target = await resolveFalqEnvironmentTarget(environmentId);
          return target ? makeFalqClient(target) : null;
        })());
      if (!client) {
        setError("No active Falq connection.");
        return;
      }
      const res = await Effect.runPromise(
        client.searchSessions({
          q,
          ...(harness.trim() ? { harness: harness.trim() } : {}),
          ...(projectId.trim() ? { project_id: projectId.trim() } : {}),
          ...(branch.trim() ? { branch: branch.trim() } : {}),
          limit: 50,
        }),
      );
      const rawHits = res.hits ?? res.sessions ?? res.results;
      setHits(Array.isArray(rawHits) ? (rawHits as SessionSearchHit[]) : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Session search failed.");
    } finally {
      setLoading(false);
    }
  }, [query, harness, projectId, branch, injectedClient, environmentId]);

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      void runSearch();
    }, 200);
    return () => clearTimeout(timer);
  }, [open, runSearch]);

  const handleCopyPrompt = (hit: SessionSearchHit) => {
    void navigator.clipboard?.writeText(hit.first_prompt || hit.snippet || "");
    setCopiedId(hit.thread_id);
    setTimeout(() => setCopiedId((prev) => (prev === hit.thread_id ? null : prev)), 1500);
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 p-4 pt-16"
      role="dialog"
      aria-modal="true"
      aria-label="Cross-Host Session Search"
    >
      <div className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
        {/* Search Header */}
        <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
          <SearchIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search sessions across all hosts..."
            className="w-full bg-transparent text-sm text-foreground outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label="Close"
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>

        {/* Filter Bar */}
        <div className="grid grid-cols-3 gap-2 border-b border-border bg-muted/20 px-3.5 py-2 text-xs">
          <input
            type="text"
            value={harness}
            onChange={(e) => setHarness(e.target.value)}
            placeholder="Harness (e.g. claude, codex)"
            className="rounded border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-primary"
          />
          <input
            type="text"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            placeholder="Project ID / name"
            className="rounded border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-primary"
          />
          <input
            type="text"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder="Branch filter"
            className="rounded border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-primary"
          />
        </div>

        {/* Results */}
        <div className="flex-1 overflow-y-auto p-3">
          {error && (
            <div className="mb-2 rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}

          {loading ? (
            <div className="py-8 text-center text-xs text-muted-foreground">Searching sessions...</div>
          ) : hits.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              {query.trim()
                ? "No matching sessions found."
                : "Type a query to search threads across connected hosts."}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {hits.map((hit) => {
                const isExpanded = expandedId === hit.thread_id;
                const isCopied = copiedId === hit.thread_id;
                return (
                  <div
                    key={hit.thread_id}
                    className="rounded-lg border border-border bg-background p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setExpandedId(isExpanded ? null : hit.thread_id)}
                        className="flex min-w-0 flex-1 items-start gap-1.5 text-left"
                      >
                        {isExpanded ? (
                          <ChevronDownIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        ) : (
                          <ChevronRightIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-foreground">
                            {hit.title || hit.thread_id}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
                            {hit.harness && (
                              <span className="rounded bg-muted px-1.5 py-0.5">{hit.harness}</span>
                            )}
                            {hit.project_name && <span>{hit.project_name}</span>}
                            {hit.branch && (
                              <span className="inline-flex items-center gap-0.5 font-mono">
                                <GitBranchIcon className="h-2.5 w-2.5" />
                                {hit.branch}
                              </span>
                            )}
                            {(hit.host_label || hit.host_id) && (
                              <span className="inline-flex items-center gap-0.5">
                                <ServerIcon className="h-2.5 w-2.5" />
                                {hit.host_label ?? hit.host_id}
                              </span>
                            )}
                          </div>
                        </div>
                      </button>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleCopyPrompt(hit)}
                          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-[11px] text-foreground hover:bg-muted"
                          title="Copy first prompt"
                        >
                          {isCopied ? (
                            <CheckIcon className="h-3 w-3 text-emerald-400" />
                          ) : (
                            <CopyIcon className="h-3 w-3" />
                          )}
                          {isCopied ? "Copied" : "Copy"}
                        </button>
                        {onJumpToThread && (
                          <button
                            type="button"
                            onClick={() => {
                              onJumpToThread(hit);
                              onClose();
                            }}
                            className="inline-flex items-center gap-1 rounded bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-90"
                          >
                            Jump
                            <ArrowUpRightIcon className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    {isExpanded ? (
                      <pre className="mt-2 max-h-60 overflow-y-auto whitespace-pre-wrap rounded border border-border bg-card p-2.5 font-mono text-[11px] text-foreground">
                        {hit.first_prompt || hit.snippet || "(empty prompt)"}
                      </pre>
                    ) : (
                      (hit.snippet || hit.first_prompt) && (
                        <p className="mt-1.5 line-clamp-2 pl-5 text-[11px] text-muted-foreground">
                          {hit.snippet || hit.first_prompt}
                        </p>
                      )
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

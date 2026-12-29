import { CheckIcon, GitMergeIcon } from "lucide-react";
import { useMemo, useState } from "react";

export interface MergeConflictHunk {
  readonly id: string;
  readonly currentLabel: string;
  readonly incomingLabel: string;
  readonly current: string;
  readonly base?: string;
  readonly incoming: string;
}

type Segment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "conflict"; readonly hunk: MergeConflictHunk };

/** Parses standard 2-way and 3-way (`|||||||`) git conflict markers into segments. */
export function parseMergeConflicts(source: string): ReadonlyArray<Segment> {
  const lines = source.split("\n");
  const segments: Array<Segment> = [];
  let textBuf: Array<string> = [];
  let idx = 0;
  let hunkCounter = 0;

  const flushText = () => {
    if (textBuf.length > 0) {
      segments.push({ kind: "text", text: textBuf.join("\n") });
      textBuf = [];
    }
  };

  while (idx < lines.length) {
    const line = lines[idx]!;
    if (line.startsWith("<<<<<<<")) {
      const currentLabel = line.slice(7).trim() || "Current";
      const currentLines: Array<string> = [];
      const baseLines: Array<string> = [];
      const incomingLines: Array<string> = [];
      let state: "current" | "base" | "incoming" = "current";
      let incomingLabel = "Incoming";
      let closed = false;
      let j = idx + 1;
      for (; j < lines.length; j += 1) {
        const l = lines[j]!;
        if (l.startsWith("|||||||") && state === "current") {
          state = "base";
        } else if (l.startsWith("=======") && (state === "current" || state === "base")) {
          state = "incoming";
        } else if (l.startsWith(">>>>>>>") && state === "incoming") {
          incomingLabel = l.slice(7).trim() || "Incoming";
          closed = true;
          break;
        } else if (state === "current") {
          currentLines.push(l);
        } else if (state === "base") {
          baseLines.push(l);
        } else {
          incomingLines.push(l);
        }
      }
      if (closed) {
        flushText();
        hunkCounter += 1;
        segments.push({
          kind: "conflict",
          hunk: {
            id: `conflict-${hunkCounter}`,
            currentLabel,
            incomingLabel,
            current: currentLines.join("\n"),
            ...(baseLines.length > 0 ? { base: baseLines.join("\n") } : {}),
            incoming: incomingLines.join("\n"),
          },
        });
        idx = j + 1;
        continue;
      }
    }
    textBuf.push(line);
    idx += 1;
  }
  flushText();
  return segments;
}

export interface MergeConflictResolverProps {
  readonly filePath: string;
  readonly content: string;
  readonly onResolve: (resolvedContent: string) => void | Promise<void>;
  readonly className?: string;
}

export function MergeConflictResolver({
  filePath,
  content,
  onResolve,
  className = "",
}: MergeConflictResolverProps) {
  const segments = useMemo(() => parseMergeConflicts(content), [content]);
  const conflicts = useMemo(
    () => segments.filter((s): s is Extract<Segment, { kind: "conflict" }> => s.kind === "conflict"),
    [segments],
  );
  const [resolutions, setResolutions] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);

  const resolvedCount = conflicts.filter((c) => c.hunk.id in resolutions).length;
  const allResolved = conflicts.length > 0 && resolvedCount === conflicts.length;

  const setChoice = (id: string, value: string) => {
    setResolutions((prev) => ({ ...prev, [id]: value }));
  };

  const buildResolvedDocument = () =>
    segments
      .map((seg) => (seg.kind === "text" ? seg.text : (resolutions[seg.hunk.id] ?? seg.hunk.current)))
      .join("\n");

  return (
    <div className={`flex flex-col gap-3 rounded-lg border border-border bg-card p-3 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <div className="flex items-center gap-2">
          <GitMergeIcon className="h-4 w-4 text-amber-400" />
          <div>
            <div className="font-mono text-xs font-semibold text-foreground">{filePath}</div>
            <div className="text-[11px] text-muted-foreground">
              {resolvedCount} of {conflicts.length} conflicts resolved
            </div>
          </div>
        </div>
        <button
          type="button"
          disabled={!allResolved}
          onClick={() => void onResolve(buildResolvedDocument())}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
        >
          <CheckIcon className="h-3.5 w-3.5" />
          Apply Resolved File
        </button>
      </div>

      {conflicts.length === 0 ? (
        <div className="py-4 text-center text-xs text-muted-foreground">
          No merge conflict markers found in this file.
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {conflicts.map(({ hunk }, index) => {
            const resolvedValue = resolutions[hunk.id];
            const isResolved = resolvedValue !== undefined;
            const isEditing = editingId === hunk.id;
            return (
              <div
                key={hunk.id}
                className={`rounded-md border p-2.5 ${
                  isResolved ? "border-emerald-500/40 bg-emerald-500/5" : "border-border bg-background"
                }`}
              >
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    Conflict #{index + 1}
                    {isResolved && (
                      <span className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-400">
                        Resolved
                      </span>
                    )}
                  </span>
                  <div className="flex flex-wrap items-center gap-1 text-[11px]">
                    <button
                      type="button"
                      onClick={() => {
                        setChoice(hunk.id, hunk.current);
                        setEditingId(null);
                      }}
                      className="rounded border border-border bg-card px-2 py-0.5 text-foreground hover:bg-muted"
                    >
                      Accept Current
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setChoice(hunk.id, hunk.incoming);
                        setEditingId(null);
                      }}
                      className="rounded border border-border bg-card px-2 py-0.5 text-foreground hover:bg-muted"
                    >
                      Accept Incoming
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setChoice(hunk.id, `${hunk.current}\n${hunk.incoming}`);
                        setEditingId(null);
                      }}
                      className="rounded border border-border bg-card px-2 py-0.5 text-foreground hover:bg-muted"
                    >
                      Accept Both
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (!(hunk.id in resolutions)) setChoice(hunk.id, hunk.current);
                        setEditingId(isEditing ? null : hunk.id);
                      }}
                      className="rounded border border-primary/40 bg-primary/10 px-2 py-0.5 text-primary hover:bg-primary/20"
                    >
                      {isEditing ? "Done Editing" : "Edit Result"}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                  <div className="overflow-hidden rounded border border-sky-500/30">
                    <div className="bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] text-sky-300">
                      Current ({hunk.currentLabel})
                    </div>
                    <pre className="overflow-x-auto p-2 font-mono text-[11px] text-foreground">
                      {hunk.current || "(empty)"}
                    </pre>
                  </div>
                  <div className="overflow-hidden rounded border border-emerald-500/30">
                    <div className="bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] text-emerald-300">
                      Incoming ({hunk.incomingLabel})
                    </div>
                    <pre className="overflow-x-auto p-2 font-mono text-[11px] text-foreground">
                      {hunk.incoming || "(empty)"}
                    </pre>
                  </div>
                </div>

                {hunk.base !== undefined && (
                  <div className="mt-2 overflow-hidden rounded border border-border">
                    <div className="bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                      Base (Common Ancestor)
                    </div>
                    <pre className="overflow-x-auto p-2 font-mono text-[11px] text-muted-foreground">
                      {hunk.base}
                    </pre>
                  </div>
                )}

                {isEditing && (
                  <div className="mt-2">
                    <div className="mb-1 text-[10px] font-medium text-muted-foreground">
                      Custom Resolved Result
                    </div>
                    <textarea
                      rows={4}
                      value={resolvedValue ?? ""}
                      onChange={(e) => setChoice(hunk.id, e.target.value)}
                      className="w-full rounded border border-primary bg-card p-2 font-mono text-[11px] text-foreground outline-none"
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

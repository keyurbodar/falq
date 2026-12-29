import { useState, type ReactElement } from "react";

import type { ResearchSession, WorkspaceMode } from "../../shared/types.ts";

export interface ResearchPaneProps {
  readonly session: ResearchSession | null;
  readonly busy: boolean;
  readonly onSubmitPrompt: (prompt: string, mode: WorkspaceMode) => Promise<void>;
}

export function ResearchPane(props: ResearchPaneProps): ReactElement {
  const { session, busy, onSubmitPrompt } = props;
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<WorkspaceMode>("deep_research");

  const handleSubmit = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || busy) return;
    setPrompt("");
    await onSubmitPrompt(trimmed, mode);
  };

  return (
    <section
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "16px",
        padding: "20px",
        minHeight: "100%",
        backgroundColor: "#090A0D",
        color: "#F8FAFC",
      }}
    >
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700 }}>
            {session?.topic ?? "Grok Workspace"}
          </h1>
          <p style={{ margin: "4px 0 0", fontSize: "13px", color: "#8E98AC" }}>
            Dual-surface research & voice workspace
          </p>
        </div>
        <div style={{ display: "flex", gap: "8px" }}>
          {(["chat", "deep_research"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              style={{
                padding: "8px 14px",
                borderRadius: "9999px",
                border: "1px solid rgba(255,255,255,0.14)",
                backgroundColor: mode === m ? "#E2E8F0" : "#181C26",
                color: mode === m ? "#090A0D" : "#F8FAFC",
                cursor: "pointer",
                fontWeight: 600,
              }}
            >
              {m === "deep_research" ? "Deep Research" : "Fast Chat"}
            </button>
          ))}
        </div>
      </header>

      {session && session.sources.length > 0 ? (
        <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
          {session.sources.map((src) => (
            <div
              key={src.url}
              style={{
                flex: "1 1 220px",
                padding: "12px",
                borderRadius: "12px",
                backgroundColor: "#11131A",
                border: "1px solid rgba(255,255,255,0.1)",
              }}
            >
              <div style={{ fontWeight: 600, fontSize: "14px" }}>{src.title}</div>
              <div style={{ fontSize: "12px", color: "#8E98AC", marginTop: "4px" }}>
                {src.snippet}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div style={{ display: "flex", flexDirection: "column", gap: "10px", flex: 1 }}>
        {(session?.messages ?? []).map((msg) => (
          <article
            key={msg.id}
            style={{
              padding: "12px 14px",
              borderRadius: "12px",
              backgroundColor: msg.role === "user" ? "#181C26" : "#11131A",
              border: "1px solid rgba(255,255,255,0.08)",
            }}
          >
            <div style={{ fontSize: "11px", textTransform: "uppercase", color: "#38BDF8" }}>
              {msg.role}
            </div>
            <div style={{ marginTop: "4px", fontSize: "14px", lineHeight: 1.5 }}>{msg.text}</div>
          </article>
        ))}
      </div>

      <div style={{ display: "flex", gap: "10px" }}>
        <input
          type="text"
          value={prompt}
          placeholder="Ask Grok Workspace to research or synthesize..."
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              void handleSubmit();
            }
          }}
          style={{
            flex: 1,
            padding: "12px 14px",
            borderRadius: "12px",
            border: "1px solid rgba(255,255,255,0.14)",
            backgroundColor: "#11131A",
            color: "#F8FAFC",
          }}
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void handleSubmit();
          }}
          style={{
            padding: "12px 20px",
            borderRadius: "12px",
            border: "none",
            backgroundColor: "#E2E8F0",
            color: "#090A0D",
            fontWeight: 600,
            cursor: busy ? "not-allowed" : "pointer",
          }}
        >
          {busy ? "Running..." : "Send"}
        </button>
      </div>
    </section>
  );
}

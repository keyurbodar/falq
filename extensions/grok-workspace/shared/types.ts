export type WorkspaceMode = "chat" | "deep_research" | "voice";

export interface ResearchSource {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface WorkspaceMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly created_at: number;
}

export interface ResearchSession {
  readonly id: string;
  readonly topic: string;
  readonly mode: WorkspaceMode;
  readonly sources: readonly ResearchSource[];
  readonly messages: readonly WorkspaceMessage[];
  readonly updated_at: number;
}

export interface WorkspaceListReply {
  readonly ok: boolean;
  readonly sessions: readonly ResearchSession[];
}

export interface WorkspaceAskReply {
  readonly ok: boolean;
  readonly session?: ResearchSession;
  readonly sessions?: readonly ResearchSession[];
  readonly error?: string;
}

import type { AccessProfile } from "./access-profiles.ts";
import type { EffortLevel, PermissionMode } from "../protocol.ts";

export interface TurnInput {
  text: string;
  images: Array<{ path: string; mime: string }>;
  /**
   * Other attached files. The text refers to them as ⟪file:N⟫; the host puts in
   * the path on its own disk before the runtime sees the text.
   */
  files?: Array<{ path: string; name: string; mime: string }>;
}

/** Replaces ⟪file:N⟫ markers with the local paths of the attached files. */
export function withFilePaths(input: TurnInput): TurnInput {
  const files = input.files ?? [];
  if (files.length === 0) return input;
  return { ...input, text: input.text.replace(/⟪file:(\d+)⟫/g, (marker, i) => files[Number(i)]?.path ?? marker) };
}

export type RuntimeEvent =
  | { type: "turn_started" }
  | { type: "text_delta"; delta: string }
  /** A new text block starts (e.g. after a tool call). */
  | { type: "text_break" }
  | { type: "tool_started"; id: string; name: string; summary: string }
  | { type: "tool_finished"; id: string; ok: boolean; output?: string }
  | { type: "turn_completed"; status: "completed" | "interrupted" | "failed"; error?: string; errorCode?: string }
  | { type: "session_id"; id: string }
  | { type: "model"; model: string }
  | { type: "closed"; error?: string };

export interface ApprovalRequest {
  id: string;
  tool: string;
  /** Name to store for "Always allow", if the runtime supports it. */
  rememberAs?: string;
  summary: string;
  detail?: string;
}

export interface RuntimeSessionOptions {
  folder: string;
  /** Further folders the session may read and write without asking (the agent's workspace). */
  extraFolders?: string[];
  systemPrompt: string;
  model: string | null;
  effort: EffortLevel | null;
  permissionMode: PermissionMode;
  /** Tools allowed without asking; read on every request so changes apply at once. */
  allowedTools: () => string[];
  /** The hub's MCP server for this agent and project (memory, projects, search). */
  hubMcpUrl: string;
  /** false = folder not trusted: no project settings, hooks or MCP servers (concept 3.17). */
  trusted?: boolean;
  /** Runtime-native id of a session to resume. */
  resumeId: string | null;
  /** How the runtime is paid for; null/absent = the subscription login (concept 3.3). */
  access?: AccessProfile | null;
  executable: string;
  /** PATH for child processes (login shell PATH). */
  path: string;
  onEvent: (event: RuntimeEvent) => void;
  /** "always" means: allowed, and the runtime may keep allowing it this session. */
  requestApproval: (request: ApprovalRequest, signal: AbortSignal) => Promise<"allow" | "deny" | "always">;
}

export interface RuntimeSession {
  /** Starts a new turn. Only call while no turn is running. */
  startTurn(input: TurnInput): Promise<void>;
  /** Adds input to the running turn. Resolves false if the runtime cannot. */
  steer(input: TurnInput): Promise<boolean>;
  interrupt(): Promise<void>;
  setModel(model: string | null): Promise<void>;
  setEffort(effort: EffortLevel | null): Promise<void>;
  close(): Promise<void>;
}

export function summarizeToolInput(name: string, input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const value = input as Record<string, unknown>;
  const pick =
    value.command ?? value.file_path ?? value.path ?? value.pattern ?? value.url ?? value.query ??
    value.description ?? value.prompt;
  const text = typeof pick === "string" ? pick : Array.isArray(pick) ? pick.join(" ") : JSON.stringify(value);
  return text.replace(/\s+/g, " ").slice(0, 200);
}

export function truncate(text: string, max = 2000): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

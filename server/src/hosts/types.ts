import type { EffortLevel, PermissionMode, RuntimeInfo, RuntimeKind } from "../protocol.ts";
import type { ApprovalRequest, RuntimeEvent, RuntimeSession } from "../runtime/types.ts";
import type { AccessProfile } from "../runtime/access-profiles.ts";
import type { PermissionState } from "../permissions.ts";
import type { PreparedWorkspace, RuntimeSessionRef } from "../workspace.ts";
import type { PortShare } from "../port-share.ts";

/** Files that make a CLI run code from a folder (hooks, MCP servers, settings). */
export const PROJECT_CONFIG = [".claude/settings.json", ".claude/settings.local.json", ".mcp.json", ".codex/config.toml", ".gemini/settings.json"];
/** Rule files the CLIs read from a folder. */
export const RULE_FILES = ["CLAUDE.md", ".claude/CLAUDE.md", "AGENTS.md", "GEMINI.md"];

/** What a folder on a host contains, for the trust question (concept 3.17). */
export interface FolderInfo {
  /** PROJECT_CONFIG files present. */
  config: string[];
  /** RULE_FILES present, with their (capped) content. */
  rules: Array<{ file: string; content: string }>;
}

/** Everything a host needs to start a runtime session. Decided by the hub. */
export interface SessionSpec {
  runtime: RuntimeKind;
  folder: string;
  /** Further folders the session may read and write without asking (the agent's workspace). */
  extraFolders?: string[];
  systemPrompt: string;
  model: string | null;
  effort: EffortLevel | null;
  permissionMode: PermissionMode;
  trusted: boolean;
  resumeId: string | null;
  hubMcpUrl: string;
  /** How the runtime is paid for; null = the CLI's subscription login. Secrets are Keychain references only. */
  access?: AccessProfile | null;
}

export interface SessionCallbacks {
  onEvent: (event: RuntimeEvent) => void;
  requestApproval: (request: ApprovalRequest, signal: AbortSignal) => Promise<"allow" | "deny" | "always">;
  /** Tools allowed without asking; read on every request so changes apply at once. */
  allowedTools: () => string[];
}

/**
 * A machine that runs agents (concept 3.1). The hub talks to every host,
 * including its own, only through this interface.
 */
export interface Host {
  readonly id: string;
  /** Runs inside the hub process. */
  readonly local: boolean;
  online(): boolean;
  runtimes(): RuntimeInfo[];
  /** Root of the agent's workspace on this host (created if missing). */
  workspaceFor(agentId: string): Promise<string>;
  /** Creates the workspace layout and the project's folder in it; lists the files for the context. */
  prepareWorkspace(agentId: string, projectDir: string): Promise<PreparedWorkspace>;
  /** Deletes one project's folder in the workspace, or (projectDir null) the whole workspace. */
  deleteWorkspace(agentId: string, projectDir: string | null): Promise<void>;
  /** The workspace as tar.gz (backup, moving the agent); null when empty. */
  archiveWorkspace(agentId: string): Promise<Buffer | null>;
  /** Unpacks a workspace archive; existing files are kept. */
  restoreWorkspace(agentId: string, data: Buffer): Promise<void>;
  /** Moves a project's linked folder to the Trash (macOS) or deletes it; refuses non-project folders. */
  deleteProjectFolder(folder: string): Promise<void>;
  /** Deletes the CLIs' own transcripts of these sessions on this host. */
  deleteRuntimeSessions(sessions: RuntimeSessionRef[]): Promise<void>;
  inspectFolder(folder: string): Promise<FolderInfo>;
  openSession(spec: SessionSpec, callbacks: SessionCallbacks): Promise<RuntimeSession>;
  refreshRuntimes(): Promise<void>;
  markModelUnavailable(kind: RuntimeKind, model: string): void;
  /**
   * Reads a file an agent shares. Only inside one of `roots` (its working
   * folders) or the temp folder, never a symlink out of them, at most maxBytes.
   */
  readFile(path: string, roots: string[], maxBytes: number): Promise<{ name: string; data: Buffer }>;
  /** Finds a file named only partly (see workspace.ts findFile); null = none. */
  findFile(name: string, bases: string[]): Promise<string | null>;
  /** macOS rights for Computer Use of this host's service: check, or ask (adds it to System Settings). */
  permissions(action: "check" | "request"): Promise<PermissionState>;
  /** Keychain of this host: store, check or remove an access key (concept 3.3). */
  secret(action: "set" | "has" | "delete", service: string, account: string, value?: string): Promise<boolean>;
  /** Shares a local port with the user's devices over Tailscale, or stops a share (by its HTTPS port). */
  sharePort(action: "share" | "stop", port: number): Promise<PortShare | null>;
}

export class HostOfflineError extends Error {
  constructor(readonly hostId: string) {
    super("host offline");
  }
}

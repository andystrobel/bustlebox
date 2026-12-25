import { CodexAppServer, textInput } from "./codex-app-server.ts";
import type { ServerNotification } from "./codex-types/ServerNotification.ts";
import type { ServerRequest } from "./codex-types/ServerRequest.ts";
import type { UserInput } from "./codex-types/v2/UserInput.ts";
import type { EffortLevel } from "../protocol.ts";
import { truncate, type RuntimeSession, type RuntimeSessionOptions, type TurnInput } from "./types.ts";

/** Codex through `codex app-server`, one app-server process per session. */
export class CodexRuntime implements RuntimeSession {
  private server: CodexAppServer;
  private threadId: string | null = null;
  private turnId: string | null = null;
  private ready: Promise<void>;
  private model: string | null;
  private effort: EffortLevel | null;
  private closed = false;
  /** Codex streams the first message text before the item/started event in some cases. */
  private textItems = new Set<string>();

  constructor(private readonly options: RuntimeSessionOptions) {
    this.model = options.model;
    this.effort = options.effort;
    this.server = new CodexAppServer({
      executable: options.executable,
      path: options.path,
      ...(options.access ? { accessProfile: options.access } : {}),
      onServerRequest: (request) => this.answer(request),
      onNotification: (n) => this.handle(n),
    });
    void this.server.exited.then((code) => {
      if (this.closed) return;
      if (this.turnId) this.emit({ type: "turn_completed", status: "failed", error: `codex exited (${code})` });
      this.emit({ type: "closed", error: `codex app-server exited with code ${code}` });
    });
    this.ready = this.init();
    this.ready.catch(() => undefined);
  }

  private emit = (event: Parameters<RuntimeSessionOptions["onEvent"]>[0]) => this.options.onEvent(event);

  private async init(): Promise<void> {
    await this.server.initialize();
    // ask: always ask; auto: the user's Codex config (like the terminal); bypass: never ask.
    const policy =
      this.options.permissionMode === "bypass"
        ? { approvalPolicy: "never" as const, sandbox: "danger-full-access" as const }
        : this.options.permissionMode === "ask"
          ? { approvalPolicy: "untrusted" as const, sandbox: "workspace-write" as const }
          : {};
    const base = {
      cwd: this.options.folder,
      developerInstructions: this.options.systemPrompt,
      model: this.model,
      ...policy,
      config: {
        "mcp_servers.bustlebox": { url: this.options.hubMcpUrl, tool_timeout_sec: 180 },
        // The agent's workspace is writable next to the working folder.
        ...(this.options.extraFolders?.length ? { "sandbox_workspace_write.writable_roots": this.options.extraFolders } : {}),
        // Trusted folders load their .codex/config.toml; untrusted ones only AGENTS.md.
        ...(this.options.trusted ? { projects: { [this.options.folder]: { trust_level: "trusted" } } } : {}),
      },
    };
    if (this.options.resumeId) {
      try {
        await this.server.request("thread/resume", { threadId: this.options.resumeId, excludeTurns: true, ...base });
        this.threadId = this.options.resumeId;
      } catch {
        // Thread gone (e.g. deleted rollout): start fresh.
      }
    }
    if (!this.threadId) {
      const started = await this.server.startThread(base);
      this.threadId = started.thread.id;
      if (started.model) this.emit({ type: "model", model: started.model });
    }
    this.emit({ type: "session_id", id: this.threadId });
  }

  private async answer(request: ServerRequest): Promise<unknown> {
    const params = request.params as Record<string, any>;
    const signal = new AbortController().signal;
    if (request.method === "item/commandExecution/requestApproval") {
      const decision = await this.options.requestApproval(
        {
          id: `codex-${request.id}`,
          tool: "command",
          summary: params.command ?? "command",
          detail: [params.reason, params.cwd ? `cwd: ${params.cwd}` : null].filter(Boolean).join("\n") || undefined,
        },
        signal,
      );
      return { decision: decision === "always" ? "acceptForSession" : decision === "allow" ? "accept" : "decline" };
    }
    if (request.method === "item/fileChange/requestApproval") {
      const decision = await this.options.requestApproval(
        { id: `codex-${request.id}`, tool: "file_change", summary: params.reason ?? "file change", detail: params.grantRoot ?? undefined },
        signal,
      );
      return { decision: decision === "always" ? "acceptForSession" : decision === "allow" ? "accept" : "decline" };
    }
    if (request.method === "mcpServer/elicitation/request" && params.serverName === "bustlebox") {
      return { action: "accept", content: {}, _meta: null };
    }
    if (request.method === "mcpServer/elicitation/request") {
      // MCP servers (e.g. Computer Use) ask through elicitations, which Codex's
      // approvalPolicy does not cover: honour "allow everything" and "always allow" here.
      const tool = `mcp:${params.serverName}`;
      if (this.options.permissionMode === "bypass" || this.options.allowedTools().includes(tool)) {
        return { action: "accept", content: {}, _meta: null };
      }
      const decision = await this.options.requestApproval(
        { id: `codex-${request.id}`, tool, summary: params.message ?? "", detail: params.url, rememberAs: tool },
        signal,
      );
      return { action: decision === "deny" ? "decline" : "accept", content: decision === "deny" ? null : {}, _meta: null };
    }
    throw new Error(`unsupported request ${request.method}`);
  }

  private handle(n: ServerNotification): void {
    if (process.env.BUSTLEBOX_DEBUG_CODEX === "1" && n.method !== "item/agentMessage/delta") {
      console.error(`[codex] ${n.method} ${JSON.stringify(n.params).slice(0, 160)}`);
    }
    const params = n.params as Record<string, any> | undefined;
    if (params && "threadId" in params && params.threadId !== this.threadId) return;
    switch (n.method) {
      case "turn/started":
        this.turnId = params!.turn.id;
        break;
      case "item/started": {
        const item = params!.item;
        if (item.type === "agentMessage") {
          if (this.textItems.size > 0) this.emit({ type: "text_break" });
          this.textItems.add(item.id);
        } else {
          const tool = describeItem(item);
          if (tool) this.emit({ type: "tool_started", id: item.id, name: tool.name, summary: tool.summary });
        }
        break;
      }
      case "item/agentMessage/delta":
        this.emit({ type: "text_delta", delta: params!.delta });
        break;
      case "item/completed": {
        const item = params!.item;
        if (item.type !== "agentMessage" && describeItem(item)) {
          const failed = item.status === "failed" || item.status === "declined" || (item.exitCode ?? 0) !== 0;
          this.emit({ type: "tool_finished", id: item.id, ok: !failed, output: itemOutput(item) });
        }
        break;
      }
      case "turn/completed": {
        const status = params!.turn.status as string;
        this.turnId = null;
        this.textItems.clear();
        this.emit({
          type: "turn_completed",
          status: status === "interrupted" ? "interrupted" : status === "failed" ? "failed" : "completed",
          ...(params!.turn.error ? readableError(params!.turn.error) : {}),
        });
        break;
      }
      case "model/rerouted":
        if (params?.toModel) this.emit({ type: "model", model: params.toModel });
        break;
      case "error":
        if (params?.error && !params.willRetry) {
          // Surface as failed turn only if the turn is not completed by itself.
        }
        break;
    }
  }

  async startTurn(input: TurnInput): Promise<void> {
    await this.ready;
    this.emit({ type: "turn_started" });
    this.textItems.clear();
    const started = await this.server.startTurn({
      threadId: this.threadId!,
      input: toCodexInput(input),
      model: this.model,
      effort: this.effort,
    });
    this.turnId = started.turn.id;
  }

  async steer(input: TurnInput): Promise<boolean> {
    await this.ready;
    if (!this.turnId) return false;
    try {
      await this.server.request("turn/steer", {
        threadId: this.threadId,
        expectedTurnId: this.turnId,
        input: toCodexInput(input),
      });
      return true;
    } catch {
      return false;
    }
  }

  async interrupt(): Promise<void> {
    await this.ready;
    if (this.turnId) await this.server.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId });
  }

  async setModel(model: string | null): Promise<void> {
    this.model = model;
  }

  async setEffort(effort: EffortLevel | null): Promise<void> {
    this.effort = effort;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.server.close();
  }
}

function toCodexInput(input: TurnInput): UserInput[] {
  return [
    ...input.images.map((image) => ({ type: "localImage" as const, path: image.path })),
    textInput(input.text),
  ];
}

function describeItem(item: Record<string, any>): { name: string; summary: string } | null {
  switch (item.type) {
    case "commandExecution":
      return { name: "command", summary: String(item.command ?? "") };
    case "fileChange":
      return {
        name: "file_change",
        summary: (item.changes ?? []).map((c: { path: string; kind: unknown }) => c.path).join(", "),
      };
    case "mcpToolCall":
      return { name: `${item.server}.${item.tool}`, summary: truncate(JSON.stringify(item.arguments ?? {}), 200) };
    case "dynamicToolCall":
      return { name: String(item.tool), summary: truncate(JSON.stringify(item.arguments ?? {}), 200) };
    case "webSearch":
      return { name: "web_search", summary: String(item.query ?? "") };
    case "imageView":
      return { name: "image_view", summary: String(item.path ?? "") };
    default:
      return null;
  }
}

function itemOutput(item: Record<string, any>): string | undefined {
  if (item.type === "commandExecution") return item.aggregatedOutput ? truncate(item.aggregatedOutput) : undefined;
  if (item.type === "fileChange") {
    return truncate((item.changes ?? []).map((c: { path: string; diff: string }) => `${c.path}\n${c.diff}`).join("\n\n"));
  }
  if (item.type === "mcpToolCall") return truncate(JSON.stringify(item.result ?? item.error ?? null));
  return undefined;
}

/**
 * Codex wraps provider errors as JSON inside a JSON string. Pull out the
 * human-readable message and the machine code (e.g. model_not_found).
 */
export function readableError(error: unknown): { error: string; errorCode?: string } {
  const find = (value: unknown, depth = 0): { message?: string; code?: string } => {
    if (depth > 5 || value == null) return {};
    if (typeof value === "string") {
      try {
        return find(JSON.parse(value), depth + 1);
      } catch {
        return { message: value };
      }
    }
    if (typeof value !== "object") return {};
    const record = value as Record<string, unknown>;
    const inner = record.error ? find(record.error, depth + 1) : {};
    const own = typeof record.message === "string" ? find(record.message, depth + 1) : {};
    return {
      message: inner.message ?? own.message,
      code: inner.code ?? own.code ?? (typeof record.code === "string" ? record.code : undefined),
    };
  };
  const { message, code } = find(error);
  // Newer Codex versions (0.172) say it in words instead of a code.
  const notFound = !code && /model is not supported|model .* does not exist|unknown model/i.test(message ?? "");
  const errorCode = code ?? (notFound ? "model_not_found" : undefined);
  return { error: message ?? JSON.stringify(error), ...(errorCode ? { errorCode } : {}) };
}

import { readFileSync } from "node:fs";
import { AcpClient } from "./acp-client.ts";
import type { EffortLevel } from "../protocol.ts";
import { truncate, type RuntimeSession, type RuntimeSessionOptions, type TurnInput } from "./types.ts";

/** Tool kinds that are safe enough to run without asking in "auto" mode. */
const AUTO_KINDS = new Set(["read", "edit", "search", "fetch", "think", "switch_mode"]);

/**
 * Gemini CLI through the Agent Client Protocol (`gemini --acp`), one process
 * per session. ACP has no system prompt field: the instructions go in front of
 * the first prompt of a new session.
 */
export class GeminiRuntime implements RuntimeSession {
  private client: AcpClient;
  private sessionId: string | null = null;
  private ready: Promise<void>;
  private model: string | null;
  private inTurn = false;
  private needsInstructions = false;
  private textOpen = false;
  private toolSinceText = false;
  private closed = false;
  private approvalCounter = 0;
  private readonly abort = new AbortController();

  constructor(private readonly options: RuntimeSessionOptions) {
    this.model = options.model;
    const args = [
      "--acp",
      ...(options.model ? ["-m", options.model] : []),
      ...(options.extraFolders ?? []).flatMap((folder) => ["--include-directories", folder]),
    ];
    this.client = new AcpClient({
      executable: options.executable,
      args,
      cwd: options.folder,
      path: options.path,
      access: options.access ?? null,
      env: {
        // Trusted folders load the project's .gemini settings, hooks and MCP servers;
        // untrusted ones run without them (concept 3.17). Set explicitly either way:
        // the user's own trustedFolders.json (e.g. the whole home folder) must not decide.
        GEMINI_CLI_TRUST_WORKSPACE: options.trusted === false ? "false" : "true",
      },
      onRequest: (method, params) => this.answer(method, params),
      onNotification: (method, params) => this.handle(method, params),
    });
    void this.client.exited.then((code) => {
      if (this.closed) return;
      if (this.inTurn) this.finish("failed", `gemini exited (${code})${this.client.lastError()}`);
      this.emit({ type: "closed", error: `gemini exited with code ${code}${this.client.lastError()}` });
    });
    this.ready = this.init();
    this.ready.catch(() => undefined);
  }

  private emit = (event: Parameters<RuntimeSessionOptions["onEvent"]>[0]) => this.options.onEvent(event);

  private async init(): Promise<void> {
    await this.client.initialize();
    const mcpServers = [{ type: "http", name: "bustlebox", url: this.options.hubMcpUrl, headers: [] }];
    if (this.options.resumeId) {
      try {
        // Replays the history as updates; they arrive outside a turn and are ignored.
        await this.client.request("session/load", { sessionId: this.options.resumeId, cwd: this.options.folder, mcpServers });
        this.sessionId = this.options.resumeId;
      } catch {
        // Session gone: start fresh.
      }
    }
    if (!this.sessionId) {
      const created = await this.client.request("session/new", { cwd: this.options.folder, mcpServers });
      this.sessionId = created.sessionId;
      this.needsInstructions = true;
    }
    this.emit({ type: "session_id", id: this.sessionId! });
  }

  private async answer(method: string, params: any): Promise<unknown> {
    if (method !== "session/request_permission") throw new Error(`unsupported request ${method}`);
    const call = params.toolCall ?? {};
    const options: Array<{ optionId: string; kind: string }> = params.options ?? [];
    const pick = (kind: string) =>
      ({ outcome: { outcome: "selected", optionId: (options.find((o) => o.kind === kind) ?? options[0])!.optionId } });
    const name = toolName(call);
    if (
      name.includes("bustlebox") ||
      this.options.permissionMode === "bypass" ||
      this.options.allowedTools().includes(name) ||
      (this.options.permissionMode === "auto" && AUTO_KINDS.has(call.kind))
    ) {
      return pick("allow_once");
    }
    const decision = await this.options.requestApproval(
      {
        id: `gemini-approval-${++this.approvalCounter}-${Date.now()}`,
        tool: name,
        rememberAs: name,
        summary: call.title ?? name,
        detail: truncate(contentText(call.content) || JSON.stringify(call.rawInput ?? {}, null, 2), 4000) || undefined,
      },
      this.abort.signal,
    );
    return decision === "always" ? pick("allow_always") : decision === "allow" ? pick("allow_once") : pick("reject_once");
  }

  private handle(method: string, params: any): void {
    if (method !== "session/update" || params?.sessionId !== this.sessionId || !this.inTurn) return;
    const update = params.update ?? {};
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = update.content?.type === "text" ? (update.content.text as string) : "";
        if (!text) return;
        if (this.textOpen && this.toolSinceText) this.emit({ type: "text_break" });
        this.textOpen = true;
        this.toolSinceText = false;
        this.emit({ type: "text_delta", delta: text });
        break;
      }
      case "tool_call":
        this.toolSinceText = true;
        this.emit({
          type: "tool_started",
          id: update.toolCallId,
          name: toolName(update),
          summary: truncate((update.title ?? "").replace(/\s+/g, " "), 200),
        });
        if (update.status === "completed" || update.status === "failed") this.toolFinished(update);
        break;
      case "tool_call_update":
        if (update.status === "completed" || update.status === "failed") this.toolFinished(update);
        break;
    }
  }

  private toolFinished(update: any): void {
    const output = contentText(update.content);
    this.emit({ type: "tool_finished", id: update.toolCallId, ok: update.status === "completed", ...(output ? { output: truncate(output) } : {}) });
  }

  private finish(status: "completed" | "interrupted" | "failed", error?: string, errorCode?: string): void {
    if (!this.inTurn) return;
    this.inTurn = false;
    this.emit({ type: "turn_completed", status, ...(error ? { error } : {}), ...(errorCode ? { errorCode } : {}) });
  }

  async startTurn(input: TurnInput): Promise<void> {
    await this.ready;
    this.inTurn = true;
    this.textOpen = false;
    this.toolSinceText = false;
    this.emit({ type: "turn_started" });
    const prompt: unknown[] = [];
    const text = this.needsInstructions ? `<instructions>\n${this.options.systemPrompt}\n</instructions>\n\n${input.text}` : input.text;
    this.needsInstructions = false;
    prompt.push({ type: "text", text });
    for (const image of input.images) {
      prompt.push({ type: "image", mimeType: image.mime, data: readFileSync(image.path).toString("base64") });
    }
    void this.client
      .request("session/prompt", { sessionId: this.sessionId, prompt })
      .then((result) => {
        const model = usedModel(result);
        if (model) this.emit({ type: "model", model });
        const reason = result?.stopReason;
        if (reason === "cancelled") this.finish("interrupted");
        else if (reason === "refusal") this.finish("failed", "Gemini refused the request.");
        else this.finish("completed");
      })
      .catch((error: Error) => {
        const notFound = /not.?found|404|unknown model|invalid model/i.test(error.message) && this.model !== null;
        this.finish("failed", error.message, notFound ? "model_not_found" : undefined);
      });
  }

  async steer(): Promise<boolean> {
    // ACP has no way to add input to a running prompt.
    return false;
  }

  async interrupt(): Promise<void> {
    await this.ready;
    if (this.inTurn) this.client.notify("session/cancel", { sessionId: this.sessionId });
  }

  async setModel(model: string | null): Promise<void> {
    this.model = model;
    await this.ready;
    await this.client.request("session/set_model", { sessionId: this.sessionId, modelId: model ?? "auto" });
  }

  async setEffort(_effort: EffortLevel | null): Promise<void> {
    // Gemini CLI has no reasoning effort setting.
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abort.abort();
    await this.client.close();
  }
}

/** Gemini tool call ids look like `run_shell_command__call_123`; MCP tools carry the server name. */
function toolName(call: { toolCallId?: string; title?: string; kind?: string }): string {
  const id = call.toolCallId ?? "";
  const cut = id.indexOf("__call");
  return (cut > 0 ? id.slice(0, cut) : id.split("__")[0]) || call.kind || "tool";
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((c: any) => (c?.type === "content" && c.content?.type === "text" ? c.content.text : c?.type === "diff" ? `${c.path}` : ""))
    .filter(Boolean)
    .join("\n");
}

/** The model that did most of the work ("auto" routes to a concrete model). */
function usedModel(result: any): string | null {
  const usage: any[] = result?._meta?.quota?.model_usage ?? [];
  const real = usage.filter((u) => u.model && u.model !== "auto");
  real.sort((a, b) => (b.token_count?.output_tokens ?? 0) - (a.token_count?.output_tokens ?? 0));
  return real[0]?.model ?? null;
}

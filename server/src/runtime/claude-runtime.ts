import { readFileSync } from "node:fs";
import {
  query,
  type EffortLevel,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { AsyncQueue } from "./async-queue.ts";
import { buildChildEnv, SUBSCRIPTION_PROFILE } from "./access-profiles.ts";
import {
  summarizeToolInput,
  truncate,
  type RuntimeSession,
  type RuntimeSessionOptions,
  type TurnInput,
} from "./types.ts";

/** Claude Code through the Agent SDK, using the installed CLI binary. */
export class ClaudeRuntime implements RuntimeSession {
  private readonly input = new AsyncQueue<SDKUserMessage>();
  private readonly query: Query;
  private inTurn = false;
  private textOpen = false;
  private approvalCounter = 0;

  constructor(private readonly options: RuntimeSessionOptions) {
    // Subscription login, or e.g. Bedrock with a key from this computer's Keychain.
    const env = buildChildEnv(options.access ?? SUBSCRIPTION_PROFILE);
    env.PATH = options.path;
    this.query = query({
      prompt: this.input,
      options: {
        pathToClaudeCodeExecutable: options.executable,
        cwd: options.folder,
        additionalDirectories: options.extraFolders ?? [],
        systemPrompt: { type: "preset", preset: "claude_code", append: options.systemPrompt },
        settingSources: options.trusted === false ? ["user"] : ["user", "project", "local"],
        mcpServers: { bustlebox: { type: "http", url: options.hubMcpUrl } },
        // argv works with every Claude Code version; the URL only holds a local key.
        mcpServersDelivery: "argv",
        allowedTools: ["mcp__bustlebox"],
        // Its multiple-choice dialog has no place in Bustlebox and would block the turn for good
        // (nobody can answer it); without it Claude asks in its reply, like in a chat.
        disallowedTools: ["AskUserQuestion"],
        model: options.model ?? undefined,
        effort: (options.effort ?? undefined) as EffortLevel | undefined,
        resume: options.resumeId ?? undefined,
        env,
        // ask: manual approvals; auto: Claude's classifier, asks only when unsure;
        // bypass: never ask.
        permissionMode:
          options.permissionMode === "bypass" ? "bypassPermissions" : options.permissionMode === "auto" ? "auto" : "default",
        ...(options.permissionMode === "bypass" ? { allowDangerouslySkipPermissions: true } : {}),
        includePartialMessages: true,
        canUseTool: async (tool, input, { signal }) => {
          if (tool.startsWith("mcp__bustlebox__") || options.allowedTools().includes(tool)) {
            return { behavior: "allow", updatedInput: input };
          }
          const id = `claude-approval-${++this.approvalCounter}-${Date.now()}`;
          const decision = await options.requestApproval(
            {
              id,
              tool,
              rememberAs: tool,
              summary: summarizeToolInput(tool, input),
              detail: truncate(JSON.stringify(input, null, 2), 4000),
            },
            signal,
          );
          return decision !== "deny"
            ? { behavior: "allow", updatedInput: input }
            : { behavior: "deny", message: "The user declined this action." };
        },
      },
    });
    void this.pump();
  }

  private emit = (event: Parameters<RuntimeSessionOptions["onEvent"]>[0]) => this.options.onEvent(event);

  private ensureTurn(): void {
    if (!this.inTurn) {
      // Output without a pending user message (e.g. a background task finished).
      this.inTurn = true;
      this.textOpen = false;
      this.emit({ type: "turn_started" });
    }
  }

  private async pump(): Promise<void> {
    try {
      for await (const message of this.query) this.handle(message);
      this.emit({ type: "closed" });
    } catch (error) {
      if (this.inTurn) this.emit({ type: "turn_completed", status: "failed", error: String(error) });
      this.emit({ type: "closed", error: String(error) });
    }
  }

  private handle(message: SDKMessage): void {
    if (process.env.BUSTLEBOX_DEBUG_CLAUDE === "1") {
      console.error(`[claude] ${message.type}${"subtype" in message ? `/${message.subtype}` : ""} ${JSON.stringify(message).slice(0, 300)}`);
    }
    if (message.type === "system" && message.subtype === "init") {
      this.emit({ type: "session_id", id: message.session_id });
      if (message.model) this.emit({ type: "model", model: message.model });
      return;
    }
    if (message.type === "stream_event") {
      const event = message.event;
      if (event.type === "content_block_start" && event.content_block.type === "text") {
        this.ensureTurn();
        if (this.textOpen) this.emit({ type: "text_break" });
        this.textOpen = true;
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        this.ensureTurn();
        this.emit({ type: "text_delta", delta: event.delta.text });
      }
      return;
    }
    if (message.type === "assistant") {
      this.ensureTurn();
      if (message.message.model) this.emit({ type: "model", model: message.message.model });
      for (const block of message.message.content) {
        if (block.type === "tool_use") {
          this.emit({
            type: "tool_started",
            id: block.id,
            name: block.name,
            summary: summarizeToolInput(block.name, block.input),
          });
        }
      }
      return;
    }
    if (message.type === "user" && !("isReplay" in message && message.isReplay)) {
      const content = message.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "tool_result") {
            const raw = block.content;
            const text =
              typeof raw === "string"
                ? raw
                : Array.isArray(raw)
                  ? raw.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n")
                  : "";
            this.emit({ type: "tool_finished", id: block.tool_use_id, ok: !block.is_error, output: truncate(text) });
          }
        }
      }
      return;
    }
    if (message.type === "result") {
      this.inTurn = false;
      this.textOpen = false;
      const status =
        message.subtype === "success" ? "completed" : message.subtype === "error_during_execution" ? "interrupted" : "failed";
      this.emit({
        type: "turn_completed",
        status,
        ...(status === "failed" ? { error: message.subtype } : {}),
      });
    }
  }

  async startTurn(input: TurnInput): Promise<void> {
    this.inTurn = true;
    this.textOpen = false;
    this.emit({ type: "turn_started" });
    this.input.push(buildUserMessage(input));
  }

  async steer(input: TurnInput): Promise<boolean> {
    // Default priority folds the message into the running turn after the
    // current tool call (verified in the spike); "now" would split the turn.
    this.input.push(buildUserMessage(input));
    return true;
  }

  async interrupt(): Promise<void> {
    await this.query.interrupt();
  }

  async setModel(model: string | null): Promise<void> {
    await this.query.setModel(model ?? undefined);
  }

  async setEffort(effort: EffortLevel | null): Promise<void> {
    await this.query.applyFlagSettings({ effortLevel: effort });
  }

  async close(): Promise<void> {
    this.input.close();
    this.query.close?.();
  }
}

function buildUserMessage(input: TurnInput): SDKUserMessage {
  const content: Array<Record<string, unknown>> = input.images.map((image) => ({
    type: "image",
    source: { type: "base64", media_type: image.mime, data: readFileSync(image.path).toString("base64") },
  }));
  content.push({ type: "text", text: input.text });
  return {
    type: "user",
    message: { role: "user", content } as unknown as SDKUserMessage["message"],
    parent_tool_use_id: null,
  };
}

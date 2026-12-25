import { mkdtempSync, rmSync } from "node:fs";
import { deleteRuntimeSessions } from "./workspace.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Database } from "./db/database.ts";
import type { EventBus } from "./events.ts";
import { projectLink } from "./hub-mcp.ts";
import type { Agent, Message } from "./protocol.ts";
import { AsyncQueue } from "./runtime/async-queue.ts";
import { CodexAppServer, textInput } from "./runtime/codex-app-server.ts";
import { AcpClient } from "./runtime/acp-client.ts";
import { accessEnv, buildChildEnv, SUBSCRIPTION_PROFILE, type AccessProfile } from "./runtime/access-profiles.ts";

/** Default quiet time before the follow-up runs (concept 3.12, decided 2026-11-30). */
export const DEFAULT_SUMMARY_DELAY_MIN = 30;
const MAX_INPUT_CHARS = 40_000;
const RUN_TIMEOUT_MS = 180_000;

const INSTRUCTIONS = `You maintain the summary of one project (a conversation) in Bustlebox, a workspace
where a user works with AI agents. You get the previous summary (may be empty) and the new messages.

Return JSON only, no prose, in this shape:
{"summary": "...", "memory": [{"title": "...", "content": "..."}]}

summary: the updated summary, at most about 350 words, written entirely in the language of the
conversation (headings too), as short Markdown with these parts when they apply: goal, decisions,
status, open points, links. Use "###" headings.
Keep decisions and facts that still hold, drop what was superseded.

memory: durable facts or decisions worth remembering beyond this project (about the user, the
projects, conventions). Only clear, lasting items; often none. Start the title of an item that is
specific to this project with the project name. Each: short title, one or two
sentences of content. Never repeat what the agent's existing memory already says. To change an
existing entry, use its exact title.`;

const CALL_INSTRUCTIONS = `You summarize a voice call between a user and their AI agent in Bustlebox.
Lines marked "(voice call)" are what was said; tasks the voice handed to the agent and the agent's
results are included. Write a short summary entirely in the language of the call, labels included,
plain text, at most about 120 words, as up to four short lines, each starting with a label when it
applies: in German "Themen:", "Aufträge:", "Ergebnisse:", "Offen:"; in English "Topics:", "Tasks:",
"Results:", "Open:". No Markdown, no preamble.`;

interface Result {
  summary: string;
  memory: Array<{ title: string; content: string }>;
}

export interface SummarizerDeps {
  db: Database;
  bus: EventBus;
  executable: (kind: Agent["runtime"]) => string | null;
  path: () => string;
  /** Emits the project with its new summary. */
  emitProject: (projectId: string) => void;
  /** The hub's own computer: the follow-up runs here. */
  localHostId: () => string;
}

/**
 * The follow-up (concept 3.12): after a project has been quiet for a while, a
 * small model updates the project's summary and proposes memory entries. It runs
 * through the same runtime and subscription as the project's agent.
 */
export class Summarizer {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly running = new Map<string, Promise<string | null>>();

  constructor(private readonly deps: SummarizerDeps) {}

  private delayMs(): number {
    const minutes = Number(this.deps.db.getSetting("summary_delay_min") ?? DEFAULT_SUMMARY_DELAY_MIN);
    return Math.max(1, minutes) * 60_000;
  }

  /** Called after activity in a project; (re)starts the quiet timer. */
  schedule(projectId: string): void {
    const existing = this.timers.get(projectId);
    if (existing) clearTimeout(existing);
    this.timers.set(
      projectId,
      setTimeout(() => {
        this.timers.delete(projectId);
        void this.run(projectId).catch((error) => console.error("summary failed", error));
      }, this.delayMs()),
    );
  }

  isStale(projectId: string): boolean {
    const summary = this.deps.db.getSummary(projectId);
    return this.deps.db.lastMessageAt(projectId) > (summary?.uptoMessageAt ?? 0);
  }

  /** Current summary, refreshed first when it is behind the project. */
  async fresh(projectId: string): Promise<string | null> {
    if (this.isStale(projectId)) {
      await this.run(projectId).catch((error) => console.error("summary failed", error));
    }
    return this.deps.db.getSummary(projectId)?.summary ?? null;
  }

  /** Runs the follow-up now (no-op if nothing new). One run per project at a time. */
  run(projectId: string): Promise<string | null> {
    const current = this.running.get(projectId);
    if (current) return current;
    const job = this.generate(projectId).finally(() => this.running.delete(projectId));
    this.running.set(projectId, job);
    return job;
  }

  private async generate(projectId: string): Promise<string | null> {
    const { db } = this.deps;
    const project = db.getProject(projectId);
    if (!project) return null;
    const previous = db.getSummary(projectId);
    const since = previous?.uptoMessageAt ?? 0;
    const fresh = db.messagesSince(projectId, since).filter((m) => m.role !== "system" && !m.streaming);
    if (fresh.length === 0) return previous?.summary ?? null;
    const agent = db.getAgent(project.agentId);
    if (!agent) return null;
    const names = new Map(db.listAgents().map((a) => [a.id, a.name]));
    let transcript = fresh.map((m) => this.line(m, names)).join("\n\n");
    if (transcript.length > MAX_INPUT_CHARS) transcript = transcript.slice(-MAX_INPUT_CHARS);
    const memory = db
      .listMemory(agent.id)
      .filter((n) => n.status === "active")
      .map((n) => `- ${n.title}: ${n.content.slice(0, 300)}`)
      .join("\n");
    const prompt =
      `Project: "${project.kind === "general" ? "General" : project.title}" (agent ${agent.name})\n\n` +
      `Existing memory of the agent:\n${memory || "(empty)"}\n\n` +
      `Previous summary:\n${previous?.summary ?? "(none)"}\n\nNew messages, oldest first:\n${transcript}`;

    const raw = await this.complete(agent, prompt, INSTRUCTIONS);
    if (raw === null) return previous?.summary ?? null;
    const result = parse(raw);
    if (!result) throw new Error(`summary: unreadable model output: ${raw.slice(0, 200)}`);

    const upto = Math.max(...fresh.map((m) => m.createdAt));
    db.setSummary(projectId, result.summary.trim(), upto);
    this.deps.emitProject(projectId);
    this.applyMemory(agent, projectId, result.memory);
    return result.summary;
  }

  /**
   * One model answer through the agent's runtime and access (concept 3.12): a company key's
   * content never goes through the private subscription. null when that is not possible here
   * (CLI missing, or the key is on another computer).
   */
  private async complete(agent: Agent, prompt: string, instructions: string): Promise<string | null> {
    const executable = this.deps.executable(agent.runtime);
    if (!executable) return null;
    let access: AccessProfile | null = null;
    if (agent.accessProfileId) {
      const profile = this.deps.db.getAccessProfile(agent.accessProfileId);
      if (!profile || profile.hostId !== this.deps.localHostId() || agent.runtime !== "claude" || profile.runtime !== "claude") return null;
      access = accessEnv(profile);
    }
    return agent.runtime === "claude"
      ? this.runClaude(executable, prompt, access, instructions)
      : agent.runtime === "gemini"
        ? this.runGemini(executable, prompt, instructions)
        : this.runCodex(executable, prompt, instructions);
  }

  /**
   * Short summary of a voice call (docs/voice.md, "In the chat"): topics, tasks, results, what
   * is open. Written when the call ends; the agent gets it as context, the call row shows it.
   */
  async summarizeCall(sessionId: string): Promise<string | null> {
    const { db } = this.deps;
    const session = db.getVoiceSession(sessionId);
    const agent = session ? db.getAgent(session.agentId) : undefined;
    if (!session || !agent) return null;
    const names = new Map(db.listAgents().map((a) => [a.id, a.name]));
    const lines = db
      .listVoiceMessages(sessionId)
      .filter((m) => !m.streaming)
      .map((m) => this.line(m, names))
      .filter((l) => !l.endsWith(": "));
    if (lines.length === 0) return null;
    let transcript = lines.join("\n");
    if (transcript.length > MAX_INPUT_CHARS) transcript = transcript.slice(-MAX_INPUT_CHARS);
    const raw = await this.complete(agent, `Voice call between the user and ${agent.name}, oldest first:\n${transcript}`, CALL_INSTRUCTIONS);
    const text = raw?.trim().replace(/^```\w*\n?|\n?```$/g, "").trim();
    return text ? text.slice(0, 4000) : null;
  }

  private line(m: Message, names: Map<string, string>): string {
    const who = m.role === "user" ? "User" : (names.get(m.agentId ?? "") ?? "Agent");
    // Voice calls: what was said (transcript) counts like text.
    const voice = m.parts.find((p) => p.type === "voice");
    if (voice?.type === "voice") return `${voice.speaker === "user" ? "User (voice call)" : `${names.get(m.agentId ?? "") ?? "Agent"} (voice call)`}: ${voice.text.slice(0, 2000)}`;
    const text = m.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
    return `${who}${m.voiceSessionId && m.role === "user" ? " (task given in a voice call)" : ""}: ${text.slice(0, 2000)}`;
  }

  /**
   * New entries are saved right away; an entry that changes an existing one
   * waits for the user's OK (concept 3.12, decided 2026-11-30).
   */
  private applyMemory(agent: Agent, projectId: string, items: Result["memory"]): void {
    const { db, bus } = this.deps;
    for (const item of items.slice(0, 5)) {
      const title = item.title?.trim();
      const content = item.content?.trim();
      if (!title || !content) continue;
      const existing = db.findMemoryByTitle(agent.id, title);
      if (existing && existing.content.trim() === content) continue;
      const note = db.insertMemory({
        agentId: agent.id,
        kind: "note",
        title,
        content,
        source: projectLink(projectId),
        status: existing ? "proposed" : "active",
        replaces: existing?.id ?? null,
      });
      bus.emit({ type: "memory.upserted", note });
    }
  }

  private async runClaude(executable: string, prompt: string, access: AccessProfile | null, instructions = INSTRUCTIONS): Promise<string> {
    const input = new AsyncQueue<never>();
    const env = buildChildEnv(access ?? SUBSCRIPTION_PROFILE);
    env.PATH = this.deps.path();
    const q = query({
      prompt,
      options: {
        pathToClaudeCodeExecutable: executable,
        model: "haiku",
        systemPrompt: instructions,
        settingSources: [],
        tools: [],
        maxTurns: 1,
        permissionMode: "dontAsk",
        persistSession: false,
        env,
      },
    });
    input.close();
    let text = "";
    const timer = setTimeout(() => q.close(), RUN_TIMEOUT_MS);
    try {
      for await (const message of q) {
        if (message.type === "result" && message.subtype === "success") text = message.result;
      }
    } finally {
      clearTimeout(timer);
    }
    return text;
  }

  /** One read-only prompt in an empty folder, on the smallest Gemini model offered. */
  private async runGemini(executable: string, prompt: string, instructions = INSTRUCTIONS): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "bustlebox-summary-"));
    let text = "";
    let sessionId = "";
    const client = new AcpClient({
      executable,
      args: ["--acp", "--skip-trust"],
      cwd: dir,
      path: this.deps.path(),
      onRequest: async (_method, params) => ({
        outcome: { outcome: "selected", optionId: params.options.find((o: any) => o.kind === "reject_once")?.optionId ?? "cancel" },
      }),
      onNotification: (method, params) => {
        if (method === "session/update" && params.sessionId === sessionId && params.update?.sessionUpdate === "agent_message_chunk") {
          text += params.update.content?.text ?? "";
        }
      },
    });
    try {
      await client.initialize();
      const session = await client.request("session/new", { cwd: dir, mcpServers: [] });
      const small = (session.models?.availableModels ?? []).find((m: any) => /lite|flash/i.test(m.modelId))?.modelId;
      if (small) await client.request("session/set_model", { sessionId: session.sessionId, modelId: small }).catch(() => undefined);
      await client.request("session/set_mode", { sessionId: session.sessionId, modeId: "plan" }).catch(() => undefined);
      sessionId = session.sessionId;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: `<instructions>\n${instructions}\n</instructions>\n\n${prompt}` }],
        }),
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("summary: timeout")), RUN_TIMEOUT_MS))),
      ]).finally(() => clearTimeout(timer));
      return text;
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
      // Gemini keeps every session in ~/.gemini; a summary must not leave a copy of the project there.
      if (sessionId) deleteRuntimeSessions([{ runtime: "gemini", id: sessionId, folder: dir }]);
    }
  }

  private async runCodex(executable: string, prompt: string, instructions = INSTRUCTIONS): Promise<string> {
    const server = new CodexAppServer({ executable, path: this.deps.path() });
    try {
      await server.initialize();
      const models: any = await server.request("model/list", {}).catch(() => ({ data: [] }));
      const small = (models.data ?? []).find((m: any) => /luna|mini/i.test(m.id) && !m.hidden)?.id ?? null;
      const { thread } = await server.startThread({
        developerInstructions: instructions,
        approvalPolicy: "never",
        sandbox: "read-only",
        ephemeral: true,
        model: small,
      });
      let text = "";
      server.on((n) => {
        if (n.method === "item/agentMessage/delta" && (n.params as any).threadId === thread.id) text += (n.params as any).delta;
      });
      const done = server.waitFor("turn/completed", (n) => n.params.threadId === thread.id, RUN_TIMEOUT_MS);
      await server.startTurn({ threadId: thread.id, input: [textInput(prompt)], effort: "low" });
      await done;
      return text;
    } finally {
      await server.close();
    }
  }
}

function parse(raw: string): Result | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(raw.slice(start, end + 1));
    if (typeof value.summary !== "string" || !value.summary.trim()) return null;
    return { summary: value.summary, memory: Array.isArray(value.memory) ? value.memory : [] };
  } catch {
    return null;
  }
}

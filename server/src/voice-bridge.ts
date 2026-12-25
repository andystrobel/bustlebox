// Bridge between the voice (realtime speech model) and the agent (docs/voice.md, "Bridge").
// The voice's tools land here: hand a task to the agent's real session, steer it, ask for the
// status, cancel it, decide an approval. Back the other way, the bridge watches the agent's
// session and sends short reports (`voice.event`) to the app holding the call, which passes
// them to the voice. Reports are throttled so the voice does not chatter.
import type { EventBus } from "./events.ts";
import type { Database } from "./db/database.ts";
import type { Message, ProjectActivity, VoiceSession } from "./protocol.ts";
import { endCallTrace, traceCall } from "./voice-trace.ts";

/** What the bridge needs from the session manager. */
export interface BridgeSessions {
  send(projectId: string, request: { text: string; mode?: "after" | "steer" }, extra?: { voiceSessionId?: string }): Promise<Message>;
  stop(projectId: string): Promise<void>;
  activityOf(projectId: string, agentId: string): ProjectActivity;
  resolveApproval(id: string, decision: "allow" | "deny"): boolean;
}

/** A tool running longer than this is reported once ("still working on …"). */
const LONG_TOOL_MS = 12_000;
/** At most one progress report per call in this time. */
const PROGRESS_GAP_MS = 30_000;
/** Reports the voice speaks about: at least this far apart (results and questions excepted). */
const SPOKEN_GAP_MS = 5_000;
/** Longest result text handed to the voice; it summarizes anyway. */
const RESULT_CHARS = 1500;
/** Longest chat message of the user handed to the voice during a call. */
const CHAT_CHARS = 1500;

interface CallState {
  session: VoiceSession;
  /** Agent replies already reported as finished. */
  reported: Set<string>;
  /** Approvals read out: id → when. */
  asked: Map<string, number>;
  /** When the user last said something in the call (transcript). */
  userSpokeAt: number;
  /** Running tools: id → first seen. */
  tools: Map<string, { since: number; summary: string; reported: boolean }>;
  /** A turn of the agent runs (for "started"). */
  inTurn: boolean;
  /**
   * Agent messages closed during the running turn. A turn can close several (a steer or an
   * @mention splits the reply); the result is reported once the agent is idle again.
   */
  closed: Map<string, Message>;
  lastProgress: number;
  lastSpoken: number;
  /** Chat messages of the user already passed on to the voice. */
  chat: Set<string>;
}

export type ToolOutput = Record<string, unknown>;

export class VoiceBridge {
  private readonly calls = new Map<string, CallState>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly deps: { db: Database; bus: EventBus; sessions: BridgeSessions; now?: () => number },
  ) {
    deps.bus.on((event) => {
      if (event.type === "voice.upserted") this.onSession(event.session);
      else if (event.type === "message.upserted") this.onMessage(event.message);
      // The project's activity changed: a turn may have ended.
      else if (event.type === "project.upserted") this.onProject(event.project.id);
    });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private onSession(session: VoiceSession): void {
    if (session.endedAt !== null) {
      if (this.calls.has(session.id)) {
        traceCall(session.id, "bridge", "call ended");
        endCallTrace(session.id);
      }
      this.calls.delete(session.id);
      if (this.calls.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      return;
    }
    if (this.calls.has(session.id)) return;
    traceCall(session.id, "bridge", `call started ${session.provider}`);
    this.calls.set(session.id, { session, reported: new Set(), asked: new Map(), userSpokeAt: 0, tools: new Map(), inTurn: false, closed: new Map(), lastProgress: 0, lastSpoken: 0, chat: new Set() });
    // Long tool calls show up by time, not by an event.
    this.timer ??= setInterval(() => this.checkLongTools(), 3_000);
    this.timer.unref?.();
  }

  private callFor(projectId: string, agentId: string | null): CallState | undefined {
    for (const call of this.calls.values()) {
      if (call.session.projectId === projectId && call.session.agentId === agentId) return call;
    }
    return undefined;
  }

  /** Watches the agent's replies during a call (and when the user speaks). */
  private onMessage(message: Message): void {
    if (message.role === "user" && message.voiceSessionId) {
      const call = this.calls.get(message.voiceSessionId);
      if (call && message.parts.some((p) => p.type === "voice" && p.speaker === "user")) call.userSpokeAt = Math.max(call.userSpokeAt, message.createdAt);
      return;
    }
    if (message.role === "user") {
      this.onChatMessage(message);
      return;
    }
    if (message.role !== "agent") return;
    const call = this.callFor(message.projectId, message.agentId);
    if (!call || message.createdAt < call.session.startedAt) return;
    if (message.parts.some((p) => p.type === "voice")) return; // the voice's own transcript lines

    if (message.streaming && !call.inTurn && !call.reported.has(message.id)) {
      call.inTurn = true;
      this.report(call, "Started working on it.", { respond: false, kind: "started" });
    }

    for (const part of message.parts) {
      if (part.type === "tool") {
        if (part.status === "running" && !call.tools.has(part.id)) call.tools.set(part.id, { since: this.now(), summary: part.summary || part.name, reported: false });
        if (part.status !== "running") call.tools.delete(part.id);
      }
      if (part.type === "approval" && part.status === "pending" && !call.asked.has(part.id)) {
        call.asked.set(part.id, this.now());
        this.report(
          call,
          `You need the user's permission (id ${part.id}): may you use ${part.tool}${part.summary ? ` (${part.summary})` : ""}? Ask the user and pass on exactly what they say with decide, this id included. Never decide yourself.`,
          { urgent: true, kind: "permission" },
        );
      }
    }

    if (!message.streaming && !call.reported.has(message.id)) {
      if (message.parts.some((p) => p.type === "text" || p.type === "error")) call.closed.set(message.id, message);
      // The turn's last message comes while the agent still counts as working; it turns
      // idle right after (project.upserted). Already idle: the turn is over.
      if (!this.busy(call)) this.finishTurn(call);
    }
  }

  private onProject(projectId: string): void {
    for (const call of this.calls.values()) {
      if (call.session.projectId === projectId && call.closed.size > 0 && !this.busy(call)) this.finishTurn(call);
    }
  }

  private busy(call: CallState): boolean {
    return isBusy(this.deps.sessions.activityOf(call.session.projectId, call.session.agentId));
  }

  /** Reports the result of the turn that just ended (all its closed messages together). */
  private finishTurn(call: CallState): void {
    const messages = [...call.closed.values()].sort((a, b) => a.createdAt - b.createdAt);
    call.closed.clear();
    call.inTurn = false;
    call.tools.clear();
    for (const m of messages) call.reported.add(m.id);
    const text = messages
      .map((m) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim())
      .filter(Boolean)
      .join("\n\n");
    const error = messages
      .flatMap((m) => m.parts)
      .findLast((p): p is { type: "error"; text: string } => p.type === "error")?.text;
    if (!text && !error) return;
    if (error === "interrupted") {
      this.report(call, "The work was stopped.", { urgent: true, kind: "stopped" });
    } else if (error) {
      this.report(call, `Problem while working: ${error.slice(0, 300)}${text ? `\nLast words of your work: ${tail(text, 600)}` : ""}`, { urgent: true, kind: "problem" });
    } else {
      this.report(call, `Done. Your result (say the essentials as yourself, one or two sentences; if it ends with a question, ask the user):\n${tail(text, RESULT_CHARS)}`, { urgent: true, kind: "done" });
    }
  }

  private checkLongTools(): void {
    const now = this.now();
    for (const call of this.calls.values()) {
      for (const tool of call.tools.values()) {
        if (tool.reported || now - tool.since < LONG_TOOL_MS || now - call.lastProgress < PROGRESS_GAP_MS) continue;
        tool.reported = true;
        call.lastProgress = now;
        // Context only: the user sees that the agent works; no spoken filler.
        this.report(call, `Still working, currently: ${tool.summary.slice(0, 200)}. Do not mention it unless the user asks.`, { respond: false, kind: "progress" });
      }
    }
  }

  /**
   * The user wrote in the chat during the call. It goes to the agent like any chat message;
   * the voice only hears about it, so it does not hand the same thing over again and knows
   * what "I sent it to you" refers to.
   */
  private onChatMessage(message: Message): void {
    for (const call of this.calls.values()) {
      if (call.session.projectId !== message.projectId || message.createdAt < call.session.startedAt || call.chat.has(message.id)) continue;
      call.chat.add(message.id);
      const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
      const files = message.attachments?.length ?? 0;
      if (!text && !files) continue;
      const attached = files ? ` (with ${files} attachment${files === 1 ? "" : "s"})` : "";
      const body = text.length > CHAT_CHARS ? `${text.slice(0, CHAT_CHARS)} …` : text;
      this.report(call, `The user wrote in the chat${attached}; your work session got it and works on it:\n${body}`, { respond: false, kind: "chat", prefix: "[Chat]" });
    }
  }

  /** Sends a report to the app holding the call; it hands it to the voice. */
  private report(call: CallState, text: string, options: { respond?: boolean; urgent?: boolean; kind: string; prefix?: string }): void {
    const respond = options.respond ?? true;
    const now = this.now();
    if (respond && !options.urgent && now - call.lastSpoken < SPOKEN_GAP_MS) {
      traceCall(call.session.id, "bridge", `report ${options.kind} skipped`);
      return;
    }
    if (respond) call.lastSpoken = now;
    traceCall(call.session.id, "bridge", `report ${options.kind}${respond ? "" : " silent"}`);
    this.deps.bus.emit({ type: "voice.event", sessionId: call.session.id, text: `${options.prefix ?? "[Work]"} ${text}`, respond });
  }

  /** Runs a tool of the voice. The answer goes back to the voice as the tool's output. */
  async runTool(sessionId: string, name: string, args: Record<string, unknown>): Promise<ToolOutput> {
    traceCall(sessionId, "bridge", `tool ${name}`);
    const session = this.deps.db.getVoiceSession(sessionId);
    if (!session) return { ok: false, error: "call not found" };
    if (session.endedAt !== null) return { ok: false, error: "the call has ended" };
    const { projectId, agentId } = session;
    const activity = this.deps.sessions.activityOf(projectId, agentId);
    const busy = isBusy(activity);
    const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");

    switch (name) {
      case "give_task": {
        const task = text("task");
        if (!task) return { ok: false, error: "task is empty" };
        await this.deps.sessions.send(projectId, { text: task, mode: "after" }, { voiceSessionId: session.id });
        this.deps.bus.emit({ type: "voice.upserted", session: this.deps.db.countVoiceTask(session.id) });
        // The agent's computer is not connected: the task waits in the hub. Say so instead of
        // pretending to work on it.
        if (this.deps.sessions.activityOf(projectId, agentId) === "offline") return OFFLINE;
        return busy
          ? { ok: true, status: "queued", note: "The agent is still busy with the previous task; this one starts right after it." }
          : { ok: true, status: "started", note: "The agent is working on it. Its result will be reported to you." };
      }
      case "steer": {
        const message = text("message");
        if (!message) return { ok: false, error: "message is empty" };
        // Nothing running (anymore): the addition is a new task. No error for the voice to
        // comment on ("Starte neu"), the task simply starts.
        if (!busy) return this.runTool(sessionId, "give_task", { task: message });
        const sent = await this.deps.sessions.send(projectId, { text: message, mode: "steer" }, { voiceSessionId: session.id });
        // Some runtimes (Gemini) cannot take input during a turn: then it waits for the next one.
        return sent.delivery === "queued"
          ? { ok: true, status: "queued", note: "The agent cannot take additions while it works; it gets this right after the current task." }
          : { ok: true, note: "Passed on to the agent while it works." };
      }
      case "get_status":
        return this.status(session, activity);
      case "delegate":
        return this.delegate(session, text("text"), busy, activity);
      case "cancel_task": {
        if (!busy) return { ok: false, error: "Nothing is running." };
        await this.deps.sessions.stop(projectId);
        return { ok: true, note: "Stopped." };
      }
      case "decide": {
        const decision = text("decision");
        if (decision !== "allow" && decision !== "deny") return { ok: false, error: "decision must be allow or deny" };
        const pending = this.pendingApproval(session);
        if (!pending) return { ok: false, error: "No decision is waiting." };
        // Only the question that was read out, and "allow" only after the user said something
        // since then: the voice must not grant permissions on its own (or from quoted text).
        const id = text("id");
        const call = this.calls.get(session.id);
        const askedAt = call?.asked.get(pending);
        if (id && id !== pending) return { ok: false, error: "That question is no longer waiting; another one is. Read it out first." };
        if (askedAt === undefined) return { ok: false, error: "This question has not been read out yet." };
        if (decision === "allow" && (call?.userSpokeAt ?? 0) <= askedAt) {
          return { ok: false, error: "Ask the user first and wait for their spoken answer; only they can allow it." };
        }
        const done = this.deps.sessions.resolveApproval(pending, decision);
        return done ? { ok: true, note: decision === "allow" ? "Allowed; the agent continues." : "Denied." } : { ok: false, error: "The question has expired." };
      }
      default:
        return { ok: false, error: `unknown tool ${name}` };
    }
  }

  private pendingApproval(session: VoiceSession): string | null {
    const recent = this.deps.db.listMessages(session.projectId, 20);
    for (const message of [...recent].reverse()) {
      if (message.agentId !== session.agentId) continue;
      const part = message.parts.find((p) => p.type === "approval" && p.status === "pending");
      if (part && part.type === "approval") return part.id;
    }
    return null;
  }

  /**
   * Providers that hand over without naming a tool (GPT-Live client delegation, voice-relay.ts):
   * what the user said decides. Answer to a waiting permission question → decide; while the
   * agent works → stop, status or an addition; else a new task. `say` is spoken by the voice.
   */
  private async delegate(session: VoiceSession, text: string, busy: boolean, activity: ProjectActivity): Promise<ToolOutput> {
    if (!text) return { ok: false, say: "I did not catch that. Please say it again." };
    const words = text.toLowerCase();
    const call = this.calls.get(session.id);
    const pending = this.pendingApproval(session);
    if (pending && call?.asked.has(pending)) {
      const yes = /\b(ja|jo|klar|okay|ok|mach|darf|erlaub|gerne|yes|sure|go ahead)\b/.test(words);
      const no = /\b(nein|nee|nicht|lass|stopp|no|don't|deny)\b/.test(words);
      if (yes !== no) {
        const out = await this.runTool(session.id, "decide", { decision: yes ? "allow" : "deny", id: pending });
        return out.ok ? { ok: true, say: yes ? "Allowed, I will carry on." : "Okay, I will leave that." } : { ...out, say: String(out.error ?? "") };
      }
    }
    if (activity === "offline" && /(wie weit|wie lange|stand|status|fertig\?|bist du (noch )?dran|dauert|ergebnis|feedback|how far|how long|done yet)/.test(words)) return OFFLINE;
    if (busy) {
      if (/\b(stopp|stop|abbrechen|brich ab|hör auf|lass es|vergiss es|cancel)\b/.test(words)) {
        const out = await this.runTool(session.id, "cancel_task", {});
        return out.ok ? { ok: true, say: "Stopped." } : out;
      }
      if (/(wie weit|wie lange|stand|status|fertig\?|bist du (noch )?dran|dauert|how far|how long|done yet)/.test(words)) {
        const out = this.status(session, activity);
        const step = (out.steps as string[] | undefined)?.at(-1)?.replace(/^(running|done): /, "");
        return { ok: true, say: step ? `Still on it, right now: ${step.slice(0, 160)}` : "Still on it." };
      }
      return this.runTool(session.id, "steer", { message: text });
    }
    return this.runTool(session.id, "give_task", { task: text });
  }

  private status(session: VoiceSession, activity: ProjectActivity): ToolOutput {
    const recent = this.deps.db.listMessages(session.projectId, 20).filter((m) => m.role === "agent" && m.agentId === session.agentId);
    const last = recent.at(-1);
    const steps = (last?.parts ?? [])
      .filter((p) => p.type === "tool")
      .slice(-3)
      .map((p) => (p.type === "tool" ? `${p.status === "running" ? "running" : "done"}: ${(p.summary || p.name).slice(0, 160)}` : ""));
    const lastText = last ? last.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim() : "";
    const busy = activity === "working" || activity === "starting";
    return {
      ok: true,
      activity: activity === "waiting_approval" ? "waiting for a decision" : busy ? "working" : activity,
      steps,
      [busy ? "so_far" : "last_result"]: lastText ? tail(lastText, 600) : null,
    };
  }
}

const OFFLINE: ToolOutput = {
  ok: true,
  status: "offline",
  note: "The agent's computer is not reachable right now; the task waits and starts as soon as it is back online. Tell the user honestly; do not claim to be working on it.",
  say: "My computer is not reachable right now. The task waits and starts as soon as it is back online.",
};

function isBusy(activity: ProjectActivity): boolean {
  return activity === "working" || activity === "starting" || activity === "waiting_approval" || activity === "queued";
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

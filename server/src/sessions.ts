import { randomUUID } from "node:crypto";
import type { Database, RuntimeSessionRow, StoredProject } from "./db/database.ts";
import type { EventBus } from "./events.ts";
import type { FilesStore } from "./files.ts";
import {
  AGENT_HOP_LIMIT,
  MODEL_UNAVAILABLE,
  RESTARTED,
  type Agent,
  type AttachmentRef,
  type FollowupMode,
  type Message,
  type MessagePart,
  type SendMessageRequest,
  type Project,
  type ProjectActivity,
} from "./protocol.ts";
import { buildSystemPrompt } from "./prompts.ts";
import { accessEnv, type AccessProfile } from "./runtime/access-profiles.ts";
import { parseProjectRef } from "./hub-mcp.ts";
import type { RuntimeEvent, RuntimeSession, TurnInput } from "./runtime/types.ts";
import { HostOfflineError, type FolderInfo, type Host } from "./hosts/types.ts";
import type { PreparedWorkspace } from "./workspace.ts";

/** Agents cannot watch videos directly: they inspect the file on their own computer. */
const VIDEO_HINT =
  "[A video is attached. You cannot watch it directly: inspect the file on your computer, e.g. with ffmpeg/ffprobe. " +
  "Extract frames densely enough not to miss short moments (every frame or scene changes for short clips), then look at the images. " +
  "Without ffmpeg on macOS, a short Swift script with AVFoundation (AVAssetImageGenerator) works too. " +
  "If no suitable tool is available, say so instead of guessing what the video shows.]";

/** After this much silence a project gets a fresh runtime session (concept 3.13). */
const FRESH_SESSION_AFTER_MS = 12 * 60 * 60 * 1000;
/** Messages arriving shortly after each other are bundled into one turn. */
const QUEUE_DEBOUNCE_MS = 400;
/** Wait a little after a reaction: people often change or add one. */
const REACTION_DEBOUNCE_MS = 4000;
const REACTION_ONLY_HINT =
  "This is only a reaction, not a request. If a short answer genuinely helps (e.g. a follow-up question or a correction), write it. " +
  "Otherwise answer with exactly NO_REPLY and nothing else. You may also react with an emoji yourself using the react tool.";
/** Put before a task or correction the user gave in a voice call (docs/voice.md, "Bridge"). */
const VOICE_TASK_HINT =
  "[Said by the user in a voice call; the call's voice will read your result to them. Do the work as usual, but answer for the ear: " +
  "a question gets two or three plain sentences with the answer first, no headings, lists, step-by-step detail or side findings. " +
  "Only when the user asks for something to read or keep (a written text, a draft, a list, a table), or a result truly cannot be said " +
  "in a few sentences, put it into the chat with the tool post_to_chat (bustlebox-hub), not into your reply; " +
  "files you create or change appear there by themselves. Do not have long texts read out. " +
  "End your reply with one or two plain sentences that can be spoken: the result, that it is in the chat, or your question; no Markdown, code, paths or links.]\n";
/** How many earlier messages a fresh session gets as context. */
const CONTEXT_MESSAGES = 20;
/** Voice calls a fresh session hears about (their summaries). */
const VOICE_CALLS_CONTEXT = 3;
/** What was said in a call, while its summary is not written yet. */
const VOICE_TRANSCRIPT_CHARS = 3000;
/** Project instructions are repeated after this many turns (long sessions get compacted by the CLIs). */
const INSTRUCTIONS_REMINDER_TURNS = 25;
/** Cap for messages a returning agent missed in the project. */
const MISSED_MESSAGES = 30;
/** Agent-to-agent handovers per user message before forwarding stops (loop guard, concept 3.6). */
const MAX_AGENT_HOPS = 8;
/** Passes of a round: everyone speaks once, then everyone reacts once. */
const ROUND_PASSES = 2;

/**
 * An agent asked several agents at once: they answer one after another and
 * react to each other; the asking agent then gets all contributions together.
 */
interface Round {
  id: string;
  projectId: string;
  moderator: string;
  members: string[];
  request: string;
  contributions: Array<{ agentId: string; messageId: string | null; text: string }>;
  turn: number;
}

const ACTIVITY_ORDER: ProjectActivity[] = ["error", "waiting_approval", "working", "starting", "queued", "offline", "idle"];

interface PendingApproval {
  resolve: (decision: "allow" | "deny" | "always") => void;
  rememberAs?: string;
  messageId: string;
  seatKey: string;
}

/**
 * One agent in one project: the owner or a guest addressed with @Name. Each seat
 * has its own runtime session (concept 3.13).
 */
interface Seat {
  key: string;
  projectId: string;
  agentId: string;
  session: RuntimeSession | null;
  sessionRow: RuntimeSessionRow | null;
  /** The agent's workspace for this session (set when it starts). */
  workspace?: PreparedWorkspace;
  starting: Promise<void> | null;
  activity: ProjectActivity;
  inTurn: boolean;
  turnMessage: Message | null;
  delivered: string[];
  queue: string[];
  flushTimer: NodeJS.Timeout | null;
  /** The session is new and must get earlier project messages as context. */
  needsContext: boolean;
  /** Restart the session once the running turn has finished. */
  restartAfterTurn: boolean;
  /** Counts opened/closed sessions; events of an older session (e.g. its late "closed") are ignored. */
  generation: number;
  /** Model the current turn runs with (for unavailable-model handling). */
  turnModel: string | null;
  /** When this seat left idle. */
  busySince: number | null;
  /** When this seat last became idle; the longest-idle session is parked first. */
  idleSince: number;
  /** The session was parked to free its slot; its runtime session is still on record. */
  parked: boolean;
  /** The agent whose request this turn answers; the reply goes back to it. */
  replyTo: string | null;
  /** Round this seat is currently speaking in. */
  roundId: string | null;
  /** The running turn is this seat's round contribution. */
  roundTurn: boolean;
  /** Newest core-memory change the session has seen. */
  memoryStamp: number;
  /** Project instructions the session has seen (their change time), and turns since. */
  instructionsStamp: number;
  turnsSinceInstructions: number;
  /** Input prepared by the hub for the next turn (rounds), replacing the message text. */
  roundPrompt: string | null;
  /** Reactions of the user to this agent's messages, not yet told to the agent. */
  reactionNotes: Array<{ messageId: string; emoji: string }>;
  /** The running turn only answers reactions: a NO_REPLY answer is dropped. */
  reactionTurn: boolean;
  /** Set for the seat of a routine run: one fresh session, closed after the run (concept 3.14). */
  routine: RoutineSeat | null;
  /** The chat message with this turn's results from a voice call (post_to_chat, written files). */
  callResult: Message | null;
}

/** Status line the agent ends a routine answer with. */
const ROUTINE_STATUS_LINE = /\n?[ \t]*ROUTINE_STATUS:\s*(ok|attention)\s*\.?\s*$/i;

export interface RoutineRunResult {
  status: "done" | "attention" | "failed";
  /** The answer in the project, or null when it was not shown there. */
  messageId: string | null;
  output: string;
  error: string | null;
}

export interface RoutineRunRequest {
  routineId: string;
  runId: string;
  projectId: string;
  agentId: string;
  name: string;
  prompt: string;
  model: string | null;
  notify: "always" | "problems" | "never";
  maxMinutes: number;
  onDone: (result: RoutineRunResult) => void;
}

interface RoutineSeat extends RoutineRunRequest {
  /** The answer is kept back until it is clear that it should be shown (notify ≠ always). */
  hidden: boolean;
  /** The run hit its time limit. */
  timedOut: boolean;
  timer: NodeJS.Timeout | null;
  /** The input waits for the session to be ready. */
  pendingPrompt: string | null;
}

export interface RuntimeLocator {
  /** The host an agent runs on; undefined while it is not connected. */
  host(hostId: string): Host | undefined;
  uiLanguage(): string;
  /** Hub MCP URL on the hub's localhost; remote hosts swap in their way to the hub. */
  hubMcpUrl(agentId: string, projectId: string, routineRunId?: string): string;
  /** A turn finished in the project (starts the follow-up timer). */
  projectActivity(projectId: string): void;
  /** Project summary, refreshed first if it is behind. */
  freshSummary(projectId: string): Promise<string | null>;
}

export class SessionManager {
  private readonly seats = new Map<string, Seat>();
  private readonly approvals = new Map<string, PendingApproval>();
  /** Seats waiting for a free session slot. */
  private readonly waiting: string[] = [];
  /** Agent-to-agent handovers per project since the last user message. */
  private readonly hops = new Map<string, number>();
  /** Agent messages that answer a request (not new requests themselves). */
  private readonly replies = new Set<string>();
  /** Running rounds by id (at most one per project). */
  private readonly rounds = new Map<string, Round>();

  constructor(
    private readonly db: Database,
    private readonly bus: EventBus,
    private readonly files: FilesStore,
    private readonly locator: RuntimeLocator,
    private readonly options: { maxParallelSessions: number },
  ) {}

  // ---------------------------------------------------------------- project state

  private seatsOf(projectId: string): Seat[] {
    return [...this.seats.values()].filter((s) => s.projectId === projectId);
  }

  projectWithActivity(project: StoredProject): Project {
    const agentActivity: Record<string, ProjectActivity> = {};
    let busySince: number | null = null;
    for (const seat of this.seatsOf(project.id)) {
      if (seat.activity !== "idle") agentActivity[seat.agentId] = seat.activity;
      if (seat.busySince !== null && (busySince === null || seat.busySince < busySince)) busySince = seat.busySince;
    }
    const all = Object.values(agentActivity);
    const activity = ACTIVITY_ORDER.find((a) => all.includes(a)) ?? "idle";
    const summary = this.db.getSummary(project.id);
    return {
      ...project,
      activity,
      agentActivity,
      busySince: activity === "idle" || activity === "error" || activity === "offline" ? null : busySince,
      summary: summary?.summary ?? null,
      summaryAt: summary?.updatedAt ?? null,
    };
  }

  private emitProject(projectId: string): void {
    const project = this.db.getProject(projectId);
    if (project) this.bus.emit({ type: "project.upserted", project: this.projectWithActivity(project) });
  }

  private seat(projectId: string, agentId: string, key = `${projectId}:${agentId}`): Seat {
    let seat = this.seats.get(key);
    if (!seat) {
      seat = {
        key,
        projectId,
        agentId,
        session: null,
        sessionRow: null,
        starting: null,
        activity: "idle",
        inTurn: false,
        turnMessage: null,
        delivered: [],
        queue: [],
        flushTimer: null,
        needsContext: false,
        restartAfterTurn: false,
        generation: 0,
        turnModel: null,
        busySince: null,
        idleSince: 0,
        parked: false,
        replyTo: null,
        roundId: null,
        roundTurn: false,
        memoryStamp: 0,
        instructionsStamp: 0,
        turnsSinceInstructions: 0,
        roundPrompt: null,
        reactionNotes: [],
        reactionTurn: false,
        routine: null,
        callResult: null,
      };
      this.seats.set(key, seat);
    }
    return seat;
  }

  /** What an agent is doing in a project right now (the voice bridge asks). */
  activityOf(projectId: string, agentId: string): ProjectActivity {
    return this.seats.get(`${projectId}:${agentId}`)?.activity ?? "idle";
  }

  private setActivity(seat: Seat, activity: ProjectActivity): void {
    if (seat.activity === activity) return;
    // Waiting for an offline computer is not work: no running timer.
    const busy = activity !== "idle" && activity !== "error" && activity !== "offline";
    if (busy && seat.busySince === null) seat.busySince = Date.now();
    if (!busy) seat.busySince = null;
    if (activity === "idle") seat.idleSince = Date.now();
    seat.activity = activity;
    this.emitProject(seat.projectId);
  }

  private emitMessage(message: Message): void {
    this.bus.emit({ type: "message.upserted", message });
  }

  // ---------------------------------------------------------------- sending

  /** Agents addressed with @Name in the text (longest names first). */
  private mentionedAgents(text: string, exclude?: string): string[] {
    const agents = this.db
      .listAgents()
      .filter((a) => a.id !== exclude)
      .sort((a, b) => b.name.length - a.name.length);
    const found: string[] = [];
    let rest = text;
    for (const agent of agents) {
      const escaped = agent.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_])@${escaped}(?![\\p{L}\\p{N}_])`, "iu");
      if (pattern.test(rest)) {
        found.push(agent.id);
        rest = rest.replace(pattern, "$1");
      }
    }
    return found;
  }

  /**
   * Sends a user message. `voiceSessionId` marks a task or steer from a voice call
   * (docs/voice.md, "Bridge"): the agent then also ends with a sentence that can be spoken.
   */
  async send(projectId: string, request: SendMessageRequest, extra: { voiceSessionId?: string } = {}): Promise<Message> {
    const project = this.db.getProject(projectId);
    if (!project) throw new Error("project not found");
    const owner = this.db.getAgent(project.agentId)!;
    const mentions = this.mentionedAgents(request.text);
    const targets = mentions.length > 0 ? mentions : [owner.id];
    const busy = targets.some((id) => this.seat(projectId, id).inTurn);
    const mode: FollowupMode = request.mode ?? owner.followupMode;

    const quoted = request.quote ? this.db.getMessage(request.quote) : undefined;
    const quote =
      quoted && quoted.projectId === projectId
        ? { messageId: quoted.id, author: quoted.role === "user" ? "user" : (quoted.agentId ?? "user"), text: this.textOf(quoted).slice(0, 600) }
        : null;
    const message = this.db.insertMessage({
      projectId,
      role: "user",
      agentId: null,
      quote,
      parts: [{ type: "text", text: request.text }],
      attachments: request.attachments ?? [],
      mentions,
      mode: busy ? mode : null,
      delivery: "queued",
      streaming: false,
      model: request.model ?? null,
      voiceSessionId: extra.voiceSessionId ?? null,
    });
    this.db.touchProject(projectId);
    this.emitMessage(message);
    // A message from the user starts a new exchange.
    this.hops.set(projectId, 0);

    for (const agentId of targets) {
      const seat = this.seat(projectId, agentId);
      // A per-message model only applies to the project owner's runtime.
      if (request.model !== undefined && agentId === owner.id && seat.session) {
        await seat.session.setModel(request.model).catch(() => undefined);
      }
      if (seat.inTurn) {
        if (request.interrupt) {
          this.enqueue(seat, message.id, false);
          await seat.session?.interrupt().catch(() => undefined);
        } else if (mode === "steer" && seat.session) {
          const ok = await seat.session.steer(this.turnInput(seat, [message], false)).catch(() => false);
          if (ok) this.markSteered(seat, message);
          else this.enqueue(seat, message.id, false);
        } else {
          this.enqueue(seat, message.id, false);
        }
      } else {
        if (request.model !== undefined && agentId === owner.id) seat.turnModel = request.model;
        this.enqueue(seat, message.id, true);
      }
    }
    return this.db.getMessage(message.id)!;
  }

  private enqueue(seat: Seat, messageId: string, flushSoon: boolean): void {
    if (!seat.queue.includes(messageId)) seat.queue.push(messageId);
    if (flushSoon) this.scheduleFlush(seat);
  }

  private scheduleFlush(seat: Seat, delay = QUEUE_DEBOUNCE_MS): void {
    if (seat.flushTimer) clearTimeout(seat.flushTimer);
    seat.flushTimer = setTimeout(() => {
      seat.flushTimer = null;
      void this.flush(seat).catch((error) => this.failSeat(seat, error));
    }, delay);
  }

  /** Starts a turn with all queued messages, if the seat is idle. */
  private async flush(seat: Seat): Promise<void> {
    if (seat.inTurn || seat.starting) return;
    if (seat.queue.length === 0 && seat.reactionNotes.length === 0 && !seat.roundPrompt && !seat.routine?.pendingPrompt) return;
    if (!seat.session) {
      const hostId = this.db.getAgent(seat.agentId)?.hostId ?? "";
      if (!this.locator.host(hostId)?.online()) {
        // Messages wait in the hub until the host is back (concept 3.2).
        this.setActivity(seat, "offline");
        return;
      }
      if (this.runningCount(hostId) >= this.options.maxParallelSessions) {
        if (!this.waiting.includes(seat.key)) this.waiting.push(seat.key);
        this.setActivity(seat, "queued");
        // An idle session only holds its slot: park it, closing it frees the slot for this one.
        void this.parkIdleSession(hostId);
        return;
      }
      try {
        await this.ensureSession(seat);
      } catch (error) {
        if (error instanceof HostOfflineError) {
          this.setActivity(seat, "offline");
          return;
        }
        throw error;
      }
    }
    if (seat.inTurn) return;
    if (seat.routine) return this.startRoutineTurn(seat);
    const messages = seat.queue
      .splice(0)
      .map((id) => this.db.getMessage(id))
      .filter(
        (m): m is Message =>
          !!m && (m.role === "agent" || m.delivery === "queued" || m.delivery === "delivered"),
      );
    const reactions = this.takeReactionNotes(seat);
    if (messages.length === 0 && !seat.roundPrompt && !reactions) return;

    const roundPrompt = seat.roundPrompt;
    seat.roundPrompt = null;
    seat.roundTurn = !!roundPrompt && !!seat.roundId;
    const input = roundPrompt
      ? {
          // The hub wrote the full round input; only a fresh session needs history.
          text: (seat.needsContext ? this.contextFor(seat, messages) : "") + roundPrompt,
          images: [],
        }
      : this.turnInput(seat, messages, true);
    if (!roundPrompt) {
      const refs = await this.linkReferences(messages);
      if (refs) input.text += refs;
    }
    if (reactions) {
      // Alone: a light turn the agent may answer or let pass with NO_REPLY.
      input.text = messages.length === 0 && !roundPrompt ? input.text + reactions + REACTION_ONLY_HINT : reactions + input.text;
    }
    seat.reactionTurn = !!reactions && messages.length === 0 && !roundPrompt;
    seat.needsContext = false;
    seat.inTurn = true;
    seat.delivered = [];
    for (const message of messages) this.markDelivered(seat, message);
    this.setActivity(seat, "working");
    if (seat.sessionRow) this.db.updateRuntimeSession(seat.sessionRow.id, {});
    // Show the agent's (empty) reply right away so the user sees activity.
    const reply = this.ensureTurnMessage(seat);
    // A reply to another agent belongs to their exchange from the start, so the
    // app can fold it away instead of showing it in the main conversation.
    // A request from another agent is answered to that agent (shown in the
    // exchange); an answer to this agent's own request is not.
    const request = messages.find(
      (m) =>
        m.role === "agent" && m.agentId && m.agentId !== seat.agentId && !this.replies.has(m.id),
    );
    seat.replyTo = roundPrompt ? null : (request?.agentId ?? null);
    const round = seat.roundTurn && seat.roundId ? this.rounds.get(seat.roundId) : undefined;
    const foldWith = round ? this.roundPeers(round, seat.agentId) : seat.replyTo ? [seat.replyTo] : [];
    if (foldWith.length > 0) {
      reply.mentions = foldWith;
      this.persistTurnMessage(seat);
    }
    try {
      await seat.session!.startTurn(input);
    } catch (error) {
      this.finishTurn(seat, "failed", String((error as Error)?.message ?? error));
    }
  }

  private markDelivered(seat: Seat, message: Message): void {
    if (message.role === "user" && message.delivery === "queued") {
      message.delivery = "delivered";
      this.db.saveMessage(message);
      this.emitMessage(message);
    }
    seat.delivered.push(message.id);
  }

  /**
   * A message folded into the running turn. The agent output so far is closed
   * as its own message, so the reply continues below the user's message.
   */
  private markSteered(seat: Seat, message: Message): void {
    const current = seat.turnMessage;
    if (current) {
      current.parts = current.parts.filter((p) => !(p.type === "text" && p.text.length === 0));
      current.streaming = false;
      if (current.parts.length > 0) {
        this.persistTurnMessage(seat);
      } else {
        // Nothing shown yet: drop the placeholder so the reply appears below.
        this.db.deleteMessage(current.id);
        this.emitMessage({ ...current, parts: [] });
      }
      seat.turnMessage = null;
    }
    // Keep the user message after the closed agent message.
    message.createdAt = Math.max(message.createdAt, (current?.createdAt ?? 0) + 1);
    this.markDelivered(seat, message);
    this.db.saveMessage(message);
    this.emitMessage(message);
  }

  /** The voice call all of these messages came from, if they share one. */
  private voiceCallOf(messageIds: string[]): string | null {
    const calls = new Set(messageIds.map((id) => this.db.getMessage(id)?.voiceSessionId ?? null));
    const [only] = [...calls];
    return calls.size === 1 && only ? only : null;
  }

  /**
   * Voice calls the agent has not heard about in its session (docs/voice.md, "In the chat"):
   * their summary, or what was said while the summary is still being written. `since` null =
   * a fresh session: the last few calls.
   */
  private voiceCallsContext(seat: Seat, since: number | null): string {
    const ended = this.db
      .listVoiceSessions(seat.projectId)
      .filter((c) => c.agentId === seat.agentId && c.endedAt !== null && (since === null || c.endedAt > since))
      .slice(-VOICE_CALLS_CONTEXT);
    if (ended.length === 0) return "";
    const notes = ended.map((call) => {
      const minutes = Math.max(1, Math.round((call.endedAt! - call.startedAt) / 60_000));
      const when = new Date(call.startedAt).toISOString().slice(0, 16).replace("T", " ");
      let body = call.summary?.trim() ?? "";
      if (!body) {
        const said = this.db
          .listVoiceMessages(call.id)
          .flatMap((m) => m.parts.filter((p) => p.type === "voice").map((p) => (p.type === "voice" ? `${p.speaker === "user" ? "User" : "You (voice)"}: ${p.text}` : "")));
        body = said.join("\n").slice(-VOICE_TRANSCRIPT_CHARS);
      }
      return `[Voice call with the user, ${when} UTC, ${minutes} min${call.summary ? "; summary" : "; what was said"}:]\n${body || "(nothing was said)"}`;
    });
    return notes.join("\n\n") + "\n[End of voice calls.]\n\n";
  }

  private textOf(message: Message): string {
    return message.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
  }

  private speaker(message: Message, seat: Seat): string {
    if (message.role === "user") return "User";
    if (message.agentId === seat.agentId) return "You";
    const agent = message.agentId ? this.db.getAgent(message.agentId) : undefined;
    return `${agent?.name ?? "Another agent"} (agent)`;
  }

  /** Whether a message was addressed to this seat's agent (it got it as input). */
  private addressedTo(message: Message, seat: Seat): boolean {
    if (message.mentions.includes(seat.agentId)) return true;
    if (message.role !== "user") return false;
    if (message.mentions.length > 0) return message.mentions.includes(seat.agentId);
    return this.db.getProject(seat.projectId)?.agentId === seat.agentId;
  }

  /** The quoted message as a Markdown quote, as the agent should read it. */
  private quoteOf(message: Message, seat: Seat): string {
    const q = message.quote;
    if (!q) return "";
    const who = q.author === "user" ? "the user" : q.author === seat.agentId ? "you" : (this.db.getAgent(q.author)?.name ?? "another agent");
    return `[Quoting a message by ${who}:]\n${q.text.split("\n").map((l) => `> ${l}`).join("\n")}\n\n`;
  }

  private turnInput(seat: Seat, messages: Message[], withContext: boolean): TurnInput {
    let text = messages
      .map((m) =>
        m.role === "agent"
          ? `[Message from ${this.speaker(m, seat)} in this project:]\n${this.textOf(m)}`
          : (m.voiceSessionId ? VOICE_TASK_HINT : "") + this.quoteOf(m, seat) + this.textOf(m),
      )
      .join("\n\n");
    if (withContext) {
      text =
        this.memoryContext(seat) +
        this.instructionsContext(seat) +
        (seat.needsContext ? this.knowledgeContext(seat) + this.workspaceContext(seat) : "") +
        this.contextFor(seat, messages) +
        this.agentDirectory(seat) +
        text;
    }
    const images = messages.flatMap((m) =>
      m.attachments
        .filter((a) => a.mime.startsWith("image/") && a.mime !== "image/svg+xml")
        .map((a) => ({ path: this.files.pathFor(a), mime: a.mime })),
    );
    // Other files (PDF, SVG, …): the host puts in where they are on its own disk.
    const files = messages.flatMap((m) =>
      m.attachments
        .filter((a) => !a.mime.startsWith("image/") || a.mime === "image/svg+xml")
        .map((a) => ({ path: this.files.pathFor(a), name: a.name, mime: a.mime })),
    );
    if (files.length > 0) {
      text += `\n\n[Attached files:]\n${files.map((f, i) => `- "${f.name}" (${f.mime}): ⟪file:${i}⟫`).join("\n")}`;
      if (files.some((f) => f.mime.startsWith("video/"))) text += `\n${VIDEO_HINT}`;
    }
    return { text, images, files };
  }

  /**
   * What the agent has not seen yet: earlier messages for a fresh session, or
   * the messages of others since its last reply (guests, concept 3.13).
   */
  private contextFor(seat: Seat, current: Message[]): string {
    const currentIds = new Set(current.map((m) => m.id));
    const line = (m: Message) => `${this.speaker(m, seat)}: ${this.textOf(m).slice(0, 1500)}`;
    if (seat.needsContext) {
      const earlier = this.db
        .listMessages(seat.projectId, CONTEXT_MESSAGES + current.length)
        .filter((m) => !currentIds.has(m.id) && m.role !== "system" && this.textOf(m));
      const calls = this.voiceCallsContext(seat, null);
      if (earlier.length === 0) return this.guestNote(seat) + calls;
      return (
        this.guestNote(seat) +
        calls +
        "[Context: earlier messages in this project, oldest first:]\n" +
        earlier.map(line).join("\n\n") +
        "\n[End of context. New message follows.]\n\n"
      );
    }
    const since = this.db.lastAgentMessageAt(seat.projectId, seat.agentId);
    const missed = this.db
      .messagesSince(seat.projectId, since)
      .filter(
        (m) =>
          !currentIds.has(m.id) &&
          m.agentId !== seat.agentId &&
          m.role !== "system" &&
          !this.addressedTo(m, seat) &&
          this.textOf(m),
      )
      .slice(-MISSED_MESSAGES);
    const calls = this.voiceCallsContext(seat, since);
    if (missed.length === 0) return calls;
    return (
      calls +
      "[Messages in this project since your last reply, oldest first:]\n" +
      missed.map(line).join("\n\n") +
      "\n[End. New message for you follows.]\n\n"
    );
  }

  /**
   * The project's instructions from the user (like a channel canvas): in full for a
   * new session, again after a change, and as a reminder every
   * INSTRUCTIONS_REMINDER_TURNS turns, because the CLIs may compact long sessions.
   */
  private instructionsContext(seat: Seat): string {
    const project = this.db.getProject(seat.projectId);
    if (!project) return "";
    const text = project.instructions?.trim() ?? "";
    const fresh = seat.needsContext;
    const changed = project.instructionsUpdatedAt > seat.instructionsStamp;
    seat.instructionsStamp = project.instructionsUpdatedAt;
    seat.turnsSinceInstructions += 1;
    const reminder = !!text && seat.turnsSinceInstructions > INSTRUCTIONS_REMINDER_TURNS;
    if (!text) return changed && !fresh ? "[The user removed the instructions for this project.]\n\n" : "";
    if (!fresh && !changed && !reminder) return "";
    seat.turnsSinceInstructions = 0;
    const head = fresh
      ? "[Instructions for this project from the user. Follow them for everything in this project:]"
      : changed
        ? "[The user updated the instructions for this project. From now on these apply:]"
        : "[Reminder, instructions for this project from the user:]";
    return `${head}\n${text}\n[End of project instructions.]\n\n`;
  }

  /**
   * The agent's core memory: in full for a new session; later only the core
   * entries that changed (concept 3.12). Other notes are not listed: the agent
   * finds them with memory_list when a question needs them, so they do not pull
   * its answers towards old topics.
   */
  private memoryContext(seat: Seat): string {
    const notes = this.db.listMemory(seat.agentId).filter((n) => n.status === "active");
    const core = notes.filter((n) => n.kind === "core");
    const stamp = Math.max(0, ...notes.map((n) => n.updatedAt));
    const fresh = seat.needsContext;
    const since = seat.memoryStamp;
    seat.memoryStamp = stamp;
    if (!fresh && stamp <= since) return "";
    if (notes.length === 0) return fresh ? "" : "[Your Bustlebox memory is now empty.]\n\n";
    const line = (n: (typeof notes)[number]) => `- ${n.title}: ${n.content.slice(0, 600)}`;
    if (!fresh) {
      const updated = core.filter((n) => n.updatedAt > since);
      return updated.length ? `[Your Bustlebox memory changed (core entries):]\n${updated.map(line).join("\n")}\n\n` : "";
    }
    const others = notes.length - core.length;
    return (
      "[Your Bustlebox memory (core):]\n" +
      (core.map(line).join("\n") || "- (no core entries)") +
      (others ? `\n[${others} further notes; find them with memory_list when the question needs them.]` : "") +
      "\n\n"
    );
  }

  /**
   * Context for a new session: this project's own summary. Other projects are
   * not listed; the agent finds them with projects_search or projects_list when
   * the current one refers to them (concept 3.12).
   */
  private knowledgeContext(seat: Seat): string {
    const own = this.db.getSummary(seat.projectId);
    return own ? `[Summary of this project so far:]\n${own.summary}\n\n` : "";
  }

  /**
   * Project links in the new messages: add title, agent and current summary of
   * the linked project, and the linked message itself (concept 3.12).
   */
  private async linkReferences(messages: Message[]): Promise<string> {
    const refs = new Map<string, { projectId: string; messageId?: string }>();
    for (const m of messages) {
      for (const match of this.textOf(m).matchAll(/bustlebox:\/\/project\/[\w-]+(?:\?message=[\w-]+)?/g)) {
        const ref = parseProjectRef(match[0]);
        if (ref) refs.set(match[0], ref);
      }
    }
    if (refs.size === 0) return "";
    const blocks: string[] = [];
    for (const [link, ref] of [...refs].slice(0, 5)) {
      const project = this.db.getProject(ref.projectId);
      if (!project) {
        blocks.push(`- ${link}: (deleted)`);
        continue;
      }
      const owner = this.db.getAgent(project.agentId)?.name ?? "?";
      const summary = await Promise.race([
        this.locator.freshSummary(project.id),
        new Promise<string | null>((r) => setTimeout(() => r(this.db.getSummary(project.id)?.summary ?? null), 60_000)),
      ]);
      let block = `- "${project.kind === "general" ? "General" : project.title}" of ${owner} (${link})`;
      if (summary) block += `\n  Summary: ${summary.replace(/\n/g, "\n  ")}`;
      if (ref.messageId) {
        const linked = this.db.getMessage(ref.messageId);
        if (linked) block += `\n  Linked message (${linked.role === "user" ? "User" : (this.db.getAgent(linked.agentId ?? "")?.name ?? "Agent")}): ${this.textOf(linked).slice(0, 1500)}`;
      }
      blocks.push(block);
    }
    return `\n\n[Referenced projects (full history via project_read):]\n${blocks.join("\n")}`;
  }

  /** One line naming the agents this agent can address with @Name. */
  private agentDirectory(seat: Seat): string {
    const others = this.db.listAgents().filter((a) => a.id !== seat.agentId);
    if (others.length === 0) return "";
    return `[Agents you can address with @Name: ${others.map((a) => `@${a.name}`).join(", ")}]\n\n`;
  }

  private guestNote(seat: Seat): string {
    const project = this.db.getProject(seat.projectId);
    if (!project || project.agentId === seat.agentId) return "";
    const owner = this.db.getAgent(project.agentId);
    return `[You were added as a guest to the project "${project.title}" of the agent ${owner?.name ?? "?"}. Answer the user directly.]\n\n`;
  }

  // ---------------------------------------------------------------- sessions

  /** Sessions running (or starting) on one host; the limit is per machine (concept 3.19). */
  private runningCount(hostId: string): number {
    let count = 0;
    for (const seat of this.seats.values()) {
      if ((seat.session || seat.starting) && this.db.getAgent(seat.agentId)?.hostId === hostId) count++;
    }
    return count;
  }

  private async ensureSession(seat: Seat): Promise<void> {
    if (seat.session) return;
    if (seat.starting) return seat.starting;
    seat.starting = (async () => {
      this.setActivity(seat, "starting");
      const project = this.db.getProject(seat.projectId)!;
      const agent = this.db.getAgent(seat.agentId)!;
      const host = this.locator.host(agent.hostId);
      if (!host?.online()) throw new HostOfflineError(agent.hostId);
      // A guest on another computer cannot use the project's folder (it is a path on the owner's computer).
      const owner = this.db.getAgent(project.agentId);
      const projectFolder = agent.id === project.agentId || owner?.hostId === agent.hostId ? project.folder : null;
      const workspace = await this.prepareWorkspace(host, agent.id, project);
      seat.workspace = workspace;
      // Without a folder of the user the session starts in the project's folder in the workspace.
      const folder = projectFolder ?? workspace.projectFolder;

      // A routine run always starts fresh and never takes over the project's own session.
      let row = seat.routine ? undefined : this.db.activeRuntimeSession(project.id, agent.id);
      if (
        row &&
        (row.runtime !== agent.runtime ||
          row.folder !== folder ||
          Date.now() - row.lastUsedAt > FRESH_SESSION_AFTER_MS ||
          !row.runtimeSessionId)
      ) {
        this.db.endRuntimeSession(
          row.id,
          row.runtime !== agent.runtime ? "runtime_changed" : row.folder !== folder ? "folder_changed" : "fresh",
        );
        row = undefined;
      }
      const resumeId = row?.runtimeSessionId ?? null;
      if (!row) {
        row = this.db.insertRuntimeSession(
          {
            projectId: project.id,
            agentId: agent.id,
            runtime: agent.runtime,
            runtimeSessionId: null,
            folder,
            model: seat.routine?.model ?? (agent.id === project.agentId ? project.model : null) ?? agent.model,
          },
          seat.routine?.routineId ?? null,
        );
        seat.needsContext = true;
      }
      seat.sessionRow = row;
      seat.parked = false;
      const info = folder === workspace.projectFolder ? { config: [], rules: [] } : await host.inspectFolder(folder);
      const trusted = await this.folderTrust(seat, host, folder, info);
      let systemPrompt = buildSystemPrompt(agent, this.locator.uiLanguage(), {
        root: workspace.root,
        projectFolder: workspace.projectFolder,
        userFolder: projectFolder,
      });
      if (!trusted) systemPrompt += this.rulesAsText(info);
      // Gemini reads only GEMINI.md natively; AGENTS.md comes along as text.
      else if (agent.runtime === "gemini") systemPrompt += this.rulesAsText(info, ["AGENTS.md"]);
      const model = seat.turnModel ?? (agent.id === project.agentId ? project.model : null) ?? agent.model;
      const generation = ++seat.generation;
      seat.session = await host.openSession(
        {
          runtime: agent.runtime,
          folder,
          extraFolders: folder === workspace.root ? [] : [workspace.root],
          systemPrompt,
          trusted,
          model,
          effort: (agent.id === project.agentId ? project.effort : null) ?? agent.effort,
          permissionMode: agent.permissionMode,
          hubMcpUrl: this.locator.hubMcpUrl(agent.id, project.id, seat.routine?.runId),
          access: this.accessFor(agent),
          resumeId,
        },
        {
        allowedTools: () => this.db.getAgent(seat.agentId)?.allowedTools ?? [],
        onEvent: (event) => {
          if (seat.generation === generation) this.onRuntimeEvent(seat, event);
        },
        requestApproval: (request, signal) =>
          new Promise((resolve) => {
            this.addApproval(seat, request, resolve);
            signal.addEventListener("abort", () => this.resolveApproval(request.id, "deny", "expired"));
          }),
        },
      );
    })();
    try {
      await seat.starting;
    } finally {
      seat.starting = null;
    }
  }

  /**
   * The agent's workspace with this project's folder in it. A guest keeps its
   * notes on the project in its own workspace, apart from its own projects.
   * Hosts that do not know workspaces yet fall back to the plain folder.
   */
  private async prepareWorkspace(host: Host, agentId: string, project: StoredProject): Promise<PreparedWorkspace> {
    const projectDir = this.workspaceDirFor(agentId, project);
    try {
      return await host.prepareWorkspace(agentId, projectDir);
    } catch (error) {
      console.error("workspace", (error as Error)?.message ?? error);
      const root = await host.workspaceFor(agentId);
      return { root, projectFolder: root, index: { project: [], shared: [], others: [] } };
    }
  }

  /** The project's folder name in this agent's workspace (projects/<dir>). */
  workspaceDirFor(agentId: string, project: StoredProject): string {
    const dir = this.db.workspaceDir(project.id);
    return agentId === project.agentId ? dir : `guest-${dir}`.slice(0, 80).replace(/-+$/, "");
  }

  /** What is in the agent's workspace, for a new session. */
  private workspaceContext(seat: Seat): string {
    const ws = seat.workspace;
    if (!ws || ws.projectFolder === ws.root) return "";
    const list = (files: string[], total = files.length) => {
      if (!files.length) return "(empty)";
      const more = total - files.length;
      return files.join(", ") + (more > 0 ? ` and ${more} more (most recently changed listed)` : "");
    };
    const others = ws.index.others.map((o) => `projects/${o.dir}/ (${o.files} files)`).join(", ");
    const rel = ws.projectFolder.slice(ws.root.length + 1);
    return (
      `[Files in your workspace ${ws.root}:]\n` +
      `- this project (${rel}/): ${list(ws.index.project, ws.index.projectTotal)}\n` +
      `- shared/: ${list(ws.index.shared, ws.index.sharedTotal)}\n` +
      (others ? `- other projects: ${others}\n` : "") +
      "\n"
    );
  }

  /**
   * Folder trust (concept 3.17): a folder with project configuration that can
   * run code (hooks, MCP servers, settings) needs the user's OK once. Without
   * it the agent only gets the folder's rules as text.
   */
  private async folderTrust(seat: Seat, host: Host, folder: string, info: FolderInfo): Promise<boolean> {
    if (info.config.length === 0) return true;
    const decided = this.db.getTrust(host.id, folder);
    if (decided !== undefined) return decided;
    const id = `trust-${randomUUID()}`;
    const message = this.visibleTurnMessage(seat);
    message.parts.push({ type: "trust", id, folder, found: [...info.rules.map((r) => r.file), ...info.config], status: "pending" });
    this.persistTurnMessage(seat);
    this.setActivity(seat, "waiting_approval");
    const decision = await new Promise<"allow" | "deny" | "always">((resolve) => {
      this.approvals.set(id, { resolve, messageId: message.id, seatKey: seat.key });
    });
    const trusted = decision !== "deny";
    this.db.setTrust(host.id, folder, trusted);
    this.setActivity(seat, "starting");
    return trusted;
  }

  /**
   * Rule files given to the agent as plain text: all of them for an untrusted
   * folder, or the ones a runtime does not read itself (`only`).
   */
  private rulesAsText(info: FolderInfo, only?: string[]): string {
    const blocks = info.rules.filter((r) => !only || only.includes(r.file)).map((r) => `--- ${r.file} ---\n${r.content}`);
    if (blocks.length === 0) return "";
    const intro = only
      ? "Follow the rules of the working folder, given here as text:"
      : "The working folder is not trusted by the user, so its project settings, hooks and MCP servers are " +
        "not loaded. Follow its rules, given here as text:";
    return `\n\n${intro}\n\n${blocks.join("\n\n")}`;
  }

  /** The agent's access profile as the host needs it (Keychain references only). */
  private accessFor(agent: Agent): AccessProfile | null {
    if (!agent.accessProfileId) return null;
    const profile = this.db.getAccessProfile(agent.accessProfileId);
    if (!profile) return null;
    if (profile.hostId !== agent.hostId) throw new Error(`The access "${profile.name}" belongs to another computer.`);
    if (profile.runtime !== agent.runtime) throw new Error(`The access "${profile.name}" is for another AI tool.`);
    return accessEnv(profile);
  }

  /**
   * Closes the session. A parked session keeps its runtime session open in the
   * database, so the next message resumes the same conversation.
   */
  private async closeSession(seat: Seat, reason: string, park = false): Promise<void> {
    const session = seat.session;
    seat.session = null;
    if (session) seat.generation++;
    if (seat.sessionRow && !park) this.db.endRuntimeSession(seat.sessionRow.id, reason);
    // Closing a parked seat for good (project closed, shutdown, …) ends its kept session too.
    if (seat.parked && !park && !session) this.forgetParked(seat, reason);
    if (park) seat.parked = true;
    seat.sessionRow = null;
    if (seat.inTurn) this.finishTurn(seat, "interrupted");
    for (const [id, approval] of this.approvals) {
      if (approval.seatKey === seat.key) this.resolveApproval(id, "deny", "expired");
    }
    await session?.close().catch(() => undefined);
    // A new message may have started a fresh session meanwhile: don't report that one as idle.
    if (!seat.session && !seat.starting && !seat.inTurn) this.setActivity(seat, "idle");
    this.startWaiting();
  }

  /** An open session that is doing nothing and has nothing pending. */
  private parkable(seat: Seat): boolean {
    if (!seat.session || seat.starting || seat.inTurn || seat.routine || seat.activity !== "idle") return false;
    if (seat.queue.length > 0 || seat.reactionNotes.length > 0 || seat.roundPrompt || seat.restartAfterTurn) return false;
    for (const approval of this.approvals.values()) if (approval.seatKey === seat.key) return false;
    return true;
  }

  /**
   * The slot limit counts open sessions, and sessions stay open after a turn.
   * Parks the longest-idle session on the host so a waiting seat can start;
   * the limit then only holds back agents that really work at the same time.
   */
  private async parkIdleSession(hostId: string): Promise<void> {
    let oldest: Seat | null = null;
    for (const seat of this.seats.values()) {
      if (!this.parkable(seat) || this.db.getAgent(seat.agentId)?.hostId !== hostId) continue;
      if (!oldest || seat.idleSince < oldest.idleSince) oldest = seat;
    }
    if (oldest) await this.closeSession(oldest, "parked", true);
  }

  /** A parked session will not be resumed: the next message starts a fresh one. */
  private forgetParked(seat: Seat, reason: string): void {
    seat.parked = false;
    const row = this.db.activeRuntimeSession(seat.projectId, seat.agentId);
    if (row) this.db.endRuntimeSession(row.id, reason);
  }

  /** A turn ended: if seats on this host wait for a slot, make room. */
  private makeRoom(hostId: string): void {
    const waits = this.waiting.some((key) => {
      const seat = this.seats.get(key);
      return !!seat && this.db.getAgent(seat.agentId)?.hostId === hostId;
    });
    if (waits) void this.parkIdleSession(hostId);
  }

  private startWaiting(): void {
    for (const key of [...this.waiting]) {
      const seat = this.seats.get(key);
      const hostId = seat ? (this.db.getAgent(seat.agentId)?.hostId ?? "") : "";
      if (seat && this.runningCount(hostId) >= this.options.maxParallelSessions) continue;
      this.waiting.splice(this.waiting.indexOf(key), 1);
      if (seat) this.scheduleFlush(seat, 0);
    }
  }

  /** A host connected: start what waited for it (concept 3.2). */
  hostOnline(hostId: string): void {
    for (const seat of this.seats.values()) {
      if (seat.activity !== "offline" || this.db.getAgent(seat.agentId)?.hostId !== hostId) continue;
      // Straight to work: no "idle" in between, the queue is still waiting.
      this.scheduleFlush(seat, 0);
    }
  }

  /** A host went away: its sessions are gone, queued messages wait for it. */
  async hostOffline(hostId: string): Promise<void> {
    for (const seat of [...this.seats.values()]) {
      if (this.db.getAgent(seat.agentId)?.hostId !== hostId) continue;
      if (seat.inTurn) this.finishTurn(seat, "failed", "The computer this agent runs on went offline.");
      if (seat.session) await this.closeSession(seat, "host_offline");
      if (seat.queue.length > 0) this.setActivity(seat, "offline");
    }
  }

  // ---------------------------------------------------------------- runtime events

  private ensureTurnMessage(seat: Seat): Message {
    if (seat.turnMessage) return seat.turnMessage;
    const draft = {
      projectId: seat.projectId,
      role: "agent" as const,
      agentId: seat.agentId,
      parts: seat.routine
        ? [{ type: "routine" as const, event: "run" as const, routineId: seat.routine.routineId, name: seat.routine.name }]
        : [],
      attachments: [],
      mentions: [],
      mode: null,
      delivery: null,
      streaming: true,
      model: seat.sessionRow?.model ?? null,
      // The answer to tasks from a voice call belongs to that call (docs/voice.md, "In the chat").
      voiceSessionId: this.voiceCallOf(seat.delivered),
    };
    if (seat.routine?.hidden) {
      // Kept back (not stored, not sent) until it is clear the run reports.
      seat.turnMessage = { ...draft, id: `hidden-${randomUUID()}`, quote: null, reactions: [], voiceSessionId: null, createdAt: Date.now() };
      return seat.turnMessage;
    }
    const message = this.db.insertMessage(draft);
    seat.turnMessage = message;
    this.emitMessage(message);
    return message;
  }

  /** The turn message, made visible: a quiet routine run shows itself when it needs the user. */
  private visibleTurnMessage(seat: Seat): Message {
    const message = this.ensureTurnMessage(seat);
    if (!seat.routine?.hidden) return message;
    seat.routine.hidden = false;
    const { id: _hidden, ...rest } = message;
    const stored = this.db.insertMessage({ ...rest, createdAt: Date.now() });
    seat.turnMessage = stored;
    this.emitMessage(stored);
    return stored;
  }

  private persistTurnMessage(seat: Seat): void {
    if (!seat.turnMessage || seat.routine?.hidden) return;
    this.db.saveMessage(seat.turnMessage);
    this.emitMessage(seat.turnMessage);
  }

  private onRuntimeEvent(seat: Seat, event: RuntimeEvent): void {
    switch (event.type) {
      case "session_id":
        if (seat.sessionRow) {
          seat.sessionRow.runtimeSessionId = event.id;
          this.db.updateRuntimeSession(seat.sessionRow.id, { runtimeSessionId: event.id });
        }
        break;
      case "model":
        if (seat.sessionRow) {
          seat.sessionRow.model = event.model;
          this.db.updateRuntimeSession(seat.sessionRow.id, { model: event.model });
        }
        if (seat.turnMessage && seat.turnMessage.model !== event.model) {
          seat.turnMessage.model = event.model;
          this.persistTurnMessage(seat);
        }
        break;
      case "turn_started":
        if (!seat.inTurn) {
          // Unsolicited turn (e.g. a background task of the runtime finished).
          seat.inTurn = true;
          seat.delivered = [];
        }
        this.setActivity(seat, "working");
        this.ensureTurnMessage(seat);
        break;
      case "text_break": {
        const message = this.ensureTurnMessage(seat);
        const last = message.parts.at(-1);
        if (last?.type === "text" && last.text.length > 0) {
          message.parts.push({ type: "text", text: "" });
          this.persistTurnMessage(seat);
        }
        break;
      }
      case "text_delta": {
        let message = this.ensureTurnMessage(seat);
        const last = message.parts.at(-1);
        if (last?.type !== "text") {
          message.parts.push({ type: "text", text: "" });
          this.persistTurnMessage(seat);
        }
        const part = message.parts.at(-1) as Extract<MessagePart, { type: "text" }>;
        part.text += event.delta;
        // A text block that opens with @OtherAgent is addressed to that agent:
        // mark it right away so the app folds it into the exchange. Anything the
        // agent wrote before stays as its own message to the user.
        if (message.mentions.length === 0 && !seat.routine) {
          const opening = part.text.trimStart().match(/^@[^\s,.:;!?]+/u)?.[0];
          const early = opening ? this.mentionedAgents(opening, seat.agentId) : [];
          if (early.length > 0) {
            // Text before the @ that is only whitespace is no message of its own.
            const before = message.parts.slice(0, -1);
            const meaningful = before.some((p) => p.type !== "text" || p.text.trim().length > 0);
            if (!meaningful) message.parts = [part];
            if (message.parts.length > 1) {
              message.parts.pop();
              message.streaming = false;
              this.persistTurnMessage(seat);
              seat.turnMessage = null;
              message = this.ensureTurnMessage(seat);
              message.parts.push(part);
            }
            message.mentions = early;
            this.persistTurnMessage(seat);
          }
        }
        if (!seat.routine?.hidden) {
          this.bus.emit({ type: "message.delta", projectId: seat.projectId, messageId: message.id, delta: event.delta });
        }
        break;
      }
      case "tool_started": {
        const message = this.ensureTurnMessage(seat);
        message.parts.push({ type: "tool", id: event.id, name: event.name, summary: event.summary, status: "running" });
        this.persistTurnMessage(seat);
        break;
      }
      case "tool_finished": {
        const message = seat.turnMessage;
        const part = message?.parts.find((p) => p.type === "tool" && p.id === event.id);
        if (part && part.type === "tool") {
          part.status = event.ok ? "done" : "error";
          if (event.output) part.output = event.output;
          this.persistTurnMessage(seat);
        }
        break;
      }
      case "turn_completed": {
        let error = event.error;
        if (event.errorCode === "model_not_found") {
          const agent = this.db.getAgent(seat.agentId);
          const model = seat.turnMessage?.model ?? seat.sessionRow?.model ?? seat.turnModel ?? agent?.model;
          if (agent && model) {
            this.locator.host(agent.hostId)?.markModelUnavailable(agent.runtime, model);
            error = `${MODEL_UNAVAILABLE}${model}`;
          }
        }
        this.finishTurn(seat, event.status, error);
        break;
      }
      case "closed":
        if (seat.session) {
          if (event.error) {
            const message = this.ensureTurnMessage(seat);
            message.parts.push({ type: "error", text: event.error });
          }
          void this.closeSession(seat, event.error ? "crashed" : "closed");
        }
        break;
    }
  }

  private finishTurn(seat: Seat, status: "completed" | "interrupted" | "failed", error?: string): void {
    if (seat.routine) return this.finishRoutineTurn(seat, status, error);
    const message = seat.turnMessage;
    // Files written while working on a task from a voice call show up in the chat.
    const call = message?.voiceSessionId ?? null;
    if (message && call) {
      // An answer written to be read (a draft, a list, a long text) that the agent did not put into
      // the chat itself goes there too; the voice still says the essentials.
      const answer = this.textOf(message);
      const posted = seat.callResult?.parts.some((p) => p.type === "text") ?? false;
      if (status === "completed" && !posted && isDocument(answer)) this.addCallResult(seat, call, { text: answer });
      // Written with its file tools, or named in the answer (e.g. written by a shell command).
      const files = [...new Set([...writtenFiles(message.parts), ...namedFiles(answer)])];
      if (files.length > 0) this.addCallResult(seat, call, { files });
    }
    if (message) {
      message.parts = message.parts.filter((p) => !(p.type === "text" && p.text.trim().length === 0));
      for (const part of message.parts) {
        if (part.type === "tool" && part.status === "running") part.status = status === "completed" ? "done" : "error";
        if (part.type === "approval" && part.status === "pending") part.status = "expired";
      }
      if (status === "failed") message.parts.push({ type: "error", text: error ?? "failed" });
      if (status === "interrupted") message.parts.push({ type: "error", text: this.shuttingDown ? RESTARTED : "interrupted" });
      // "Nothing to add" after a reaction (or ever): no message at all.
      if (/^\s*NO_REPLY\s*\.?\s*$/.test(this.textOf(message))) {
        message.parts = message.parts.filter((p) => p.type !== "text");
        // A reaction turn that only used tools (e.g. reacting back) leaves nothing to show.
        if (seat.reactionTurn && message.parts.every((p) => p.type === "tool" && p.status !== "error")) message.parts = [];
      }
      message.streaming = false;
      if (message.parts.length === 0) {
        this.db.deleteMessage(message.id);
        this.emitMessage({ ...message, parts: [] });
      } else {
        message.mentions = status === "completed" ? this.mentionedAgents(this.textOf(message), seat.agentId) : [];
        const round = seat.roundTurn && seat.roundId ? this.rounds.get(seat.roundId) : undefined;
        if (round) {
          // Round contributions stay in the exchange; the hub routes them.
          message.mentions = this.roundPeers(round, seat.agentId);
          this.replies.add(message.id);
        } else if (seat.replyTo && status === "completed") {
          // Answering another agent's request: the reply always goes back to it.
          if (!message.mentions.includes(seat.replyTo)) message.mentions = [seat.replyTo, ...message.mentions];
          this.replies.add(message.id);
        }
        this.persistTurnMessage(seat);
        this.db.touchAgentMessage(seat.projectId, Date.now());
      }
    }
    for (const id of seat.delivered) {
      const delivered = this.db.getMessage(id);
      // Cut off by a restart: stays "delivered" and is sent again afterwards.
      if (delivered && delivered.delivery === "delivered" && !this.shuttingDown && !this.stillPendingElsewhere(id, seat)) {
        delivered.delivery = "answered";
        this.db.saveMessage(delivered);
        this.emitMessage(delivered);
      }
    }
    seat.turnMessage = null;
    seat.callResult = null;
    seat.delivered = [];
    seat.inTurn = false;
    seat.reactionTurn = false;
    seat.turnModel = null;
    const wasReply = seat.replyTo !== null;
    seat.replyTo = null;
    const roundId = seat.roundTurn ? seat.roundId : null;
    if (seat.roundTurn) seat.roundId = null;
    seat.roundTurn = false;
    this.db.touchProject(seat.projectId);
    this.locator.projectActivity(seat.projectId);
    this.setActivity(seat, "idle");
    const kept = message && message.parts.length > 0 ? message : null;
    if (roundId && this.rounds.has(roundId)) {
      this.continueRound(this.rounds.get(roundId)!, seat.agentId, kept);
    } else if (kept && kept.mentions.length > 1 && !wasReply) {
      this.startRound(seat, kept);
    } else if (kept && kept.mentions.length > 0) {
      this.forwardToAgents(seat, kept);
    }
    if (seat.restartAfterTurn) {
      seat.restartAfterTurn = false;
      void this.closeSession(seat, "agent_changed").then(() => {
        if (seat.queue.length > 0) this.scheduleFlush(seat);
      });
      return;
    }
    if (seat.queue.length > 0) this.scheduleFlush(seat);
    else if (seat.reactionNotes.length > 0 && seat.session) this.scheduleFlush(seat, REACTION_DEBOUNCE_MS);
    else this.makeRoom(this.db.getAgent(seat.agentId)?.hostId ?? "");
  }

  /**
   * An agent addressed other agents with @Name in its reply: hand the message
   * to them in the same project. They never steer into a running turn.
   */
  private forwardToAgents(from: Seat, message: Message): void {
    const hops = this.hops.get(from.projectId) ?? 0;
    if (hops >= MAX_AGENT_HOPS) {
      const note = this.db.insertMessage({
        projectId: from.projectId,
        role: "system",
        agentId: null,
        parts: [{ type: "text", text: AGENT_HOP_LIMIT }],
        attachments: [],
        mentions: [],
        mode: null,
        delivery: null,
        streaming: false,
        model: null,
      });
      this.emitMessage(note);
      return;
    }
    this.hops.set(from.projectId, hops + 1);
    for (const agentId of message.mentions) {
      const seat = this.seat(from.projectId, agentId);
      this.enqueue(seat, message.id, !seat.inTurn);
    }
  }

  // ---------------------------------------------------------------- rounds

  private roundPeers(round: Round, self: string): string[] {
    return [round.moderator, ...round.members].filter((id) => id !== self);
  }

  private agentName(id: string): string {
    return this.db.getAgent(id)?.name ?? "?";
  }

  private startRound(from: Seat, message: Message): void {
    if ([...this.rounds.values()].some((r) => r.projectId === from.projectId)) {
      // One round per project; a second request is handled like a normal handover.
      this.forwardToAgents(from, message);
      return;
    }
    const hops = this.hops.get(from.projectId) ?? 0;
    if (hops >= MAX_AGENT_HOPS) {
      this.forwardToAgents(from, message); // emits the limit note
      return;
    }
    this.hops.set(from.projectId, hops + 1);
    const round: Round = {
      id: `${from.projectId}:${message.id}`,
      projectId: from.projectId,
      moderator: from.agentId,
      members: [...message.mentions],
      request: this.textOf(message),
      contributions: [],
      turn: 0,
    };
    this.rounds.set(round.id, round);
    this.replies.add(message.id);
    this.nextRoundTurn(round, message.id);
  }

  private nextRoundTurn(round: Round, lastMessageId: string): void {
    const total = round.members.length * ROUND_PASSES;
    if (round.turn >= total) {
      this.finishRound(round, lastMessageId);
      return;
    }
    const agentId = round.members[round.turn % round.members.length]!;
    const pass = Math.floor(round.turn / round.members.length) + 1;
    const names = round.members.map((id) => `@${this.agentName(id)}`).join(", ");
    const said = round.contributions.map((c) => `${this.agentName(c.agentId)}: ${c.text}`).join("\n\n");
    const prompt =
      `[Round with ${names}, started by @${this.agentName(round.moderator)}. Pass ${pass} of ${ROUND_PASSES}.]\n` +
      `Request from ${this.agentName(round.moderator)}:\n${round.request}\n\n` +
      (said ? `[Contributions so far, oldest first:]\n${said}\n\n` : "") +
      (pass === 1
        ? "[Your turn: give your contribution. You may react to what the others said.]"
        : "[Your turn to react: respond to the others, correct or agree. If you have nothing to add, say so in one sentence.]") +
      " Do not address anyone with @; the hub passes your answer on.";
    const seat = this.seat(round.projectId, agentId);
    seat.roundId = round.id;
    seat.roundPrompt = prompt;
    this.enqueue(seat, lastMessageId, !seat.inTurn);
  }

  private continueRound(round: Round, agentId: string, message: Message | null): void {
    round.contributions.push({
      agentId,
      messageId: message?.id ?? null,
      text: message ? this.textOf(message).slice(0, 4000) : "(no contribution)",
    });
    round.turn++;
    this.nextRoundTurn(round, message?.id ?? round.contributions.find((c) => c.messageId)?.messageId ?? "");
  }

  private finishRound(round: Round, lastMessageId: string): void {
    this.rounds.delete(round.id);
    const said = round.contributions.map((c) => `${this.agentName(c.agentId)}: ${c.text}`).join("\n\n");
    const seat = this.seat(round.projectId, round.moderator);
    seat.roundPrompt =
      `[The round you started is finished. Your request was:]\n${round.request}\n\n` +
      `[Contributions, oldest first:]\n${said}\n\n` +
      "[Now give the user the result, without @.]";
    this.enqueue(seat, lastMessageId, !seat.inTurn);
  }

  /** A message addressed to several agents is answered when the last one is done. */
  private stillPendingElsewhere(messageId: string, except: Seat): boolean {
    for (const seat of this.seats.values()) {
      if (seat === except) continue;
      if (seat.queue.includes(messageId) || (seat.inTurn && seat.delivered.includes(messageId))) return true;
    }
    return false;
  }

  private failSeat(seat: Seat, error: unknown): void {
    seat.starting = null;
    if (seat.routine) return this.finishRoutineTurn(seat, "failed", String((error as Error)?.message ?? error));
    const message = this.ensureTurnMessage(seat);
    message.parts.push({ type: "error", text: String((error as Error)?.message ?? error) });
    message.streaming = false;
    this.persistTurnMessage(seat);
    seat.turnMessage = null;
    for (const id of seat.queue.splice(0)) this.cancelMessage(id);
    seat.inTurn = false;
    this.setActivity(seat, "error");
  }

  // ---------------------------------------------------------------- approvals

  private addApproval(
    seat: Seat,
    request: { id: string; tool: string; summary: string; detail?: string; rememberAs?: string },
    resolve: (decision: "allow" | "deny" | "always") => void,
  ): void {
    const { id, tool, summary, detail, rememberAs } = request;
    // A quiet routine run that needs a decision shows itself.
    const message = this.visibleTurnMessage(seat);
    message.parts.push({
      type: "approval",
      id,
      tool,
      summary,
      ...(detail ? { detail } : {}),
      ...(rememberAs ? { rememberAs } : {}),
      status: "pending",
    });
    this.approvals.set(id, { resolve, rememberAs, messageId: message.id, seatKey: seat.key });
    this.persistTurnMessage(seat);
    this.setActivity(seat, "waiting_approval");
  }

  resolveApproval(id: string, decision: "allow" | "deny" | "always", status?: "expired"): boolean {
    const approval = this.approvals.get(id);
    if (!approval) return false;
    this.approvals.delete(id);
    const seat = this.seats.get(approval.seatKey);
    if (decision === "always" && seat && approval.rememberAs) {
      const agent = this.db.getAgent(seat.agentId);
      if (agent && !agent.allowedTools.includes(approval.rememberAs)) {
        const updated = this.db.updateAgent(agent.id, { allowedTools: [...agent.allowedTools, approval.rememberAs] });
        this.bus.emit({ type: "agent.upserted", agent: updated });
      }
    }
    const message =
      seat?.turnMessage?.id === approval.messageId ? seat.turnMessage : this.db.getMessage(approval.messageId);
    const part = message?.parts.find((p) => (p.type === "approval" || p.type === "trust") && p.id === id);
    if (message && part && part.type === "trust") {
      part.status = decision === "deny" || status === "expired" ? "untrusted" : "trusted";
      this.db.saveMessage(message);
      this.emitMessage(message);
    } else if (message && part && part.type === "approval") {
      part.status = status ?? (decision === "deny" ? "denied" : "allowed");
      this.db.saveMessage(message);
      this.emitMessage(message);
    }
    approval.resolve(decision);
    if (seat && ![...this.approvals.values()].some((a) => a.seatKey === seat.key)) {
      this.setActivity(seat, seat.inTurn ? "working" : seat.starting ? "starting" : "idle");
    }
    return true;
  }

  // ---------------------------------------------------------------- control

  /** Stops every agent working in the project. */
  // ---------------------------------------------------------------- reactions, deleting

  /** Toggles a reaction. The user's reactions on an agent message reach that agent. */
  react(messageId: string, emoji: string, by: string): Message {
    const message = this.db.getMessage(messageId);
    if (!message) throw new Error("message not found");
    const has = message.reactions.some((r) => r.emoji === emoji && r.by === by);
    message.reactions = has
      ? message.reactions.filter((r) => !(r.emoji === emoji && r.by === by))
      : [...message.reactions, { emoji, by }];
    this.db.setReactions(message.id, message.reactions);
    this.emitMessage(message);
    if (by === "user" && message.role === "agent" && message.agentId) {
      const seat = this.seat(message.projectId, message.agentId);
      seat.reactionNotes = seat.reactionNotes.filter((n) => !(n.messageId === message.id && n.emoji === emoji));
      if (!has) {
        seat.reactionNotes.push({ messageId: message.id, emoji });
        // A live, idle session answers soon; otherwise the note rides along with
        // the next turn (no session is started just for a reaction).
        if (seat.session && !seat.inTurn) this.scheduleFlush(seat, REACTION_DEBOUNCE_MS);
      }
    }
    return message;
  }

  /** Reaction notes still valid (the user may have taken one back), as agent input. */
  private takeReactionNotes(seat: Seat): string {
    const notes = seat.reactionNotes.splice(0);
    const lines = notes.flatMap(({ messageId, emoji }) => {
      const m = this.db.getMessage(messageId);
      if (!m || !m.reactions.some((r) => r.emoji === emoji && r.by === "user")) return [];
      return [`- ${emoji} on your message: "${this.textOf(m).replace(/\s+/g, " ").slice(0, 200)}"`];
    });
    return lines.length ? `[The user reacted to your messages:]\n${lines.join("\n")}\n\n` : "";
  }

  /**
   * Deletes one of the user's own messages (and takes it back if not yet delivered) or a
   * finished agent answer. The agent's CLI session keeps what it already saw.
   */
  async deleteMessage(messageId: string): Promise<void> {
    const message = this.db.getMessage(messageId);
    if (!message) throw new Error("message not found");
    if (message.role === "system") throw new Error("system notes cannot be deleted");
    if (message.role === "agent" && message.streaming) throw new Error("the answer is still being written");
    for (const seat of this.seats.values()) {
      seat.queue = seat.queue.filter((id) => id !== messageId);
    }
    this.db.deleteMessage(message.id);
    // Its files go too, unless another message (or an avatar) still uses them.
    for (const sha of new Set(message.attachments.map((a) => a.sha256))) {
      if (this.db.attachmentInUse(sha)) continue;
      this.files.remove(sha);
      this.db.deleteAttachment(sha);
    }
    this.emitMessage({ ...message, parts: [], attachments: [] });
  }

  async stop(projectId: string): Promise<void> {
    for (const [id, round] of this.rounds) if (round.projectId === projectId) this.rounds.delete(id);
    for (const seat of this.seatsOf(projectId)) {
      for (const id of seat.queue.splice(0)) this.cancelMessage(id);
      if (seat.inTurn) await seat.session?.interrupt().catch(() => undefined);
      if (seat.activity === "queued") {
        const index = this.waiting.indexOf(seat.key);
        if (index >= 0) this.waiting.splice(index, 1);
        this.setActivity(seat, "idle");
      }
    }
  }

  private cancelMessage(id: string): void {
    const message = this.db.getMessage(id);
    if (message && message.delivery === "queued") {
      message.delivery = "cancelled";
      this.db.saveMessage(message);
      this.emitMessage(message);
    }
  }

  /** Changes how a still-queued message is handled, or removes it. */
  async updateQueued(messageId: string, change: { mode?: FollowupMode; remove?: boolean }): Promise<void> {
    const message = this.db.getMessage(messageId);
    if (!message || message.delivery !== "queued") throw new Error("message is not queued");
    const seats = this.seatsOf(message.projectId).filter((s) => s.queue.includes(messageId));
    if (change.remove) {
      for (const seat of seats) seat.queue = seat.queue.filter((id) => id !== messageId);
      this.db.deleteMessage(messageId);
      this.emitMessage({ ...message, parts: [] });
      return;
    }
    if (change.mode) {
      message.mode = change.mode;
      this.db.saveMessage(message);
      this.emitMessage(message);
      if (change.mode !== "steer") return;
      for (const seat of seats) {
        if (!seat.inTurn || !seat.session) continue;
        const ok = await seat.session.steer(this.turnInput(seat, [message], false)).catch(() => false);
        if (ok) {
          seat.queue = seat.queue.filter((id) => id !== messageId);
          this.markSteered(seat, message);
        }
      }
    }
  }

  /** Applies agent changes to live sessions. */
  async agentChanged(before: Agent, after: Agent): Promise<void> {
    const restart =
      before.runtime !== after.runtime ||
      before.hostId !== after.hostId ||
      before.systemPrompt !== after.systemPrompt ||
      before.responseStyle !== after.responseStyle ||
      before.responseLanguage !== after.responseLanguage ||
      before.permissionMode !== after.permissionMode ||
      before.accessProfileId !== after.accessProfileId ||
      before.name !== after.name;
    for (const seat of this.seats.values()) {
      if (seat.agentId !== after.id) continue;
      if (!seat.session) {
        if (restart && seat.parked) this.forgetParked(seat, "agent_changed");
        continue;
      }
      if (restart) {
        // Takes effect with the next turn; a running turn finishes first.
        if (!seat.inTurn) await this.closeSession(seat, "agent_changed");
        else seat.restartAfterTurn = true;
        continue;
      }
      // Projects with their own model keep it.
      if (before.model !== after.model && !this.db.getProject(seat.projectId)?.model) {
        await seat.session.setModel(after.model).catch(() => undefined);
      }
      if (before.effort !== after.effort && !this.db.getProject(seat.projectId)?.effort) {
        await seat.session.setEffort(after.effort).catch(() => undefined);
      }
    }
  }

  /** Sets a project's instructions (agent on request, or the user's undo); empty removes them. */
  async setInstructions(projectId: string, text: string | null): Promise<void> {
    const before = this.db.getProject(projectId);
    if (!before) throw new Error("project not found");
    const after = this.db.updateProject(projectId, { instructions: text?.trim() ? text.trim() : null });
    await this.projectChanged(before, after);
    this.bus.emit({ type: "project.upserted", project: this.projectWithActivity(after) });
  }

  /** Sets an agent's own system prompt (agent on request, or the user's undo). Applies from its next turn. */
  async setSystemPrompt(agentId: string, text: string): Promise<void> {
    const before = this.db.getAgent(agentId);
    if (!before) throw new Error("agent not found");
    const after = this.db.updateAgent(agentId, { systemPrompt: text.trim() });
    await this.agentChanged(before, after);
    this.bus.emit({ type: "agent.upserted", agent: after });
  }

  async projectChanged(before: StoredProject, after: StoredProject): Promise<void> {
    if (before.model !== after.model) {
      // The project's model applies to the owner's running session right away.
      const owner = this.db.getAgent(after.agentId);
      for (const seat of this.seatsOf(after.id)) {
        if (seat.agentId !== after.agentId || !seat.session || seat.routine) continue;
        seat.turnModel = after.model;
        await seat.session.setModel(after.model ?? owner?.model ?? null).catch(() => undefined);
      }
    }
    if (before.effort !== after.effort) {
      // Same for the thinking effort.
      const owner = this.db.getAgent(after.agentId);
      for (const seat of this.seatsOf(after.id)) {
        if (seat.agentId !== after.agentId || !seat.session || seat.routine) continue;
        await seat.session.setEffort(after.effort ?? owner?.effort ?? null).catch(() => undefined);
      }
    }
    if (before.folder === after.folder) return;
    for (const seat of this.seatsOf(after.id)) {
      if (!seat.session) continue;
      if (seat.inTurn) seat.restartAfterTurn = true;
      else await this.closeSession(seat, "folder_changed");
    }
  }

  async closeProject(projectId: string): Promise<void> {
    for (const seat of this.seatsOf(projectId)) {
      if (seat.flushTimer) clearTimeout(seat.flushTimer);
      await this.closeSession(seat, "project_closed");
      this.seats.delete(seat.key);
    }
  }

  /** Closes all seats of an agent (e.g. before deleting it). */
  async closeAgent(agentId: string): Promise<void> {
    for (const seat of [...this.seats.values()].filter((s) => s.agentId === agentId)) {
      if (seat.flushTimer) clearTimeout(seat.flushTimer);
      await this.closeSession(seat, "agent_deleted");
      this.seats.delete(seat.key);
    }
  }

  /**
   * After a restart: user messages that were waiting or cut off go to their
   * agents again, so an update never silently drops a request.
   */
  resumeAfterRestart(messages: Message[]): number {
    let count = 0;
    for (const message of messages) {
      const project = this.db.getProject(message.projectId);
      if (!project || project.status !== "active") continue;
      message.delivery = "queued";
      this.db.saveMessage(message);
      this.emitMessage(message);
      const targets = message.mentions.length > 0 ? message.mentions : [project.agentId];
      for (const agentId of targets) {
        if (!this.db.getAgent(agentId)) continue;
        this.enqueue(this.seat(project.id, agentId), message.id, true);
        count++;
      }
    }
    return count;
  }

  private shuttingDown = false;

  async closeAll(): Promise<void> {
    this.shuttingDown = true;
    await Promise.all([...this.seats.values()].map((seat) => this.closeSession(seat, "shutdown")));
  }

  // ---------------------------------------------------------------- routines (concept 3.14)

  private routineKey(projectId: string, agentId: string, routineId: string): string {
    return `${projectId}:${agentId}:routine:${routineId}`;
  }

  /** Whether a run of this routine is still going. */
  routineRunning(routineId: string): boolean {
    return [...this.seats.values()].some((s) => s.routine?.routineId === routineId);
  }

  /**
   * Starts a routine run in its project: a fresh session of its own, next to the
   * project's conversation. "busy" = the previous run is still going.
   */
  runRoutine(request: RoutineRunRequest): "started" | "busy" | "offline" {
    if (this.routineRunning(request.routineId)) return "busy";
    const agent = this.db.getAgent(request.agentId);
    if (!agent || !this.locator.host(agent.hostId)?.online()) return "offline";
    const seat = this.seat(request.projectId, request.agentId, this.routineKey(request.projectId, request.agentId, request.routineId));
    seat.routine = { ...request, hidden: request.notify !== "always", timedOut: false, timer: null, pendingPrompt: request.prompt };
    seat.turnModel = request.model;
    seat.routine.timer = setTimeout(() => {
      if (!seat.routine) return;
      seat.routine.timedOut = true;
      if (seat.inTurn) void seat.session?.interrupt().catch(() => undefined);
      else this.finishRoutineTurn(seat, "failed", "time limit");
    }, Math.max(1, request.maxMinutes) * 60_000);
    this.scheduleFlush(seat, 0);
    return "started";
  }

  private async startRoutineTurn(seat: Seat): Promise<void> {
    const routine = seat.routine!;
    const prompt = routine.pendingPrompt;
    if (!prompt) return;
    routine.pendingPrompt = null;
    // Core memory, the project's summary and the agent directory, like a fresh project session.
    seat.needsContext = true;
    const text = this.memoryContext(seat) + this.instructionsContext(seat) + this.knowledgeContext(seat) + this.workspaceContext(seat) + this.agentDirectory(seat) + prompt;
    seat.needsContext = false;
    seat.inTurn = true;
    seat.delivered = [];
    this.setActivity(seat, "working");
    this.ensureTurnMessage(seat);
    try {
      await seat.session!.startTurn({ text, images: [] });
    } catch (error) {
      this.finishTurn(seat, "failed", String((error as Error)?.message ?? error));
    }
  }

  /** End of a routine run: decide whether it reports in the project, then close its session. */
  private finishRoutineTurn(seat: Seat, status: "completed" | "interrupted" | "failed", error?: string): void {
    const routine = seat.routine;
    if (!routine) return;
    if (routine.timer) clearTimeout(routine.timer);
    let outcome: RoutineRunResult["status"] = status === "completed" ? "done" : "failed";
    const errorText = routine.timedOut ? "time limit" : status === "interrupted" ? "interrupted" : status === "failed" ? (error ?? "failed") : null;
    let message = seat.turnMessage;
    let output = "";
    let messageId: string | null = null;
    if (message) {
      message.parts = message.parts.filter((p) => !(p.type === "text" && p.text.trim().length === 0));
      for (const part of message.parts) {
        if (part.type === "tool" && part.status === "running") part.status = status === "completed" ? "done" : "error";
        if (part.type === "approval" && part.status === "pending") part.status = "expired";
      }
      // The agent's own verdict in the last line (see the routine prompt).
      const last = [...message.parts].reverse().find((p) => p.type === "text");
      if (last && last.type === "text") {
        const verdict = last.text.match(ROUTINE_STATUS_LINE);
        if (verdict) {
          last.text = last.text.replace(ROUTINE_STATUS_LINE, "").trimEnd();
          if (verdict[1]!.toLowerCase() === "attention" && outcome === "done") outcome = "attention";
        }
      }
      message.parts = message.parts.filter((p) => !(p.type === "text" && p.text.trim().length === 0));
      if (errorText) message.parts.push({ type: "error", text: errorText });
      output = this.textOf(message);
      message.streaming = false;
      const content = message.parts.some((p) => p.type !== "routine");
      const report =
        content && (!routine.hidden || routine.notify === "always" || (routine.notify === "problems" && outcome !== "done"));
      if (report) {
        // Re-read: visibleTurnMessage replaces the hidden draft.
        seat.turnMessage = message;
        message = this.visibleTurnMessage(seat);
        this.persistTurnMessage(seat);
        this.db.touchAgentMessage(seat.projectId, Date.now());
        messageId = message.id;
      } else if (!routine.hidden) {
        this.db.deleteMessage(message.id);
        this.emitMessage({ ...message, parts: [] });
      }
    }
    seat.routine = null;
    seat.turnMessage = null;
    seat.callResult = null;
    seat.delivered = [];
    seat.inTurn = false;
    seat.turnModel = null;
    seat.queue = [];
    if (messageId) {
      this.db.touchProject(seat.projectId);
      this.locator.projectActivity(seat.projectId);
    }
    routine.onDone({ status: outcome, messageId, output, error: errorText });
    void this.closeSession(seat, "routine_done").finally(() => {
      if (seat.flushTimer) clearTimeout(seat.flushTimer);
      const index = this.waiting.indexOf(seat.key);
      if (index >= 0) this.waiting.splice(index, 1);
      this.seats.delete(seat.key);
      this.emitProject(seat.projectId);
    });
  }

  /** Whether the agent's current turn in this project was started by the user's own message (concept 3.14). */
  turnByUser(projectId: string, agentId: string): boolean {
    const seat = this.seats.get(`${projectId}:${agentId}`);
    if (!seat?.inTurn) return false;
    return seat.delivered.some((id) => this.db.getMessage(id)?.role === "user");
  }

  /**
   * Adds a part (e.g. the "routine created" card) to the agent's running answer
   * in the project, or posts it as a message of its own when there is none.
   */
  addAgentPart(projectId: string, agentId: string, part: MessagePart, routineId?: string): void {
    const key = routineId ? this.routineKey(projectId, agentId, routineId) : `${projectId}:${agentId}`;
    const seat = this.seats.get(key);
    if (seat?.inTurn) {
      const message = this.visibleTurnMessage(seat);
      message.parts.push(part, { type: "text", text: "" });
      this.persistTurnMessage(seat);
      return;
    }
    this.postAgentMessage(projectId, agentId, [part]);
  }

  /**
   * A file the agent shares (hub tool share_file): attached to its running
   * answer, or to a message of its own when there is none.
   */
  attachFile(projectId: string, agentId: string, ref: AttachmentRef, routineId?: string): void {
    const key = routineId ? this.routineKey(projectId, agentId, routineId) : `${projectId}:${agentId}`;
    const seat = this.seats.get(key);
    const call = seat?.inTurn ? (seat.turnMessage?.voiceSessionId ?? null) : null;
    if (seat?.inTurn && call) {
      // During a voice call the answer stays in the call; the file goes to the chat.
      this.addCallResult(seat, call, { attachment: ref });
      return;
    }
    if (seat?.inTurn) {
      const message = this.visibleTurnMessage(seat);
      // Shared again in the same answer (revised meanwhile): the newer version replaces the older one.
      const same = message.attachments.findIndex((a) => a.sha256 === ref.sha256 || a.name === ref.name);
      if (same >= 0) message.attachments[same] = ref;
      else message.attachments.push(ref);
      this.persistTurnMessage(seat);
      return;
    }
    const message = this.postAgentMessage(projectId, agentId, []);
    message.attachments = [ref];
    this.db.saveMessage(message);
    this.emitMessage(message);
  }

  /**
   * Hub tool post_to_chat: a text the agent made during a voice call goes into the chat (the
   * conversation stays in the call). Returns false when the agent's running turn is not from a call.
   */
  postCallResult(projectId: string, agentId: string, text: string): boolean {
    const seat = this.seats.get(`${projectId}:${agentId}`);
    const call = seat?.inTurn ? (seat.turnMessage?.voiceSessionId ?? null) : null;
    if (!seat || !call) return false;
    this.addCallResult(seat, call, { text });
    return true;
  }

  /** Adds to the turn's result message from a voice call, creating it once there is something to show. */
  private addCallResult(seat: Seat, sessionId: string, add: { text?: string; files?: string[]; attachment?: AttachmentRef }): void {
    const existing = seat.callResult;
    const text = add.text?.trim() ?? "";
    // Files the agent already names in its text are linked there.
    const named = existing ? this.textOf(existing) : "";
    const known = existing?.parts.find((p) => p.type === "call_result");
    // Named by its path or file name (agents often give the path relative to their workspace).
    const mentioned = (f: string) => named.includes(f) || named.includes(f.split("/").pop() ?? f);
    const files = (add.files ?? []).filter((f) => !mentioned(f) && !(known?.type === "call_result" && known.files.includes(f)));
    if (!text && files.length === 0 && !add.attachment) return;
    const message = existing ?? this.postAgentMessage(seat.projectId, seat.agentId, [{ type: "call_result", sessionId, files: [] }], { silent: true });
    seat.callResult = message;
    const marker = message.parts.find((p) => p.type === "call_result");
    if (text) message.parts.push({ type: "text", text });
    if (marker?.type === "call_result") marker.files.push(...files);
    if (add.attachment) {
      const ref = add.attachment;
      const same = message.attachments.findIndex((a) => a.sha256 === ref.sha256 || a.name === ref.name);
      if (same >= 0) message.attachments[same] = ref;
      else message.attachments.push(ref);
    }
    this.db.saveMessage(message);
    this.emitMessage(message);
    this.emitProject(seat.projectId);
  }

  /** A message the hub writes in an agent's name (no tokens), e.g. "missed runs" (concept 3.14). */
  postAgentMessage(projectId: string, agentId: string, parts: MessagePart[], options: { silent?: boolean } = {}): Message {
    const message = this.db.insertMessage({
      projectId,
      role: "agent",
      agentId,
      parts,
      attachments: [],
      mentions: [],
      mode: null,
      delivery: null,
      streaming: false,
      model: null,
    });
    this.db.touchProject(projectId);
    this.db.touchAgentMessage(projectId, message.createdAt);
    // silent: the caller fills the message first and sends it then.
    if (!options.silent) {
      this.emitMessage(message);
      this.emitProject(projectId);
    }
    return message;
  }

  /** Changes a part of a stored message in place (e.g. the decision on a "missed runs" card). */
  updatePart(messageId: string, match: (part: MessagePart) => boolean, change: (part: MessagePart) => MessagePart): Message | undefined {
    const message = this.db.getMessage(messageId);
    if (!message) return undefined;
    message.parts = message.parts.map((p) => (match(p) ? change(p) : p));
    this.db.saveMessage(message);
    this.emitMessage(message);
    return message;
  }
}

/** Tools that write files: Claude Code (path in the summary) and Codex (paths, comma-separated). */
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "file_change"]);

/** Files a turn wrote, in order, each once (for the results of a voice call). */
export function writtenFiles(parts: MessagePart[]): string[] {
  const files: string[] = [];
  const add = (value: string) => value && !files.includes(value) && files.push(value);
  for (const part of parts) {
    if (part.type !== "tool" || part.status !== "done") continue;
    if (WRITE_TOOLS.has(part.name)) for (const path of part.summary.split(", ")) add(path.trim());
    // Shell commands that write a document (`cat > notes.md`, `tee plan.md`), as Codex often does.
    else if (SHELL_TOOLS.has(part.name)) {
      for (const match of part.summary.matchAll(SHELL_WRITE)) if (!/^\/(tmp|private|var|dev)\//.test(match[1]!)) add(match[1]!.replace(/^\.\//, ""));
    }
  }
  return files;
}

const SHELL_TOOLS = new Set(["Bash", "command", "run_shell_command"]);
/** The target of a redirect or tee, when it names a document (not /dev/null, not a log). */
const SHELL_WRITE = /(?:[^<>&\d]>>?|\btee(?:\s+-a)?)\s*['"]?((?:\/|\.\/)?[\w.\/-]+\.(?:md|markdown|txt|csv|tsv|json|ya?ml|toml|html?|svg))\b/gi;

/**
 * Whether an answer is meant to be read rather than heard: long, or structured with Markdown
 * (headings, lists, tables, code, bold labels). Short spoken answers stay in the call.
 */
export function isDocument(text: string): boolean {
  const value = text.trim();
  if (value.length > 700) return true;
  const lines = value.split("\n").filter((l) => l.trim());
  const structured = lines.filter((l) => /^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|\||```|>\s|\*\*[^*]+\*\*)/.test(l)).length;
  return lines.length >= 4 && structured >= 2;
}

const FILE_NAME = /^(?![a-z]+:)[^\s`*]+\.(?:md|markdown|txt|csv|tsv|json|ya?ml|toml|html?|pdf|png|jpe?g|gif|webp|svg)$/i;

/** Files an answer names in backticks (`notes/plan.md`), each once; "~" paths cannot be opened. */
export function namedFiles(text: string): string[] {
  const files: string[] = [];
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const value = match[1]!.trim().replace(/^\.\//, "");
    if (FILE_NAME.test(value) && !value.startsWith("~") && !files.includes(value)) files.push(value);
  }
  return files;
}

import { useSyncExternalStore } from "react";
import type { AccessProfileInfo, Agent, MemoryNote, Message, Routine, RoutineRun, ServerEvent, ServerInfo, Project, UserProfile, VoiceSession } from "@server/protocol.ts";
import { NeedsPairing, api, connectionMode, subscribe, type ConnectionMode } from "./api.ts";
import { VoiceCall } from "@/lib/voice-call";

export type AgentTab = "chat" | "routines" | "memory" | "settings";

export interface Selection {
  agentId: string | null;
  projectId: string | null;
  tab: AgentTab;
  /** Message to scroll to and highlight (from search or a link). */
  messageId?: string | null;
}

export interface StoreState {
  ready: boolean;
  /** Browser/phone not paired yet (concept 3.18). */
  needsPairing: boolean;
  error: string | null;
  connection: "connecting" | "open" | "closed";
  agents: Agent[];
  projects: Project[];
  server: ServerInfo | null;
  /** This machine: its own hub, or connected to one (concept 3.18). */
  mode: ConnectionMode | null;
  profile: UserProfile;
  /** Bedrock and other access profiles (concept 3.3). */
  accessProfiles: AccessProfileInfo[];
  /** All routines (concept 3.14). */
  routines: Routine[];
  /** Runs per routine, newest first, loaded when a routine is opened. */
  routineRuns: Record<string, RoutineRun[]>;
  /** Routine editor: a routine id, "new" (optionally for a project), or null. */
  routineEditor: { id: string | "new"; projectId?: string } | null;
  /** Memory per agent, loaded on demand. */
  memory: Record<string, MemoryNote[]>;
  /** Messages per loaded project, in order. */
  messages: Record<string, Message[]>;
  /** Voice calls per loaded project (the call rows in the chat). */
  voiceSessions: Record<string, VoiceSession[]>;
  selection: Selection;
  /** Project whose title is being edited in its header. */
  renamingProjectId: string | null;
  /** Project whose summary panel is open. */
  summaryProjectId: string | null;
  /** Project whose instructions dialog is open. */
  instructionsProjectId: string | null;
  /** Per loaded project: older messages exist on the server (lazy history). */
  olderAvailable: Record<string, boolean>;
  /** Per project: message the composer quotes. */
  quotes: Record<string, Message | null>;
  /** Project marked as unread: not marked read again until the user leaves it. */
  readHoldProjectId: string | null;
  /**
   * Per project: the read marker as it was when the user came to the project (or
   * marked a message unread). Messages after it get the blue "new" line.
   */
  unreadMarks: Record<string, number>;
  /** Project whose chat should jump to the "new" line once it is rendered. */
  jumpToUnreadProjectId: string | null;
  /** Show tool calls in the chat (settings → general); approvals are always shown. */
  showTools: boolean;
  /** Open settings page, or null when the settings are closed. */
  settingsPage: SettingsPage | null;
  /** The running (or just ended) voice call; the call screen shows while it is set. */
  call: VoiceCall | null;
}

export const SETTINGS_PAGES = ["general", "profile", "notifications", "runtimes", "voice", "hosts", "backup"] as const;
export type SettingsPage = (typeof SETTINGS_PAGES)[number];

const SHOW_TOOLS_KEY = "bustlebox.showTools";
/** Last opened agent/project, per device: the app reopens it on the next start. */
const LAST_SELECTION_KEY = "bustlebox.lastSelection";

function readLastSelection(): Selection {
  try {
    const raw = JSON.parse(localStorage.getItem(LAST_SELECTION_KEY) ?? "null") as Partial<Selection> | null;
    if (raw && typeof raw.agentId === "string") {
      return { agentId: raw.agentId, projectId: typeof raw.projectId === "string" ? raw.projectId : null, tab: "chat" };
    }
  } catch {
    // Unreadable entry: start like a fresh install.
  }
  return { agentId: null, projectId: null, tab: "chat" };
}

function rememberSelection(selection: Selection): void {
  if (!selection.agentId) return;
  try {
    localStorage.setItem(LAST_SELECTION_KEY, JSON.stringify({ agentId: selection.agentId, projectId: selection.projectId }));
  } catch {
    // Storage full or blocked: remembering is a convenience only.
  }
}

let state: StoreState = {
  ready: false,
  needsPairing: false,
  error: null,
  connection: "connecting",
  agents: [],
  projects: [],
  server: null,
  mode: null,
  profile: { name: null, avatar: null },
  memory: {},
  routines: [],
  accessProfiles: [],
  routineRuns: {},
  routineEditor: null,
  messages: {},
  voiceSessions: {},
  selection: readLastSelection(),
  showTools: localStorage.getItem(SHOW_TOOLS_KEY) !== "0",
  settingsPage: null,
  call: null,
  renamingProjectId: null,
  summaryProjectId: null,
  instructionsProjectId: null,
  olderAvailable: {},
  quotes: {},
  readHoldProjectId: null,
  unreadMarks: {},
  jumpToUnreadProjectId: null,
};

/** Messages per page (initial load and each "load older"). */
export const PAGE_SIZE = 50;

const listeners = new Set<() => void>();
function set(patch: Partial<StoreState> | ((s: StoreState) => Partial<StoreState>)): void {
  const before = state.selection;
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  if (state.ready && (state.selection.agentId !== before.agentId || state.selection.projectId !== before.projectId)) {
    rememberSelection(state.selection);
  }
  for (const l of listeners) l();
}

export function useStore<T>(selector: (s: StoreState) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => selector(state),
  );
}

export const getState = () => state;

// Deltas arrive faster than React needs to render; batch them per frame.
let pendingDeltas: Array<Extract<ServerEvent, { type: "message.delta" }>> = [];
let frame = 0;
function flushDeltas(): void {
  frame = 0;
  const deltas = pendingDeltas;
  pendingDeltas = [];
  set((s) => {
    const messages = { ...s.messages };
    for (const d of deltas) {
      const list = messages[d.projectId];
      if (!list) continue;
      const index = list.findIndex((m) => m.id === d.messageId);
      if (index < 0) continue;
      const message = list[index]!;
      const parts = [...message.parts];
      const last = parts.at(-1);
      if (last?.type === "text") parts[parts.length - 1] = { ...last, text: last.text + d.delta };
      else parts.push({ type: "text", text: d.delta });
      const next = [...list];
      next[index] = { ...message, parts };
      messages[d.projectId] = next;
    }
    return { messages };
  });
}

function upsertMessage(message: Message): void {
  if (pendingDeltas.length) flushDeltas();
  set((s) => {
    const list = s.messages[message.projectId];
    if (!list) return {};
    const index = list.findIndex((m) => m.id === message.id);
    let next: Message[];
    if (message.parts.length === 0 && message.attachments.length === 0) {
      // Deleted (empty) messages.
      next = list.filter((m) => m.id !== message.id);
    } else if (index >= 0) {
      next = [...list];
      next[index] = message;
    } else {
      next = [...list, message].sort((a, b) => a.createdAt - b.createdAt);
    }
    return { messages: { ...s.messages, [message.projectId]: next } };
  });
}

function handle(event: ServerEvent): void {
  switch (event.type) {
    case "agent.upserted":
      set((s) => ({
        agents: s.agents.some((a) => a.id === event.agent.id)
          ? s.agents.map((a) => (a.id === event.agent.id ? event.agent : a))
          : [...s.agents, event.agent],
      }));
      break;
    case "agent.deleted":
      set((s) => ({
        agents: s.agents.filter((a) => a.id !== event.agentId),
        projects: s.projects.filter((t) => t.agentId !== event.agentId),
        selection: s.selection.agentId === event.agentId ? { agentId: null, projectId: null, tab: "chat" } : s.selection,
      }));
      break;
    case "project.upserted":
      set((s) => ({
        projects: s.projects.some((t) => t.id === event.project.id)
          ? s.projects.map((t) => (t.id === event.project.id ? event.project : t))
          : [event.project, ...s.projects],
      }));
      break;
    case "project.deleted":
      set((s) => {
        const removed = s.projects.find((t) => t.id === event.projectId);
        const selection =
          s.selection.projectId === event.projectId && removed
            ? { ...s.selection, projectId: generalProjectOf(s.projects, removed.agentId)?.id ?? null }
            : s.selection;
        return { projects: s.projects.filter((t) => t.id !== event.projectId), selection };
      });
      break;
    case "message.upserted":
      upsertMessage(event.message);
      break;
    case "voice.upserted": {
      const { session } = event;
      set((s) => {
        const list = s.voiceSessions[session.projectId];
        if (!list) return {};
        const next = list.some((c) => c.id === session.id) ? list.map((c) => (c.id === session.id ? session : c)) : [...list, session];
        return { voiceSessions: { ...s.voiceSessions, [session.projectId]: next } };
      });
      break;
    }
    case "voice.event": {
      // A report from the agent for the voice of the running call (docs/voice.md, "Bridge").
      const call = state.call;
      if (call?.session?.id === event.sessionId) call.say(event.text, event.respond);
      break;
    }
    case "message.delta":
      pendingDeltas.push(event);
      if (!frame) frame = requestAnimationFrame(flushDeltas);
      break;
    case "server.info":
      set({ server: event.server });
      break;
    case "state.reload":
      void loadSnapshot();
      break;
    case "profile.updated":
      set({ profile: event.profile });
      break;
    case "memory.upserted":
      set((s) => {
        const list = s.memory[event.note.agentId];
        if (!list) return {};
        const next = list.some((n) => n.id === event.note.id)
          ? list.map((n) => (n.id === event.note.id ? event.note : n))
          : [...list, event.note];
        return { memory: { ...s.memory, [event.note.agentId]: next } };
      });
      break;
    case "routine.upserted":
      set((s) => ({
        routines: s.routines.some((r) => r.id === event.routine.id)
          ? s.routines.map((r) => (r.id === event.routine.id ? event.routine : r))
          : [...s.routines, event.routine],
      }));
      break;
    case "routine.deleted":
      set((s) => ({ routines: s.routines.filter((r) => r.id !== event.routineId) }));
      break;
    case "routine.run":
      set((s) => {
        const list = s.routineRuns[event.run.routineId];
        if (!list) return {};
        const next = list.some((r) => r.id === event.run.id)
          ? list.map((r) => (r.id === event.run.id ? event.run : r))
          : [event.run, ...list];
        return { routineRuns: { ...s.routineRuns, [event.run.routineId]: next } };
      });
      break;
    case "memory.deleted":
      set((s) => {
        const list = s.memory[event.agentId];
        if (!list) return {};
        return { memory: { ...s.memory, [event.agentId]: list.filter((n) => n.id !== event.noteId) } };
      });
      break;
  }
}

export function generalProjectOf(projects: Project[], agentId: string): Project | undefined {
  return projects.find((t) => t.agentId === agentId && t.kind === "general");
}

async function loadSnapshot(): Promise<void> {
  const snapshot = await api.state();
  set((s) => {
    const selection = { ...s.selection };
    if (selection.agentId && !snapshot.agents.some((a) => a.id === selection.agentId)) {
      selection.agentId = null;
      selection.projectId = null;
    }
    // A remembered project that is gone (deleted, archived away, other agent): fall back to the agent's general chat.
    if (selection.agentId && !snapshot.projects.some((p) => p.id === selection.projectId && p.agentId === selection.agentId)) {
      selection.projectId = generalProjectOf(snapshot.projects, selection.agentId)?.id ?? null;
    }
    if (!selection.agentId && snapshot.agents[0]) {
      selection.agentId = snapshot.agents[0].id;
      selection.projectId = generalProjectOf(snapshot.projects, snapshot.agents[0].id)?.id ?? null;
    }
    return {
      ready: true,
      error: null,
      agents: snapshot.agents,
      projects: snapshot.projects,
      routines: snapshot.routines ?? [],
      accessProfiles: snapshot.accessProfiles ?? [],
      server: snapshot.server,
      profile: snapshot.profile,
      selection,
    };
  });
  // Reload open projects so nothing streamed while disconnected is missed.
  for (const projectId of Object.keys(state.messages)) void loadMessages(projectId, true);
}

/** The host id of the computer this window runs on. */
export function thisHostId(s: Pick<StoreState, "mode" | "server">): string | null {
  return s.mode?.mode === "remote" ? (s.mode.hostId ?? null) : (s.server?.localHostId ?? null);
}

export async function start(): Promise<() => void> {
  void connectionMode()
    .then((mode) => set({ mode }))
    .catch(() => undefined);
  try {
    await loadSnapshot();
  } catch (error) {
    // Not paired yet (phone/browser): the pairing screen takes over, nothing to subscribe to.
    if (error instanceof NeedsPairing) {
      set({ needsPairing: true });
      return () => undefined;
    }
    set({ error: (error as Error).message });
  }
  let first = true;
  return subscribe(handle, (connection) => {
    set({ connection });
    if (connection === "open") {
      if (!first || !state.ready) void loadSnapshot().catch((e) => set({ error: (e as Error).message }));
      first = false;
    }
  });
}

export async function loadMessages(projectId: string, force = false): Promise<void> {
  if (state.messages[projectId] && !force) return;
  // A reload keeps as much history as was already loaded.
  const limit = Math.max(PAGE_SIZE, state.messages[projectId]?.length ?? 0);
  const [list, calls] = await Promise.all([
    api.messages(projectId, { limit }),
    // An older hub without voice mode: no calls.
    api.voiceSessions(projectId).catch(() => [] as VoiceSession[]),
  ]);
  set((s) => ({
    messages: { ...s.messages, [projectId]: list },
    voiceSessions: { ...s.voiceSessions, [projectId]: calls },
    olderAvailable: { ...s.olderAvailable, [projectId]: list.length >= limit },
  }));
}

const loadingOlder = new Set<string>();

/** Loads the page before the oldest loaded message. */
export async function loadOlder(projectId: string): Promise<void> {
  const first = state.messages[projectId]?.[0];
  if (!first || !state.olderAvailable[projectId] || loadingOlder.has(projectId)) return;
  loadingOlder.add(projectId);
  try {
    const page = await api.messages(projectId, { before: first.createdAt, limit: PAGE_SIZE });
    set((s) => {
      const list = s.messages[projectId] ?? [];
      const known = new Set(list.map((m) => m.id));
      return {
        messages: { ...s.messages, [projectId]: [...page.filter((m) => !known.has(m.id)), ...list] },
        olderAvailable: { ...s.olderAvailable, [projectId]: page.length >= PAGE_SIZE },
      };
    });
  } finally {
    loadingOlder.delete(projectId);
  }
}

/** Makes sure an (old) message is loaded, e.g. before jumping to it from search or a link. */
export async function ensureMessageLoaded(projectId: string, messageId: string): Promise<void> {
  if (state.messages[projectId]?.some((m) => m.id === messageId)) return;
  const list = await api.messages(projectId, { from: messageId, limit: 25 });
  if (!list.some((m) => m.id === messageId)) return;
  set((s) => ({
    messages: { ...s.messages, [projectId]: list },
    olderAvailable: { ...s.olderAvailable, [projectId]: true },
  }));
}

/** Sidebar order of agents: position first, then creation time (new agents go to the end). */
export function sortAgents(agents: Agent[]): Agent[] {
  return [...agents].sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity) || a.createdAt - b.createdAt);
}

/** Sidebar order of an agent's projects: position first, then creation time (new projects go to the end). */
export function sortProjects(projects: Project[]): Project[] {
  return [...projects].sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity) || a.createdAt - b.createdAt);
}

/** Drag and drop of an agent's projects: shows the new order at once, then saves it on the hub. */
export function reorderProjects(agentId: string, ids: string[]): void {
  const before = state.projects;
  set((s) => ({
    projects: s.projects.map((p) => (p.agentId === agentId && ids.includes(p.id) ? { ...p, position: ids.indexOf(p.id) } : p)),
  }));
  void api.setProjectOrder(agentId, ids).catch(() => set({ projects: before }));
}

/** Drag and drop in the sidebar: shows the new order at once, then saves it on the hub. */
export function reorderAgents(ids: string[]): void {
  const before = state.agents;
  set((s) => ({ agents: s.agents.map((a) => ({ ...a, position: ids.indexOf(a.id) === -1 ? a.position : ids.indexOf(a.id) })) }));
  void api.setAgentOrder(ids).catch(() => set({ agents: before }));
}

/** Starts a voice call with an agent in a project (one at a time). */
export function startCall(projectId: string, agentId: string): void {
  if (state.call && state.call.snapshot().status !== "ended" && state.call.snapshot().status !== "error") return;
  const call = new VoiceCall(projectId, agentId);
  // The voice's tools run on the hub, in the agent's real session.
  call.onToolCall = (name, args) => (call.session ? api.voiceTool(call.session.id, name, args) : Promise.resolve({ ok: false, error: "call not ready" }));
  set({ call });
  void call.start();
}

// Reload, closed tab or quit app during a call: end it on the hub, so it does not stay open.
if (typeof window !== "undefined") window.addEventListener("pagehide", () => state.call?.endOnUnload());

/** Closes the call screen (hangs up first if the call still runs). */
export function closeCall(): void {
  state.call?.hangUp();
  set({ call: null });
}

/** Opens the settings on a page (e.g. the call button without a key opens "Voice"); null closes them. */
export function openSettings(page: SettingsPage | null): void {
  set({ settingsPage: page });
}

export function setShowTools(show: boolean): void {
  localStorage.setItem(SHOW_TOOLS_KEY, show ? "1" : "0");
  set({ showTools: show });
}

export function setQuote(projectId: string, message: Message | null): void {
  set((s) => ({ quotes: { ...s.quotes, [projectId]: message } }));
}

export function setReadHold(projectId: string | null): void {
  set({ readHoldProjectId: projectId });
}

/** Sets (or clears, with null) where the blue "new" line goes in a project. */
export function setUnreadMark(projectId: string, at: number | null, jump = false): void {
  set((s) => {
    const unreadMarks = { ...s.unreadMarks };
    if (at === null) delete unreadMarks[projectId];
    else unreadMarks[projectId] = at;
    const jumpToUnreadProjectId = jump && at !== null ? projectId : s.jumpToUnreadProjectId === projectId ? null : s.jumpToUnreadProjectId;
    return { unreadMarks, jumpToUnreadProjectId };
  });
}

export function clearUnreadJump(): void {
  set({ jumpToUnreadProjectId: null });
}

/** Makes sure the first unread message is loaded (it can be older than the newest page). */
export async function ensureUnreadLoaded(projectId: string, mark: number): Promise<void> {
  const loaded = state.messages[projectId];
  if (!loaded || !state.olderAvailable[projectId] || (loaded[0] && loaded[0].createdAt <= mark)) return;
  const list = await api.messages(projectId, { since: mark });
  set((s) => ({
    messages: { ...s.messages, [projectId]: list },
    olderAvailable: { ...s.olderAvailable, [projectId]: true },
  }));
}

/** Access profiles with the state of their keys (asks the computers). */
export async function loadAccessProfiles(): Promise<AccessProfileInfo[]> {
  const list = await api.accessProfiles();
  set({ accessProfiles: list });
  return list;
}

export async function loadRoutineRuns(routineId: string): Promise<void> {
  const list = await api.routineRuns(routineId);
  set((s) => ({ routineRuns: { ...s.routineRuns, [routineId]: list } }));
}

/** Opens the routine editor in the agent's routines tab. */
export function editRoutine(agentId: string, editor: { id: string | "new"; projectId?: string } | null): void {
  select({ agentId, tab: "routines" });
  set({ routineEditor: editor });
}

export function closeRoutineEditor(): void {
  set({ routineEditor: null });
}

export async function loadMemory(agentId: string): Promise<void> {
  const list = await api.memory(agentId);
  set((s) => ({ memory: { ...s.memory, [agentId]: list } }));
}

/** Opens a project (and optionally a message) from a bustlebox:// link or a search hit. */
export function openProject(projectId: string, messageId?: string | null): boolean {
  const project = state.projects.find((t) => t.id === projectId);
  if (!project) return false;
  select({ agentId: project.agentId, projectId, tab: "chat", messageId: messageId ?? null });
  return true;
}

export function select(selection: Partial<Selection>): void {
  set((s) => {
    const next = { ...s.selection, ...selection };
    const readHoldProjectId = s.readHoldProjectId && next.projectId === s.readHoldProjectId ? s.readHoldProjectId : null;
    if (selection.agentId && selection.agentId !== s.selection.agentId && selection.projectId === undefined) {
      next.projectId = generalProjectOf(s.projects, selection.agentId)?.id ?? null;
      next.tab = selection.tab ?? "chat";
    }
    return { selection: next, readHoldProjectId: next.projectId === s.readHoldProjectId ? readHoldProjectId : null };
  });
}

export function setRenamingProject(projectId: string | null): void {
  set({ renamingProjectId: projectId });
}

export function setInstructionsProject(projectId: string | null): void {
  set({ instructionsProjectId: projectId });
}

export function setSummaryProject(projectId: string | null): void {
  set({ summaryProjectId: projectId });
}

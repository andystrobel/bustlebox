import { invoke } from "@tauri-apps/api/core";
import type {
  Agent,
  AttachmentRef,
  BackupStatus,
  DeviceInfo,
  DeviceRole,
  HostInfo,
  HubCandidate,
  TailscaleState,
  MemoryNote,
  RemoteAccessStatus,
  RuntimeMemoryFile,
  AccessProfileInfo,
  Routine,
  RoutineInput,
  RoutineRun,
  SearchHit,
  Message,
  SendMessageRequest,
  ServerEvent,
  StateSnapshot,
  DictationEngine, Project, VoiceChoice, VoiceKeyCheck, VoicePreview, VoiceProvider, VoiceSession, VoiceSettings
} from "@server/protocol.ts";

export interface PushPrefs {
  approvals: boolean;
  routines: boolean;
  replies: boolean;
}

export interface Connection {
  url: string;
  token: string;
}

export const isTauri = () => "__TAURI_INTERNALS__" in window;

/** Served by the hub itself (phone, browser): not the desktop app and not the dev server. */
export const isWebApp = () => !isTauri() && !import.meta.env.DEV;
export const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
/** Opened from the home screen (installed web app), not in the browser. */
export const isStandalone = () =>
  window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;

/** This browser's device token after pairing (concept 3.18). */
const WEB_TOKEN_KEY = "bustlebox.deviceToken";

/** The browser is not paired with the hub yet: show the pairing screen. */
export class NeedsPairing extends Error {
  constructor() {
    super("needs pairing");
  }
}

let connection: Connection | null = null;

/** Resolves the server connection (starts the background service if needed). */
export async function connect(): Promise<Connection> {
  if (connection) return connection;
  if (isTauri()) {
    connection = await invoke<Connection>("server_connection");
  } else if (isWebApp()) {
    // The hub serves the app: same origin, the token from pairing.
    const token = localStorage.getItem(WEB_TOKEN_KEY);
    if (!token) throw new NeedsPairing();
    connection = { url: window.location.origin, token };
  } else {
    // Browser development: vite dev server + hand-started server.
    connection = {
      url: import.meta.env.VITE_BUSTLEBOX_URL ?? "http://127.0.0.1:47800",
      token: import.meta.env.VITE_BUSTLEBOX_TOKEN ?? "",
    };
  }
  return connection;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The full error body, for errors that carry details (e.g. a voice key check). */
    readonly data?: unknown,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const { url, token } = await connect();
  const res = await fetch(url + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  // A removed device: forget the token and pair again.
  if (res.status === 401 && isWebApp()) {
    localStorage.removeItem(WEB_TOKEN_KEY);
    window.location.reload();
  }
  if (!res.ok) throw new ApiError(res.status, (json as { error?: string }).error ?? res.statusText, json);
  return json as T;
}

/**
 * Address of a voice connection. Providers the hub relays (GPT-Live, Gemini) get a path on the
 * hub (`/api/voice/relay?ticket=…`); others a full provider URL.
 */
export async function voiceSocketUrl(url: string): Promise<string> {
  if (!url.startsWith("/")) return url;
  const { url: hub } = await connect();
  return `${hub.replace(/^http/, "ws")}${url}`;
}

/** Dictation through the hub (docs/voice.md, "Dictation"): raw audio in, text out. */
export async function transcribe(audio: Blob, input: { projectId: string; language: string }): Promise<string> {
  const { url, token } = await connect();
  const query = new URLSearchParams({ projectId: input.projectId, language: input.language });
  const res = await fetch(`${url}/api/voice/transcribe?${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": audio.type || "audio/webm" },
    body: audio,
  });
  const json = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
  if (!res.ok) throw new ApiError(res.status, json.error ?? res.statusText, json);
  return json.text ?? "";
}

/** Ends a call while the page unloads (keepalive: the request outlives the page). */
export async function endVoiceCallOnUnload(id: string): Promise<void> {
  const { url, token } = await connect();
  await fetch(`${url}/api/voice-sessions/${id}/end`, {
    method: "POST",
    keepalive: true,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  }).catch(() => undefined);
}

/** Pairs this browser with the hub that serves it; the code comes from the QR code or is typed in. */
export async function pairThisBrowser(code: string, name: string): Promise<void> {
  const res = await fetch(`${window.location.origin}/api/pairing/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: code.trim(), name: name.trim() }),
  });
  const json = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
  if (!res.ok || !json.token) throw new ApiError(res.status, json.error ?? res.statusText);
  localStorage.setItem(WEB_TOKEN_KEY, json.token);
}

export const api = {
  state: () => request<StateSnapshot>("GET", "/api/state"),
  pushKey: () => request<{ publicKey: string }>("GET", "/api/push/key"),
  pushStatus: (endpoint: string) => request<{ prefs: PushPrefs | null }>("POST", "/api/push/status", { endpoint }),
  pushSubscribe: (subscription: PushSubscriptionJSON, prefs?: PushPrefs) =>
    request<{ prefs: PushPrefs }>("POST", "/api/push/subscribe", { subscription, ...(prefs ? { prefs } : {}) }),
  pushUnsubscribe: (endpoint: string) => request<{ ok: true }>("POST", "/api/push/unsubscribe", { endpoint }),
  pushTest: (endpoint: string) => request<{ delivered: boolean }>("POST", "/api/push/test", { endpoint }),
  refreshRuntimes: () => request("POST", "/api/runtimes/refresh"),
  setUiLanguage: (language: string) => request("PUT", "/api/settings/ui-language", { language }),
  setProfile: (patch: { name?: string | null; avatar?: string | null }) => request("PUT", "/api/settings/profile", patch),
  createAgent: (input: Partial<Agent> & Pick<Agent, "name" | "runtime">) =>
    request<Agent>("POST", "/api/agents", input),
  updateAgent: (id: string, patch: Partial<Agent>) => request<Agent>("PATCH", `/api/agents/${id}`, patch),
  agentWorkspace: (id: string) => request<{ hostId: string; path: string }>("GET", `/api/agents/${id}/workspace`),
  deleteAgent: (id: string) => request("DELETE", `/api/agents/${id}`),
  createProject: (input: { agentId: string; title: string; folder?: string | null; instructions?: string | null }) =>
    request<Project>("POST", "/api/projects", input),
  updateProject: (id: string, patch: Partial<Pick<Project, "title" | "status" | "folder" | "view" | "model" | "effort" | "instructions">>) =>
    request<Project>("PATCH", `/api/projects/${id}`, patch),
  deleteProject: (id: string, options: { folder?: boolean } = {}) => request("DELETE", `/api/projects/${id}${options.folder ? "?folder=1" : ""}`),
  messages: (projectId: string, page: { limit?: number; before?: number; from?: string; since?: number } = {}) => {
    const query = new URLSearchParams();
    if (page.limit) query.set("limit", String(page.limit));
    if (page.before) query.set("before", String(page.before));
    if (page.from) query.set("from", page.from);
    if (page.since) query.set("since", String(page.since));
    const qs = query.toString();
    return request<Message[]>("GET", `/api/projects/${projectId}/messages${qs ? `?${qs}` : ""}`);
  },
  react: (messageId: string, emoji: string) => request<Message>("POST", `/api/messages/${messageId}/reactions`, { emoji }),
  deleteMessage: (messageId: string) => request("POST", `/api/messages/${messageId}/delete`),
  markUnread: (projectId: string, messageId: string) => request<Project>("POST", `/api/projects/${projectId}/unread`, { messageId }),
  send: (projectId: string, input: SendMessageRequest) =>
    request<Message>("POST", `/api/projects/${projectId}/messages`, input),
  stop: (projectId: string) => request("POST", `/api/projects/${projectId}/stop`),
  summarize: (projectId: string) => request<Project>("POST", `/api/projects/${projectId}/summarize`),
  branch: (messageId: string) => request<Project>("POST", `/api/messages/${messageId}/branch`),
  search: (q: string) => request<SearchHit[]>("GET", `/api/search?q=${encodeURIComponent(q)}`),
  memory: (agentId: string) => request<MemoryNote[]>("GET", `/api/agents/${agentId}/memory`),
  runtimeMemory: (agentId: string) => request<RuntimeMemoryFile[]>("GET", `/api/agents/${agentId}/runtime-memory`),
  createMemory: (agentId: string, input: { kind: MemoryNote["kind"]; title: string; content: string }) =>
    request<MemoryNote>("POST", `/api/agents/${agentId}/memory`, input),
  updateMemory: (id: string, patch: Partial<Pick<MemoryNote, "kind" | "title" | "content">>) =>
    request<MemoryNote>("PATCH", `/api/memory/${id}`, patch),
  deleteMemory: (id: string) => request("DELETE", `/api/memory/${id}`),
  acceptMemory: (id: string) => request<MemoryNote>("POST", `/api/memory/${id}/accept`),
  permissions: (hostId: string) => request<import("@server/protocol.ts").PermissionState>("GET", `/api/hosts/${hostId}/permissions`),
  requestPermissions: (hostId: string) => request<import("@server/protocol.ts").PermissionState>("POST", `/api/hosts/${hostId}/permissions`),
  accessProfiles: () => request<AccessProfileInfo[]>("GET", "/api/access-profiles"),
  createAccessProfile: (input: Pick<AccessProfileInfo, "name" | "template" | "runtime" | "hostId" | "variables">) =>
    request<AccessProfileInfo>("POST", "/api/access-profiles", input),
  updateAccessProfile: (id: string, patch: Partial<Pick<AccessProfileInfo, "name" | "variables">>) =>
    request<AccessProfileInfo>("PATCH", `/api/access-profiles/${id}`, patch),
  testAccess: (id: string) => request<{ ok: boolean; message: string }>("POST", `/api/access-profiles/${id}/test`),
  deleteAccessProfile: (id: string) => request("DELETE", `/api/access-profiles/${id}`),
  createRoutine: (agentId: string, input: RoutineInput) => request<Routine>("POST", `/api/agents/${agentId}/routines`, input),
  updateRoutine: (id: string, patch: Partial<RoutineInput>) => request<Routine>("PATCH", `/api/routines/${id}`, patch),
  deleteRoutine: (id: string) => request("DELETE", `/api/routines/${id}`),
  runRoutine: (id: string) => request("POST", `/api/routines/${id}/run`),
  routineRuns: (id: string) => request<RoutineRun[]>("GET", `/api/routines/${id}/runs`),
  previewSchedule: (schedule: string, language: string) =>
    request<{ next: number[]; text: string }>("POST", "/api/routines/preview", { schedule, language }),
  revertSetting: (messageId: string, partId: string) => request("POST", `/api/messages/${messageId}/setting-revert`, { partId }),
  decideMissed: (messageId: string, decision: "run" | "skip") =>
    request("POST", `/api/messages/${messageId}/routine-missed`, { decision }),
  backup: () => request<BackupStatus>("GET", "/api/backup"),
  runBackup: () => request<BackupStatus>("POST", "/api/backup/run"),
  setBackupDir: (dir: string | null) => request<BackupStatus>("PUT", "/api/backup/dir", { dir }),
  trust: () => request<Array<{ hostId: string; path: string; trusted: boolean; decidedAt: number }>>("GET", "/api/trust"),
  forgetTrust: (path: string, hostId?: string) => request("DELETE", "/api/trust", { path, hostId }),
  setVoiceSettings: (patch: { enabled?: boolean; provider?: VoiceProvider; dictationEnabled?: boolean; dictationEngine?: DictationEngine; terms?: string[] }) => request<VoiceSettings>("PUT", "/api/voice/settings", patch),
  /** Checked by the hub with the provider; a key that does not work is not stored (ApiError 422, data.check). */
  saveVoiceKey: (provider: VoiceProvider, key: string) => request<VoiceSettings>("PUT", `/api/voice/keys/${provider}`, { key }),
  deleteVoiceKey: (provider: VoiceProvider) => request<VoiceSettings>("DELETE", `/api/voice/keys/${provider}`),
  voiceSessions: (projectId: string) => request<VoiceSession[]>("GET", `/api/projects/${projectId}/voice-sessions`),
  /** Voice sample of an agent ("Listen"); `voice` tries a voice before it is saved. */
  voicePreview: (agentId: string, input: { provider?: VoiceProvider; voice?: VoiceChoice }) =>
    request<VoicePreview>("POST", `/api/agents/${agentId}/voice-preview`, input),
  /** Starts a call; errors carry a code (ApiError message) such as "voice_not_configured". */
  startVoiceCall: (projectId: string, agentId?: string) =>
    request<{ session: VoiceSession; connection: { provider: VoiceProvider; model: string; url: string; protocols: string[]; expiresAt: number }; config: unknown }>(
      "POST",
      "/api/voice/session",
      { projectId, ...(agentId ? { agentId } : {}) },
    ),
  appendVoiceTranscript: (id: string, speaker: "user" | "agent", text: string, interrupted = false) =>
    request<Message>("POST", `/api/voice-sessions/${id}/transcript`, { speaker, text, ...(interrupted ? { interrupted } : {}) }),
  /** One event of the call timeline (type name only), for providers the app talks to directly. */
  traceVoiceCall: (id: string, event: string) => request<{ ok: true }>("POST", `/api/voice-sessions/${id}/trace`, { event }),
  /** A tool call of the voice; the hub carries it out in the agent's session (bridge). */
  voiceTool: (id: string, name: string, args: Record<string, unknown>) =>
    request<Record<string, unknown>>("POST", `/api/voice-sessions/${id}/tool`, { name, args }),
  endVoiceCallOnUnload: (id: string) => endVoiceCallOnUnload(id),
  endVoiceCall: (id: string, summary?: string) => request<VoiceSession>("POST", `/api/voice-sessions/${id}/end`, summary ? { summary } : {}),
  checkVoiceKey: (provider: VoiceProvider) => request<VoiceKeyCheck>("POST", `/api/voice/keys/${provider}/check`),
  setRemoteAccess: (enabled: boolean) => request<RemoteAccessStatus>("PUT", "/api/settings/remote-access", { enabled }),
  pairingCode: (roles?: DeviceRole[]) => request<{ code: string; expiresAt: number }>("POST", "/api/pairing/code", { roles }),
  devices: () => request<DeviceInfo[]>("GET", "/api/devices"),
  setDefaultPermission: (mode: "ask" | "auto" | "bypass", applyToAll = false) =>
    request<unknown>("PUT", "/api/settings/default-permission", { mode, applyToAll }),
  setAgentOrder: (ids: string[]) => request<Agent[]>("PUT", "/api/agents/order", { ids }),
  setProjectOrder: (agentId: string, ids: string[]) =>
    request<Project[]>("PUT", `/api/agents/${encodeURIComponent(agentId)}/project-order`, { ids }),
  tailscale: () => request<{ state: TailscaleState }>("GET", "/api/tailscale"),
  discoverHubs: () => request<HubCandidate[]>("GET", "/api/hubs/discover"),
  removeDevice: (id: string) => request<DeviceInfo[]>("DELETE", `/api/devices/${id}`),
  renameHost: (id: string, name: string) => request<HostInfo[]>("PATCH", `/api/hosts/${id}`, { name }),
  /** On the machine that moves: upload its data to the hub (concept 3.11). */
  pushToHub: (input: { hubUrl: string; token: string; hostId: string; hostName: string }) =>
    request<{ agents: number; projects: number; messages: number; renamed: Array<{ from: string; to: string }> }>("POST", "/api/migrate/push", input),
  markRead: (projectId: string) => request<Project>("POST", `/api/projects/${projectId}/read`),
  setQueuedMode: (messageId: string, mode: "steer" | "after") =>
    request("PATCH", `/api/messages/${messageId}`, { mode }),
  removeQueued: (messageId: string) => request("DELETE", `/api/messages/${messageId}`),
  decide: (approvalId: string, decision: "allow" | "deny" | "always") =>
    request("POST", `/api/approvals/${encodeURIComponent(approvalId)}`, { decision }),
  async upload(file: File): Promise<AttachmentRef> {
    const { url, token } = await connect();
    const res = await fetch(`${url}/api/files?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": file.type || "application/octet-stream" },
      body: file,
    });
    const json = await res.json();
    if (!res.ok) throw new ApiError(res.status, json.error ?? "upload failed");
    return json as AttachmentRef;
  },
};

/** A file an agent names in the chat, read live from its computer (always the current version). */
export function agentFileUrl(projectId: string, agentId: string, path: string): string {
  if (!connection) return "";
  const query = new URLSearchParams({ agent: agentId, path, token: connection.token });
  return `${connection.url}/api/projects/${projectId}/agent-file?${query}`;
}

export function fileUrl(ref: Pick<AttachmentRef, "sha256">): string {
  if (!connection) return "";
  return `${connection.url}/api/files/${ref.sha256}?token=${connection.token}`;
}

/** WebSocket with automatic reconnect. */
export function subscribe(
  onEvent: (event: ServerEvent) => void,
  onStatus: (status: "connecting" | "open" | "closed") => void,
): () => void {
  let socket: WebSocket | null = null;
  let stopped = false;
  let retry = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const open = async () => {
    onStatus("connecting");
    try {
      const { url, token } = await connect();
      socket = new WebSocket(`${url.replace(/^http/, "ws")}/api/events?token=${token}`);
    } catch {
      schedule();
      return;
    }
    socket.onopen = () => {
      retry = 0;
      onStatus("open");
    };
    socket.onmessage = (message) => {
      try {
        onEvent(JSON.parse(message.data) as ServerEvent);
      } catch {
        // ignore malformed events
      }
    };
    socket.onclose = () => {
      onStatus("closed");
      schedule();
    };
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(open, Math.min(10_000, 500 * 2 ** retry++));
  };
  void open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    socket?.close();
  };
}

export async function pickFolder(prompt: string): Promise<string | null> {
  if (!isTauri()) return window.prompt(prompt) || null;
  return invoke<string | null>("pick_folder", { prompt });
}

/** Shows a path in the Finder (desktop app only). */
export async function revealInFinder(path: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("reveal_in_finder", { path });
}

export async function openExternal(target: string): Promise<void> {
  if (!isTauri()) {
    window.open(target, "_blank", "noopener");
    return;
  }
  await invoke("open_external", { target });
}

/** "1.2.3.4", "mini" or "http://mini:47800" → "http://mini:47800". */
export function normalizeHubUrl(input: string): string {
  let value = input.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`;
  const url = new URL(value);
  if (!url.port) url.port = "47800";
  return `${url.protocol}//${url.host}`;
}

/** Pairs this device with a hub: the code is the credential (concept 3.18). */
export async function claimPairing(hubUrl: string, code: string, name: string, hostId: string): Promise<{ token: string }> {
  let res: Response;
  try {
    res = await fetch(`${hubUrl}/api/pairing/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name, hostId }),
    });
  } catch {
    throw new ApiError(0, "unreachable");
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (json as { error?: string }).error ?? res.statusText);
  return json as { token: string };
}

export interface ConnectionMode {
  mode: "hub" | "remote" | "";
  hubUrl: string | null;
  /** This machine's host id while connected to a hub. */
  hostId: string | null;
}

export async function connectionMode(): Promise<ConnectionMode> {
  // Served by the hub (phone, browser): a window onto a hub elsewhere, no agents run here.
  if (isWebApp()) return { mode: "remote", hubUrl: window.location.origin, hostId: null };
  if (!isTauri()) return { mode: "hub", hubUrl: null, hostId: null };
  return invoke<ConnectionMode>("connection_mode");
}

/** Switches this machine to the hub; the window reloads against it. */
export async function joinHub(hubUrl: string, token: string, hostId: string): Promise<void> {
  connection = await invoke<Connection>("connect_hub", { hubUrl, token, hostId });
}

export async function leaveHub(): Promise<void> {
  connection = await invoke<Connection>("disconnect_hub");
}

/** What the start screen should say: a pending update, connecting to a hub, or a plain start. */
export async function startupState(): Promise<"update" | "hub" | "start"> {
  if (!isTauri()) return "start";
  return invoke<"update" | "hub" | "start">("startup_state").catch(() => "start" as const);
}

export async function restartServer(): Promise<void> {
  if (isTauri()) await invoke("restart_server");
}

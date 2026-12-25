// Shared wire types between the Bustlebox server (hub + host) and the apps.
// Imported by the app through a path alias; keep it dependency-free.

export type RuntimeKind = "claude" | "codex" | "gemini";
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export type ResponseStyle = "brief" | "normal" | "detailed";
export type FollowupMode = "steer" | "after";
/** ask = every tool not allowed asks; auto = runtime decides, asks when unsure; bypass = never ask. */
export type PermissionMode = "ask" | "auto" | "bypass";

export interface Agent {
  id: string;
  name: string;
  /** sha256 of an uploaded square image, or null for initials. */
  avatar: string | null;
  systemPrompt: string;
  runtime: RuntimeKind;
  /** Runtime model id or alias; null = runtime default. */
  model: string | null;
  effort: EffortLevel | null;
  responseStyle: ResponseStyle;
  /** BCP 47 language tag; null = follow the UI language. */
  responseLanguage: string | null;
  followupMode: FollowupMode;
  permissionMode: PermissionMode;
  /** Tools this agent may always use without asking ("Always allow"). */
  allowedTools: string[];
  /** The machine this agent runs on (concept 3.1). */
  hostId: string;
  /** How the runtime is paid for: null = the CLI's own subscription login; else an access profile (concept 3.3). */
  accessProfileId: string | null;
  /** Place in the sidebar (drag and drop); null = by creation time. */
  position: number | null;
  /**
   * Voice and speaking speed per voice provider (docs/voice.md, "Voices"). A provider without
   * an entry uses a default voice derived from the agent's id.
   */
  voices: Partial<Record<VoiceProvider, VoiceChoice>>;
  /**
   * Voice provider for this agent's calls (docs/voice.md, "Provider per agent"); null = the
   * default from the voice settings. Without a key for it, calls use the default.
   */
  voiceProvider: VoiceProvider | null;
  createdAt: number;
  updatedAt: number;
}

export type ProjectKind = "general" | "project";
/** How a project's chat is shown: chat bubbles or a flat timeline. */
export type ProjectView = "timeline" | "bubbles";
export type ProjectStatus = "active" | "archived";

/** Live state of the runtime session behind a project (not persisted). */
export type ProjectActivity = "idle" | "starting" | "working" | "waiting_approval" | "queued" | "offline" | "error";

export interface Project {
  id: string;
  agentId: string;
  title: string;
  kind: ProjectKind;
  status: ProjectStatus;
  /** Working folder; null = none (the agent works in its workspace). */
  folder: string | null;
  view: ProjectView;
  /** Place among the agent's projects in the sidebar (drag and drop); null = by creation time, at the end. */
  position: number | null;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
  /** Most urgent activity over all agents in the project. */
  activity: ProjectActivity;
  /** Agents that are not idle in this project (owner and guests). */
  agentActivity: Record<string, ProjectActivity>;
  /** Since when an agent is working in this project (earliest), or null when idle. */
  busySince: number | null;
  /** Newest agent message in the project. */
  lastAgentMessageAt: number;
  /** When the user last read the project. Unread = lastAgentMessageAt > lastReadAt. */
  lastReadAt: number;
  /** Pinned projects count for all projects of the agent (their summary is always in context). */
  /** Model chosen for this project in the composer; null = the agent's default. */
  model: string | null;
  /** Thinking effort for this project; null = the agent's. */
  effort: EffortLevel | null;
  /** Instructions for this project from the user (always in the agents' context); null = none. */
  instructions: string | null;
  /** When the instructions last changed (agents get them again after a change). */
  instructionsUpdatedAt: number;
  /** Set when the project was branched off a message of another project. */
  branchedFrom: { projectId: string; messageId: string } | null;
  /** Short summary written by the follow-up (concept 3.12), or null. */
  summary: string | null;
  summaryAt: number | null;
}

export interface AttachmentRef {
  sha256: string;
  name: string;
  mime: string;
  size: number;
}

export type MessagePart =
  | { type: "text"; text: string }
  | {
      type: "tool";
      id: string;
      name: string;
      /** Short human-readable summary of the input. */
      summary: string;
      status: "running" | "done" | "error";
      output?: string;
    }
  | {
      type: "approval";
      id: string;
      tool: string;
      summary: string;
      detail?: string;
      status: "pending" | "allowed" | "denied" | "expired";
      /** Tool name to remember for "Always allow"; absent when not supported. */
      rememberAs?: string;
    }
  | { type: "error"; text: string }
  | {
      /** The agent wants to work in a folder with project configuration (concept 3.17). */
      type: "trust";
      id: string;
      folder: string;
      found: string[];
      status: "pending" | "trusted" | "untrusted";
    }
  | { type: "branch"; projectId: string; title: string; direction: "to" | "from" }
  | VoicePart
  | CallResultPart
  | RoutinePart
  | SettingPart;

/**
 * Marks a chat message with results from a voice call (docs/voice.md, "Results in the chat"):
 * what the agent made during the call (a text via post_to_chat, files it wrote) is shown in the
 * chat, while the conversation itself stays in the call. `files`: paths the agent wrote.
 */
export interface CallResultPart {
  type: "call_result";
  sessionId: string;
  files: string[];
}

/**
 * An agent changed the project instructions or its own system prompt on the
 * user's request. Before/after stay in the part, so the user can look at the
 * change and undo it.
 */
export interface SettingPart {
  type: "setting";
  id: string;
  target: "instructions" | "systemPrompt";
  /** The project (instructions) or agent (system prompt) that was changed. */
  targetId: string;
  change: "added" | "changed" | "removed";
  before: string | null;
  after: string | null;
  reverted?: boolean;
}


/**
 * A routine in a message (concept 3.14): "run" marks the agent's answer of a
 * routine run; "created"/"updated" is the card after an agent changed a
 * routine; "missed" asks whether missed runs should still happen.
 */
export interface RoutinePart {
  type: "routine";
  event: "run" | "created" | "updated" | "missed";
  routineId: string;
  name: string;
  /** created/updated: the routine stayed off because the request did not come from the user. */
  heldBack?: boolean;
  /** missed: the planned times that did not run. */
  missed?: number[];
  /** missed: what the user decided. */
  decision?: "pending" | "run" | "skip";
}

/** When a routine reports in its project: every run, only when something needs the user, or never. */
export type RoutineNotify = "always" | "problems" | "never";
export type RoutineRunStatus = "running" | "done" | "attention" | "failed" | "skipped" | "missed";

/** A recurring task of an agent (concept 3.14). Its runs report in its project. */
export interface Routine {
  id: string;
  agentId: string;
  /** The project the routine belongs to: it runs in its folder and reports there. */
  projectId: string;
  name: string;
  /** What the agent gets as its task on every run. */
  prompt: string;
  /** Cron expression (5 fields) or, for a single run, a local date-time "YYYY-MM-DDTHH:MM". */
  schedule: string;
  timezone: string;
  enabled: boolean;
  notify: RoutineNotify;
  /** Model for the runs; null = the project's or agent's. */
  model: string | null;
  /** A run is stopped after this many minutes. */
  maxMinutes: number;
  /** "user" or the id of the agent that created it. */
  createdBy: string;
  /** bustlebox:// link to the message that led to it, if created in a chat. */
  createdFrom: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: RoutineRunStatus | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoutineRun {
  id: string;
  routineId: string;
  trigger: "schedule" | "manual" | "catchup";
  /** The planned time (schedule and missed runs). */
  scheduledFor: number | null;
  startedAt: number;
  finishedAt: number | null;
  status: RoutineRunStatus;
  /** Missed runs: why. */
  reason: "offline" | "hub_down" | null;
  /** The answer in the project, if it was shown there. */
  messageId: string | null;
  /** The agent's answer (also kept when it was not shown in the project). */
  output: string | null;
  error: string | null;
}

export interface RoutineInput {
  projectId: string;
  name: string;
  prompt: string;
  schedule: string;
  enabled?: boolean;
  notify?: RoutineNotify;
  model?: string | null;
  maxMinutes?: number;
}

export type MessageDelivery = "queued" | "delivered" | "answered" | "cancelled";

/**
 * Realtime speech provider behind a voice conversation (see docs/voice.md). "openai" is the
 * OpenAI Realtime API, "openai-live" OpenAI GPT-Live (same key as "openai").
 */
export type VoiceProvider = "openai" | "xai" | "openai-live" | "gemini";
/** Speech recognition behind dictation (docs/voice.md, "Dictation"). */
export type DictationEngine = "openai" | "system";
/** Whose API key a provider uses; the Keychain account of the key. */
export type VoiceKeyProvider = "openai" | "xai" | "gemini";

/** How an agent sounds in voice mode with one provider. */
export interface VoiceChoice {
  /** Voice name of the provider. */
  voice: string;
  /** Speaking speed, 1 = normal. */
  speed: number;
}

/**
 * One spoken line of a voice conversation (transcript). Not a "text" part on purpose:
 * transcript lines never flow into an agent's prompt as chat messages. What the agent
 * should know arrives as tasks (normal messages with voiceSessionId) and the summary.
 */
export interface VoicePart {
  type: "voice";
  /** user = what the user said, agent = what the speaker (the agent's voice) said. */
  speaker: "user" | "agent";
  text: string;
  /** The user (or what the voice took for them) talked over it: not all of the text was heard. */
  interrupted?: boolean;
}

/** A voice conversation ("call") between the user and one agent in a project. */
export interface VoiceSession {
  id: string;
  projectId: string;
  agentId: string;
  provider: VoiceProvider;
  startedAt: number;
  /** null while the call is running. */
  endedAt: number | null;
  /** Short summary written when the call ends; null until then. */
  summary: string | null;
  /** Tasks the speaker handed to the agent during the call. */
  taskCount: number;
}

/** System message text when agents addressed each other too often in a row. */
export const AGENT_HOP_LIMIT = "agent_hop_limit";

/** Error part text: the answer was cut off because Bustlebox restarted; it continues by itself. */
export const RESTARTED = "restarted";
/** Error part texts with this prefix are structured: `model_unavailable:<model>`. */
export const MODEL_UNAVAILABLE = "model_unavailable:";

export interface Message {
  id: string;
  projectId: string;
  role: "user" | "agent" | "system";
  /** Agent that wrote it (role agent) or null. */
  agentId: string | null;
  parts: MessagePart[];
  attachments: AttachmentRef[];
  /** Agents addressed with @Name (user or agent messages). Empty user mentions = the project owner. */
  mentions: string[];
  /** User messages: how a message sent during a running turn is handled. */
  mode: FollowupMode | null;
  delivery: MessageDelivery | null;
  /** Agent messages: true while the turn is still streaming. */
  streaming: boolean;
  model: string | null;
  /** User messages: the message quoted above the text (concept: reply with quote). */
  quote: MessageQuote | null;
  /** Emoji reactions; `by` is "user" or an agent id. */
  reactions: Reaction[];
  /** Set when the message belongs to a voice conversation (transcript line or task). */
  voiceSessionId: string | null;
  createdAt: number;
}

export interface MessageQuote {
  messageId: string;
  /** "user" or an agent id. */
  author: string;
  text: string;
}

export interface Reaction {
  emoji: string;
  by: string;
}

export interface RuntimeInfo {
  kind: RuntimeKind;
  available: boolean;
  path: string | null;
  version: string | null;
  models: Array<{ id: string; label: string; efforts: EffortLevel[] }>;
  error?: string;
}

/** A machine that runs agents (concept 3.1). The hub is one too. */
export interface HostInfo {
  id: string;
  name: string;
  /** Runs inside the hub process. */
  local: boolean;
  online: boolean;
  lastSeenAt: number | null;
  runtimes: RuntimeInfo[];
}

export type DeviceRole = "app" | "host";

/** A paired device (concept 3.18). */
export interface DeviceInfo {
  id: string;
  name: string;
  roles: DeviceRole[];
  hostId: string | null;
  tailscaleNode: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  /** The device that asked (so it can label itself and not remove itself). */
  current?: boolean;
}

export interface ServerInfo {
  version: string;
  dataDir: string;
  /** Runtimes of the hub's own host (kept for older clients). */
  runtimes: RuntimeInfo[];
  maxParallelSessions: number;
  /** Approval mode new agents start with. */
  defaultPermissionMode: PermissionMode;
  /** The hub's own host id. */
  localHostId: string;
  hosts: HostInfo[];
  /** Whether other devices can reach this hub (concept 3.18). */
  remoteAccess: RemoteAccessStatus;
  /** Voice mode settings (docs/voice.md). */
  voice: VoiceSettings;
}

/** Voice mode settings. The keys themselves stay in the hub's Keychain and never leave it. */
/** Most vocabulary terms the user can store, and longest term (providers take 100 × 50 characters). */
export const MAX_VOICE_TERMS = 80;
export const MAX_VOICE_TERM_LENGTH = 50;

export interface VoiceSettings {
  /** Voice mode on (default) or off; off hides the call button. */
  enabled: boolean;
  /** Provider used for calls. */
  provider: VoiceProvider;
  /** Whether the chosen provider has a key, i.e. calls can start. */
  configured: boolean;
  /** Which keys are stored. */
  keys: Record<VoiceKeyProvider, boolean>;
  /** Dictation button in the composer on (default) or off. */
  dictationEnabled: boolean;
  /**
   * Chosen speech recognition for dictation: "openai" (through the hub, needs the OpenAI key)
   * or "system" (the device's own recognition, free). Default "openai".
   */
  dictationEngine: DictationEngine;
  /** Dictation through the hub (on, OpenAI chosen and its key stored); else the app uses the device's. */
  dictation: boolean;
  /**
   * Vocabulary: names and terms calls and dictation should hear and spell exactly as written
   * (docs/voice.md, "Vocabulary"). Agent names and the project title are added by themselves.
   */
  terms: string[];
  /** Voices and speed range per provider (agent settings); `groups` labels voices (e.g. by language). */
  catalog: Record<VoiceProvider, { key: VoiceKeyProvider; voices: string[]; speed: { min: number; max: number }; groups?: Record<string, string> }>;
}

/**
 * The provider an agent's calls actually use: its own choice when that provider has a key,
 * otherwise the default from the voice settings.
 */
export function callProvider(agent: Pick<Agent, "voiceProvider">, voice: Pick<VoiceSettings, "provider" | "keys" | "catalog">): VoiceProvider {
  const own = agent.voiceProvider;
  if (own && own !== voice.provider && voice.catalog?.[own] && voice.keys[voice.catalog[own].key]) return own;
  return voice.provider;
}

/** Everything the app needs to play a voice sample (agent settings, "Listen"). */
export interface VoicePreview {
  connection: { provider: VoiceProvider; model: string; url: string; protocols: string[]; expiresAt: number };
  /** session.update to send right after connecting. */
  config: unknown;
  /** The sentence to have spoken. */
  text: string;
}

/** Result of checking a voice provider key ("Check" in the settings). */
export interface VoiceKeyCheck {
  ok: boolean;
  /** Why it failed: invalid key, no access to realtime models, no credit/rate limit, provider unreachable, other. */
  reason?: "invalid" | "no_realtime" | "quota" | "unreachable" | "error";
  /** HTTP status of the provider, if it answered. */
  status?: number;
}

/** A Bustlebox hub found in the tailnet (settings → "Connect to a hub"). */
export interface HubCandidate {
  /** The hub's computer name, e.g. "Mac mini". */
  name: string;
  /** Tailscale machine name, e.g. "office-mac". */
  machine: string;
  /** MagicDNS name, e.g. "office-mac.tailnet.ts.net". */
  dnsName: string | null;
  ip: string;
  url: string;
  version: string | null;
}

export type TailscaleState = "missing" | "stopped" | "running";

export interface RemoteAccessStatus {
  enabled: boolean;
  listening: boolean;
  /** Tailscale IPv4 the hub listens on. */
  address: string | null;
  /** How other devices reach the hub (MagicDNS name if available). */
  url: string | null;
  /** The same over HTTPS (Tailscale certificate): the address for the phone. Null if certificates are off in the tailnet. */
  secureUrl: string | null;
  /** e.g. "tailscale_unavailable" or "EADDRINUSE". */
  error: string | null;
}

/** One environment variable of an access; secret values live in the computer's Keychain. */
export interface AccessVariable {
  name: string;
  /** Empty for secrets (never sent back). */
  value: string;
  secret: boolean;
}

/** Where an access came from; only pre-fills the variables. */
export type AccessTemplate = "bedrock" | "anthropic" | "openrouter" | "custom";

/**
 * How a runtime is paid for other than its own login (concept 3.3): a set of
 * environment variables for that runtime's process, e.g. Amazon Bedrock with a
 * company key, an API key or a gateway such as OpenRouter.
 */
export interface AccessProfileInfo {
  id: string;
  name: string;
  template: AccessTemplate;
  /** The AI tool it is for; agents of that tool can choose it. */
  runtime: RuntimeKind;
  /** The computer whose Keychain holds the secrets; only agents on it can use the access. */
  hostId: string;
  variables: AccessVariable[];
  /** Secret variables not in the Keychain (null = computer offline, unknown). */
  missingSecrets: string[] | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * macOS rights an agent needs for Computer Use on a computer: screen recording
 * and accessibility, for the program the agents run under (its Bustlebox service).
 */
export interface PermissionState {
  /** null = not macOS or not checkable. */
  screenRecording: boolean | null;
  accessibility: boolean | null;
  /** How the service appears in System Settings, e.g. "node". */
  program: string;
  programPath: string;
}

export type MemoryKind = "core" | "note";
export type MemoryStatus = "active" | "proposed";

/** A memory entry of an agent (concept 3.12). */
export interface MemoryNote {
  id: string;
  agentId: string;
  /** core = always in the agent's context; note = read on demand. */
  kind: MemoryKind;
  title: string;
  content: string;
  /** bustlebox:// link to where it was learned, or null. */
  source: string | null;
  /** proposed = suggested by the follow-up and waiting for the user's OK. */
  status: MemoryStatus;
  /** For proposals that change an existing note. */
  replaces: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Read-only view of a runtime's own memory files (e.g. Claude Code auto memory). */
export interface RuntimeMemoryFile {
  folder: string;
  file: string;
  content: string;
}

export interface SearchHit {
  projectId: string;
  messageId: string;
  snippet: string;
  createdAt: number;
}

export interface BackupStatus {
  dir: string;
  lastAt: number | null;
  lastError: string | null;
  keepDays: number;
  snapshots: Array<{ name: string; at: number; bytes: number }>;
}

/** The person using Bustlebox. */
export interface UserProfile {
  name: string | null;
  /** sha256 of an uploaded image, or null. */
  avatar: string | null;
}

export interface StateSnapshot {
  profile: UserProfile;
  agents: Agent[];
  projects: Project[];
  routines: Routine[];
  /** Without the key state (see GET /api/access-profiles). */
  accessProfiles: AccessProfileInfo[];
  server: ServerInfo;
}

export type ServerEvent =
  | { type: "agent.upserted"; agent: Agent }
  | { type: "agent.deleted"; agentId: string }
  | { type: "project.upserted"; project: Project }
  | { type: "project.deleted"; projectId: string }
  | { type: "message.upserted"; message: Message }
  | { type: "message.delta"; projectId: string; messageId: string; delta: string }
  | { type: "server.info"; server: ServerInfo }
  /** Much changed at once (e.g. an import): fetch the state again. */
  | { type: "state.reload" }
  | { type: "profile.updated"; profile: UserProfile }
  | { type: "memory.upserted"; note: MemoryNote }
  | { type: "memory.deleted"; noteId: string; agentId: string }
  | { type: "routine.upserted"; routine: Routine }
  | { type: "routine.deleted"; routineId: string }
  | { type: "routine.run"; run: RoutineRun }
  | { type: "voice.upserted"; session: VoiceSession }
  /**
   * For the app holding a call: a report from the agent to hand to the voice (docs/voice.md,
   * "Bridge"). `respond` false = context only, the voice does not speak about it.
   */
  | { type: "voice.event"; sessionId: string; text: string; respond: boolean };

export interface SendMessageRequest {
  text: string;
  attachments?: AttachmentRef[];
  /** Only used when the project is busy. Defaults to the agent's followupMode. */
  mode?: FollowupMode;
  /** Interrupt the running turn first, then send. */
  interrupt?: boolean;
  /** Per-message model override (also changes the session model). */
  model?: string | null;
  /** Id of a message in the same project to quote above this one. */
  quote?: string | null;
}

export interface ApprovalDecisionRequest {
  /** always = allow now and add the tool to the agent's allowed tools. */
  decision: "allow" | "deny" | "always";
}

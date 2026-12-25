// Voice mode settings and provider keys (docs/voice.md).
// The keys live in the hub's Keychain only: never in the database, a file, a log or an API answer.
import type { Database } from "./db/database.ts";
import { randomBytes } from "node:crypto";
import { callProvider, MAX_VOICE_TERMS, type DictationEngine, type VoiceChoice, type VoiceKeyCheck, type VoiceKeyProvider, type VoicePreview, type VoiceProvider, type VoiceSession, type VoiceSettings } from "./protocol.ts";
import {
  mintConnection,
  PREVIEW_INSTRUCTIONS,
  previewSentence,
  PROVIDERS,
  RealtimeError,
  isRelayed,
  sessionUpdate,
  voiceFor,
  voiceInstructions,
  recognitionTerms,
  type RealtimeConnection,
} from "./voice-realtime.ts";
import { deleteKeychainSecret, hasKeychainSecret, readKeychainSecret, storeKeychainSecret } from "./runtime/access-profiles.ts";

export const VOICE_PROVIDERS: VoiceProvider[] = ["openai", "xai", "openai-live", "gemini"];
/** The API keys (Keychain accounts); GPT-Live uses the OpenAI key. */
export const VOICE_KEY_PROVIDERS: VoiceKeyProvider[] = ["openai", "xai", "gemini"];
/** How long a relay ticket opens the hub's provider connection (like a provider token). */
const TICKET_MS = 60_000;
const TRANSCRIBE_URL = "https://api.openai.com/v1/audio/transcriptions";
const TRANSCRIBE_MODEL = "gpt-4o-transcribe";
/** Longest dictation the hub takes (about ten minutes of compressed audio). */
export const MAX_DICTATION_BYTES = 20 * 1024 * 1024;
/** Keychain service of the voice keys; the account is the provider. */
export const VOICE_KEYCHAIN_SERVICE = "bustlebox-voice";

const MODELS_URL: Record<VoiceKeyProvider, string> = {
  openai: "https://api.openai.com/v1/models",
  xai: "https://api.x.ai/v1/models",
  gemini: "https://generativelanguage.googleapis.com/v1beta/models",
};

/** Where the keys are kept; replaceable in tests. */
export interface KeyStore {
  has(provider: VoiceKeyProvider): boolean;
  get(provider: VoiceKeyProvider): string;
  set(provider: VoiceKeyProvider, key: string): void;
  delete(provider: VoiceKeyProvider): void;
}

/** A provider connection the hub holds for the app (relay); redeemed once. */
export interface RelayTicket {
  provider: VoiceProvider;
  /** The call; null for a voice sample. */
  sessionId: string | null;
  expiresAt: number;
}

export const keychainKeyStore: KeyStore = {
  has: (p) => hasKeychainSecret(VOICE_KEYCHAIN_SERVICE, p),
  get: (p) => readKeychainSecret(VOICE_KEYCHAIN_SERVICE, p),
  set: (p, key) => storeKeychainSecret(VOICE_KEYCHAIN_SERVICE, p, key),
  delete: (p) => deleteKeychainSecret(VOICE_KEYCHAIN_SERVICE, p),
};

export class VoiceKeyError extends Error {
  constructor(readonly check: VoiceKeyCheck) {
    super(`voice key check failed: ${check.reason}`);
  }
}

export class VoiceService {
  constructor(
    private readonly db: Database,
    private readonly keys: KeyStore = keychainKeyStore,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Whether a key is stored; cached, because every look into the Keychain starts a process. */
  private readonly present = new Map<VoiceKeyProvider, boolean>();
  private hasKey(provider: VoiceKeyProvider): boolean {
    let has = this.present.get(provider);
    if (has === undefined) {
      has = this.keys.has(provider);
      this.present.set(provider, has);
    }
    return has;
  }

  settings(): VoiceSettings {
    const provider = (this.db.getSetting("voice_provider") as VoiceProvider | undefined) ?? "openai";
    const keys = Object.fromEntries(VOICE_KEY_PROVIDERS.map((p) => [p, this.hasKey(p)])) as Record<VoiceKeyProvider, boolean>;
    const chosen = VOICE_PROVIDERS.includes(provider) ? provider : "openai";
    return {
      enabled: this.db.getSetting("voice_enabled") !== "0",
      provider: chosen,
      configured: keys[PROVIDERS[chosen].key] ?? false,
      keys,
      dictationEnabled: this.db.getSetting("dictation_enabled") !== "0",
      dictationEngine: this.dictationEngine(),
      dictation: this.db.getSetting("dictation_enabled") !== "0" && this.dictationEngine() === "openai" && (keys.openai ?? false),
      terms: this.terms(),
      catalog: Object.fromEntries(
        VOICE_PROVIDERS.map((p) => [
          p,
          { key: PROVIDERS[p].key, voices: [...PROVIDERS[p].voices], speed: { ...PROVIDERS[p].speed }, ...(PROVIDERS[p].groups ? { groups: { ...PROVIDERS[p].groups } } : {}) },
        ]),
      ) as VoiceSettings["catalog"],
    };
  }

  /** The user's vocabulary (setting voice_terms, a JSON list). */
  terms(): string[] {
    try {
      const raw = JSON.parse(this.db.getSetting("voice_terms") ?? "[]") as unknown;
      return Array.isArray(raw) ? raw.filter((t): t is string => typeof t === "string") : [];
    } catch {
      return [];
    }
  }

  private dictationEngine(): DictationEngine {
    return this.db.getSetting("dictation_engine") === "system" ? "system" : "openai";
  }

  update(patch: { enabled?: boolean; provider?: VoiceProvider; dictationEnabled?: boolean; dictationEngine?: DictationEngine; terms?: string[] }): VoiceSettings {
    if (patch.terms !== undefined) this.db.setSetting("voice_terms", JSON.stringify(recognitionTerms(patch.terms).slice(0, MAX_VOICE_TERMS)));
    if (patch.dictationEngine !== undefined) this.db.setSetting("dictation_engine", patch.dictationEngine);
    if (patch.enabled !== undefined) this.db.setSetting("voice_enabled", patch.enabled ? "1" : "0");
    if (patch.dictationEnabled !== undefined) this.db.setSetting("dictation_enabled", patch.dictationEnabled ? "1" : "0");
    if (patch.provider !== undefined) this.db.setSetting("voice_provider", patch.provider);
    return this.settings();
  }

  /** Checks the key with the provider first and stores it only when it works. */
  async saveKey(provider: VoiceKeyProvider, key: string): Promise<VoiceSettings> {
    const clean = key.trim();
    const check = await this.check(provider, clean);
    if (!check.ok) throw new VoiceKeyError(check);
    this.keys.set(provider, clean);
    this.present.set(provider, true);
    return this.settings();
  }

  deleteKey(provider: VoiceKeyProvider): VoiceSettings {
    this.keys.delete(provider);
    this.present.set(provider, false);
    return this.settings();
  }

  /** Checks the given key, or the stored one. */
  async check(provider: VoiceKeyProvider, key?: string): Promise<VoiceKeyCheck> {
    let secret = key;
    if (secret === undefined) {
      if (!this.hasKey(provider)) return { ok: false, reason: "invalid" };
      secret = this.keys.get(provider);
    }
    if (!secret) return { ok: false, reason: "invalid" };
    let response: Response;
    try {
      response = await this.fetchImpl(MODELS_URL[provider], {
        // Google takes the key in its own header.
        headers: provider === "gemini" ? { "x-goog-api-key": secret } : { authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return { ok: false, reason: "unreachable" };
    }
    const status = response.status;
    // xAI answers a wrong key with 400, OpenAI with 401.
    if (status === 400 || status === 401 || status === 403) return { ok: false, reason: "invalid", status };
    if (status === 429 || status === 402) return { ok: false, reason: "quota", status };
    if (!response.ok) return { ok: false, reason: "error", status };
    if (provider === "gemini") {
      // A key without access to the Live models cannot start calls.
      const body = (await response.json().catch(() => null)) as { models?: Array<{ name?: string }> } | null;
      if (body?.models && !body.models.some((m) => m.name?.includes("live"))) return { ok: false, reason: "no_realtime", status };
    }
    if (provider === "openai") {
      // A key from a project without realtime access cannot start calls.
      const body = (await response.json().catch(() => null)) as { data?: Array<{ id?: string }> } | null;
      if (!body?.data?.some((m) => m.id?.includes("realtime"))) return { ok: false, reason: "no_realtime", status };
    }
    return { ok: true, status };
  }

  /**
   * Starts a call: mints a short-lived token with the provider, then records the call.
   * The app connects to the provider itself with the token and sends `config` first.
   */
  async startCall(input: { projectId: string; agentId?: string; userName: string | null; language: string }): Promise<CallStart> {
    const project = this.db.getProject(input.projectId);
    if (!project) throw new VoiceCallError(404, "project_not_found");
    // Calls are with the project's own agent: its session gets the tasks.
    if (input.agentId && input.agentId !== project.agentId) throw new VoiceCallError(400, "agent_not_owner");
    const agent = this.db.getAgent(project.agentId);
    if (!agent) throw new VoiceCallError(404, "agent_not_found");
    const settings = this.settings();
    if (!settings.enabled) throw new VoiceCallError(409, "voice_disabled");
    // The agent's own provider when it has a key, else the default (docs/voice.md, "Provider per agent").
    const provider = callProvider(agent, settings);
    if (!settings.keys[PROVIDERS[provider].key]) throw new VoiceCallError(412, "voice_not_configured");
    // A call still open here was left behind (tab reloaded, app quit, network gone): the new
    // one takes over. The row is written before the token, so two devices cannot both start.
    const ended = this.endRunning(project.id);
    let session: VoiceSession;
    try {
      session = this.db.insertVoiceSession({ projectId: project.id, agentId: agent.id, provider });
    } catch {
      throw new VoiceCallError(409, "call_running");
    }
    let connection: RealtimeConnection;
    try {
      connection = await this.connect(provider, session.id);
    } catch (error) {
      this.db.deleteVoiceSession(session.id);
      throw error;
    }
    const instructions = voiceInstructions({
      agent,
      project,
      userName: input.userName,
      language: input.language,
      summary: this.db.getSummary(project.id)?.summary ?? null,
      history: voiceHistory(this.db, project.id, agent.id),
      terms: this.terms(),
    });
    const voice = voiceFor(provider, agent.voices[provider], agent.id, input.language);
    // Names the speech recognition should get right (e.g. the agent's name, not a similar word).
    const terms = [agent.name, ...this.terms(), ...this.db.listAgents().map((a) => a.name), input.userName ?? "", project.kind !== "general" ? project.title : ""];
    const config = sessionUpdate(provider, { instructions, voice, language: agent.responseLanguage ?? input.language, terms });
    return { session, connection, config, ended };
  }

  /** Ends the running call of a project, if any; returns it (for `voice.upserted`). */
  private endRunning(projectId: string): VoiceSession | null {
    const running = this.db.activeVoiceSession(projectId);
    return running ? this.db.endVoiceSession(running.id) : null;
  }

  /**
   * A voice sample for the agent settings ("Listen"): a token plus a config that reads one
   * sentence aloud with the given voice (default: the agent's voice). Not recorded as a call.
   */
  async preview(input: { agentId: string; provider?: VoiceProvider; choice?: VoiceChoice; language: string }): Promise<VoicePreview> {
    const agent = this.db.getAgent(input.agentId);
    if (!agent) throw new VoiceCallError(404, "agent_not_found");
    const provider = input.provider ?? callProvider(agent, this.settings());
    if (!this.hasKey(PROVIDERS[provider].key)) throw new VoiceCallError(412, "voice_not_configured");
    const connection = await this.connect(provider, null);
    const language = agent.responseLanguage ?? input.language;
    const voice = voiceFor(provider, input.choice ?? agent.voices[provider], agent.id, language);
    const config = sessionUpdate(provider, { instructions: PREVIEW_INSTRUCTIONS, voice, language });
    return { connection, config, text: previewSentence(agent.name, language) };
  }

  private async connect(provider: VoiceProvider, sessionId: string | null): Promise<RealtimeConnection> {
    if (isRelayed(provider)) {
      // Through the hub: the app opens the hub's relay with a one-time ticket (voice-relay.ts).
      const ticket = randomBytes(24).toString("base64url");
      const expiresAt = Date.now() + TICKET_MS;
      this.tickets.set(ticket, { provider, sessionId, expiresAt });
      return { provider, model: PROVIDERS[provider].model, url: `/api/voice/relay?ticket=${ticket}`, protocols: [], expiresAt };
    }
    try {
      return await this.mint(provider, this.keys.get(PROVIDERS[provider].key));
    } catch (error) {
      if (error instanceof RealtimeError) throw new VoiceCallError(502, `provider_${error.reason}`, error.status);
      throw error;
    }
  }

  /**
   * Dictation (docs/voice.md, "Dictation"): turns a short recording into text with OpenAI's
   * transcription, the key stays here. `hint` carries names and terms (agent names, project
   * title) so they come out right. Only with an OpenAI key; without one the app uses the
   * browser's own speech recognition.
   */
  async transcribe(input: { audio: Buffer; mime: string; language: string; hint: string }): Promise<{ text: string }> {
    if (!this.hasKey("openai")) throw new VoiceCallError(412, "dictation_not_configured");
    const form = new FormData();
    const ext = input.mime.includes("mp4") ? "mp4" : input.mime.includes("ogg") ? "ogg" : input.mime.includes("wav") ? "wav" : "webm";
    form.append("file", new Blob([new Uint8Array(input.audio)], { type: input.mime }), `dictation.${ext}`);
    form.append("model", TRANSCRIBE_MODEL);
    form.append("language", input.language.slice(0, 2));
    if (input.hint) form.append("prompt", input.hint.slice(0, 800));
    let response: Response;
    try {
      response = await this.fetchImpl(TRANSCRIBE_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${this.keys.get("openai")}` },
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new VoiceCallError(502, "provider_unreachable");
    }
    if (response.status === 401 || response.status === 403) throw new VoiceCallError(502, "provider_invalid", response.status);
    if (response.status === 402 || response.status === 429) throw new VoiceCallError(502, "provider_quota", response.status);
    if (!response.ok) throw new VoiceCallError(502, "provider_error", response.status);
    const body = (await response.json().catch(() => null)) as { text?: string } | null;
    return { text: (body?.text ?? "").trim() };
  }

  private readonly tickets = new Map<string, RelayTicket>();

  /** Redeems a relay ticket once: the provider, the call and the key for the hub's connection. */
  redeemTicket(ticket: string): (RelayTicket & { key: string }) | null {
    const found = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    for (const [t, v] of this.tickets) if (v.expiresAt < Date.now()) this.tickets.delete(t);
    if (!found || found.expiresAt < Date.now()) return null;
    const key = PROVIDERS[found.provider].key;
    if (!this.hasKey(key)) return null;
    return { ...found, key: this.keys.get(key) };
  }

  /** Token minting; replaceable in tests. */
  mint: (provider: VoiceProvider, key: string) => Promise<RealtimeConnection> = (provider, key) =>
    mintConnection(provider, key, { fetchImpl: this.fetchImpl });
}

export interface CallStart {
  session: VoiceSession;
  /** A call left open in the project that this one ended. */
  ended?: VoiceSession | null;
  connection: RealtimeConnection;
  /** session.update event the app sends right after connecting. */
  config: unknown;
}

/** A call cannot start; `code` is shown to the user in their language. */
/** Earlier calls handed to the voice, newest last. */
const HISTORY_CALLS = 3;
/** Characters of one earlier call (summary or what was said). */
const HISTORY_CALL_CHARS = 1200;
/** Chat messages the summary does not cover yet, at most. */
const HISTORY_MESSAGES = 12;
const HISTORY_MESSAGE_CHARS = 500;
const HISTORY_CHAT_CHARS = 3000;

/**
 * What the voice should know at the start of a call besides the project summary
 * (docs/voice.md, "Persona"): the last calls with this agent, and the chat messages written
 * since the summary (it is only refreshed a while after the last message).
 */
export function voiceHistory(db: Database, projectId: string, agentId: string): string {
  const parts: string[] = [];
  const calls = db
    .listVoiceSessions(projectId)
    .filter((c) => c.agentId === agentId && c.endedAt !== null)
    .slice(-HISTORY_CALLS);
  for (const call of calls) {
    const when = new Date(call.startedAt).toISOString().slice(0, 16).replace("T", " ");
    let body = call.summary?.trim() ?? "";
    if (!body) {
      body = db
        .listVoiceMessages(call.id)
        .flatMap((m) => m.parts.flatMap((p) => (p.type === "voice" ? [`${p.speaker === "user" ? "User" : "You"}: ${p.text}`] : [])))
        .join("\n");
      body = body.slice(-HISTORY_CALL_CHARS);
    }
    if (body) parts.push(`[Earlier call, ${when} UTC]\n${body.slice(0, HISTORY_CALL_CHARS)}`);
  }
  const since = db.getSummary(projectId)?.uptoMessageAt ?? 0;
  const lines = db
    .messagesSince(projectId, since)
    .filter((m) => !m.voiceSessionId && (m.role === "user" || m.role === "agent"))
    .map((m) => {
      const text = m.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
      if (!text) return "";
      const who = m.role === "user" ? "User" : m.agentId === agentId ? "You" : (db.getAgent(m.agentId ?? "")?.name ?? "Another agent");
      return `${who} (chat): ${text.length > HISTORY_MESSAGE_CHARS ? `${text.slice(0, HISTORY_MESSAGE_CHARS)} …` : text}`;
    })
    .filter(Boolean)
    .slice(-HISTORY_MESSAGES);
  let chat = lines.join("\n");
  if (chat.length > HISTORY_CHAT_CHARS) chat = `… ${chat.slice(-HISTORY_CHAT_CHARS)}`;
  if (chat) parts.push(chat);
  return parts.join("\n\n");
}

export class VoiceCallError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly providerStatus?: number,
  ) {
    super(code);
  }
}

import { createReadStream, createWriteStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { Transform, type Readable } from "node:stream";
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { extname, normalize, resolve as resolvePath, sep } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import type { Database, StoredAccess, StoredVariable } from "../db/database.ts";
import { NotFoundError } from "../db/database.ts";
import type { EventBus } from "../events.ts";
import { MAX_UPLOAD_BYTES, mimeFor, uploadLimit, type FilesStore } from "../files.ts";
import type { AccessProfileInfo, Agent, MessagePart, SettingPart, HubCandidate, RemoteAccessStatus, TailscaleState, RuntimeMemoryFile, ServerInfo, StateSnapshot, UserProfile } from "../protocol.ts";
import type { SessionManager } from "../sessions.ts";
import type { BackupService } from "../backup.ts";
import type { WorkspaceService } from "../workspace-service.ts";
import type { HubMcp } from "../hub-mcp.ts";
import type { Summarizer } from "../summaries.ts";
import type { HostRegistry } from "../hosts/registry.ts";
import { importDatabase, pushToHub } from "../migrate.ts";
import { ScheduleError, type RoutineService } from "../routines.ts";
import { describeSchedule } from "../schedule-text.ts";
import { MAX_DICTATION_BYTES, VoiceCallError, VoiceKeyError, type VoiceService } from "../voice.ts";
import type { VoiceBridge } from "../voice-bridge.ts";
import { isValidVoice, voicesForNewAgent } from "../voice-realtime.ts";
import { adapterFor, relay } from "../voice-relay.ts";
import { traceCall } from "../voice-trace.ts";
import { callProvider, MAX_VOICE_TERM_LENGTH, MAX_VOICE_TERMS, type VoiceKeyProvider, type VoiceProvider } from "../protocol.ts";
import { BLOCKED_VARIABLE, keychainRef } from "../runtime/access-profiles.ts";

const MAX_IMPORT_BYTES = 4 * 1024 * 1024 * 1024;
/** File types a browser would run scripts in. */
const ACTIVE_TYPES = new Set(["text/html", "image/svg+xml", "application/xhtml+xml", "application/xml", "text/xml", "application/octet-stream"]);
/** Documents an agent names in the chat; larger files are attached with share_file instead. */
const MAX_AGENT_FILE_BYTES = 10 * 1024 * 1024;

/** Passes a request body through, failing once it gets larger than `limit`. */
function limited(source: Readable, limit: number): Readable {
  let size = 0;
  return source.pipe(
    new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length;
        done(size > limit ? new HttpError(413, "payload too large") : null, chunk);
      },
    }),
  );
}
import { PairingError, type DeviceAuth, type Principal } from "../devices.ts";
import { DEFAULT_PUSH_PREFS, type PushService } from "../push.ts";

const pushSubscriptionInput = z.object({
  endpoint: z.string().url().max(2000),
  keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }),
});
const pushPrefsInput = z.object({ approvals: z.boolean(), routines: z.boolean(), replies: z.boolean() });

const ALLOWED_ORIGINS = new Set([
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "http://localhost:1420",
  "http://127.0.0.1:1420",
]);

const EFFORT = z.enum(["low", "medium", "high", "xhigh", "max"]);
const VOICE_PROVIDER = z.enum(["openai", "xai", "openai-live", "gemini"]);
const voiceChoice = z.object({ voice: z.string().max(40), speed: z.number().min(0.25).max(1.5) });
const agentInput = z.object({
  name: z.string().trim().min(1).max(60).refine((n) => !/[@\n]/.test(n), "name must not contain @"),
  avatar: z.string().regex(/^[a-f0-9]{64}$/).nullable().default(null),
  systemPrompt: z.string().max(50_000).default(""),
  runtime: z.enum(["claude", "codex", "gemini"]),
  model: z.string().max(100).nullable().default(null),
  effort: EFFORT.nullable().default(null),
  responseStyle: z.enum(["brief", "normal", "detailed"]).default("normal"),
  responseLanguage: z.string().max(20).nullable().default(null),
  followupMode: z.enum(["steer", "after"]).default("steer"),
  /** Default: the "default_permission_mode" setting (settings → AI providers). */
  permissionMode: z.enum(["ask", "auto", "bypass"]).optional(),
  allowedTools: z.array(z.string().max(200)).max(500).default([]),
  /** Machine the agent runs on; default: the hub itself. */
  hostId: z.string().max(100).optional(),
  /** null = subscription login; else an access profile on the agent's computer. */
  accessProfileId: z.string().max(100).nullable().default(null),
  /** Voice per voice provider; default for a new agent: voices few other agents use yet. */
  voices: z.partialRecord(VOICE_PROVIDER, voiceChoice).optional(),
  /** Voice provider for this agent's calls; null = the default from the voice settings. */
  voiceProvider: VOICE_PROVIDER.nullable().default(null),
});
const accessVariable = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/, "variable names are UPPER_CASE")
    .refine((n) => !BLOCKED_VARIABLE.test(n), "this variable cannot be set by an access"),
  /** Secrets: the new value, or empty to keep the stored one. */
  value: z.string().max(20_000),
  secret: z.boolean(),
});
const accessInput = z.object({
  name: z.string().trim().min(1).max(60),
  template: z.enum(["bedrock", "anthropic", "openrouter", "custom"]).default("custom"),
  runtime: z.enum(["claude", "codex", "gemini"]),
  hostId: z.string().max(100),
  variables: z
    .array(accessVariable)
    .min(1)
    .max(40)
    .refine((list) => new Set(list.map((v) => v.name)).size === list.length, "each variable only once"),
});
const memoryInput = z.object({
  kind: z.enum(["core", "note"]).default("note"),
  title: z.string().trim().min(1).max(120),
  content: z.string().trim().min(1).max(8000),
});
const routineInput = z.object({
  projectId: z.string().max(100),
  name: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(8000),
  schedule: z.string().trim().min(1).max(100),
  enabled: z.boolean().optional(),
  notify: z.enum(["always", "problems", "never"]).optional(),
  model: z.string().max(100).nullable().optional(),
  maxMinutes: z.number().int().min(1).max(240).optional(),
});
const projectCreate = z.object({
  agentId: z.string(),
  title: z.string().trim().min(1).max(200),
  folder: z.string().max(1000).nullable().default(null),
  /** Optional right away when creating; empty means none. */
  instructions: z
    .string()
    .max(20_000)
    .nullable()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : null)),
});
const projectPatch = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  status: z.enum(["active", "archived"]).optional(),
  folder: z.string().max(1000).nullable().optional(),
  view: z.enum(["timeline", "bubbles"]).optional(),
  model: z.string().max(100).nullable().optional(),
  effort: EFFORT.nullable().optional(),
  /** Empty text removes the instructions. */
  instructions: z
    .string()
    .max(20_000)
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v?.trim() ? v.trim() : null)),
});
const attachment = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
});
const sendInput = z.object({
  text: z.string().max(200_000),
  attachments: z.array(attachment).max(20).optional(),
  mode: z.enum(["steer", "after"]).optional(),
  interrupt: z.boolean().optional(),
  model: z.string().max(100).nullable().optional(),
  quote: z.string().max(100).nullable().optional(),
});

export interface ApiDeps {
  db: Database;
  bus: EventBus;
  files: FilesStore;
  sessions: SessionManager;
  token: string;
  serverInfo: () => ServerInfo;
  refreshRuntimes: () => Promise<void>;
  setUiLanguage: (language: string) => void;
  setRemoteAccess: (enabled: boolean) => Promise<RemoteAccessStatus>;
  /** Hubs in this account's tailnet (for "Connect to a hub"). */
  discoverHubs: () => Promise<HubCandidate[]>;
  tailscaleState: () => Promise<TailscaleState>;
  backup: BackupService;
  workspaces: WorkspaceService;
  hubMcp: HubMcp;
  summarizer: Summarizer;
  routines: RoutineService;
  /** Sends a short request through the access's runtime (settings → "Test access"). */
  testAccess: (profile: StoredAccess) => Promise<{ ok: boolean; message: string }>;
  /** The built web app (phone, browser), served at "/" (concept 3.18); null in development. */
  webDir: string | null;
  hosts: HostRegistry;
  auth: DeviceAuth;
  /** A host connected over /api/host (concept 3.1). */
  onHostSocket: (ws: WebSocket, device: Principal & { kind: "device" }) => void;
  push: PushService;
  voice: VoiceService;
  voiceBridge: VoiceBridge;
  /** A file from an agent's folders on its computer (paths an agent names in the chat). */
  readAgentFile: (agentId: string, projectId: string, path: string, maxBytes: number) => Promise<{ name: string; data: Buffer }>;
}

/**
 * Parses a PATCH body. zod's partial() still fills in defaults, which would
 * reset every field the client did not send; keep only the given ones.
 */
function onlyGiven<S extends z.ZodType<Record<string, unknown>>>(schema: S, body: unknown): Partial<z.infer<S>> {
  const parsed = schema.parse(body) as Record<string, unknown>;
  const given = body && typeof body === "object" ? Object.keys(body) : [];
  return Object.fromEntries(Object.entries(parsed).filter(([key]) => given.includes(key))) as Partial<z.infer<S>>;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface Api {
  /** Listens on localhost (always). */
  server: Server;
  /** Serves the same API on another address too (the hub's Tailscale IP, concept 3.18). */
  listenAlso(port: number, host: string): Promise<Server>;
  /** The same API over HTTPS (Tailscale certificate), needed by the phone (home screen, push). */
  listenTls(port: number, host: string, tls: { key: Buffer; cert: Buffer }): Promise<Server & { setSecureContext(o: { key: Buffer; cert: Buffer }): void }>;
  closeDevice(deviceId: string): void;
  close(): void;
}

export function createApi(deps: ApiDeps): Api {
  const { db, bus, files, sessions } = deps;
  /** Live sockets per device, closed at once when the device is removed. */
  const deviceSockets = new Map<string, Set<WebSocket>>();
  const trackSocket = (principal: Principal, ws: WebSocket) => {
    if (principal.kind !== "device") return;
    const set = deviceSockets.get(principal.device.id) ?? new Set();
    set.add(ws);
    deviceSockets.set(principal.device.id, set);
    ws.on("close", () => set.delete(ws));
  };
  const closeDevice = (deviceId: string) => {
    for (const ws of deviceSockets.get(deviceId) ?? []) ws.close(4401, "device removed");
    deviceSockets.delete(deviceId);
  };
  /** Apps (and the hub's own machine) use the API; a host-only device does not. */
  /** Paired devices; the asking device is marked as current. */
  const devicesFor = (principal: Principal) =>
    deps.auth.list().map((d) => ({ ...d, current: principal.kind === "device" && principal.device.id === d.id }));

  const canUseApi = (p: Principal | null): boolean => !!p && (p.kind === "local" || p.device.roles.includes("app"));

  const assertAvatar = (sha: string | null | undefined) => {
    if (!sha) return;
    const ref = db.getAttachment(sha);
    if (!ref || !ref.mime.startsWith("image/")) throw new HttpError(400, "avatar must be an uploaded image");
  };
  // @Name addressing needs unique names (case-insensitive).
  const assertHost = (hostId: string) => {
    if (!db.getHost(hostId)) throw new HttpError(400, "unknown host");
  };
  // A voice the provider offers, at a speed it supports.
  const assertVoices = (voices: Partial<Record<VoiceProvider, { voice: string; speed: number }>>) => {
    for (const [provider, choice] of Object.entries(voices) as Array<[VoiceProvider, { voice: string; speed: number }]>) {
      if (!isValidVoice(provider, choice)) throw new HttpError(400, `unknown voice or speed for ${provider}`);
    }
  };

  // An access profile works only on the computer whose Keychain has the key, and Bedrock only with Claude Code.
  const assertAccess = (profileId: string | null, hostId: string, runtime: Agent["runtime"]) => {
    if (!profileId) return;
    const profile = db.getAccessProfile(profileId);
    if (!profile) throw new HttpError(400, "unknown access profile");
    if (profile.hostId !== hostId) throw new HttpError(400, "the access profile belongs to another computer");
    if (profile.runtime !== runtime) throw new HttpError(400, "the access profile is for another AI tool");
  };

  /** As the app sees it: no secret values, and which secrets are missing in the computer's Keychain. */
  const accessView = async (profile: StoredAccess): Promise<AccessProfileInfo> => {
    const host = deps.hosts.get(profile.hostId);
    const variables = profile.variables.map(({ name, value, secret }) => ({ name, value: secret ? "" : value, secret }));
    let missingSecrets: string[] | null = null;
    if (host?.online()) {
      missingSecrets = [];
      for (const v of profile.variables.filter((x) => x.secret)) {
        const ref = keychainRef(profile.id, v);
        const has = await host.secret("has", ref.service, ref.account).catch(() => false);
        if (!has) missingSecrets.push(v.name);
      }
    }
    const { id, name, template, runtime, hostId, createdAt, updatedAt } = profile;
    return { id, name, template, runtime, hostId, variables, missingSecrets, createdAt, updatedAt };
  };

  /**
   * Writes secret values into the Keychain of the profile's computer and
   * returns the variables to store (secret values blanked). A secret sent empty
   * keeps its stored value; secrets that disappear are removed.
   */
  const saveVariables = async (profileId: string, hostId: string, wanted: z.infer<typeof accessVariable>[], before: StoredVariable[]) => {
    const host = deps.hosts.get(hostId);
    const touchesSecrets = wanted.some((v) => v.secret && v.value) || before.some((b) => b.secret && !wanted.some((w) => w.secret && w.name === b.name));
    if (touchesSecrets && !host?.online()) throw new HttpError(409, "the computer is offline");
    const stored: StoredVariable[] = [];
    for (const v of wanted) {
      if (!v.secret) {
        stored.push({ name: v.name, value: v.value, secret: false });
        continue;
      }
      const old = before.find((b) => b.secret && b.name === v.name);
      if (v.value) {
        // A new value always goes to the current scheme; a legacy item is replaced.
        const ref = keychainRef(profileId, { name: v.name });
        await host!.secret("set", ref.service, ref.account, v.value.trim());
        if (old?.legacy) await host!.secret("delete", ...Object.values(keychainRef(profileId, old)) as [string, string]).catch(() => undefined);
        stored.push({ name: v.name, value: "", secret: true });
      } else if (old) {
        stored.push(old);
      } else {
        throw new HttpError(400, `the secret ${v.name} has no value`);
      }
    }
    for (const b of before.filter((x) => x.secret && !stored.some((s) => s.secret && s.name === x.name))) {
      const ref = keychainRef(profileId, b);
      await host?.secret("delete", ref.service, ref.account).catch(() => undefined);
    }
    return stored;
  };

  const assertUniqueName = (name: string, exceptId?: string) => {
    const taken = db.listAgents().some((a) => a.id !== exceptId && a.name.toLowerCase() === name.trim().toLowerCase());
    if (taken) throw new HttpError(409, "an agent with this name already exists");
  };

  const profile = (): UserProfile => ({
    name: db.getSetting("profile_name") || null,
    avatar: db.getSetting("profile_avatar") || null,
  });

  const snapshot = (): StateSnapshot => ({
    profile: profile(),
    agents: db.listAgents(),
    projects: db.listProjects().map((t) => sessions.projectWithActivity(t)),
    routines: db.listRoutines(),
    // Without the Keychain state (that asks the computers; GET /api/access-profiles has it).
    accessProfiles: db.listAccessProfiles().map(({ id, name, template, runtime, hostId, variables, createdAt, updatedAt }) => ({
      id, name, template, runtime, hostId, createdAt, updatedAt, missingSecrets: null,
      variables: variables.map(({ name: n, value, secret }) => ({ name: n, value: secret ? "" : value, secret })),
    })),
    server: deps.serverInfo(),
  });

  const routes: Array<{
    method: string;
    pattern: RegExp;
    handler: (req: IncomingMessage, match: RegExpMatchArray, url: URL, principal: Principal) => Promise<unknown>;
  }> = [
    { method: "GET", pattern: /^\/api\/state$/, handler: async () => snapshot() },
    {
      method: "POST",
      pattern: /^\/api\/runtimes\/refresh$/,
      handler: async () => {
        await deps.refreshRuntimes();
        bus.emit({ type: "server.info", server: deps.serverInfo() });
        return deps.serverInfo();
      },
    },
    {
      method: "PUT",
      pattern: /^\/api\/settings\/ui-language$/,
      handler: async (req) => {
        const { language } = z.object({ language: z.string().max(20) }).parse(await readJson(req));
        deps.setUiLanguage(language);
        return { ok: true };
      },
    },
    // ---- macOS rights for Computer Use, per computer ----
    {
      method: "GET",
      pattern: /^\/api\/hosts\/([\w-]+)\/permissions$/,
      handler: async (_req, m) => {
        const host = deps.hosts.get(m[1]!);
        if (!host?.online()) throw new HttpError(409, "offline");
        return host.permissions("check");
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/hosts\/([\w-]+)\/permissions$/,
      handler: async (_req, m) => {
        const host = deps.hosts.get(m[1]!);
        if (!host?.online()) throw new HttpError(409, "offline");
        return host.permissions("request");
      },
    },
    // ---- access profiles (concept 3.3) ----
    {
      method: "GET",
      pattern: /^\/api\/access-profiles$/,
      handler: async () => Promise.all(db.listAccessProfiles().map(accessView)),
    },
    {
      method: "POST",
      pattern: /^\/api\/access-profiles$/,
      handler: async (req) => {
        const input = accessInput.parse(await readJson(req));
        assertHost(input.hostId);
        const profile = db.insertAccessProfile({ ...input, variables: [] });
        try {
          const variables = await saveVariables(profile.id, profile.hostId, input.variables, []);
          return accessView(db.updateAccessProfile(profile.id, { variables }));
        } catch (error) {
          db.deleteAccessProfile(profile.id);
          throw error;
        }
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/access-profiles\/([\w-]+)$/,
      handler: async (req, m) => {
        const before = must(db.getAccessProfile(m[1]!), "access profile");
        const { name, variables } = onlyGiven(accessInput.partial(), await readJson(req));
        const stored = variables ? await saveVariables(before.id, before.hostId, variables, before.variables) : undefined;
        const profile = db.updateAccessProfile(before.id, { ...(name ? { name } : {}), ...(stored ? { variables: stored } : {}) });
        // Agents using it start a fresh session with the new variables.
        for (const agent of db.listAgents().filter((a) => a.accessProfileId === profile.id)) await sessions.agentChanged({ ...agent, accessProfileId: null }, agent);
        return accessView(profile);
      },
    },
    {
      method: "DELETE",
      pattern: /^\/api\/access-profiles\/([\w-]+)$/,
      handler: async (_req, m) => {
        const profile = must(db.getAccessProfile(m[1]!), "access profile");
        const users = db.listAgents().filter((a) => a.accessProfileId === profile.id);
        db.deleteAccessProfile(profile.id);
        for (const before of users) {
          const after = db.getAgent(before.id)!;
          await sessions.agentChanged(before, after);
          bus.emit({ type: "agent.upserted", agent: after });
        }
        const host = deps.hosts.get(profile.hostId);
        for (const v of profile.variables.filter((x) => x.secret)) {
          const ref = keychainRef(profile.id, v);
          await host?.secret("delete", ref.service, ref.account).catch(() => undefined);
        }
        return { ok: true };
      },
    },
    {
      // "Test access": a short request through the runtime with this access.
      method: "POST",
      pattern: /^\/api\/access-profiles\/([\w-]+)\/test$/,
      handler: async (_req, m) => {
        const profile = must(db.getAccessProfile(m[1]!), "access profile");
        return deps.testAccess(profile);
      },
    },
    // ---- routines (concept 3.14) ----
    {
      method: "POST",
      pattern: /^\/api\/agents\/([\w-]+)\/routines$/,
      handler: async (req, m) => {
        const agent = must(db.getAgent(m[1]!), "agent");
        const input = routineInput.parse(await readJson(req));
        return deps.routines.create(agent.id, input, { createdBy: "user", createdFrom: null });
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/routines\/([\w-]+)$/,
      handler: async (req, m) => deps.routines.update(m[1]!, routineInput.partial().parse(await readJson(req))),
    },
    {
      method: "DELETE",
      pattern: /^\/api\/routines\/([\w-]+)$/,
      handler: async (_req, m) => {
        deps.routines.delete(m[1]!);
        return { ok: true };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/routines\/([\w-]+)\/run$/,
      handler: async (_req, m) => {
        const result = deps.routines.runNow(m[1]!, "manual");
        if (result !== "started") throw new HttpError(409, result);
        return { ok: true };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/routines\/([\w-]+)\/runs$/,
      handler: async (_req, m) => db.listRoutineRuns(must(db.getRoutine(m[1]!), "routine").id, 30),
    },
    {
      // The editor's preview: is the schedule valid, what does it mean, when are the next runs?
      method: "POST",
      pattern: /^\/api\/routines\/preview$/,
      handler: async (req) => {
        const { schedule, language } = z.object({ schedule: z.string().max(100), language: z.string().max(20).optional() }).parse(await readJson(req));
        return { next: deps.routines.preview(schedule), text: describeSchedule(schedule, language?.startsWith("en") ? "en" : "de") };
      },
    },
    {
      // Undo of an agent's change to the project instructions or its system prompt.
      method: "POST",
      pattern: /^\/api\/messages\/([\w-]+)\/setting-revert$/,
      handler: async (req, m) => {
        const { partId } = z.object({ partId: z.string().min(1) }).parse(await readJson(req));
        const message = must(db.getMessage(m[1]!), "message");
        const part = message.parts.find((p): p is SettingPart => p.type === "setting" && p.id === partId);
        if (!part) throw new HttpError(404, "change not found");
        if (part.reverted) throw new HttpError(409, "already_reverted");
        const current =
          part.target === "instructions"
            ? must(db.getProject(part.targetId), "project").instructions
            : must(db.getAgent(part.targetId), "agent").systemPrompt || null;
        // Changed again since (by hand or by an agent): undoing would throw that away.
        if ((current ?? "") !== (part.after ?? "")) throw new HttpError(409, "changed_since");
        if (part.target === "instructions") await sessions.setInstructions(part.targetId, part.before);
        else await sessions.setSystemPrompt(part.targetId, part.before ?? "");
        sessions.updatePart(message.id, (p) => p.type === "setting" && p.id === partId, (p) => ({ ...p, reverted: true }) as MessagePart);
        return { ok: true };
      },
    },
    {
      // The user's answer to "the routine did not run, run it now?".
      method: "POST",
      pattern: /^\/api\/messages\/([\w-]+)\/routine-missed$/,
      handler: async (req, m) => {
        const { decision } = z.object({ decision: z.enum(["run", "skip"]) }).parse(await readJson(req));
        const result = deps.routines.decideMissed(m[1]!, decision);
        if (result === "busy" || result === "offline") throw new HttpError(409, result);
        return { ok: true };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/agents\/([\w-]+)\/memory$/,
      handler: async (_req, m) => db.listMemory(must(db.getAgent(m[1]!), "agent").id),
    },
    {
      method: "POST",
      pattern: /^\/api\/agents\/([\w-]+)\/memory$/,
      handler: async (req, m) => {
        const agent = must(db.getAgent(m[1]!), "agent");
        const input = memoryInput.parse(await readJson(req));
        const note = db.insertMemory({ agentId: agent.id, ...input, source: null, status: "active", replaces: null });
        bus.emit({ type: "memory.upserted", note });
        return note;
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/memory\/([\w-]+)$/,
      handler: async (req, m) => {
        const before = must(db.getMemory(m[1]!), "memory note");
        const note = db.updateMemory(before.id, onlyGiven(memoryInput.partial(), await readJson(req)));
        bus.emit({ type: "memory.upserted", note });
        return note;
      },
    },
    {
      method: "DELETE",
      pattern: /^\/api\/memory\/([\w-]+)$/,
      handler: async (_req, m) => {
        const note = must(db.getMemory(m[1]!), "memory note");
        db.deleteMemory(note.id);
        bus.emit({ type: "memory.deleted", noteId: note.id, agentId: note.agentId });
        return { ok: true };
      },
    },
    {
      // A proposal from the follow-up: becomes active, replacing the entry it changes.
      method: "POST",
      pattern: /^\/api\/memory\/([\w-]+)\/accept$/,
      handler: async (_req, m) => {
        const proposal = must(db.getMemory(m[1]!), "memory note");
        if (proposal.replaces && db.getMemory(proposal.replaces)) {
          const replaced = db.updateMemory(proposal.replaces, { content: proposal.content, source: proposal.source });
          db.deleteMemory(proposal.id);
          bus.emit({ type: "memory.deleted", noteId: proposal.id, agentId: proposal.agentId });
          bus.emit({ type: "memory.upserted", note: replaced });
          return replaced;
        }
        const note = db.updateMemory(proposal.id, { status: "active", replaces: null });
        bus.emit({ type: "memory.upserted", note });
        return note;
      },
    },
    {
      // Where the agent's workspace lives on its computer ("Show in Finder" in the agent settings).
      method: "GET",
      pattern: /^\/api\/agents\/([\w-]+)\/workspace$/,
      handler: async (_req, m) => {
        const agent = must(db.getAgent(m[1]!), "agent");
        const host = deps.hosts.get(agent.hostId);
        if (!host?.online()) throw new HttpError(409, "the agent's computer is not connected");
        return { hostId: agent.hostId, path: await host.workspaceFor(agent.id) };
      },
    },
    {
      // Read-only: what Claude Code keeps in its own auto memory for this agent's folders.
      method: "GET",
      pattern: /^\/api\/agents\/([\w-]+)\/runtime-memory$/,
      handler: async (_req, m) => {
        const agent = must(db.getAgent(m[1]!), "agent");
        // Claude's auto memory lives on the agent's machine; only the hub's own is readable here.
        if (agent.runtime !== "claude" || agent.hostId !== deps.hosts.localId) return [];
        const workspace = join(deps.serverInfo().dataDir, "workspaces", agent.id);
        const folders = new Set<string>([workspace]);
        for (const t of db.listProjects()) {
          if (t.agentId !== agent.id) continue;
          folders.add(t.folder ?? join(workspace, "projects", db.workspaceDir(t.id)));
        }
        const files: RuntimeMemoryFile[] = [];
        for (const folder of folders) {
          const dir = join(homedir(), ".claude", "projects", folder.replace(/[^A-Za-z0-9]/g, "-"), "memory");
          if (!existsSync(dir)) continue;
          for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
            files.push({ folder, file, content: readFileSync(join(dir, file), "utf8").slice(0, 20_000) });
          }
        }
        return files;
      },
    },
    { method: "GET", pattern: /^\/api\/backup$/, handler: async () => deps.backup.status() },
    {
      method: "POST",
      pattern: /^\/api\/pairing\/code$/,
      handler: async (req) => {
        const { roles } = z.object({ roles: z.array(z.enum(["app", "host"])).min(1).optional() }).parse(await readJson(req));
        return deps.auth.createCode(roles);
      },
    },
    { method: "GET", pattern: /^\/api\/devices$/, handler: async (_req, _m, _url, principal) => devicesFor(principal) },
    {
      method: "PUT",
      pattern: /^\/api\/settings\/remote-access$/,
      handler: async (req) => {
        const { enabled } = z.object({ enabled: z.boolean() }).parse(await readJson(req));
        return deps.setRemoteAccess(enabled);
      },
    },
    {
      method: "PUT",
      pattern: /^\/api\/settings\/default-permission$/,
      handler: async (req) => {
        const { mode, applyToAll } = z
          .object({ mode: z.enum(["ask", "auto", "bypass"]), applyToAll: z.boolean().default(false) })
          .parse(await readJson(req));
        db.setSetting("default_permission_mode", mode);
        if (applyToAll) {
          for (const before of db.listAgents()) {
            if (before.permissionMode === mode) continue;
            const after = db.updateAgent(before.id, { permissionMode: mode });
            await sessions.agentChanged(before, after);
            bus.emit({ type: "agent.upserted", agent: after });
          }
        }
        const info = deps.serverInfo();
        bus.emit({ type: "server.info", server: info });
        return info;
      },
    },
    { method: "GET", pattern: /^\/api\/tailscale$/, handler: async () => ({ state: await deps.tailscaleState() }) },
    {
      method: "GET",
      pattern: /^\/api\/hubs\/discover$/,
      handler: () => deps.discoverHubs(),
    },
    {
      method: "DELETE",
      pattern: /^\/api\/devices\/([\w-]+)$/,
      handler: async (_req, m, _url, principal) => {
        // Removing yourself would lock this device out mid-request.
        if (principal.kind === "device" && principal.device.id === m[1]) throw new HttpError(400, "a device cannot remove itself");
        deps.auth.revoke(m[1]!);
        return devicesFor(principal);
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/hosts\/([\w-]+)$/,
      handler: async (req, m) => {
        const host = must(db.getHost(m[1]!), "host");
        const { name } = z.object({ name: z.string().trim().min(1).max(80) }).parse(await readJson(req));
        db.upsertHost({ id: host.id, name });
        bus.emit({ type: "server.info", server: deps.serverInfo() });
        return deps.serverInfo().hosts;
      },
    },
    { method: "GET", pattern: /^\/api\/trust$/, handler: async () => db.listTrust() },
    {
      method: "DELETE",
      pattern: /^\/api\/trust$/,
      handler: async (req) => {
        const { path, hostId } = z.object({ path: z.string().max(2000), hostId: z.string().max(100).optional() }).parse(await readJson(req));
        db.deleteTrust(hostId ?? deps.hosts.localId, path);
        return db.listTrust();
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/projects\/([\w-]+)\/summarize$/,
      handler: async (_req, m) => {
        const project = must(db.getProject(m[1]!), "project");
        await deps.summarizer.run(project.id);
        return sessions.projectWithActivity(db.getProject(project.id)!);
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/search$/,
      handler: async (_req, _m, url) => db.search(url.searchParams.get("q") ?? "", { limit: 40 }),
    },
    {
      // "As new project": branch a message off into its own project (concept 3.13).
      method: "POST",
      pattern: /^\/api\/messages\/([\w-]+)\/branch$/,
      handler: async (_req, m) => {
        const source = must(db.getMessage(m[1]!), "message");
        const from = must(db.getProject(source.projectId), "project");
        const text = source.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
        const title =
          (text.split("\n").find((l) => l.trim()) ?? "")
            .replace(/[`*_#>]/g, "")
            .replace(/^[\s-]+/, "")
            .trim()
            .slice(0, 60) || "Neues Projekt";
        const project = db.insertProject({
          agentId: from.agentId,
          title,
          kind: "project",
          folder: from.folder,
          branchedFrom: { projectId: from.id, messageId: source.id },
        });
        const fromTitle = from.kind === "general" ? "general" : from.title;
        const note = (projectId: string, target: { id: string; title: string }, direction: "to" | "from") =>
          db.insertMessage({
            projectId,
            role: "system",
            agentId: null,
            parts: [{ type: "branch", projectId: target.id, title: target.title, direction }],
            attachments: [],
            mentions: [],
            mode: null,
            delivery: null,
            streaming: false,
            model: null,
          });
        const back = note(project.id, { id: from.id, title: fromTitle }, "from");
        const copy = db.insertMessage({
          ...source,
          projectId: project.id,
          mode: null,
          delivery: source.role === "user" ? "answered" : null,
          streaming: false,
          createdAt: back.createdAt + 1,
        });
        const forward = note(from.id, { id: project.id, title }, "to");
        const created = sessions.projectWithActivity(db.getProject(project.id)!);
        bus.emit({ type: "project.upserted", project: created });
        for (const message of [back, copy, forward]) bus.emit({ type: "message.upserted", message });
        return created;
      },
    },
    { method: "POST", pattern: /^\/api\/backup\/run$/, handler: async () => deps.backup.run() },
    {
      method: "PUT",
      pattern: /^\/api\/backup\/dir$/,
      handler: async (req) => {
        const { dir } = z.object({ dir: z.string().max(1000).nullable() }).parse(await readJson(req));
        if (dir && !dir.startsWith("/")) throw new HttpError(400, "absolute path required");
        deps.backup.setDir(dir);
        return deps.backup.status();
      },
    },
    {
      method: "PUT",
      pattern: /^\/api\/settings\/profile$/,
      handler: async (req) => {
        const input = z
          .object({
            name: z.string().trim().max(60).nullable().optional(),
            avatar: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
          })
          .parse(await readJson(req));
        if (input.avatar) assertAvatar(input.avatar);
        if (input.name !== undefined) db.setSetting("profile_name", input.name ?? "");
        if (input.avatar !== undefined) db.setSetting("profile_avatar", input.avatar ?? "");
        const next = profile();
        bus.emit({ type: "profile.updated", profile: next });
        return next;
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/agents$/,
      handler: async (req) => {
        const input = agentInput.parse(await readJson(req));
        assertAvatar(input.avatar);
        assertUniqueName(input.name);
        const hostId = input.hostId ?? deps.hosts.localId;
        assertHost(hostId);
        assertAccess(input.accessProfileId, hostId, input.runtime);
        const permissionMode = input.permissionMode ?? deps.serverInfo().defaultPermissionMode;
        if (input.voices) assertVoices(input.voices);
        const voices = input.voices ?? voicesForNewAgent(db.listAgents(), db.getSetting("ui_language") ?? "de");
        const agent = db.insertAgent({ ...input, permissionMode, hostId, voices });
        const general = db.insertProject({ agentId: agent.id, title: "general", kind: "general", folder: null });
        bus.emit({ type: "agent.upserted", agent });
        bus.emit({ type: "project.upserted", project: sessions.projectWithActivity(general) });
        return agent;
      },
    },
    {
      method: "PUT",
      pattern: /^\/api\/agents\/([^/]+)\/project-order$/,
      handler: async (req, m) => {
        const agentId = must(db.getAgent(m[1]!), "agent").id;
        const { ids } = z.object({ ids: z.array(z.string().max(100)).max(5000) }).parse(await readJson(req));
        db.setProjectOrder(agentId, ids);
        const projects = db.listProjects().filter((p) => p.agentId === agentId);
        for (const project of projects) bus.emit({ type: "project.upserted", project: sessions.projectWithActivity(project) });
        return projects.map((p) => sessions.projectWithActivity(p));
      },
    },
    {
      method: "PUT",
      pattern: /^\/api\/agents\/order$/,
      handler: async (req) => {
        const { ids } = z.object({ ids: z.array(z.string().max(100)).max(1000) }).parse(await readJson(req));
        db.setAgentOrder(ids);
        const agents = db.listAgents();
        for (const agent of agents) bus.emit({ type: "agent.upserted", agent });
        return agents;
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/agents\/([\w-]+)$/,
      handler: async (req, m) => {
        const before = must(db.getAgent(m[1]!), "agent");
        const patch = onlyGiven(agentInput.partial(), await readJson(req));
        if (patch.avatar !== undefined) assertAvatar(patch.avatar);
        if (patch.name !== undefined) assertUniqueName(patch.name, before.id);
        if (patch.hostId !== undefined) assertHost(patch.hostId);
        // Only what changes is checked: a stored voice a provider dropped must not block saving.
        if (patch.voices !== undefined) {
          assertVoices(Object.fromEntries(Object.entries(patch.voices).filter(([p, c]) => JSON.stringify(before.voices[p as VoiceProvider]) !== JSON.stringify(c))));
        }
        if (patch.accessProfileId !== undefined || patch.hostId !== undefined || patch.runtime !== undefined) {
          assertAccess(patch.accessProfileId !== undefined ? patch.accessProfileId : before.accessProfileId, patch.hostId ?? before.hostId, patch.runtime ?? before.runtime);
        }
        const after: Agent = db.updateAgent(before.id, patch);
        await sessions.agentChanged(before, after);
        if (before.hostId !== after.hostId) {
          void deps.workspaces.moved(after.id, before.hostId, after.hostId).catch((error) => console.error("workspace move", error));
        }
        bus.emit({ type: "agent.upserted", agent: after });
        return after;
      },
    },
    {
      method: "DELETE",
      pattern: /^\/api\/agents\/([\w-]+)$/,
      handler: async (_req, m) => {
        const agent = must(db.getAgent(m[1]!), "agent");
        for (const project of db.listProjects().filter((t) => t.agentId === agent.id)) {
          await sessions.closeProject(project.id);
        }
        await sessions.closeAgent(agent.id);
        // Workspace, transcripts and attachments go too; host work finishes in the background.
        const cleaned = deps.workspaces.agent(agent);
        for (const note of db.deleteAgent(agent.id)) bus.emit({ type: "memory.upserted", note });
        void cleaned.catch((error) => console.error("cleanup", error));
        bus.emit({ type: "agent.deleted", agentId: agent.id });
        return { ok: true };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/projects$/,
      handler: async (req) => {
        const { instructions, ...input } = projectCreate.parse(await readJson(req));
        must(db.getAgent(input.agentId), "agent");
        const created = db.insertProject({ ...input, kind: "project" });
        const project = instructions ? db.updateProject(created.id, { instructions }) : created;
        bus.emit({ type: "project.upserted", project: sessions.projectWithActivity(project) });
        return sessions.projectWithActivity(project);
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/projects\/([\w-]+)$/,
      handler: async (req, m) => {
        const before = must(db.getProject(m[1]!), "project");
        const patch = projectPatch.parse(await readJson(req));
        if (before.kind === "general" && patch.status === "archived") {
          throw new HttpError(400, "the general project cannot be archived");
        }
        const after = db.updateProject(before.id, patch);
        await sessions.projectChanged(before, after);
        if (patch.status === "archived") {
          await sessions.closeProject(after.id);
          void deps.summarizer.run(after.id).catch(() => undefined);
        }
        const project = sessions.projectWithActivity(after);
        bus.emit({ type: "project.upserted", project });
        return project;
      },
    },
    {
      method: "DELETE",
      pattern: /^\/api\/projects\/([\w-]+)$/,
      handler: async (req, m) => {
        const project = must(db.getProject(m[1]!), "project");
        if (project.kind === "general") throw new HttpError(400, "the general project cannot be deleted");
        // On request (checkbox in the delete dialog) the linked folder goes too. First, so that
        // nothing is deleted when the folder cannot be (computer offline, shared, refused).
        const withFolder = new URL(req.url ?? "/", "http://x").searchParams.get("folder") === "1";
        if (withFolder && project.folder) {
          const agent = must(db.getAgent(project.agentId), "agent");
          const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b.replace(/\/+$/, "")}/`) || b.startsWith(`${a.replace(/\/+$/, "")}/`);
          const shared = db
            .listProjects()
            .some((p) => p.id !== project.id && p.folder && db.getAgent(p.agentId)?.hostId === agent.hostId && overlaps(p.folder, project.folder!));
          if (shared) throw new HttpError(409, "folder_shared");
          const host = deps.hosts.get(agent.hostId);
          if (!host?.online()) throw new HttpError(409, "folder_offline");
          try {
            await host.deleteProjectFolder(project.folder);
          } catch (error) {
            throw new HttpError(409, /folder_refused/.test(String((error as Error)?.message)) ? "folder_refused" : "folder_failed");
          }
        }
        await sessions.closeProject(project.id);
        // Its routines go with it (the delete dialog names them; to keep one, move it to another project first).
        for (const r of db.listRoutines(project.agentId).filter((r) => r.projectId === project.id)) deps.routines.delete(r.id);
        const cleaned = deps.workspaces.project(project);
        for (const note of db.deleteProject(project.id)) bus.emit({ type: "memory.upserted", note });
        void cleaned.catch((error) => console.error("cleanup", error));
        bus.emit({ type: "project.deleted", projectId: project.id });
        return { ok: true };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/projects\/([\w-]+)\/messages$/,
      handler: async (req, m) => {
        must(db.getProject(m[1]!), "project");
        // Pages (concept: lazy history): newest `limit`, `before` a time, or `from` a message on.
        const params = new URL(req.url ?? "/", "http://x").searchParams;
        const limit = Math.min(Math.max(Number(params.get("limit")) || 500, 1), 1000);
        const before = Number(params.get("before"));
        if (before) return db.listMessagesBefore(m[1]!, before, limit);
        // Unread divider: everything after the read marker (plus some context).
        const since = Number(params.get("since"));
        if (since) return db.listMessagesFrom(m[1]!, since + 1, 25);
        const from = params.get("from");
        if (from) {
          const anchor = db.getMessage(from);
          if (anchor && anchor.projectId === m[1]) return db.listMessagesFrom(m[1]!, anchor.createdAt, limit);
        }
        return db.listMessages(m[1]!, limit);
      },
    },
    // --- Voice mode settings and keys (docs/voice.md). Keys go in, never out. ---
    {
      method: "PUT",
      pattern: /^\/api\/voice\/settings$/,
      handler: async (req) => {
        const patch = onlyGiven(
          z
            .object({
              enabled: z.boolean(),
              provider: VOICE_PROVIDER,
              dictationEnabled: z.boolean(),
              dictationEngine: z.enum(["openai", "system"]),
              terms: z.array(z.string().trim().min(1).max(MAX_VOICE_TERM_LENGTH)).max(MAX_VOICE_TERMS),
            })
            .partial(),
          await readJson(req),
        );
        deps.voice.update(patch);
        const server = deps.serverInfo();
        bus.emit({ type: "server.info", server });
        return server.voice;
      },
    },
    {
      method: "PUT",
      pattern: /^\/api\/voice\/keys\/(openai|xai|gemini)$/,
      handler: async (req, m) => {
        const { key } = z.object({ key: z.string().trim().min(10).max(1000) }).parse(await readJson(req));
        if (/[\r\n\s]/.test(key)) throw new HttpError(400, "the key must be a single word without spaces");
        // Checked with the provider first; a key that does not work is not stored (422 with the reason).
        await deps.voice.saveKey(m[1] as VoiceKeyProvider, key);
        const server = deps.serverInfo();
        bus.emit({ type: "server.info", server });
        return server.voice;
      },
    },
    {
      method: "DELETE",
      pattern: /^\/api\/voice\/keys\/(openai|xai|gemini)$/,
      handler: async (_req, m) => {
        deps.voice.deleteKey(m[1] as VoiceKeyProvider);
        const server = deps.serverInfo();
        bus.emit({ type: "server.info", server });
        return server.voice;
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/voice\/keys\/(openai|xai|gemini)\/check$/,
      handler: async (_req, m) => deps.voice.check(m[1] as VoiceKeyProvider),
    },
    // --- Voice conversations (docs/voice.md) ---
    {
      method: "GET",
      pattern: /^\/api\/projects\/([\w-]+)\/voice-sessions$/,
      handler: async (_req, m) => {
        must(db.getProject(m[1]!), "project");
        return db.listVoiceSessions(m[1]!);
      },
    },
    {
      // Start a call: short-lived provider token + session config; the key stays here.
      method: "POST",
      pattern: /^\/api\/voice\/session$/,
      handler: async (req) => {
        const input = z.object({ projectId: z.string(), agentId: z.string().optional() }).parse(await readJson(req));
        const start = await deps.voice.startCall({
          ...input,
          userName: profile().name,
          language: db.getSetting("ui_language") ?? "de",
        });
        if (start.ended) bus.emit({ type: "voice.upserted", session: start.ended });
        bus.emit({ type: "voice.upserted", session: start.session });
        return start;
      },
    },
    {
      // Dictation: raw audio in the body (Content-Type = its format), text back.
      method: "POST",
      pattern: /^\/api\/voice\/transcribe$/,
      handler: async (req) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const mime = String(req.headers["content-type"] ?? "audio/webm").split(";")[0]!.trim();
        if (!mime.startsWith("audio/")) throw new HttpError(415, "audio expected");
        const audio = await readBody(req, MAX_DICTATION_BYTES);
        if (audio.length < 200) return { text: "" };
        const project = url.searchParams.get("projectId") ? db.getProject(url.searchParams.get("projectId")!) : undefined;
        // Names and terms the transcription should get right.
        const names = db.listAgents().map((a) => a.name);
        const terms = deps.voice.terms();
        // The user's own terms first: the prompt is cut at 800 characters.
        const hint = [terms.length ? `Terms: ${terms.join(", ")}.` : "", `Names: ${names.join(", ")}.`, project && project.kind !== "general" ? `Topic: ${project.title}.` : "", "Bustlebox"].filter(Boolean).join(" ");
        const language = url.searchParams.get("language") || db.getSetting("ui_language") || "de";
        return deps.voice.transcribe({ audio, mime, language, hint });
      },
    },
    {
      // Voice sample for the agent settings ("Listen"); `voice` tries a voice before saving it.
      method: "POST",
      pattern: /^\/api\/agents\/([\w-]+)\/voice-preview$/,
      handler: async (req, m) => {
        const agent = must(db.getAgent(m[1]!), "agent");
        const input = z.object({ provider: VOICE_PROVIDER.optional(), voice: voiceChoice.optional() }).parse(await readJson(req));
        if (input.voice) assertVoices({ [input.provider ?? callProvider(agent, deps.voice.settings())]: input.voice });
        return deps.voice.preview({ agentId: agent.id, provider: input.provider, choice: input.voice, language: db.getSetting("ui_language") ?? "de" });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/voice-sessions\/([\w-]+)$/,
      handler: async (_req, m) => {
        const session = must(db.getVoiceSession(m[1]!), "voice session");
        return { session, messages: db.listVoiceMessages(session.id) };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/voice-sessions\/([\w-]+)\/transcript$/,
      handler: async (req, m) => {
        const session = must(db.getVoiceSession(m[1]!), "voice session");
        if (session.endedAt !== null) throw new HttpError(409, "the voice conversation has ended");
        const { speaker, text, interrupted } = z
          .object({ speaker: z.enum(["user", "agent"]), text: z.string().trim().min(1).max(20_000), interrupted: z.boolean().optional() })
          .parse(await readJson(req));
        const message = db.insertMessage({
          projectId: session.projectId,
          role: speaker === "user" ? "user" : "agent",
          agentId: speaker === "user" ? null : session.agentId,
          parts: [{ type: "voice", speaker, text, ...(interrupted && speaker === "agent" ? { interrupted: true } : {}) }],
          attachments: [],
          mentions: [],
          mode: null,
          delivery: null,
          streaming: false,
          model: null,
          voiceSessionId: session.id,
        });
        bus.emit({ type: "message.upserted", message });
        return message;
      },
    },
    {
      // Call timeline of providers the app talks to directly (xAI, OpenAI Realtime): the hub
      // never sees their events, so the app reports the ones that explain a cut-off or a hang.
      method: "POST",
      pattern: /^\/api\/voice-sessions\/([\w-]+)\/trace$/,
      handler: async (req, m) => {
        const session = must(db.getVoiceSession(m[1]!), "voice session");
        // Event type names only, never content (voice-trace.ts).
        const { event } = z.object({ event: z.string().regex(/^[\w.: -]{1,80}$/) }).parse(await readJson(req));
        traceCall(session.id, "app", event);
        return { ok: true };
      },
    },
    {
      // A tool call of the voice (bridge to the agent): give_task, steer, get_status, cancel_task, decide.
      method: "POST",
      pattern: /^\/api\/voice-sessions\/([\w-]+)\/tool$/,
      handler: async (req, m) => {
        must(db.getVoiceSession(m[1]!), "voice session");
        const { name, args } = z
          .object({ name: z.string().max(64), args: z.record(z.string(), z.unknown()).default({}) })
          .parse(await readJson(req));
        return deps.voiceBridge.runTool(m[1]!, name, args);
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/voice-sessions\/([\w-]+)\/end$/,
      handler: async (req, m) => {
        must(db.getVoiceSession(m[1]!), "voice session");
        const { summary } = z.object({ summary: z.string().trim().max(4000).optional() }).parse((await readJson(req)) ?? {});
        const session = db.endVoiceSession(m[1]!, summary || null);
        bus.emit({ type: "voice.upserted", session });
        return session;
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/projects\/([\w-]+)\/unread$/,
      handler: async (req, m) => {
        const project = must(db.getProject(m[1]!), "project");
        const { messageId } = z.object({ messageId: z.string() }).parse(await readJson(req));
        const message = must(db.getMessage(messageId), "message");
        // Unread from this message on; if nothing from an agent follows, the last agent message counts.
        const lastAgent = sessions.projectWithActivity(project).lastAgentMessageAt;
        db.setProjectReadAt(project.id, Math.max(0, Math.min(message.createdAt, lastAgent) - 1));
        const updated = sessions.projectWithActivity(db.getProject(project.id)!);
        bus.emit({ type: "project.upserted", project: updated });
        return updated;
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/messages\/([\w-]+)\/reactions$/,
      handler: async (req, m) => {
        const { emoji } = z.object({ emoji: z.string().min(1).max(16) }).parse(await readJson(req));
        must(db.getMessage(m[1]!), "message");
        return sessions.react(m[1]!, emoji, "user");
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/messages\/([\w-]+)\/delete$/,
      handler: async (_req, m) => {
        await sessions.deleteMessage(m[1]!).catch((e) => {
          throw new HttpError(409, (e as Error).message);
        });
        return { ok: true };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/projects\/([\w-]+)\/messages$/,
      handler: async (req, m) => {
        const project = must(db.getProject(m[1]!), "project");
        if (project.status === "archived") throw new HttpError(400, "project is archived");
        const input = sendInput.parse(await readJson(req));
        if (!input.text.trim() && !input.attachments?.length) throw new HttpError(400, "empty message");
        for (const a of input.attachments ?? []) {
          if (!db.getAttachment(a.sha256)) throw new HttpError(400, "unknown attachment");
        }
        return sessions.send(project.id, input);
      },
    },
    // ---- web push (phase 3) ----
    {
      method: "GET",
      pattern: /^\/api\/push\/key$/,
      handler: async () => ({ publicKey: deps.push.publicKey }),
    },
    {
      method: "POST",
      pattern: /^\/api\/push\/status$/,
      handler: async (req) => {
        const { endpoint } = z.object({ endpoint: z.string().max(2000) }).parse(await readJson(req));
        return { prefs: db.listPushSubscriptions().find((s) => s.endpoint === endpoint)?.prefs ?? null };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/push\/subscribe$/,
      handler: async (req, _m, _url, principal) => {
        if (principal.kind !== "device") throw new HttpError(400, "push is for paired devices");
        const input = z.object({ subscription: pushSubscriptionInput, prefs: pushPrefsInput.optional() }).parse(await readJson(req));
        const existing = db.listPushSubscriptions().find((s) => s.endpoint === input.subscription.endpoint);
        const prefs = input.prefs ?? existing?.prefs ?? DEFAULT_PUSH_PREFS;
        db.savePushSubscription({ endpoint: input.subscription.endpoint, deviceId: principal.device.id, ...input.subscription.keys, prefs });
        return { prefs };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/push\/unsubscribe$/,
      handler: async (req) => {
        const { endpoint } = z.object({ endpoint: z.string().max(2000) }).parse(await readJson(req));
        db.deletePushSubscription(endpoint);
        return { ok: true };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/push\/test$/,
      handler: async (req) => {
        const { endpoint } = z.object({ endpoint: z.string().max(2000) }).parse(await readJson(req));
        const sub = db.listPushSubscriptions().find((s) => s.endpoint === endpoint);
        if (!sub) throw new HttpError(404, "not subscribed");
        return { delivered: await deps.push.sendTo(sub, "Bustlebox") };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/projects\/([\w-]+)\/read$/,
      handler: async (_req, m) => {
        const project = must(db.getProject(m[1]!), "project");
        db.markProjectRead(project.id, Date.now());
        const updated = sessions.projectWithActivity(db.getProject(project.id)!);
        bus.emit({ type: "project.upserted", project: updated });
        return updated;
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/projects\/([\w-]+)\/stop$/,
      handler: async (_req, m) => {
        await sessions.stop(must(db.getProject(m[1]!), "project").id);
        return { ok: true };
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/messages\/([\w-]+)$/,
      handler: async (req, m) => {
        const input = z.object({ mode: z.enum(["steer", "after"]) }).parse(await readJson(req));
        await sessions.updateQueued(m[1]!, input).catch((e) => {
          throw new HttpError(409, (e as Error).message);
        });
        return { ok: true };
      },
    },
    {
      method: "DELETE",
      pattern: /^\/api\/messages\/([\w-]+)$/,
      handler: async (_req, m) => {
        await sessions.updateQueued(m[1]!, { remove: true }).catch((e) => {
          throw new HttpError(409, (e as Error).message);
        });
        return { ok: true };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/approvals\/([\w.:-]+)$/,
      handler: async (req, m) => {
        const { decision } = z.object({ decision: z.enum(["allow", "deny", "always"]) }).parse(await readJson(req));
        if (!sessions.resolveApproval(m[1]!, decision)) throw new HttpError(404, "approval not pending");
        return { ok: true };
      },
    },
    {
      // Moving to this hub (concept 3.11): another machine's database.
      method: "POST",
      pattern: /^\/api\/import$/,
      handler: async (req, _m, url) => {
        const hostId = z.string().uuid().parse(url.searchParams.get("hostId"));
        const hostName = z.string().trim().min(1).max(80).parse(url.searchParams.get("hostName") ?? "");
        if (hostId === deps.hosts.localId) throw new HttpError(400, "cannot import the hub's own data");
        const dir = mkdtempSync(join(tmpdir(), "bustlebox-import-"));
        try {
          const file = join(dir, "upload.db");
          await pipeline(limited(req, MAX_IMPORT_BYTES), createWriteStream(file));
          const result = importDatabase(db, file, { id: hostId, name: hostName });
          bus.emit({ type: "server.info", server: deps.serverInfo() });
          bus.emit({ type: "state.reload" });
          return result;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/import\/missing-files$/,
      handler: async (req) => {
        const { sha256 } = z.object({ sha256: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(200_000) }).parse(await readBody(req, 20 * 1024 * 1024).then((b) => JSON.parse(b.toString("utf8") || "{}")));
        return { missing: sha256.filter((sha) => { const ref = db.getAttachment(sha); return !ref || !existsSync(files.pathFor(ref)); }) };
      },
    },
    {
      // This machine moves to a hub: upload database and files there.
      method: "POST",
      pattern: /^\/api\/migrate\/push$/,
      handler: async (req) => {
        const input = z.object({ hubUrl: z.string().url(), token: z.string().min(20).max(200), hostId: z.string().uuid(), hostName: z.string().max(80) }).parse(await readJson(req));
        return pushToHub(db, files, input);
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/files$/,
      handler: async (req, _m, url) => {
        const name = url.searchParams.get("name") ?? "file";
        const mime = (req.headers["content-type"] ?? "application/octet-stream").split(";")[0]!.trim();
        const data = await readBody(req, uploadLimit(mime));
        const ref = files.save(data, name, mime);
        db.upsertAttachment(ref);
        return ref;
      },
    },
  ];

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    setCors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    // The agents' MCP endpoint has its own key (not the app token).
    if (url.pathname.startsWith("/mcp/")) {
      if (!(await deps.auth.remoteAllowed(req))) {
        res.writeHead(403).end();
        return;
      }
      try {
        if (await deps.hubMcp.handle(req, res, url)) return;
      } catch (error) {
        console.error("hub mcp failed", error);
        if (!res.headersSent) res.writeHead(500).end();
        return;
      }
    }
    // The web app itself (phone, browser): static files, no data. Only for the owner's tailnet.
    if (req.method === "GET" && deps.webDir && !url.pathname.startsWith("/api/")) {
      if (!(await deps.auth.remoteAllowed(req))) {
        res.writeHead(403).end();
        return;
      }
      serveStatic(deps.webDir, url.pathname, res);
      return;
    }
    // An agent's picture for push notifications. The phone loads it without the app
    // token, so like the web app it is open to the owner's tailnet, and only agent avatars.
    const pushIcon = url.pathname.match(/^\/api\/push-icon\/([A-Za-z0-9_-]{1,64})$/);
    if (req.method === "GET" && pushIcon) {
      if (!(await deps.auth.remoteAllowed(req))) {
        res.writeHead(403).end();
        return;
      }
      const avatar = db.getAgent(pushIcon[1]!)?.avatar;
      const ref = avatar ? db.getAttachment(avatar) : null;
      const path = ref && ref.mime.startsWith("image/") ? files.pathFor(ref) : null;
      if (!ref || !path || !existsSync(path)) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      res.writeHead(200, {
        "content-type": ref.mime,
        "content-length": ref.size,
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      });
      createReadStream(path).pipe(res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      const info = deps.serverInfo();
      sendJson(res, 200, { ok: true, service: "bustlebox", version: info.version, name: info.hosts.find((h) => h.local)?.name ?? null });
      return;
    }
    // Pairing (concept 3.18): the code is the credential; remote callers must be in the owner's tailnet.
    if (req.method === "POST" && url.pathname === "/api/pairing/claim") {
      try {
        const input = z
          .object({ code: z.string().max(20), name: z.string().max(80), hostId: z.string().uuid().optional() })
          .parse(await readJson(req));
        sendJson(res, 200, await deps.auth.claim(req, input));
      } catch (error) {
        if (error instanceof PairingError) sendJson(res, error.status, { error: error.message });
        else if (error instanceof z.ZodError) sendJson(res, 400, { error: "invalid input" });
        else sendJson(res, 500, { error: "internal error" });
      }
      return;
    }
    const principal = await deps.auth.authenticate(req, url);
    if (!canUseApi(principal)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    // File download (used in <img src> with ?token=).
    const fileMatch = url.pathname.match(/^\/api\/files\/([a-f0-9]{64})$/);
    if (req.method === "GET" && fileMatch) {
      const ref = db.getAttachment(fileMatch[1]!);
      const path = ref ? files.pathFor(ref) : null;
      if (!ref || !path || !existsSync(path)) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      // Shown in the browser (?download=1 saves it). Agent files may be HTML or SVG:
      // sandboxed, so they cannot run scripts against the hub with the token in the URL.
      const download = url.searchParams.get("download") === "1";
      const filename = encodeURIComponent(ref.name);
      res.writeHead(200, {
        "content-type": ref.mime,
        "content-length": ref.size,
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        // Only types that can run scripts get the sandbox (it would also block the PDF viewer).
        ...(ACTIVE_TYPES.has(ref.mime)
          ? { "content-security-policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self'" }
          : {}),
        "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${filename}`,
      });
      createReadStream(path).pipe(res);
      return;
    }
    // A file an agent names in the chat, read live from its computer (always the current version).
    const agentFileMatch = url.pathname.match(/^\/api\/projects\/([\w-]+)\/agent-file$/);
    if (req.method === "GET" && agentFileMatch) {
      const projectId = agentFileMatch[1]!;
      const agentId = url.searchParams.get("agent") ?? "";
      const path = url.searchParams.get("path") ?? "";
      const project = db.getProject(projectId);
      // Only agents that work in this project: the owner and guests that had a session in it.
      const member =
        !!project && (project.agentId === agentId || db.runtimeSessionRefs({ projectId }).some((s) => s.agentId === agentId));
      if (!member || !path || path.length > 2000) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      let file: { name: string; data: Buffer };
      try {
        file = await deps.readAgentFile(agentId, projectId, path, MAX_AGENT_FILE_BYTES);
      } catch (error) {
        const message = (error as Error).message ?? "not found";
        sendJson(res, /not connected/.test(message) ? 409 : /too large/.test(message) ? 413 : 404, { error: message });
        return;
      }
      // Text formats without their own type are shown as text, in UTF-8 (umlauts).
      const known = mimeFor(file.name);
      const mime = known === "application/octet-stream" && /\.(log|ya?ml|toml|tsv|markdown)$/i.test(file.name) ? "text/plain" : known;
      const textual = mime.startsWith("text/") || mime === "application/json";
      const download = url.searchParams.get("download") === "1";
      res.writeHead(200, {
        // Text documents are shown as text; anything that could run scripts is sandboxed like attachments.
        "content-type": textual ? `${mime}; charset=utf-8` : mime,
        "content-length": file.data.length,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...(ACTIVE_TYPES.has(mime)
          ? { "content-security-policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self'" }
          : {}),
        "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      });
      res.end(file.data);
      return;
    }
    const route = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    if (!route) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    try {
      const result = await route.handler(req, url.pathname.match(route.pattern)!, url, principal!);
      sendJson(res, 200, result);
    } catch (error) {
      if (error instanceof HttpError) sendJson(res, error.status, { error: error.message });
      else if (error instanceof NotFoundError) sendJson(res, 404, { error: error.message });
      else if (error instanceof ScheduleError) sendJson(res, 400, { error: error.message });
      else if (error instanceof VoiceKeyError) sendJson(res, 422, { error: error.message, check: error.check });
      else if (error instanceof VoiceCallError) sendJson(res, error.status, { error: error.code, providerStatus: error.providerStatus });
      else if (error instanceof z.ZodError) sendJson(res, 400, { error: "invalid input", issues: error.issues });
      else {
        console.error(error);
        sendJson(res, 500, { error: (error as Error).message ?? "internal error" });
      }
    }
  };

  const wss = new WebSocketServer({ noServer: true });
  const handleUpgrade = (req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const origin = req.headers.origin;
      const principal = await deps.auth.authenticate(req, url);
      const refuse = () => {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
      };
      if (url.pathname === "/api/host") {
        // Hosts are processes, not browsers: no Origin, and the device must have the host role.
        if (origin || principal?.kind !== "device" || !principal.device.roles.includes("host")) return refuse();
        wss.handleUpgrade(req, socket, head, (ws) => {
          trackSocket(principal, ws);
          deps.onHostSocket(ws, principal);
        });
        return;
      }
      if (url.pathname === "/api/voice/relay") {
        // Voice calls through the hub (voice-relay.ts): the one-time ticket from starting the call
        // is the credential (a browser WebSocket cannot send headers).
        if (origin && !ALLOWED_ORIGINS.has(origin) && !sameOrigin(req)) return refuse();
        const ticket = deps.voice.redeemTicket(url.searchParams.get("ticket") ?? "");
        const factory = ticket ? adapterFor(ticket.provider) : null;
        if (!ticket || !factory) return refuse();
        wss.handleUpgrade(req, socket, head, (ws) => relay(ws, ticket.provider, factory, { key: ticket.key, preview: ticket.sessionId === null, sessionId: ticket.sessionId }));
        return;
      }
      if (url.pathname !== "/api/events" || !canUseApi(principal) || (origin && !ALLOWED_ORIGINS.has(origin) && !sameOrigin(req))) return refuse();
      wss.handleUpgrade(req, socket, head, (ws) => {
        trackSocket(principal!, ws);
        wss.emit("connection", ws, req);
      });
    })().catch(() => socket.destroy());
  };
  wss.on("connection", (ws: WebSocket) => {
    const off = bus.on((event) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
    });
    const ping = setInterval(() => ws.readyState === ws.OPEN && ws.ping(), 20_000);
    ws.on("close", () => {
      off();
      clearInterval(ping);
    });
  });

  const make = (): Server => {
    const server = createServer((req, res) => void handleRequest(req, res));
    server.on("upgrade", handleUpgrade);
    return server;
  };
  const server = make();
  const extra: Server[] = [];
  const listenTls = (port: number, host: string, tls: { key: Buffer; cert: Buffer }) =>
    new Promise<Server & { setSecureContext(o: { key: Buffer; cert: Buffer }): void }>((resolve, reject) => {
      const secure = createTlsServer(tls, (req, res) => void handleRequest(req, res));
      secure.on("upgrade", handleUpgrade);
      secure.once("error", reject);
      secure.listen(port, host, () => {
        extra.push(secure as unknown as Server);
        resolve(secure as unknown as Server & { setSecureContext(o: { key: Buffer; cert: Buffer }): void });
      });
    });
  return {
    server,
    closeDevice,
    listenTls,
    listenAlso: (port, host) =>
      new Promise((resolve, reject) => {
        const other = make();
        other.once("error", reject);
        other.listen(port, host, () => {
          extra.push(other);
          resolve(other);
        });
      }),
    close: () => {
      server.close();
      for (const other of extra) other.close();
      for (const client of wss.clients) client.terminate();
    },
  };
}

function must<T>(value: T | undefined, entity: string): T {
  if (value === undefined) throw new NotFoundError(entity);
  return value;
}

/** The web app served by this hub talks to it from its own address (phone, browser). */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return false;
  const scheme = (req.socket as { encrypted?: boolean }).encrypted ? "https" : "http";
  if (origin === `${scheme}://${host}`) return true;
  // Behind a TLS proxy on this machine (e.g. `tailscale serve`) the page is https, the socket not.
  const peer = req.socket.remoteAddress ?? "";
  const local = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  return local && origin === `https://${host}`;
}

function setCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "origin");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-max-age", "600");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(data);
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "payload too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const body = await readBody(req, 1024 * 1024);
  if (body.length === 0) return {};
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

/** Files of the built web app; unknown paths get index.html (the app routes itself). */
function serveStatic(root: string, pathname: string, res: ServerResponse): void {
  const base = resolvePath(root);
  let file = resolvePath(base, "." + normalize(decodeURIComponent(pathname)));
  if (file !== base && !file.startsWith(base + sep)) {
    res.writeHead(403).end();
    return;
  }
  if (file === base || !existsSync(file) || !extname(file)) file = resolvePath(base, "index.html");
  if (!existsSync(file)) {
    res.writeHead(404).end();
    return;
  }
  const ext = extname(file);
  const hashed = /[-.][A-Za-z0-9_-]{8,}\.(js|css|woff2?)$/.test(file);
  res.writeHead(200, {
    "content-type": STATIC_TYPES[ext] ?? "application/octet-stream",
    // index.html and the service worker must update at once; hashed assets never change.
    "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
  });
  createReadStream(file).pipe(res);
}

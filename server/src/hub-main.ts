import type { WebSocket } from "ws";
import { loadConfig, SERVER_VERSION } from "./config.ts";
import { Database } from "./db/database.ts";
import { EventBus } from "./events.ts";
import { FilesStore, mimeFor } from "./files.ts";
import { dirname, isAbsolute, join as joinPath } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Largest file an agent can share (it travels from its computer to the hub). */
const MAX_SHARE_BYTES = 50 * 1024 * 1024;
import { VoiceService } from "./voice.ts";
import { VoiceBridge } from "./voice-bridge.ts";
import { enableCallTrace } from "./voice-trace.ts";
import { withAllVoices } from "./voice-realtime.ts";
import { createApi } from "./api/http.ts";
import { PushService, pushTexts } from "./push.ts";
import { RuntimeRegistry } from "./runtimes.ts";
import { SessionManager } from "./sessions.ts";
import { WorkspaceService } from "./workspace-service.ts";
import { BackupService } from "./backup.ts";
import { HubMcp } from "./hub-mcp.ts";
import { Summarizer } from "./summaries.ts";
import { RoutineService } from "./routines.ts";
import { accessEnv } from "./runtime/access-profiles.ts";
import type { RemoteAccessStatus, ServerInfo } from "./protocol.ts";
import { randomUUID } from "node:crypto";
import { LocalHost } from "./hosts/local-host.ts";
import { HostRegistry } from "./hosts/registry.ts";
import { machineName } from "./environment.ts";
import { DeviceAuth, discoverHubs, tailscaleCertificate, tailscaleSelf, tailscaleState } from "./devices.ts";
import type { DeviceRow } from "./db/database.ts";
import { RemoteHost } from "./hosts/remote-host.ts";
import { HOST_PROTOCOL, type HostToHub } from "./hosts/wire.ts";

export {};

const config = loadConfig();
const db = new Database(config.dataDir);
const bus = new EventBus();
const files = new FilesStore(config.dataDir);
{
  // Housekeeping at every start: search-index rows of deleted messages, dead project links in
  // memory, and attachments nothing uses (uploaded but never sent; a week of grace for drafts).
  const { searchRows, notes } = db.cleanOrphans();
  const unused = db.unusedAttachments(Date.now() - 7 * 24 * 3600_000);
  for (const sha of unused) {
    files.remove(sha);
    db.deleteAttachment(sha);
  }
  if (searchRows || notes.length || unused.length) console.log(`cleanup: ${searchRows} search rows, ${notes.length} memory links, ${unused.length} attachments`);
}
const runtimes = new RuntimeRegistry({
  load: () => JSON.parse(db.getSetting("unavailable_models") ?? "{}"),
  save: (value) => db.setSetting("unavailable_models", JSON.stringify(value)),
});
let uiLanguage = db.getSetting("ui_language") ?? "de";

// Replaced by the summarizer once it exists (set below).
let freshSummary: (projectId: string) => Promise<string | null> = async (id) => db.getSummary(id)?.summary ?? null;
// Set below, once sessions and the scheduler exist.
let routines: RoutineService;
let sessionsRef: SessionManager;
const hubMcp = new HubMcp(
  {
    db,
    bus,
    freshSummary: (id) => freshSummary(id),
    routines: () => routines,
    turnByUser: (projectId, agentId) => sessionsRef.turnByUser(projectId, agentId),
    addAgentPart: (projectId, agentId, part, routineId) => sessionsRef.addAgentPart(projectId, agentId, part, routineId),
    projectCreated: (projectId) => {
      const project = db.getProject(projectId);
      if (project) bus.emit({ type: "project.upserted", project: sessionsRef.projectWithActivity(project) });
    },
    renameProject: async (projectId, title) => {
      const before = db.getProject(projectId);
      if (!before) throw new Error("project not found");
      const after = db.updateProject(projectId, { title });
      await sessionsRef.projectChanged(before, after);
      bus.emit({ type: "project.upserted", project: sessionsRef.projectWithActivity(after) });
    },
    postMessage: (projectId, agentId, text) => sessionsRef.postAgentMessage(projectId, agentId, [{ type: "text", text }]).id,
    setInstructions: (projectId, text) => sessionsRef.setInstructions(projectId, text),
    setSystemPrompt: (agentId, text) => sessionsRef.setSystemPrompt(agentId, text),
    sharePort: async (agentId, action, port) => {
      const agent = db.getAgent(agentId);
      if (!agent) throw new Error("unknown agent");
      const host = hosts.get(agent.hostId);
      if (!host?.online()) throw new Error("your computer is not connected");
      return host.sharePort(action, port);
    },
    postCallResult: (projectId, agentId, text) => sessionsRef.postCallResult(projectId, agentId, text),
    shareFile: async (agentId, projectId, path, routineRunId) => {
      const file = await readAgentFile(agentId, projectId, path, MAX_SHARE_BYTES);
      const ref = files.save(file.data, file.name, mimeFor(file.name));
      db.upsertAttachment(ref);
      const routineId = routineRunId ? db.getRoutineRun(routineRunId)?.routineId : undefined;
      sessionsRef.attachFile(projectId, agentId, ref, routineId);
      return ref;
    },
    hostState: (hostId) => {
      const host = hosts.get(hostId);
      return { name: db.getHost(hostId)?.name ?? "?", online: !!host?.online() };
    },
  },
  () => config.port,
);

// The hub runs agents itself, too (concept 3.1). Its host id is stable per database.
let localHostId = db.getSetting("local_host_id");
if (!localHostId) {
  localHostId = randomUUID();
  db.setSetting("local_host_id", localHostId);
}
const localHost = new LocalHost(localHostId, runtimes, config.dataDir, () => hosts.runtimesChanged(localHost));
const hosts = new HostRegistry(db, localHost, await machineName(), () => bus.emit({ type: "server.info", server: serverInfo() }));

const recovered = db.recoverAfterRestart();
if (recovered.length) console.log(`recovered ${recovered.length} interrupted messages`);

const sessions = new SessionManager(
  db,
  bus,
  files,
  {
    host: (hostId) => hosts.get(hostId),
    uiLanguage: () => uiLanguage,
    hubMcpUrl: (agentId, projectId, routineRunId) => hubMcp.url(agentId, projectId, routineRunId),
    projectActivity: (projectId) => summarizer.schedule(projectId),
    freshSummary: (projectId) => summarizer.fresh(projectId),
  },
  { maxParallelSessions: config.maxParallelSessions },
);
sessionsRef = sessions;
routines = new RoutineService({
  db,
  bus,
  sessions,
  host: (hostId) => hosts.get(hostId),
  hostName: (hostId) => db.getHost(hostId)?.name ?? hostId,
  uiLanguage: () => uiLanguage,
});
hosts.onStatus(({ hostId, online }) => {
  if (online) {
    sessions.hostOnline(hostId);
    // The agent asks about runs missed while its computer was off (concept 3.14).
    routines.reportMissed();
  } else void sessions.hostOffline(hostId);
});

const summarizer = new Summarizer({
  db,
  bus,
  executable: (kind) => runtimes.executable(kind),
  path: () => runtimes.path,
  localHostId: () => hosts.localId,
  emitProject: (projectId) => {
    const project = db.getProject(projectId);
    if (project) bus.emit({ type: "project.upserted", project: sessions.projectWithActivity(project) });
  },
});
freshSummary = (projectId) => summarizer.fresh(projectId);

const voice = new VoiceService(db);
// Every agent has a voice per provider, so the settings show the one a call uses.
for (const agent of db.listAgents()) {
  const voices = withAllVoices(agent, uiLanguage);
  if (voices) db.updateAgent(agent.id, { voices });
}
enableCallTrace(config.dataDir);
const voiceBridge = new VoiceBridge({ db, bus, sessions });
// When a call ends, a short summary is written (docs/voice.md, "In the chat"): the call row shows
// it, and the agent gets it as context with its next turn. The project summary follows later.
const summarizingCalls = new Set<string>();
// Calls still open from before the start: nobody can be connected to them any more.
for (const session of db.endOpenVoiceSessions()) bus.emit({ type: "voice.upserted", session });
bus.on((event) => {
  if (event.type !== "voice.upserted" || event.session.endedAt === null || event.session.summary) return;
  const { id, projectId } = event.session;
  if (summarizingCalls.has(id)) return;
  summarizingCalls.add(id);
  void summarizer
    .summarizeCall(id)
    .then((summary) => {
      if (summary) bus.emit({ type: "voice.upserted", session: db.endVoiceSession(id, summary) });
      summarizer.schedule(projectId);
    })
    .catch((error) => console.error("call summary failed", error))
    .finally(() => summarizingCalls.delete(id));
});
// Summaries cut off by a restart (last two days), written now.
for (const session of db.voiceSessionsWithoutSummary(Date.now() - 2 * 86_400_000)) bus.emit({ type: "voice.upserted", session });
const serverInfo = (): ServerInfo => ({
  version: SERVER_VERSION,
  dataDir: config.dataDir,
  runtimes: runtimes.list(),
  maxParallelSessions: config.maxParallelSessions,
  defaultPermissionMode: ((m) => (m === "ask" || m === "bypass" ? m : "auto"))(db.getSetting("default_permission_mode")),
  localHostId: hosts.localId,
  hosts: hosts.list(),
  remoteAccess: remoteAccess.status,
  voice: voice.settings(),
});

const workspaces = new WorkspaceService(db, hosts, files, (agentId, project) => sessions.workspaceDirFor(agentId, project));

// Every agent's workspace goes into the nightly backup, also from other computers (when online).
const backup = new BackupService(db, config.dataDir, async () => {
  const out: Array<{ agentId: string; data: Buffer }> = [];
  for (const agent of db.listAgents()) {
    const host = hosts.get(agent.hostId);
    if (!host?.online()) continue;
    const data = await host.archiveWorkspace(agent.id).catch(() => null);
    if (data) out.push({ agentId: agent.id, data });
  }
  return out;
});
backup.start();
routines.start();



/**
 * Serving other devices (concept 3.18): on the Tailscale IPv4 address only,
 * never on all interfaces. Off until switched on in the settings.
 */
/** The built web app next to server.mjs (installed by the desktop app), or BUSTLEBOX_WEB_DIR. */
function webDir(): string | null {
  const dir = process.env.BUSTLEBOX_WEB_DIR ?? joinPath(dirname(fileURLToPath(import.meta.url)), "web");
  return existsSync(joinPath(dir, "index.html")) ? dir : null;
}

const remoteAccess: {
  server: import("node:http").Server | null;
  secure: import("node:http").Server | null;
  status: RemoteAccessStatus;
  apply(): Promise<void>;
  stop(): void;
  set(enabled: boolean): Promise<RemoteAccessStatus>;
} = {
  server: null,
  secure: null,
  status: { enabled: false, listening: false, address: null, url: null, secureUrl: null, error: null },
  async apply(): Promise<void> {
    const enabled = process.env.BUSTLEBOX_REMOTE === "1" || db.getSetting("remote_access") === "1";
    this.stop();
    this.status = { enabled, listening: false, address: null, url: null, secureUrl: null, error: null };
    if (enabled) {
      const self = await tailscaleSelf();
      if (!self?.ip) {
        this.status.error = "tailscale_unavailable";
      } else {
        try {
          this.server = await api.listenAlso(config.port, self.ip);
          this.status = { enabled, listening: true, address: self.ip, url: `http://${self.dnsName ?? self.ip}:${config.port}`, secureUrl: null, error: null };
          console.log(`remote access on http://${self.ip}:${config.port}`);
          // HTTPS next to it (port + 1) for the phone: home screen and push need it.
          const tls = self.dnsName ? await tailscaleCertificate(self.dnsName, joinPath(config.dataDir, "tls")) : null;
          if (tls && self.dnsName) {
            try {
              this.secure = await api.listenTls(config.port + 1, self.ip, tls);
              this.status.secureUrl = `https://${self.dnsName}:${config.port + 1}`;
              console.log(`remote access on ${this.status.secureUrl}`);
            } catch (error) {
              console.error(`https listener: ${(error as Error).message}`);
            }
          }
        } catch (error) {
          this.status.error = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
        }
      }
    }
    bus.emit({ type: "server.info", server: serverInfo() });
  },
  stop(): void {
    this.server?.close();
    this.server = null;
    this.secure?.close();
    this.secure = null;
  },
  async set(enabled: boolean): Promise<RemoteAccessStatus> {
    db.setSetting("remote_access", enabled ? "1" : "0");
    await this.apply();
    return this.status;
  },
};

const auth = new DeviceAuth(db, config.token, (deviceId) => api.closeDevice(deviceId));

/** A host on another machine connected (concept 3.1): it must say hello first. */
function acceptHost(ws: WebSocket, device: DeviceRow): void {
  let remote: RemoteHost | null = null;
  const helloTimer = setTimeout(() => ws.close(4400, "hello expected"), 10_000);
  let alive = true;
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 20_000);
  ws.on("pong", () => (alive = true));
  ws.on("message", (data) => {
    let message: HostToHub;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (remote) return remote.handle(message);
    if (message.t !== "hello") return ws.close(4400, "hello expected");
    clearTimeout(helloTimer);
    if (message.protocol !== HOST_PROTOCOL) return ws.close(4426, `protocol ${HOST_PROTOCOL} required`);
    if (message.hostId === hosts.localId || !/^[\w-]{8,64}$/.test(message.hostId)) return ws.close(4409, "invalid host id");
    const bound = db.listDevices().find((d) => d.id === device.id)?.hostId ?? null;
    if (bound && bound !== message.hostId) return ws.close(4403, "device belongs to another host");
    if (!bound) db.bindDeviceHost(device.id, message.hostId);
    const host: RemoteHost = new RemoteHost(message.hostId, ws, message.runtimes, () => hosts.runtimesChanged(host), String(message.version ?? "0.0.0"));
    remote = host;
    hosts.attach(host, message.name.slice(0, 80));
    ws.send(JSON.stringify({ t: "welcome", protocol: HOST_PROTOCOL }));
    console.log(`host connected: ${message.name} (${message.hostId})`);
  });
  ws.on("close", () => {
    clearTimeout(helloTimer);
    clearInterval(ping);
    if (!remote) return;
    remote.disconnected();
    hosts.detach(remote);
    console.log(`host disconnected: ${remote.id}`);
  });
}

// Web push to paired phones (phase 3). The subject is a contact for the push services, required by VAPID.
const push = new PushService({ db, bus, subject: "mailto:push@bustlebox.app", texts: () => pushTexts(uiLanguage) });

/**
 * Reads a file from an agent's folders on its computer: the folder it works in for the project,
 * its workspace, the project's folder (same rules as share_file). Relative paths: "projects/…" and
 * "shared/…" are in the workspace, anything else in the working folder (then the workspace).
 */
async function readAgentFile(agentId: string, projectId: string, path: string, maxBytes: number): Promise<{ name: string; data: Buffer }> {
  const agent = db.getAgent(agentId);
  const project = db.getProject(projectId);
  if (!agent || !project) throw new Error("unknown agent or project");
  const host = hosts.get(agent.hostId);
  if (!host?.online()) throw new Error("your computer is not connected");
  // The same folders the agent works in (a guest on another computer: not the project's).
  const owner = db.getAgent(project.agentId);
  const projectFolder = agent.id === project.agentId || owner?.hostId === agent.hostId ? project.folder : null;
  const workspace = await host.workspaceFor(agent.id);
  const working = projectFolder ?? joinPath(workspace, "projects", sessions.workspaceDirFor(agent.id, project));
  const roots = [working, workspace, projectFolder].filter((r): r is string => !!r);
  if (isAbsolute(path)) return host.readFile(path, roots, maxBytes);
  const bases = /^(projects|shared)\//.test(path) ? [workspace, working] : [working, workspace];
  let failure: unknown;
  for (const base of bases) {
    try {
      return await host.readFile(joinPath(base, path), roots, maxBytes);
    } catch (error) {
      failure ??= error;
    }
  }
  // Agents often name a file by its name only ("quellen-index.md" for projects/x/drafts/…):
  // look for it in the working folder, then in the whole workspace.
  const found = await host.findFile(path, [...new Set([working, workspace])]);
  if (found) return host.readFile(found, roots, maxBytes);
  throw failure;
}

const api = createApi({
  readAgentFile,
  push,
  auth,
  onHostSocket: (ws, principal) => acceptHost(ws, principal.device),
  backup,
  workspaces,
  hubMcp,
  summarizer,
  routines,
  db,
  bus,
  files,
  sessions,
  hosts,
  token: config.token,
  voice,
  voiceBridge,
  serverInfo,
  // Every connected computer looks for its CLIs again (e.g. after an update there).
  refreshRuntimes: async () => {
    await Promise.all(
      hosts
        .list()
        .filter((h) => h.online)
        .map((h) => hosts.get(h.id)?.refreshRuntimes().catch((error) => console.error(`refresh ${h.name}: ${error.message}`))),
    );
  },
  setRemoteAccess: (enabled) => remoteAccess.set(enabled),
  testAccess: async (profile) => {
    const host = hosts.get(profile.hostId);
    if (!host?.online()) return { ok: false, message: "offline" };
    let text = "";
    let session: import("./runtime/types.ts").RuntimeSession | null = null;
    try {
      const result = await new Promise<{ ok: boolean; message: string }>((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, message: "no answer within 90 s" }), 90_000);
        void (async () => {
          session = await host.openSession(
            {
              runtime: profile.runtime,
              folder: await host.workspaceFor("access-test"),
              systemPrompt: "",
              model: null,
              effort: null,
              permissionMode: "ask",
              trusted: false,
              resumeId: null,
              hubMcpUrl: "http://127.0.0.1:9/unused",
              access: accessEnv(profile),
            },
            {
              allowedTools: () => [],
              requestApproval: async () => "deny",
              onEvent: (event) => {
                if (event.type === "text_delta") text += event.delta;
                if (event.type === "turn_completed") {
                  clearTimeout(timer);
                  resolve(event.status === "completed" && text.trim() ? { ok: true, message: text.trim().slice(0, 200) } : { ok: false, message: event.error ?? event.status });
                }
                if (event.type === "closed" && event.error) {
                  clearTimeout(timer);
                  resolve({ ok: false, message: event.error });
                }
              },
            },
          );
          await session.startTurn({ text: "Reply with exactly: OK", images: [] });
        })().catch((error) => {
          clearTimeout(timer);
          resolve({ ok: false, message: (error as Error).message });
        });
      });
      return result;
    } finally {
      await (session as import("./runtime/types.ts").RuntimeSession | null)?.close().catch(() => undefined);
    }
  },
  discoverHubs: () => discoverHubs(config.port),
  tailscaleState,
  webDir: webDir(),
  setUiLanguage: (language) => {
    uiLanguage = language;
    db.setSetting("ui_language", language);
  },
});

// Always on localhost; other devices only over the Tailscale address (concept 3.18).
api.server.listen(config.port, "127.0.0.1", () => {
  console.log(`bustlebox server ${SERVER_VERSION} on http://127.0.0.1:${config.port} (data: ${config.dataDir})`);
});
api.server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(`server error: ${error.code ?? error.message}`);
  process.exit(error.code === "EADDRINUSE" ? 3 : 1);
});
remoteAccess.apply().catch((error) => console.error(`remote access: ${error.message}`));

void runtimes.refresh().then((list) => {
  console.log(`runtimes: ${list.map((r) => `${r.kind}=${r.available ? r.version : "missing"} (${r.models.length} models)`).join(", ")}`);
  bus.emit({ type: "server.info", server: serverInfo() });
  localHost.watchRuntimes();
  // Requests a restart (e.g. an update) cut off are sent again, at most 6 hours old.
  // Only now: before the CLIs are found, a session cannot start.
  const resumed = sessions.resumeAfterRestart(db.unansweredUserMessages(6 * 60 * 60 * 1000));
  if (resumed) console.log(`resumed ${resumed} requests cut off by the restart`);
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: shutting down`);
  api.close();
  localHost.stopWatchingRuntimes();
  backup.stop();
  routines.stop();
  remoteAccess.stop();
  await Promise.race([sessions.closeAll(), new Promise((r) => setTimeout(r, 5000))]);
  db.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (error) => console.error("unhandled rejection", error));

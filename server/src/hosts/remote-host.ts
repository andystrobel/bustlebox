import type { PermissionState } from "../permissions.ts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { WebSocket } from "ws";
import type { EffortLevel, RuntimeInfo, RuntimeKind } from "../protocol.ts";
import type { RuntimeSession, TurnInput } from "../runtime/types.ts";
import type { FolderInfo, Host, SessionCallbacks, SessionSpec } from "./types.ts";
import type { PreparedWorkspace, RuntimeSessionRef } from "../workspace.ts";
import type { PortShare } from "../port-share.ts";
import type { HostMethod, HostToHub, HubToHost, ParamsOf, ResultOf, WireTurnInput } from "./wire.ts";

const REQUEST_TIMEOUT_MS = 60_000;

/** A host on another machine, connected to the hub over a WebSocket. */
export class RemoteHost implements Host {
  readonly local = false;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly sessions = new Map<string, { callbacks: SessionCallbacks; approvals: Map<string, AbortController> }>();
  private connected = true;
  private runtimeList: RuntimeInfo[];

  constructor(
    readonly id: string,
    private readonly ws: WebSocket,
    runtimes: RuntimeInfo[],
    private readonly onRuntimes: () => void,
    /** Bustlebox version of that computer (from its hello). */
    readonly version: string = "0.0.0",
  ) {
    this.runtimeList = runtimes;
  }

  online(): boolean {
    return this.connected;
  }

  runtimes(): RuntimeInfo[] {
    return this.runtimeList;
  }

  /** Replaced by a newer connection of the same host. */
  drop(): void {
    this.disconnected();
    this.ws.close(4409, "replaced");
  }

  /** The socket closed: everything in flight fails, sessions are gone. */
  disconnected(): void {
    this.connected = false;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("host offline"));
      this.pending.delete(id);
    }
    for (const session of this.sessions.values()) for (const a of session.approvals.values()) a.abort();
    this.sessions.clear();
  }

  handle(message: HostToHub): void {
    switch (message.t) {
      case "res": {
        const p = this.pending.get(message.id);
        if (!p) return;
        this.pending.delete(message.id);
        clearTimeout(p.timer);
        if (message.ok) p.resolve(message.result);
        else p.reject(new Error(message.error));
        return;
      }
      case "event":
        this.sessions.get(message.sid)?.callbacks.onEvent(message.event);
        return;
      case "approval": {
        const session = this.sessions.get(message.sid);
        if (!session) return this.send({ t: "approval_result", rid: message.rid, decision: "deny" });
        const abort = new AbortController();
        session.approvals.set(message.rid, abort);
        void session.callbacks
          .requestApproval(message.request, abort.signal)
          .catch(() => "deny" as const)
          .then((decision) => {
            session.approvals.delete(message.rid);
            this.send({ t: "approval_result", rid: message.rid, decision });
            this.send({ t: "allowed_tools", sid: message.sid, tools: session.callbacks.allowedTools() });
          });
        return;
      }
      case "approval_cancel":
        for (const session of this.sessions.values()) session.approvals.get(message.rid)?.abort();
        return;
      case "runtimes":
        this.runtimeList = message.runtimes;
        this.onRuntimes();
        return;
    }
  }

  private send(message: HubToHost): void {
    if (this.connected && this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(message));
  }

  request<M extends HostMethod>(method: M, params: ParamsOf<M>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<ResultOf<M>> {
    if (!this.connected) return Promise.reject(new Error("host offline"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`host did not answer ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ t: "req", id, method, params });
    });
  }

  workspaceFor(agentId: string): Promise<string> {
    return this.request("workspace", { agentId });
  }

  inspectFolder(folder: string): Promise<FolderInfo> {
    return this.request("inspect", { folder });
  }

  prepareWorkspace(agentId: string, projectDir: string): Promise<PreparedWorkspace> {
    return this.request("workspace_prepare", { agentId, projectDir });
  }

  async deleteWorkspace(agentId: string, projectDir: string | null): Promise<void> {
    await this.request("workspace_delete", { agentId, projectDir }, 60_000);
  }

  async archiveWorkspace(agentId: string): Promise<Buffer | null> {
    const result: string | null = await this.request("workspace_archive", { agentId }, 300_000);
    return result ? Buffer.from(result, "base64") : null;
  }

  async restoreWorkspace(agentId: string, data: Buffer): Promise<void> {
    await this.request("workspace_restore", { agentId, data: data.toString("base64") }, 300_000);
  }

  async deleteProjectFolder(folder: string): Promise<void> {
    await this.request("project_folder_delete", { folder }, 120_000);
  }

  async deleteRuntimeSessions(sessions: RuntimeSessionRef[]): Promise<void> {
    await this.request("runtime_sessions_delete", { sessions }, 60_000);
  }

  async openSession(spec: SessionSpec, callbacks: SessionCallbacks): Promise<RuntimeSession> {
    const sid = randomUUID();
    this.sessions.set(sid, { callbacks, approvals: new Map() });
    try {
      await this.request("open", { sid, spec, allowedTools: callbacks.allowedTools() });
    } catch (error) {
      this.sessions.delete(sid);
      throw error;
    }
    return new RemoteSession(this, sid, () => this.sessions.delete(sid), () => callbacks.allowedTools(), (m) => this.send(m));
  }

  permissions(action: "check" | "request"): Promise<PermissionState> {
    return this.request("permissions", { action }, 30_000);
  }

  async readFile(path: string, roots: string[], maxBytes: number): Promise<{ name: string; data: Buffer }> {
    const result = await this.request("read_file", { path, roots, maxBytes }, 120_000);
    return { name: result.name, data: Buffer.from(result.data, "base64") };
  }

  /** Older hosts don't know find_file: then nothing is found. */
  async findFile(name: string, bases: string[]): Promise<string | null> {
    return this.request("find_file", { name, bases }, 30_000).catch(() => null);
  }

  secret(action: "set" | "has" | "delete", service: string, account: string, value?: string): Promise<boolean> {
    return this.request("secret", { action, service, account, value });
  }

  async sharePort(action: "share" | "stop", port: number): Promise<PortShare | null> {
    try {
      return await this.request("share_port", { action, port }, 60_000);
    } catch (error) {
      // Hosts before 0.6.17 do not know the method.
      if (/unknown method/i.test((error as Error)?.message ?? "")) throw new Error("this computer runs an older Bustlebox; update it to share ports");
      throw error;
    }
  }

  async refreshRuntimes(): Promise<void> {
    this.runtimeList = await this.request("refresh", {}, 120_000);
    this.onRuntimes();
  }

  markModelUnavailable(kind: RuntimeKind, model: string): void {
    void this.request("unavailable", { kind, model }).catch(() => undefined);
  }
}

class RemoteSession implements RuntimeSession {
  constructor(
    private readonly host: RemoteHost,
    private readonly sid: string,
    private readonly forget: () => void,
    private readonly allowedTools: () => string[],
    private readonly send: (message: HubToHost) => void,
  ) {}

  async startTurn(input: TurnInput): Promise<void> {
    this.send({ t: "allowed_tools", sid: this.sid, tools: this.allowedTools() });
    await this.host.request("turn", { sid: this.sid, input: toWire(input, this.host.version) });
  }

  async steer(input: TurnInput): Promise<boolean> {
    return this.host.request("steer", { sid: this.sid, input: toWire(input, this.host.version) });
  }

  async interrupt(): Promise<void> {
    await this.host.request("interrupt", { sid: this.sid });
  }

  async setModel(model: string | null): Promise<void> {
    await this.host.request("set_model", { sid: this.sid, model });
  }

  async setEffort(effort: EffortLevel | null): Promise<void> {
    await this.host.request("set_effort", { sid: this.sid, effort });
  }

  async close(): Promise<void> {
    this.forget();
    if (this.host.online()) await this.host.request("close", { sid: this.sid }).catch(() => undefined);
  }
}

/** Hosts before this version close the connection on messages above 100 MiB (ws default). */
const LARGE_FRAMES_SINCE = "0.6.70";
const OLD_FRAME_LIMIT = 95 * 1024 * 1024;

function toWire(input: TurnInput, hostVersion: string): WireTurnInput {
  const wire: WireTurnInput = {
    text: input.text,
    images: input.images.map((image) => ({ mime: image.mime, data: readFileSync(image.path).toString("base64") })),
    files: (input.files ?? []).map((file) => ({ name: file.name, mime: file.mime, data: readFileSync(file.path).toString("base64") })),
  };
  const size = [...wire.images, ...(wire.files ?? [])].reduce((sum, f) => sum + f.data.length, 0);
  if (size > OLD_FRAME_LIMIT && olderThan(hostVersion, LARGE_FRAMES_SINCE)) {
    throw new Error("the attachments are too large for this computer's Bustlebox version; update Bustlebox there");
  }
  return wire;
}

/** Compares dotted versions numerically ("0.6.9" < "0.6.70"). */
export function olderThan(version: string, than: string): boolean {
  const a = version.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const b = than.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

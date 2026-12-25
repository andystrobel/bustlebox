import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { RuntimeSession } from "../runtime/types.ts";
import type { LocalHost } from "./local-host.ts";
import { HOST_PROTOCOL, type HostToHub, type HubToHost, type WireTurnInput } from "./wire.ts";

export interface HostClientOptions {
  /** e.g. http://100.x.y.z:47800 */
  hubUrl: string;
  token: string;
  name: string;
  version: string;
  host: LocalHost;
  dataDir: string;
  log?: (line: string) => void;
}

/**
 * Host-only process (concept 3.1): connects to the hub on its own, runs the
 * agents of this machine and streams back. Reconnects until stopped.
 */
export class HostClient {
  private ws: WebSocket | null = null;
  private stopped = false;
  private retry = 0;
  private readonly sessions = new Map<string, { session: RuntimeSession; tools: string[] }>();
  private readonly approvals = new Map<string, (decision: "allow" | "deny" | "always") => void>();
  private readonly imageDir: string;
  private readonly log: (line: string) => void;
  connected = false;

  constructor(private readonly options: HostClientOptions) {
    this.imageDir = join(options.dataDir, "cache", "turn-images");
    rmSync(this.imageDir, { recursive: true, force: true });
    mkdirSync(this.imageDir, { recursive: true });
    this.log = options.log ?? ((line) => console.log(line));
  }

  start(): void {
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ws?.close();
    await this.closeAll();
  }

  /** Sends the host's current runtimes (after a refresh or a rejected model). */
  runtimesChanged(): void {
    this.send({ t: "runtimes", runtimes: this.options.host.runtimes() });
  }

  private connect(): void {
    if (this.stopped) return;
    const url = new URL("/api/host", this.options.hubUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // Turns carry attached files inline (videos up to 100 MB, base64): above the ws default of 100 MiB.
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.options.token}` }, maxPayload: 512 * 1024 * 1024 });
    this.ws = ws;
    let alive = true;
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 20_000);
    ws.on("pong", () => (alive = true));
    ws.on("open", () => {
      this.send({
        t: "hello",
        protocol: HOST_PROTOCOL,
        hostId: this.options.host.id,
        name: this.options.name,
        version: this.options.version,
        runtimes: this.options.host.runtimes(),
      });
    });
    ws.on("message", (data) => {
      let message: HubToHost;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      void this.handle(message);
    });
    ws.on("unexpected-response", (_req, res) => {
      this.log(`hub refused the connection: HTTP ${res.statusCode}`);
      // A removed device must not hammer the hub.
      if (res.statusCode === 401 || res.statusCode === 403) this.retry = Math.max(this.retry, 6);
    });
    ws.on("error", (error) => this.log(`hub connection: ${error.message}`));
    ws.on("close", () => {
      clearInterval(ping);
      if (this.ws === ws) this.ws = null;
      const was = this.connected;
      this.connected = false;
      if (was) this.log("disconnected from hub");
      // The hub drops our sessions when we go; do the same.
      void this.closeAll();
      if (this.stopped) return;
      const delay = Math.min(60_000, 1000 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
    });
  }

  private send(message: HostToHub): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  private async closeAll(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    for (const resolve of this.approvals.values()) resolve("deny");
    this.approvals.clear();
    await Promise.all(all.map((s) => s.session.close().catch(() => undefined)));
  }

  private async handle(message: HubToHost): Promise<void> {
    switch (message.t) {
      case "welcome":
        this.connected = true;
        this.retry = 0;
        this.log(`connected to hub ${this.options.hubUrl}`);
        return;
      case "approval_result":
        this.approvals.get(message.rid)?.(message.decision);
        this.approvals.delete(message.rid);
        return;
      case "allowed_tools": {
        const entry = this.sessions.get(message.sid);
        if (entry) entry.tools = message.tools;
        return;
      }
      case "req":
        try {
          const result = await this.call(message.method, message.params as any);
          this.send({ t: "res", id: message.id, ok: true, result: result ?? null });
        } catch (error) {
          this.send({ t: "res", id: message.id, ok: false, error: String((error as Error)?.message ?? error) });
        }
        return;
    }
  }

  private session(sid: string): RuntimeSession {
    const entry = this.sessions.get(sid);
    if (!entry) throw new Error("session not found");
    return entry.session;
  }

  private async call(method: string, params: any): Promise<unknown> {
    const host = this.options.host;
    switch (method) {
      case "workspace":
        return host.workspaceFor(params.agentId);
      case "inspect":
        return host.inspectFolder(params.folder);
      case "workspace_prepare":
        return host.prepareWorkspace(params.agentId, params.projectDir);
      case "workspace_delete":
        return host.deleteWorkspace(params.agentId, params.projectDir ?? null);
      case "workspace_archive": {
        const data = await host.archiveWorkspace(params.agentId);
        return data ? data.toString("base64") : null;
      }
      case "workspace_restore":
        return host.restoreWorkspace(params.agentId, Buffer.from(params.data, "base64"));
      case "project_folder_delete":
        return host.deleteProjectFolder(params.folder);
      case "runtime_sessions_delete":
        return host.deleteRuntimeSessions(params.sessions);
      case "permissions":
        return host.permissions(params.action);
      case "read_file": {
        const file = await host.readFile(params.path, params.roots, params.maxBytes);
        return { name: file.name, data: file.data.toString("base64") };
      }
      case "find_file":
        return host.findFile(params.name, params.bases);
      case "secret":
        return host.secret(params.action, params.service, params.account, params.value);
      case "share_port":
        return host.sharePort(params.action, params.port);
      case "open": {
        const sid: string = params.sid;
        const entry = { session: null as unknown as RuntimeSession, tools: params.allowedTools as string[] };
        const spec = { ...params.spec, hubMcpUrl: this.viaHub(params.spec.hubMcpUrl) };
        entry.session = await host.openSession(spec, {
          allowedTools: () => entry.tools,
          onEvent: (event) => this.send({ t: "event", sid, event }),
          requestApproval: (request, signal) =>
            new Promise((resolve) => {
              const rid = request.id;
              this.approvals.set(rid, resolve);
              signal.addEventListener("abort", () => {
                if (!this.approvals.delete(rid)) return;
                this.send({ t: "approval_cancel", rid });
                resolve("deny");
              });
              this.send({ t: "approval", sid, rid, request });
            }),
        });
        this.sessions.set(sid, entry);
        return null;
      }
      case "turn":
        await this.session(params.sid).startTurn(this.fromWire(params.input));
        return null;
      case "steer":
        return this.session(params.sid).steer(this.fromWire(params.input));
      case "interrupt":
        await this.session(params.sid).interrupt();
        return null;
      case "set_model":
        await this.session(params.sid).setModel(params.model);
        return null;
      case "set_effort":
        await this.session(params.sid).setEffort(params.effort);
        return null;
      case "close": {
        const entry = this.sessions.get(params.sid);
        this.sessions.delete(params.sid);
        await entry?.session.close();
        return null;
      }
      case "refresh":
        await host.refreshRuntimes();
        return host.runtimes();
      case "unavailable":
        host.markModelUnavailable(params.kind, params.model);
        return null;
      default:
        throw new Error(`unknown method ${method}`);
    }
  }

  /** The hub names its MCP server on its own localhost; reach it the way we reach the hub. */
  private viaHub(url: string): string {
    const target = new URL(url);
    const hub = new URL(this.options.hubUrl);
    target.protocol = hub.protocol;
    target.host = hub.host;
    return target.toString();
  }

  private fromWire(input: WireTurnInput) {
    return {
      files: (input.files ?? []).map((file) => {
        // Files from the hub land in this computer's inbox, under their own name.
        const dir = join(this.imageDir, "..", "inbox", randomUUID().slice(0, 8));
        mkdirSync(dir, { recursive: true });
        const path = join(dir, basename(file.name).replace(/[^\w.\- ]/g, "_") || "file");
        writeFileSync(path, Buffer.from(file.data, "base64"));
        return { path, name: file.name, mime: file.mime };
      }),
      text: input.text,
      images: input.images.map((image) => {
        const path = join(this.imageDir, `${randomUUID()}.${image.mime.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "bin"}`);
        writeFileSync(path, Buffer.from(image.data, "base64"));
        return { path, mime: image.mime };
      }),
    };
  }
}

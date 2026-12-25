import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { ServerNotification } from "./codex-types/ServerNotification.ts";
import type { ServerRequest } from "./codex-types/ServerRequest.ts";
import type { UserInput } from "./codex-types/v2/UserInput.ts";
import type { ThreadStartParams } from "./codex-types/v2/ThreadStartParams.ts";
import type { TurnStartParams } from "./codex-types/v2/TurnStartParams.ts";
import { buildChildEnv, SUBSCRIPTION_PROFILE, type AccessProfile } from "./access-profiles.ts";

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; method: string };

export interface CodexAppServerOptions {
  /** Path to the codex binary; defaults to "codex" on PATH. */
  executable?: string;
  /** PATH for the child process. */
  path?: string;
  /** `-c key=value` overrides passed to `codex app-server`. */
  config?: string[];
  accessProfile?: AccessProfile;
  /** Answers approval and other server-initiated requests. */
  onServerRequest?: (request: ServerRequest) => Promise<unknown>;
  onNotification?: (notification: ServerNotification) => void;
  /** Log raw traffic to stderr. */
  debug?: boolean;
}

/**
 * JSON-RPC client for `codex app-server` over stdio (newline-delimited JSON,
 * the "jsonrpc" field is omitted on the wire).
 */
export class CodexAppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(n: ServerNotification) => void>();
  readonly exited: Promise<number | null>;

  constructor(private readonly options: CodexAppServerOptions = {}) {
    const args = ["app-server"];
    for (const entry of options.config ?? []) args.push("-c", entry);
    const env = buildChildEnv(options.accessProfile ?? SUBSCRIPTION_PROFILE);
    if (options.path) env.PATH = options.path;
    this.child = spawn(options.executable ?? "codex", args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = new Promise((resolve) => this.child.on("exit", resolve));
    this.child.on("error", (error) => {
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    });
    this.child.stderr.on("data", (chunk) => {
      if (options.debug) process.stderr.write(`[codex stderr] ${chunk}`);
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => this.handleLine(line));
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    if (this.options.debug) console.error(`<- ${line.slice(0, 300)}`);
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(`${pending.method}: ${JSON.stringify(message.error)}`));
      else pending.resolve(message.result);
    } else if (message.id !== undefined && message.method !== undefined) {
      void this.answerServerRequest(message as ServerRequest);
    } else if (message.method !== undefined) {
      const notification = message as ServerNotification;
      this.options.onNotification?.(notification);
      for (const listener of this.listeners) listener(notification);
    }
  }

  private async answerServerRequest(request: ServerRequest): Promise<void> {
    try {
      const handler = this.options.onServerRequest;
      if (!handler) throw new Error(`no handler for ${request.method}`);
      const result = await handler(request);
      this.write({ id: request.id, result });
    } catch (error) {
      this.write({ id: request.id, error: { code: -32000, message: (error as Error).message } });
    }
  }

  private write(message: unknown): void {
    const line = JSON.stringify(message);
    if (this.options.debug) console.error(`-> ${line.slice(0, 300)}`);
    this.child.stdin.write(`${line}\n`);
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  on(listener: (n: ServerNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves with the first notification matching the predicate. */
  waitFor<M extends ServerNotification["method"]>(
    method: M,
    predicate: (n: Extract<ServerNotification, { method: M }>) => boolean = () => true,
    timeoutMs = 300_000,
  ): Promise<Extract<ServerNotification, { method: M }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      const off = this.on((n) => {
        if (n.method === method && predicate(n as Extract<ServerNotification, { method: M }>)) {
          clearTimeout(timer);
          off();
          resolve(n as Extract<ServerNotification, { method: M }>);
        }
      });
    });
  }

  async initialize(): Promise<unknown> {
    const result = await this.request("initialize", {
      clientInfo: { name: "bustlebox", title: "Bustlebox", version: "0.1.0" },
      capabilities: null,
    });
    this.notify("initialized");
    return result;
  }

  startThread(params: ThreadStartParams): Promise<{ thread: { id: string } } & Record<string, any>> {
    return this.request("thread/start", params);
  }

  startTurn(params: TurnStartParams): Promise<{ turn: { id: string } } & Record<string, any>> {
    return this.request("turn/start", params);
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGTERM"), 3000);
    await this.exited;
    clearTimeout(timer);
  }
}

export function textInput(text: string): UserInput {
  return { type: "text", text, text_elements: [] };
}

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { buildChildEnv, SUBSCRIPTION_PROFILE, type AccessProfile } from "./access-profiles.ts";

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; method: string };

export interface AcpClientOptions {
  executable: string;
  args: string[];
  cwd: string;
  /** PATH for the child process. */
  path?: string;
  /** Extra environment variables for the child process. */
  env?: Record<string, string>;
  /** Access (concept 3.3); default the CLI's own login. */
  access?: AccessProfile | null;
  /** Answers agent-initiated requests (e.g. session/request_permission). */
  onRequest?: (method: string, params: any) => Promise<unknown>;
  onNotification?: (method: string, params: any) => void;
}

/** Minimal Agent Client Protocol client (JSON-RPC 2.0, newline-delimited, over stdio). */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private stderr = "";
  readonly exited: Promise<number | null>;

  constructor(private readonly options: AcpClientOptions) {
    const env = buildChildEnv(options.access ?? SUBSCRIPTION_PROFILE);
    if (options.path) env.PATH = options.path;
    Object.assign(env, options.env);
    this.child = spawn(options.executable, options.args, { cwd: options.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.exited = new Promise((resolve) => this.child.on("exit", resolve));
    this.child.on("error", (error) => this.failAll(error));
    void this.exited.then((code) => this.failAll(new Error(`exited with code ${code}${this.lastError()}`)));
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4000);
      if (process.env.BUSTLEBOX_DEBUG_ACP === "1") process.stderr.write(`[acp stderr] ${chunk}`);
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => this.handleLine(line));
  }

  /** Last meaningful stderr line, for error messages. */
  lastError(): string {
    const line = this.stderr
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !/256-color|Ripgrep|\[STARTUP\]|promptId/.test(l))
      .at(-1);
    return line ? `: ${line.slice(0, 300)}` : "";
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    if (process.env.BUSTLEBOX_DEBUG_ACP === "1") console.error(`<- ${line.slice(0, 300)}`);
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method && message.id !== undefined) {
      void this.answer(message.id, message.method, message.params);
    } else if (message.method) {
      this.options.onNotification?.(message.method, message.params);
    } else if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        const detail = message.error.data?.details ?? message.error.data?.message ?? "";
        pending.reject(new Error(`${pending.method}: ${message.error.message}${detail ? ` (${detail})` : ""}`));
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      if (!this.options.onRequest) throw new Error(`unsupported request ${method}`);
      const result = await this.options.onRequest(method, params);
      this.write({ jsonrpc: "2.0", id, result });
    } catch (error) {
      this.write({ jsonrpc: "2.0", id, error: { code: -32603, message: (error as Error).message } });
    }
  }

  private write(message: unknown): void {
    if (!this.child.stdin.writable) return;
    if (process.env.BUSTLEBOX_DEBUG_ACP === "1") console.error(`-> ${JSON.stringify(message).slice(0, 300)}`);
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  initialize(): Promise<any> {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGTERM"), 1500);
    await this.exited;
    clearTimeout(timer);
  }
}

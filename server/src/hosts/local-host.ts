import { OWN_SERVICES, deleteKeychainSecret, hasKeychainSecret, storeKeychainSecret } from "../runtime/access-profiles.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import type { RuntimeInfo, RuntimeKind } from "../protocol.ts";
import { ClaudeRuntime } from "../runtime/claude-runtime.ts";
import { CodexRuntime } from "../runtime/codex-runtime.ts";
import { GeminiRuntime } from "../runtime/gemini-runtime.ts";
import { withFilePaths, type RuntimeSession } from "../runtime/types.ts";
import { permissions, type PermissionState } from "../permissions.ts";
import { sharePort, stopSharingPort, type PortShare } from "../port-share.ts";
import type { RuntimeRegistry } from "../runtimes.ts";
import { PROJECT_CONFIG, RULE_FILES, type FolderInfo, type Host, type SessionCallbacks, type SessionSpec } from "./types.ts";
import {
  archiveWorkspace,
  deleteRuntimeSessions,
  deleteWorkspace,
  trashProjectFolder,
  findFile,
  prepareWorkspace,
  restoreWorkspace,
  type PreparedWorkspace,
  type RuntimeSessionRef,
} from "../workspace.ts";

/** Runs agents on this machine: in the hub process, or in a host-only process. */
export class LocalHost implements Host {
  readonly local = true;

  constructor(
    readonly id: string,
    private readonly registry: RuntimeRegistry,
    private readonly dataDir: string,
    private readonly onRuntimesChanged: () => void = () => undefined,
  ) {}

  online(): boolean {
    return true;
  }

  runtimes(): RuntimeInfo[] {
    return this.registry.list();
  }

  private workspaceRoot(agentId: string): string {
    if (!/^[\w-]{1,100}$/.test(agentId)) throw new Error("invalid agent id");
    return join(this.dataDir, "workspaces", agentId);
  }

  async workspaceFor(agentId: string): Promise<string> {
    const folder = this.workspaceRoot(agentId);
    mkdirSync(folder, { recursive: true });
    return folder;
  }

  async prepareWorkspace(agentId: string, projectDir: string): Promise<PreparedWorkspace> {
    return prepareWorkspace(await this.workspaceFor(agentId), projectDir);
  }

  async deleteWorkspace(agentId: string, projectDir: string | null): Promise<void> {
    deleteWorkspace(this.workspaceRoot(agentId), projectDir);
  }

  async archiveWorkspace(agentId: string): Promise<Buffer | null> {
    return archiveWorkspace(this.workspaceRoot(agentId));
  }

  async restoreWorkspace(agentId: string, data: Buffer): Promise<void> {
    restoreWorkspace(this.workspaceRoot(agentId), data);
  }

  async deleteProjectFolder(folder: string): Promise<void> {
    trashProjectFolder(folder, this.dataDir);
  }

  async deleteRuntimeSessions(sessions: RuntimeSessionRef[]): Promise<void> {
    deleteRuntimeSessions(sessions);
  }

  async inspectFolder(folder: string): Promise<FolderInfo> {
    return {
      config: PROJECT_CONFIG.filter((file) => existsSync(join(folder, file))),
      rules: RULE_FILES.filter((file) => existsSync(join(folder, file))).map((file) => ({
        file,
        content: readFileSync(join(folder, file), "utf8").slice(0, 20_000),
      })),
    };
  }

  async openSession(spec: SessionSpec, callbacks: SessionCallbacks): Promise<RuntimeSession> {
    // A session may only read the Keychain items Bustlebox itself stores (concept 3.3).
    for (const value of Object.values(spec.access?.env ?? {})) {
      if (value.kind === "keychain" && !OWN_SERVICES.includes(value.service)) throw new Error("access profile refers to a foreign Keychain item");
    }
    const executable = this.registry.executable(spec.runtime);
    if (!executable) throw new Error(`${spec.runtime} CLI not found`);
    if (!existsSync(spec.folder)) throw new Error(`folder not found: ${spec.folder}`);
    const Runtime = spec.runtime === "claude" ? ClaudeRuntime : spec.runtime === "gemini" ? GeminiRuntime : CodexRuntime;
    const session = new Runtime({ ...spec, ...callbacks, executable, path: this.registry.path });
    // Attached files arrive as ⟪file:N⟫ markers: the runtime sees their local paths.
    const startTurn = session.startTurn.bind(session);
    const steer = session.steer.bind(session);
    session.startTurn = (input) => startTurn(withFilePaths(input));
    session.steer = (input) => steer(withFilePaths(input));
    return session;
  }

  /** Picks up CLI installs and updates on this machine by itself. */
  watchRuntimes(): void {
    this.registry.watch(() => this.onRuntimesChanged());
  }

  stopWatchingRuntimes(): void {
    this.registry.unwatch();
  }

  async refreshRuntimes(): Promise<void> {
    await this.registry.refresh();
    this.onRuntimesChanged();
  }

  markModelUnavailable(kind: RuntimeKind, model: string): void {
    this.registry.markUnavailable(kind, model);
    this.onRuntimesChanged();
  }

  async permissions(action: "check" | "request"): Promise<PermissionState> {
    return permissions(action);
  }

  async readFile(path: string, roots: string[], maxBytes: number): Promise<{ name: string; data: Buffer }> {
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      throw new Error(`file not found: ${path}`);
    }
    // Resolved paths only: a symlink cannot lead out of the allowed folders.
    const allowed = [...roots, tmpdir(), "/tmp"].flatMap((root) => {
      try {
        return [realpathSync(root)];
      } catch {
        return [];
      }
    });
    if (!allowed.some((root) => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep))) {
      throw new Error("only files in your working folder (or the temp folder) can be shared");
    }
    const stat = statSync(real);
    if (!stat.isFile()) throw new Error("not a file");
    if (stat.size > maxBytes) throw new Error(`file too large (max ${Math.round(maxBytes / 1024 / 1024)} MB)`);
    return { name: basename(real), data: readFileSync(real) };
  }

  async findFile(name: string, bases: string[]): Promise<string | null> {
    return findFile(name, bases);
  }

  async secret(action: "set" | "has" | "delete", service: string, account: string, value?: string): Promise<boolean> {
    // Only Bustlebox's own items, never anything else in this Keychain.
    if (!OWN_SERVICES.includes(service) || !/^[\w-]{8,64}(:[A-Z][A-Z0-9_]{0,63})?$/.test(account)) throw new Error("not a Bustlebox Keychain item");
    if (action === "set") {
      if (!value) throw new Error("empty key");
      storeKeychainSecret(service, account, value);
      return true;
    }
    if (action === "delete") {
      deleteKeychainSecret(service, account);
      return true;
    }
    return hasKeychainSecret(service, account);
  }

  async sharePort(action: "share" | "stop", port: number): Promise<PortShare | null> {
    if (action === "stop") {
      await stopSharingPort(port);
      return null;
    }
    return sharePort(port);
  }
}

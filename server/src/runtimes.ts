import { query } from "@anthropic-ai/claude-agent-sdk";
import { AsyncQueue } from "./runtime/async-queue.ts";
import { CodexAppServer } from "./runtime/codex-app-server.ts";
import { AcpClient } from "./runtime/acp-client.ts";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectRuntime, findExecutable, loginShellPath } from "./environment.ts";
import type { EffortLevel, RuntimeInfo, RuntimeKind } from "./protocol.ts";

const ALL_EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const KINDS = ["claude", "codex", "gemini"] as const;

/**
 * Identifies the installed CLIs without running them: where each one resolves to and when
 * that file last changed. An install, an update or a removal changes it; checking costs
 * a few stat calls.
 */
export function runtimeFingerprint(path: string): string {
  return KINDS.map((kind) => {
    const exe = findExecutable(kind, path);
    if (!exe) return `${kind}:-`;
    try {
      const real = realpathSync(exe);
      const stat = statSync(real);
      return `${kind}:${real}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      return `${kind}:?`;
    }
  }).join("|");
}

/** Finds installed CLIs and their models. No model calls, no tokens. */
export class RuntimeRegistry {
  path = "";
  private infos = new Map<RuntimeKind, RuntimeInfo>();
  /** Models the provider rejected for this account (persisted by the caller). */
  private unavailable: Record<string, string[]>;
  private fingerprint = "";
  private refreshing: Promise<RuntimeInfo[]> | null = null;
  private watchTimer: NodeJS.Timeout | null = null;

  constructor(private readonly store: { load(): Record<string, string[]>; save(value: Record<string, string[]>): void }) {
    this.unavailable = store.load();
  }

  markUnavailable(kind: RuntimeKind, model: string): void {
    const list = this.unavailable[kind] ?? [];
    if (list.includes(model)) return;
    this.unavailable[kind] = [...list, model];
    this.store.save(this.unavailable);
    const info = this.infos.get(kind);
    if (info) info.models = info.models.filter((m) => m.id !== model);
  }

  /** Scans again; a scan already running is shared instead of starting a second one. */
  refresh(): Promise<RuntimeInfo[]> {
    this.refreshing ??= this.scan().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /**
   * Scans again by itself when a CLI is installed, updated or removed, so new models
   * show up without a restart or a click on "Scan again". An update is picked up once
   * the file has stopped changing for one interval: a half-written binary is not run.
   */
  watch(onChanged: () => void, intervalMs = 30_000): void {
    this.unwatch();
    let pending: string | null = null;
    this.watchTimer = setInterval(() => {
      if (this.refreshing || !this.path) return;
      const current = runtimeFingerprint(this.path);
      if (current === this.fingerprint) {
        pending = null;
        return;
      }
      if (current !== pending) {
        pending = current;
        return;
      }
      pending = null;
      this.refresh().then(
        (list) => {
          console.log(`runtimes changed: ${list.map((r) => `${r.kind}=${r.available ? r.version : "missing"} (${r.models.length} models)`).join(", ")}`);
          onChanged();
        },
        (error) => console.error(`runtimes rescan: ${(error as Error).message}`),
      );
    }, intervalMs);
    this.watchTimer.unref();
  }

  unwatch(): void {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  private async scan(): Promise<RuntimeInfo[]> {
    this.path = await loginShellPath();
    // Taken before the scan: a change during it is seen by the next check.
    const fingerprint = runtimeFingerprint(this.path);
    const results = await Promise.all(
      KINDS.map(async (kind) => {
        const base = await detectRuntime(kind, this.path);
        const info: RuntimeInfo = { ...base, models: [] };
        if (base.available && base.path) {
          try {
            info.models =
              kind === "claude"
                ? await claudeModels(base.path, this.path)
                : kind === "gemini"
                  ? await geminiModels(base.path, this.path)
                  : await codexModels(base.path, this.path);
          } catch (error) {
            info.error = `models: ${(error as Error).message}`;
          }
        }
        return info;
      }),
    );
    for (const info of results) {
      const blocked = this.unavailable[info.kind] ?? [];
      info.models = info.models.filter((m) => !blocked.includes(m.id));
      this.infos.set(info.kind, info);
    }
    this.fingerprint = fingerprint;
    return results;
  }

  list(): RuntimeInfo[] {
    return [...this.infos.values()];
  }

  executable(kind: RuntimeKind): string | null {
    return this.infos.get(kind)?.available ? (this.infos.get(kind)!.path ?? null) : null;
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function claudeModels(executable: string, path: string): Promise<RuntimeInfo["models"]> {
  const input = new AsyncQueue<never>();
  const q = query({
    prompt: input,
    options: { pathToClaudeCodeExecutable: executable, env: { ...process.env, PATH: path } as Record<string, string>, settingSources: [] },
  });
  try {
    const models = await withTimeout(q.supportedModels(), 30_000);
    return models.map((m) => ({
      id: m.value,
      label: m.displayName ?? m.value,
      efforts: (m.supportedEffortLevels as EffortLevel[] | undefined) ?? (m.supportsEffort ? ALL_EFFORTS : []),
    }));
  } finally {
    input.close();
    q.close();
  }
}

async function codexModels(executable: string, path: string): Promise<RuntimeInfo["models"]> {
  const server = new CodexAppServer({ executable, path });
  try {
    await withTimeout(server.initialize(), 30_000);
    const result = await withTimeout(server.request("model/list", {}), 30_000);
    const data: any[] = result.data ?? result.models ?? [];
    return data.filter((m) => !m.hidden).map((m) => ({
      id: m.id ?? m.model,
      label: m.displayName ?? m.id ?? m.model,
      efforts: Array.isArray(m.supportedReasoningEfforts)
        ? m.supportedReasoningEfforts.map((e: any) => e.reasoningEffort ?? e).filter((e: string) => ALL_EFFORTS.includes(e as EffortLevel))
        : ALL_EFFORTS,
    }));
  } finally {
    await server.close();
  }
}

/** Checked on 2026-11-30 with Gemini CLI 0.71.1 (`gemini -m <id>` answers from that model). */
const GEMINI_EXTRA_MODELS = [
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
  { id: "gemini-4-neon", label: "Gemini 4 Neon" },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
];

/** Gemini lists its models when a session is created; creating one costs no tokens. */
async function geminiModels(executable: string, path: string): Promise<RuntimeInfo["models"]> {
  const dir = mkdtempSync(join(tmpdir(), "bustlebox-gemini-"));
  const client = new AcpClient({ executable, args: ["--acp", "--skip-trust"], cwd: dir, path });
  try {
    await withTimeout(client.initialize(), 30_000);
    const session = await withTimeout(client.request("session/new", { cwd: dir, mcpServers: [] }), 30_000);
    const models: any[] = session.models?.availableModels ?? [];
    // "auto" is the CLI's default and shown as "Standard des Agenten".
    const listed: RuntimeInfo["models"] = models
      .filter((m) => m.modelId && m.modelId !== "auto")
      .map((m) => ({ id: m.modelId, label: m.name ?? m.modelId, efforts: [] }));
    // The CLI accepts these with -m but does not list them yet. Accounts without
    // access get model_not_found on first use, and the model is hidden from then on.
    const extra: RuntimeInfo["models"] = GEMINI_EXTRA_MODELS.filter((m) => !listed.some((l) => l.id === m.id)).map((m) => ({ ...m, efforts: [] }));
    return [...extra, ...listed];
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

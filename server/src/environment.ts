import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RuntimeInfo, RuntimeKind } from "./protocol.ts";

const run = promisify(execFile);

/**
 * The server runs under launchd with a minimal PATH. The CLIs live where the
 * user's login shell finds them (e.g. ~/.local/bin), so take PATH from there.
 */
export async function loginShellPath(): Promise<string> {
  const fallback = [
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const { stdout } = await run(shell, ["-lic", 'printf "__PATH__%s" "$PATH"'], { timeout: 10_000 });
    const path = stdout.split("__PATH__").pop()?.trim();
    return path ? `${path}:${fallback}` : fallback;
  } catch {
    return fallback;
  }
}

export function findExecutable(name: string, path: string): string | null {
  for (const dir of path.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function version(path: string): Promise<string | null> {
  try {
    const { stdout } = await run(path, ["--version"], { timeout: 15_000 });
    return stdout.trim().split("\n")[0]?.replace(/\s*\(Claude Code\)$/, "").replace(/^codex-cli\s+/, "") ?? null;
  } catch {
    return null;
  }
}

export async function detectRuntime(kind: RuntimeKind, path: string): Promise<Omit<RuntimeInfo, "models">> {
  const exe = findExecutable(kind, path);
  if (!exe) return { kind, available: false, path: null, version: null, error: "not_found" };
  const v = await version(exe);
  return { kind, available: v !== null, path: exe, version: v, ...(v ? {} : { error: "version_failed" }) };
}

/** Human name of this machine (e.g. "Mac mini"); BUSTLEBOX_HOST_NAME overrides it. */
export async function machineName(): Promise<string> {
  if (process.env.BUSTLEBOX_HOST_NAME) return process.env.BUSTLEBOX_HOST_NAME;
  if (process.platform === "darwin") {
    try {
      const { stdout } = await run("/usr/sbin/scutil", ["--get", "ComputerName"], { timeout: 5000 });
      if (stdout.trim()) return stdout.trim();
    } catch {
      // fall through
    }
  }
  const { hostname } = await import("node:os");
  return hostname().replace(/\.(local|fritz\.box)$/, "");
}

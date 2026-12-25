import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

declare const __BUSTLEBOX_VERSION__: string | undefined;

/** Set at build time from tauri.conf.json (build.mjs); in development read from there directly. */
export const SERVER_VERSION: string = typeof __BUSTLEBOX_VERSION__ === "string" ? __BUSTLEBOX_VERSION__ : devVersion();

function devVersion(): string {
  try {
    const conf = JSON.parse(readFileSync(new URL("../../app/src-tauri/tauri.conf.json", import.meta.url), "utf8")) as { version?: string };
    return conf.version ? `${conf.version}-dev` : "dev";
  } catch {
    return "dev";
  }
}
export const DEFAULT_PORT = 47800;

export interface ServerConfig {
  dataDir: string;
  port: number;
  /** Bearer token for local clients; stored in <dataDir>/token (0600). */
  token: string;
  maxParallelSessions: number;
}

/** Default data dir; override with BUSTLEBOX_DATA_DIR (used for tests). */
export function defaultDataDir(): string {
  return (
    process.env.BUSTLEBOX_DATA_DIR ?? join(homedir(), "Library", "Application Support", "Bustlebox")
  );
}

export function loadConfig(): ServerConfig {
  const dataDir = defaultDataDir();
  mkdirSync(join(dataDir, "files"), { recursive: true });
  const tokenFile = join(dataDir, "token");
  let token: string;
  if (existsSync(tokenFile)) {
    token = readFileSync(tokenFile, "utf8").trim();
  } else {
    token = randomBytes(32).toString("hex");
    writeFileSync(tokenFile, token, { mode: 0o600 });
  }
  chmodSync(tokenFile, 0o600);
  return {
    dataDir,
    port: Number(process.env.BUSTLEBOX_PORT ?? DEFAULT_PORT),
    token,
    maxParallelSessions: Number(process.env.BUSTLEBOX_MAX_SESSIONS ?? 4),
  };
}

// Host-only process (concept 3.1): no database, no API. Connects to the hub,
// runs this machine's agents and streams back.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { defaultDataDir, SERVER_VERSION } from "./config.ts";
import { machineName } from "./environment.ts";
import { HostClient } from "./hosts/host-client.ts";
import { LocalHost } from "./hosts/local-host.ts";
import { RuntimeRegistry } from "./runtimes.ts";

const run = promisify(execFile);

/** Host settings next to the (former) data; the device token lives in the Keychain. */
interface HostFile {
  hostId: string;
  hubUrl: string;
  unavailableModels?: Record<string, string[]>;
}

export const KEYCHAIN_SERVICE = "app.bustlebox.device";

const dataDir = defaultDataDir();
mkdirSync(dataDir, { recursive: true });
const file = join(dataDir, "host.json");

function readHostFile(): HostFile | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as HostFile;
  } catch {
    return null;
  }
}

/** Keeps the id this machine had as a stand-alone hub, so its agents stay its own. */
function previousHostId(): string | null {
  const dbFile = join(dataDir, "bustlebox.db");
  if (!existsSync(dbFile)) return null;
  try {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    const row = db.prepare("SELECT value FROM settings WHERE key = 'local_host_id'").get() as { value?: string } | undefined;
    db.close();
    return row?.value ?? null;
  } catch {
    return null;
  }
}

async function deviceToken(): Promise<string | null> {
  if (process.env.BUSTLEBOX_DEVICE_TOKEN) return process.env.BUSTLEBOX_DEVICE_TOKEN;
  try {
    const { stdout } = await run("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", "hub", "-w"], { timeout: 10_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

const stored = readHostFile();
const hubUrl = process.env.BUSTLEBOX_HUB_URL ?? stored?.hubUrl;
if (!hubUrl) {
  console.error("host mode: no hub configured (host.json or BUSTLEBOX_HUB_URL)");
  process.exit(2);
}
const settings: HostFile = { ...stored, hostId: stored?.hostId ?? previousHostId() ?? randomUUID(), hubUrl };
const save = () => writeFileSync(file, JSON.stringify(settings, null, 2), { mode: 0o600 });
save();

const token = await deviceToken();
if (!token) {
  console.error("host mode: no device token in the Keychain; pair this device first");
  process.exit(2);
}

const registry = new RuntimeRegistry({
  load: () => settings.unavailableModels ?? {},
  save: (value) => {
    settings.unavailableModels = value;
    save();
  },
});
// eslint-disable-next-line prefer-const
let client: HostClient;
const host = new LocalHost(settings.hostId, registry, dataDir, () => client?.runtimesChanged());
await registry.refresh();
client = new HostClient({ hubUrl, token, name: await machineName(), version: SERVER_VERSION, host, dataDir });
console.log(`bustlebox host ${SERVER_VERSION} (${settings.hostId}) → ${hubUrl}`);
console.log(`runtimes: ${registry.list().map((r) => `${r.kind}=${r.available ? r.version : "missing"} (${r.models.length} models)`).join(", ")}`);
client.start();
host.watchRuntimes();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: shutting down`);
  await Promise.race([client.stop(), new Promise((r) => setTimeout(r, 5000))]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (error) => console.error("unhandled rejection", error));

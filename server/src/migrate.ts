import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "./db/database.ts";
import type { FilesStore } from "./files.ts";

/**
 * Moving to a hub (concept 3.11): a machine that was its own hub uploads its
 * database and files. Its agents keep running on that machine, as a host.
 */

/** Tables copied from an imported database, parents first. */
// Order matters: messages point to voice_sessions.
const TABLES = ["agents", "projects", "voice_sessions", "messages", "attachments", "runtime_sessions", "memory_notes", "project_summaries", "folder_trust", "routines", "routine_runs"];
/** Settings that move along if the hub has none yet. */
const SETTINGS = ["profile_name", "profile_avatar", "ui_language"];

export interface ImportResult {
  agents: number;
  projects: number;
  messages: number;
  renamed: Array<{ from: string; to: string }>;
}

/** Merges an uploaded Bustlebox database into the hub's. Rows that exist already are kept. */
export function importDatabase(hub: Database, uploaded: string, host: { id: string; name: string }): ImportResult {
  // Opening it brings the upload to the current schema.
  const dir = join(uploaded, "..");
  const source = new Database(dir, uploaded.split("/").pop());
  const previousLocal = source.getSetting("local_host_id");
  source.db
    .prepare("UPDATE agents SET host_id = ? WHERE host_id IS NULL OR host_id = '' OR host_id = ?")
    .run(host.id, previousLocal ?? "");
  source.db.prepare("UPDATE OR IGNORE folder_trust SET host_id = ? WHERE host_id = '' OR host_id = ?").run(host.id, previousLocal ?? "");
  source.db.exec("DELETE FROM runtime_sessions WHERE ended_at IS NOT NULL");
  // Agent names are unique on the hub.
  const taken = new Set(hub.listAgents().map((a) => a.name.toLowerCase()));
  const renamed: ImportResult["renamed"] = [];
  for (const agent of source.listAgents()) {
    if (hub.getAgent(agent.id) || !taken.has(agent.name.toLowerCase())) continue;
    let name = `${agent.name} 2`;
    for (let i = 3; taken.has(name.toLowerCase()); i++) name = `${agent.name} ${i}`;
    source.db.prepare("UPDATE agents SET name = ? WHERE id = ?").run(name, agent.id);
    taken.add(name.toLowerCase());
    renamed.push({ from: agent.name, to: name });
  }
  const settings = Object.fromEntries(SETTINGS.map((k) => [k, source.getSetting(k)]));
  source.close();

  const before = {
    agents: count(hub, "agents"),
    projects: count(hub, "projects"),
    messages: count(hub, "messages"),
  };
  hub.db.prepare("ATTACH DATABASE ? AS src").run(uploaded);
  try {
    hub.db.exec("BEGIN");
    try {
      for (const table of TABLES) {
        const columns = (hub.db.prepare(`PRAGMA main.table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
        const list = columns.join(", ");
        hub.db.exec(`INSERT OR IGNORE INTO main.${table} (${list}) SELECT ${list} FROM src.${table}`);
      }
      hub.db.exec(`
        INSERT INTO messages_fts(text, message_id, project_id)
          SELECT (SELECT group_concat(json_extract(value, '$.text'), ' ') FROM json_each(m.parts)
                  WHERE json_extract(value, '$.type') IN ('text', 'voice')), m.id, m.project_id
          FROM src.messages m
          WHERE m.role != 'system' AND NOT EXISTS (SELECT 1 FROM main.messages_fts f WHERE f.message_id = m.id)`);
      hub.db.exec("COMMIT");
    } catch (error) {
      hub.db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    hub.db.exec("DETACH DATABASE src");
  }
  for (const [key, value] of Object.entries(settings)) {
    if (value && !hub.getSetting(key)) hub.setSetting(key, value);
  }
  if (!hub.getHost(host.id)) hub.upsertHost({ id: host.id, name: host.name });
  return {
    agents: count(hub, "agents") - before.agents,
    projects: count(hub, "projects") - before.projects,
    messages: count(hub, "messages") - before.messages,
    renamed,
  };
}

function count(db: Database, table: string): number {
  return (db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

export interface PushProgress {
  phase: "database" | "files" | "done";
  filesTotal: number;
  filesDone: number;
}

/**
 * Runs on the machine that moves: uploads its database snapshot and the files
 * the hub does not have yet.
 */
export async function pushToHub(
  local: Database,
  files: FilesStore,
  target: { hubUrl: string; token: string; hostId: string; hostName: string },
  onProgress: (p: PushProgress) => void = () => undefined,
): Promise<ImportResult> {
  const headers = { authorization: `Bearer ${target.token}` };
  const tmp = mkdtempSync(join(tmpdir(), "bustlebox-push-"));
  try {
    const snapshot = join(tmp, "bustlebox.db");
    local.setSetting("local_host_id", local.getSetting("local_host_id") ?? target.hostId);
    local.snapshotTo(snapshot);
    onProgress({ phase: "database", filesTotal: 0, filesDone: 0 });
    const url = new URL("/api/import", target.hubUrl);
    url.searchParams.set("hostId", target.hostId);
    url.searchParams.set("hostName", target.hostName);
    const res = await fetch(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/vnd.sqlite3" },
      body: createReadStream(snapshot) as unknown as BodyInit,
      duplex: "half",
    } as RequestInit);
    const result = (await res.json()) as ImportResult & { error?: string };
    if (!res.ok) throw new Error(result.error ?? `import failed: HTTP ${res.status}`);

    const refs = local.listAttachments();
    const missingRes = await fetch(new URL("/api/import/missing-files", target.hubUrl), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ sha256: refs.map((r) => r.sha256) }),
    });
    const missing = new Set(((await missingRes.json()) as { missing: string[] }).missing ?? []);
    const todo = refs.filter((r) => missing.has(r.sha256) && existsSync(files.pathFor(r)));
    let done = 0;
    onProgress({ phase: "files", filesTotal: todo.length, filesDone: 0 });
    for (const ref of todo) {
      const up = await fetch(new URL(`/api/files?name=${encodeURIComponent(ref.name)}`, target.hubUrl), {
        method: "POST",
        headers: { ...headers, "content-type": ref.mime },
        body: readFileSync(files.pathFor(ref)),
      });
      if (!up.ok) throw new Error(`file upload failed: HTTP ${up.status}`);
      onProgress({ phase: "files", filesTotal: todo.length, filesDone: ++done });
    }
    onProgress({ phase: "done", filesTotal: todo.length, filesDone: done });
    return result;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

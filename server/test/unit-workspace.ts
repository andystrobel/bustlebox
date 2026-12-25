// Agent workspace: layout, folder names, migration of the default folder, deleting, archive/restore.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Database, slugify } from "../src/db/database.ts";
import { archiveWorkspace, deleteRuntimeSessions, deleteWorkspace, MAX_LISTED, prepareWorkspace, restoreWorkspace } from "../src/workspace.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const dir = mkdtempSync(join(tmpdir(), "bb-ws-"));

// Folder names: English-safe, umlauts written out, stable.
check("slugify", slugify("Checkout-Redesign (Phase 2)") === "checkout-redesign-phase-2" && slugify("Größe & Übergänge") === "groesse-uebergaenge" && slugify("???") === "project");

// The default folder of an agent becomes the folder of its projects that used it.
{
  const file = join(dir, "old.db");
  const db = new Database(dir, "old.db");
  const agent = db.insertAgent({
    name: "Old", avatar: null, systemPrompt: "", runtime: "claude", model: null, effort: null, responseStyle: "normal",
    responseLanguage: null, followupMode: "steer", permissionMode: "auto", allowedTools: [], hostId: "h1", accessProfileId: null,
  });
  const general = db.listProjects().find((p) => p.agentId === agent.id) ?? db.insertProject({ agentId: agent.id, title: "general", kind: "general", folder: null });
  const own = db.insertProject({ agentId: agent.id, title: "Own", kind: "project", folder: "/repo/own" });
  db.close();
  // Back to the schema before the workspace (and the later migrations), with a default folder set.
  const raw = new DatabaseSync(file);
  const version = (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  raw.exec(`ALTER TABLE agents DROP COLUMN voice_provider; DROP INDEX voice_sessions_running; ALTER TABLE agents DROP COLUMN voices; DROP INDEX messages_voice; ALTER TABLE messages DROP COLUMN voice_session_id; DROP TABLE voice_sessions; UPDATE agents SET default_folder = '/repo/default'; UPDATE projects SET workspace_dir = NULL; ALTER TABLE projects DROP COLUMN workspace_dir; ALTER TABLE projects DROP COLUMN position; ALTER TABLE projects ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0; PRAGMA user_version = ${version - 7};`);
  raw.close();
  const migrated = new Database(dir, "old.db");
  const g = migrated.getProject(general.id)!;
  const o = migrated.getProject(own.id)!;
  const def = (migrated.db.prepare("SELECT default_folder FROM agents WHERE id = ?").get(agent.id) as { default_folder: string | null }).default_folder;
  check("default folder moves to the projects", g.folder === "/repo/default" && o.folder === "/repo/own" && def === null, `${g.folder}, ${o.folder}, ${def}`);
  // Names: general is fixed, others from the title, unique, kept on rename.
  const a = migrated.insertProject({ agentId: agent.id, title: "Checkout-Redesign", kind: "project", folder: null });
  const b = migrated.insertProject({ agentId: agent.id, title: "Checkout Redesign", kind: "project", folder: null });
  const c = migrated.insertProject({ agentId: agent.id, title: "General", kind: "project", folder: null });
  migrated.updateProject(a.id, { title: "Ganz anders" });
  const dirs = [g.id, a.id, b.id, c.id].map((id) => migrated.workspaceDir(id));
  check(
    "project folder names",
    dirs[0] === "general" && dirs[1] === "checkout-redesign" && dirs[2]!.startsWith("checkout-redesign-") && dirs[3]!.startsWith("general-") && new Set(dirs).size === 4,
    dirs.join(", "),
  );
  migrated.close();
}

// Layout, listing, deleting one project, archive and restore.
{
  const root = join(dir, "ws", "agent-1");
  const one = prepareWorkspace(root, "checkout-redesign");
  mkdirSync(join(one.projectFolder, "research"), { recursive: true });
  writeFileSync(join(one.projectFolder, "research", "a.md"), "# A");
  mkdirSync(join(root, "shared", "research"), { recursive: true });
  writeFileSync(join(root, "shared", "research", "b.md"), "# B");
  const two = prepareWorkspace(root, "flux");
  check(
    "layout and index",
    existsSync(join(root, "AGENTS.md")) &&
      two.projectFolder === join(root, "projects", "flux") &&
      two.index.project.length === 0 &&
      two.index.shared.join() === "research/b.md" &&
      JSON.stringify(two.index.others) === JSON.stringify([{ dir: "checkout-redesign", files: 1 }]),
    JSON.stringify(two.index),
  );
  // Only the most recently changed files are listed, with the total.
  {
    const capRoot = join(dir, "ws", "agent-cap");
    const cap = prepareWorkspace(capRoot, "big");
    mkdirSync(join(cap.projectFolder, "plans"), { recursive: true });
    const n = MAX_LISTED + 17;
    for (let i = 0; i < n; i++) {
      const file = join(cap.projectFolder, "plans", `p-${String(i).padStart(3, "0")}.md`);
      writeFileSync(file, "x");
      utimesSync(file, 1_000_000 + i, 1_000_000 + i);
    }
    const again = prepareWorkspace(capRoot, "big");
    check(
      "listing capped to the newest files",
      again.index.project.length === MAX_LISTED &&
        again.index.projectTotal === n &&
        again.index.project[0] === `plans/p-${String(n - 1).padStart(3, "0")}.md` &&
        !again.index.project.includes("plans/p-000.md") &&
        again.index.sharedTotal === 0,
      `${again.index.project.length}/${again.index.projectTotal} first=${again.index.project[0]}`,
    );
  }
  let rejected = false;
  try {
    prepareWorkspace(root, "../escape");
  } catch {
    rejected = true;
  }
  check("folder names cannot leave the workspace", rejected);

  const archive = archiveWorkspace(root)!;
  deleteWorkspace(root, "checkout-redesign");
  check("delete one project", !existsSync(join(root, "projects", "checkout-redesign")) && existsSync(join(root, "projects", "flux")));
  const moved = join(dir, "ws", "agent-1-moved");
  mkdirSync(join(moved, "shared", "research"), { recursive: true });
  writeFileSync(join(moved, "shared", "research", "b.md"), "# newer");
  restoreWorkspace(moved, archive);
  check(
    "restore keeps existing files",
    readFileSync(join(moved, "projects", "checkout-redesign", "research", "a.md"), "utf8") === "# A" &&
      readFileSync(join(moved, "shared", "research", "b.md"), "utf8") === "# newer",
  );
  deleteWorkspace(root, null);
  check("delete the whole workspace", !existsSync(root));
}

// The CLIs' own transcripts of deleted sessions.
{
  const home = join(dir, "home");
  const folder = "/tmp/some project";
  const claudeDir = join(home, ".claude", "projects", folder.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, "aaaaaaaa-1111.jsonl"), "{}");
  writeFileSync(join(claudeDir, "keep-0000.jsonl"), "{}");
  const codexDir = join(home, ".codex", "sessions", "2026", "12", "02");
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, "rollout-2026-12-02T10-00-00-bbbbbbbb-2222.jsonl"), "{}");
  const geminiDir = join(home, ".gemini", "tmp", "x", "chats");
  mkdirSync(geminiDir, { recursive: true });
  writeFileSync(join(geminiDir, "session-2026-12-02T10-00-cccccccc.jsonl"), '{"sessionId":"cccccccc-3333","kind":"main"}\n');
  writeFileSync(join(geminiDir, "session-2026-12-02T11-00-dddddddd.jsonl"), '{"sessionId":"dddddddd-4444","kind":"main"}\n');
  const removed = deleteRuntimeSessions(
    [
      { runtime: "claude", id: "aaaaaaaa-1111", folder },
      { runtime: "codex", id: "bbbbbbbb-2222", folder },
      { runtime: "gemini", id: "cccccccc-3333", folder },
      { runtime: "claude", id: "../../etc", folder },
    ],
    home,
  );
  check(
    "delete CLI transcripts",
    removed === 3 &&
      existsSync(join(claudeDir, "keep-0000.jsonl")) &&
      existsSync(join(geminiDir, "session-2026-12-02T11-00-dddddddd.jsonl")) &&
      !existsSync(join(codexDir, "rollout-2026-12-02T10-00-00-bbbbbbbb-2222.jsonl")),
    `removed ${removed}`,
  );
}

rmSync(dir, { recursive: true, force: true });
process.exit(ok ? 0 : 1);

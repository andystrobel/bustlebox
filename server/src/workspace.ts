import { execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * The agent's workspace on its host: its own knowledge base across all its
 * projects, like the home folder of a CLI agent. Invisible in the app.
 *
 *   <root>/AGENTS.md            conventions for the agent
 *   <root>/shared/              knowledge for several projects
 *   <root>/projects/<dir>/      everything the agent produces for one project
 */

/** Written once into every workspace; the agent reads it like any AGENTS.md. */
export const WORKSPACE_AGENTS_MD = `# Workspace

This folder is your own knowledge base across all your projects. The user does not see it in
the app. Nothing in here belongs to the user's project folders.

| Folder | Purpose |
|---|---|
| \`shared/\` | Knowledge for several projects: client facts, conventions, recurring research |
| \`shared/research/\` | Research that applies to several projects |
| \`projects/<project>/\` | Everything you produce for one project |
| \`projects/<project>/research/\` | Findings and reference material |
| \`projects/<project>/plans/\` | Plans for work in progress |
| \`projects/<project>/drafts/\` | Drafts and handovers |

## Conventions
- File names: lowercase-hyphenated, e.g. \`checkout-timeouts.md\`. Always inside one of the
  subfolders above, never directly in \`shared/\` or \`projects/<project>/\`.
- Start each file with a short header: title, date, sources.
- Local first: look here before researching externally or asking the user.
- Write findings down: if you work something out, save it here.
- Cite sources. Update files instead of duplicating them; never overwrite silently.
- Never put your notes into the user's project folder.
`;

/** Folder name of a project inside projects/: safe as a path segment. */
export const PROJECT_DIR = /^[a-z0-9][a-z0-9-]{0,79}$/;

export interface WorkspaceIndex {
  /** The most recently changed files of this project, relative to its folder. */
  project: string[];
  /** The most recently changed files in shared/, relative to it. */
  shared: string[];
  /** How many files there are in total (optional: older hosts don't send it). */
  projectTotal?: number;
  sharedTotal?: number;
  /** The other project folders with their number of files. */
  others: Array<{ dir: string; files: number }>;
}

export interface PreparedWorkspace {
  root: string;
  /** projects/<dir> of this project. */
  projectFolder: string;
  index: WorkspaceIndex;
}

/** Files listed per area at session start; the rest the agent finds through the folders. */
export const MAX_LISTED = 30;

interface Entry {
  path: string;
  mtime: number;
}

function entries(dir: string, base = dir, out: Entry[] = [], depth = 0): Entry[] {
  if (!existsSync(dir) || depth > 6) return out;
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue;
    const path = join(dir, name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.isDirectory()) entries(path, base, out, depth + 1);
    else out.push({ path: path.slice(base.length + 1), mtime: stat.mtimeMs });
  }
  return out;
}

function files(dir: string): string[] {
  return entries(dir).map((e) => e.path);
}

/** The most recently changed files first, capped at MAX_LISTED. */
function recent(dir: string): { listed: string[]; total: number } {
  const all = entries(dir);
  const listed = all
    .sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path))
    .slice(0, MAX_LISTED)
    .map((e) => e.path);
  return { listed, total: all.length };
}

function assertDir(projectDir: string): void {
  if (!PROJECT_DIR.test(projectDir)) throw new Error(`invalid project folder name: ${projectDir}`);
}

/** Creates the layout (and this project's folder) if missing and lists what is in it. */
export function prepareWorkspace(root: string, projectDir: string): PreparedWorkspace {
  assertDir(projectDir);
  const projectFolder = join(root, "projects", projectDir);
  mkdirSync(join(root, "shared"), { recursive: true });
  mkdirSync(projectFolder, { recursive: true });
  const agentsMd = join(root, "AGENTS.md");
  if (!existsSync(agentsMd)) writeFileSync(agentsMd, WORKSPACE_AGENTS_MD);
  const projectsDir = join(root, "projects");
  const others = readdirSync(projectsDir)
    .filter((name) => name !== projectDir && !name.startsWith(".") && statSync(join(projectsDir, name)).isDirectory())
    .sort()
    .map((dir) => ({ dir, files: files(join(projectsDir, dir)).length }));
  const project = recent(projectFolder);
  const shared = recent(join(root, "shared"));
  return {
    root,
    projectFolder,
    index: {
      project: project.listed,
      projectTotal: project.total,
      shared: shared.listed,
      sharedTotal: shared.total,
      others,
    },
  };
}

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "target", "vendor", "Pods"]);
const MAX_VISITED = 20_000;

/**
 * Finds a file an agent named only by its name or a partial path ("quellen-index.md",
 * "research/x.md"): searches each base folder in order and returns the most recently
 * changed match of the first base that has one. Skips hidden and build folders.
 */
export function findFile(name: string, bases: string[]): string | null {
  const wanted = name.replace(/^\/+/, "");
  if (!wanted || wanted.split("/").includes("..")) return null;
  for (const base of bases) {
    let visited = 0;
    let best: { path: string; mtime: number } | null = null;
    const walk = (dir: string, depth: number) => {
      if (depth > 6 || visited > MAX_VISITED) return;
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of names) {
        if (entry.startsWith(".") || ++visited > MAX_VISITED) continue;
        const path = join(dir, entry);
        let stat;
        try {
          stat = statSync(path);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          if (!SKIP_DIRS.has(entry)) walk(path, depth + 1);
        } else if ((path === join(base, wanted) || path.endsWith(`/${wanted}`)) && (!best || stat.mtimeMs > best.mtime)) {
          best = { path, mtime: stat.mtimeMs };
        }
      }
    };
    if (existsSync(base)) walk(base, 0);
    if (best) return (best as { path: string }).path;
  }
  return null;
}

/** Removes one project's folder, or (projectDir null) the whole workspace. */
export function deleteWorkspace(root: string, projectDir: string | null): void {
  if (projectDir === null) {
    rmSync(root, { recursive: true, force: true });
    return;
  }
  assertDir(projectDir);
  rmSync(join(root, "projects", projectDir), { recursive: true, force: true });
}

/**
 * Deletes the folder linked to a project, on the user's explicit request (delete dialog).
 * On macOS it goes to the Trash, so it can be put back. Refused for anything that is clearly
 * not a project folder: the root or a folder one level below it (a drive), the home folder or one of its direct subfolders (Documents,
 * Desktop, …), a folder above the home folder, a symlink, and Bustlebox's own data.
 */
export function trashProjectFolder(folder: string, dataDir: string): void {
  if (!isAbsolute(folder)) throw new Error("folder_refused");
  if (!existsSync(folder)) return; // already gone
  if (lstatSync(folder).isSymbolicLink() || !statSync(folder).isDirectory()) throw new Error("folder_refused");
  const path = realpathSync(folder);
  const home = realpathSync(homedir());
  const data = existsSync(dataDir) ? realpathSync(dataDir) : resolve(dataDir);
  const inside = (child: string, parent: string) => {
    const rel = relative(parent, child);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  const depth = path.split(sep).filter(Boolean).length;
  if (depth < 3 || inside(home, path) || dirname(path) === home || inside(path, data) || inside(data, path)) throw new Error("folder_refused");
  if (process.platform === "darwin") {
    if (existsSync("/usr/bin/trash")) {
      execFileSync("/usr/bin/trash", [path]);
      return;
    }
    const trash = join(home, ".Trash");
    let target = join(trash, basename(path));
    for (let i = 2; existsSync(target); i++) target = join(trash, `${basename(path)} ${i}`);
    renameSync(path, target);
    return;
  }
  rmSync(path, { recursive: true, force: true });
}

/** The workspace as a tar.gz (for backups and moving an agent to another computer); null when empty. */
export function archiveWorkspace(root: string): Buffer | null {
  if (!existsSync(root) || readdirSync(root).length === 0) return null;
  return execFileSync("tar", ["-czf", "-", "-C", root, "."], { maxBuffer: 1024 * 1024 * 1024 });
}

/** Unpacks an archive into the workspace. Files that exist already are kept, never overwritten. */
export function restoreWorkspace(root: string, data: Buffer): void {
  mkdirSync(root, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), "bustlebox-ws-"));
  try {
    const file = join(tmp, "workspace.tar.gz");
    writeFileSync(file, data);
    // Only plain relative entries: no absolute paths or ".." out of the workspace.
    const entries = execFileSync("tar", ["-tzf", file], { maxBuffer: 64 * 1024 * 1024 }).toString().split("\n").filter(Boolean);
    if (entries.some((e) => e.startsWith("/") || e.split("/").includes(".."))) throw new Error("invalid workspace archive");
    execFileSync("tar", ["-xzkf", file, "-C", root]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export interface RuntimeSessionRef {
  runtime: string;
  id: string;
  folder: string;
}

const SAFE_ID = /^[\w-]{6,100}$/;

function walk(dir: string, match: (name: string) => boolean, depth: number, out: string[] = []): string[] {
  if (depth < 0 || !existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.isDirectory()) walk(path, match, depth - 1, out);
    else if (match(name)) out.push(path);
  }
  return out;
}

/**
 * Deletes what the CLIs themselves keep of these sessions (transcripts in
 * ~/.claude, ~/.codex, ~/.gemini). Returns how many files were removed.
 */
export function deleteRuntimeSessions(sessions: RuntimeSessionRef[], home = homedir()): number {
  let removed = 0;
  const remove = (path: string) => {
    if (!existsSync(path)) return;
    rmSync(path, { recursive: true, force: true });
    removed++;
  };
  const codex = sessions.filter((s) => s.runtime === "codex" && SAFE_ID.test(s.id)).map((s) => s.id);
  const gemini = sessions.filter((s) => s.runtime === "gemini" && SAFE_ID.test(s.id)).map((s) => s.id);
  // Claude files sessions under the (resolved) working folder; ids are unique, so look in all of them.
  const claude = sessions.filter((s) => s.runtime === "claude" && SAFE_ID.test(s.id)).map((s) => s.id);
  const claudeProjects = join(home, ".claude", "projects");
  if (claude.length && existsSync(claudeProjects)) {
    for (const dir of readdirSync(claudeProjects)) {
      for (const id of claude) {
        remove(join(claudeProjects, dir, `${id}.jsonl`));
        remove(join(claudeProjects, dir, id));
      }
    }
  }
  if (codex.length) {
    for (const base of ["sessions", "archived_sessions"]) {
      for (const path of walk(join(home, ".codex", base), (name) => codex.some((id) => name.endsWith(`-${id}.jsonl`)), 4)) remove(path);
    }
  }
  if (gemini.length) {
    const tmp = join(home, ".gemini", "tmp");
    const chats = existsSync(tmp) ? readdirSync(tmp).map((d) => join(tmp, d, "chats")) : [];
    for (const dir of chats) {
      for (const path of walk(dir, (name) => name.endsWith(".jsonl") || name.endsWith(".json"), 0)) {
        let head = "";
        try {
          const fd = openSync(path, "r");
          const buffer = Buffer.alloc(400);
          head = buffer.subarray(0, readSync(fd, buffer, 0, 400, 0)).toString("utf8");
          closeSync(fd);
        } catch {
          continue;
        }
        if (gemini.some((id) => head.includes(`"sessionId":"${id}"`))) remove(path);
      }
    }
  }
  return removed;
}

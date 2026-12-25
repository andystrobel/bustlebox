// Deleting a project (docs/memory-and-workspace.md, "Deleting"): the search index goes with it,
// memory notes stay but lose dead links, the linked folder only on request and never a folder
// that is clearly not a project folder.
// Usage: node_modules/.bin/tsx test/unit-project-delete.ts
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../src/db/database.ts";
import { trashProjectFolder } from "../src/workspace.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};

const dataDir = mkdtempSync(join(tmpdir(), "bb-delete-"));
const db = new Database(dataDir, "d.db");
const agent = db.insertAgent({
  name: "A", avatar: null, systemPrompt: "", runtime: "claude", model: null, effort: null, responseStyle: "normal",
  responseLanguage: null, followupMode: "steer", permissionMode: "auto", allowedTools: [], hostId: "h1", accessProfileId: null,
});
const gone = db.insertProject({ agentId: agent.id, title: "Gone", kind: "project", folder: null });
const kept = db.insertProject({ agentId: agent.id, title: "Kept", kind: "project", folder: null });
const say = (projectId: string, text: string) =>
  db.insertMessage({ projectId, role: "user", agentId: agent.id, parts: [{ type: "text", text }], attachments: [], mentions: [], mode: "after", delivery: "sent", streaming: false, model: null } as never);
say(gone.id, "Pineapple secret plans");
say(kept.id, "Pineapple public notes");

const link = (id: string) => `bustlebox://project/${id}`;
const fromGone = db.insertMemory({ agentId: agent.id, kind: "note", title: "Learned", content: `Client prefers short mails. See [the project](${link(gone.id)}?m=1) and ${link(gone.id)}. Also ${link(kept.id)}.\n  - indented stays`, source: link(gone.id), status: "active", replaces: null });
const fromKept = db.insertMemory({ agentId: agent.id, kind: "note", title: "Other", content: "Nothing", source: link(kept.id), status: "active", replaces: null });

const changed = db.deleteProject(gone.id);
const searchRows = (word: string) => (db.db.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH ?").get(word) as { n: number }).n;
check("search index of the deleted project is gone", searchRows("secret") === 0);
check("search index of other projects stays", searchRows("public") === 1);
const note = db.getMemory(fromGone.id)!;
check("the note stays", !!note && note.title === "Learned");
check("its dead source is removed", note.source === null);
check("dead links leave the text, live ones stay", note.content === `Client prefers short mails. See the project and . Also ${link(kept.id)}.\n  - indented stays`, JSON.stringify(note.content));
check("the note's date is kept", note.updatedAt === fromGone.updatedAt);
check("changed notes are returned (for the apps)", changed.length === 1 && changed[0]!.id === fromGone.id);
check("notes on live projects are untouched", db.getMemory(fromKept.id)!.source === link(kept.id));

// Leftovers from before (a project deleted by an older version): cleaned at start.
db.db.prepare("INSERT INTO messages_fts (text, message_id, project_id) VALUES ('orphan text', 'm-x', 'p-x')").run();
const orphanNote = db.insertMemory({ agentId: agent.id, kind: "note", title: "Old", content: "x", source: link("00000000-0000-0000-0000-000000000000"), status: "active", replaces: null });
const cleaned = db.cleanOrphans();
check("orphan search rows are cleaned", cleaned.searchRows === 1 && searchRows("orphan") === 0);
check("old dead links are cleaned", cleaned.notes.length === 1 && db.getMemory(orphanNote.id)!.source === null);
check("cleaning again changes nothing", (() => { const again = db.cleanOrphans(); return again.searchRows === 0 && again.notes.length === 0; })());

// Unused attachments: only older ones (drafts get a grace period), never used ones.
db.upsertAttachment({ sha256: "a".repeat(64), name: "old.png", mime: "image/png", size: 1 });
db.db.prepare("UPDATE attachments SET created_at = 1 WHERE sha256 = ?").run("a".repeat(64));
db.upsertAttachment({ sha256: "b".repeat(64), name: "new.png", mime: "image/png", size: 1 });
db.upsertAttachment({ sha256: "c".repeat(64), name: "used.png", mime: "image/png", size: 1 });
db.db.prepare("UPDATE attachments SET created_at = 1 WHERE sha256 = ?").run("c".repeat(64));
db.updateAgent(agent.id, { avatar: "c".repeat(64) });
const unused = db.unusedAttachments(Date.now() - 1000);
check("an old unused attachment is found, a new or used one not", JSON.stringify(unused) === JSON.stringify(["a".repeat(64)]), unused.join(","));

// The linked folder.
const work = mkdtempSync(join(tmpdir(), "bb-folder-"));
const project = join(work, "client", "site");
mkdirSync(project, { recursive: true });
writeFileSync(join(project, "index.html"), "x");
trashProjectFolder(project, dataDir);
check("a project folder is removed (Trash on macOS)", !existsSync(project));
const refused = (path: string) => {
  try {
    trashProjectFolder(path, dataDir);
    return false;
  } catch (error) {
    return /folder_refused/.test((error as Error).message);
  }
};
check("the home folder is refused", refused(homedir()));
check("a direct subfolder of home is refused", refused(join(homedir(), "Documents")));
check("the root is refused", refused("/"));
check("/Users is refused", refused("/Users"));
check("a drive (/Volumes/<name>) is refused", refused("/Volumes/Macintosh HD") || !existsSync("/Volumes/Macintosh HD"));
check("a relative path is refused", refused("client/site"));
check("the data folder is refused", refused(dataDir));
const real = join(work, "real");
mkdirSync(real);
symlinkSync(real, join(work, "link"));
check("a symlink is refused", refused(join(work, "link")) && existsSync(real));
let missingOk = true;
try {
  trashProjectFolder(join(work, "missing"), dataDir);
} catch {
  missingOk = false;
}
check("a folder that is already gone is fine", missingOk);
rmSync(work, { recursive: true, force: true });

process.exit(ok ? 0 : 1);

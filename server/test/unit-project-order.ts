// Sidebar order of projects: drag order per agent, new projects at the end.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../src/db/database.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const db = new Database(mkdtempSync(join(tmpdir(), "bb-order-")), "order.db");
const agent = (name: string) =>
  db.insertAgent({
    name, avatar: null, systemPrompt: "", runtime: "claude", model: null, effort: null, responseStyle: "normal",
    responseLanguage: null, followupMode: "steer", permissionMode: "auto", allowedTools: [], hostId: "h1", accessProfileId: null,
  });
const a = agent("A");
const b = agent("B");
const [p1, p2, p3] = ["One", "Two", "Three"].map((title) => db.insertProject({ agentId: a.id, title, kind: "project", folder: null }));
const other = db.insertProject({ agentId: b.id, title: "Other", kind: "project", folder: null });
check("new projects have no position", [p1, p2, p3].every((p) => p.position === null));

db.setProjectOrder(a.id, [p3.id, p1.id, p2.id, other.id]);
const pos = (id: string) => db.getProject(id)!.position;
check("order is saved", pos(p3.id) === 0 && pos(p1.id) === 1 && pos(p2.id) === 2, `${pos(p3.id)},${pos(p1.id)},${pos(p2.id)}`);
check("projects of other agents are not touched", pos(other.id) === null);

const p4 = db.insertProject({ agentId: a.id, title: "Four", kind: "project", folder: null });
const sorted = db
  .listProjects()
  .filter((p) => p.agentId === a.id && p.kind === "project")
  .sort((x, y) => (x.position ?? Infinity) - (y.position ?? Infinity) || x.createdAt - y.createdAt)
  .map((p) => p.title);
check("a new project goes to the end", sorted.join() === "Three,One,Two,Four", sorted.join());
db.close();
if (!ok) process.exit(1);

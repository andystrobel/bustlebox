// Round: one agent asks two others; they answer in turn, react, then the asker reports once.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, Message, ServerEvent, Project } from "../src/protocol.ts";

const dataDir = process.env.BUSTLEBOX_DATA_DIR!;
const port = process.env.BUSTLEBOX_PORT ?? "47800";
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
};
const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${token}`);
await new Promise((r) => ws.once("open", r));
const owner = await api<Agent>("POST", "/api/agents", { name: "Ownie", runtime: "claude", model: "haiku", responseStyle: "brief" });
const guesty = await api<Agent>("POST", "/api/agents", { name: "Guesty", runtime: "codex", responseStyle: "brief" });
const thirdy = await api<Agent>("POST", "/api/agents", { name: "Thirdy", runtime: "claude", model: "haiku", responseStyle: "brief" });
const names = new Map([[owner.id, "Ownie"], [guesty.id, "Guesty"], [thirdy.id, "Thirdy"]]);
const project = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === owner.id)!;
const asked = await api<Message>("POST", `/api/projects/${project.id}/messages`, {
  text: "Frag Guesty und Thirdy gleichzeitig in einer Nachricht, welche Zahl zwischen 1 und 10 sie vorschlagen, und lass sie sich auf eine gemeinsame Zahl einigen (keine Befehle ausführen). Sag mir dann die vereinbarte Zahl.",
});
// Wait until everything is idle for 8 s.
let quiet = 0;
for (let i = 0; i < 300 && quiet < 4; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const st = await api<{ projects: Project[] }>("GET", "/api/state");
  quiet = st.projects.find((t) => t.id === project.id)!.activity === "idle" ? quiet + 1 : 0;
}
const list = (await api<Message[]>("GET", `/api/projects/${project.id}/messages`)).filter((m) => m.createdAt > asked.createdAt);
const text = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : p.type === "error" ? `[${p.text}]` : "")).join("").replace(/\s+/g, " ");
for (const m of list) console.log(`${m.role === "system" ? "SYSTEM" : names.get(m.agentId!)} [${m.mentions.map((id) => names.get(id)).join(",")}]: ${text(m).slice(0, 110)}`);
const order = list.filter((m) => m.role === "agent").map((m) => names.get(m.agentId!));
const main = list.filter((m) => m.role === "agent" && m.mentions.length === 0);
const ok =
  order.join(">") === "Ownie>Guesty>Thirdy>Guesty>Thirdy>Ownie" && main.length === 1 && main[0]!.agentId === owner.id;
console.log(`[${ok ? "PASS" : "FAIL"}] round order=${order.join(">")}, messages to the user=${main.length}`);
ws.close();
process.exit(ok ? 0 : 1);

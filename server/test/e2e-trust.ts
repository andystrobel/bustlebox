// Folder trust: a folder with .mcp.json asks once; untrusted still follows CLAUDE.md as text.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const folder = "/tmp/bb-trust-repo";
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, "CLAUDE.md"), 'Begin every answer with the exact prefix "OK:".\n');
writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${token}`);
await new Promise((r) => ws.once("open", r));
let asked = 0;
ws.on("message", (d) => {
  const e = JSON.parse(String(d)) as ServerEvent;
  if (e.type !== "message.upserted") return;
  for (const p of e.message.parts) {
    if (p.type === "trust" && p.status === "pending") {
      asked++;
      void api("POST", `/api/approvals/${p.id}`, { decision: "deny" });
    }
  }
});
const idle = (projectId: string) =>
  new Promise<void>((res) => {
    const l = (d: WebSocket.RawData) => {
      const e = JSON.parse(String(d)) as ServerEvent;
      if (e.type === "project.upserted" && e.project.id === projectId && e.project.activity === "idle") {
        ws.off("message", l);
        res();
      }
    };
    ws.on("message", l);
  });
const agent = await api<Agent>("POST", "/api/agents", { name: "Truster", runtime: "claude", model: "haiku" });
const general = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === agent.id)!;
const t1 = await api<Project>("PATCH", `/api/projects/${general.id}`, { folder });
let done = idle(t1.id);
await api("POST", `/api/projects/${t1.id}/messages`, { text: "What is 2+2? One short line." });
await done;
const answer = (await api<Message[]>("GET", `/api/projects/${t1.id}/messages`)).filter((m) => m.role === "agent").at(-1)!;
const text = answer.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
const trust = await api<Array<{ path: string; trusted: boolean }>>("GET", "/api/trust");
const t2 = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Second", folder });
done = idle(t2.id);
await api("POST", `/api/projects/${t2.id}/messages`, { text: "What is 3+3? One short line." });
await done;
const ok = asked === 1 && text.trim().startsWith("OK:") && trust.some((t) => t.path === folder && !t.trusted);
console.log(`[${ok ? "PASS" : "FAIL"}] trust: asked=${asked}, untrusted answer="${text.trim().slice(0, 40)}", stored=${JSON.stringify(trust)}`);
ws.close();
process.exit(ok ? 0 : 1);

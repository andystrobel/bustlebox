// Permission modes: bypass never asks; auto lets Claude decide.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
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
const listeners = new Set<(e: ServerEvent) => void>();
ws.on("message", (d) => listeners.forEach((l) => l(JSON.parse(String(d)))));
const idle = (projectId: string) =>
  new Promise<void>((res) => {
    const l = (e: ServerEvent) => e.type === "project.upserted" && e.project.id === projectId && e.project.activity === "idle" && (listeners.delete(l), res());
    listeners.add(l);
  });
let ok = true;
for (const [runtime, mode] of [["claude", "bypass"], ["codex", "bypass"], ["claude", "auto"]] as const) {
  const dir = join("/tmp", `bb-modes-${runtime}-${mode}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const agent = await api<Agent>("POST", "/api/agents", { name: `M-${runtime}-${mode}`, runtime, permissionMode: mode, ...(runtime === "claude" ? { model: "haiku" } : {}) });
  const general = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === agent.id)!;
  const project = await api<Project>("PATCH", `/api/projects/${general.id}`, { folder: dir });
  let approvals = 0;
  const l = (e: ServerEvent) => {
    if (e.type === "message.upserted" && e.message.projectId === project.id && e.message.parts.some((p) => p.type === "approval" && p.status === "pending")) {
      approvals++;
      for (const p of e.message.parts) if (p.type === "approval" && p.status === "pending") void api("POST", `/api/approvals/${encodeURIComponent(p.id)}`, { decision: "allow" });
    }
  };
  listeners.add(l);
  const done = idle(project.id);
  await api<Message>("POST", `/api/projects/${project.id}/messages`, { text: "Create the file made.txt containing hi in the current folder. Then say done." });
  await done;
  listeners.delete(l);
  const made = existsSync(join(dir, "made.txt"));
  const pass = made && (mode !== "bypass" || approvals === 0);
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${runtime}/${mode}: file=${made}, approvals asked=${approvals}`);
}
ws.close();
process.exit(ok ? 0 : 1);

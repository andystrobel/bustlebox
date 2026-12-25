// Memory: the agent saves to Bustlebox memory via the hub tool and recalls it in another project;
// project-bound notes become normal notes (never core) that other projects still reach.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, MemoryNote, Message, ServerEvent, Project } from "../src/protocol.ts";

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
const lastText = async (projectId: string) => {
  const list = await api<Message[]>("GET", `/api/projects/${projectId}/messages`);
  const m = list.filter((x) => x.role === "agent").at(-1);
  return m ? m.parts.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
};
let ok = true;
// E2E_RUNTIMES=codex or E2E_CLAUDE_MODEL=opus narrow or vary a run.
const runtimes = (process.env.E2E_RUNTIMES?.split(",") ?? ["claude", "codex"]) as Array<"claude" | "codex">;
const claudeModel = process.env.E2E_CLAUDE_MODEL ?? "haiku";
for (const runtime of runtimes) {
  const agent = await api<Agent>("POST", "/api/agents", { name: `Mem-${runtime}`, runtime, responseStyle: "brief", ...(runtime === "claude" ? { model: claudeModel } : {}) });
  const general = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.agentId === agent.id)!;
  let done = idle(general.id);
  await api("POST", `/api/projects/${general.id}/messages`, { text: "Merk dir bitte: Mein Geburtstag ist am 1. Januar 2000." });
  await done;
  const notes = await api<MemoryNote[]>("GET", `/api/agents/${agent.id}/memory`);
  const saved = notes.some((n) => /2000/.test(n.content) && n.source?.startsWith("bustlebox://project/"));
  const other = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Anderes Thema" });
  done = idle(other.id);
  await api("POST", `/api/projects/${other.id}/messages`, { text: "Wann habe ich Geburtstag? Antworte nur mit dem Datum." });
  await done;
  const answer = await lastText(other.id);
  const recalled = /1\.?\s*(Januar|1\.|January)|2000-01-01|01\.01\./i.test(answer);
  const pass = saved && recalled;
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${runtime}: saved=${saved} (${notes.map((n) => `${n.kind}:${n.title}`).join(", ")}), recalled="${answer.trim().slice(0, 80)}"`);

  // Something specific to one project is remembered as a normal note named after it, never as core.
  const checkout = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Checkout-Redesign" });
  done = idle(checkout.id);
  await api("POST", `/api/projects/${checkout.id}/messages`, {
    text: "Merk dir bitte: Bei jeder Frage zum Payment Flow liest du zuerst die Übergabe-Datei ~/Notizen/Checkout/Payment-Flow-Uebergabe.md.",
  });
  await done;
  const project = (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((t) => t.id === checkout.id)!;
  const hits = (await api<MemoryNote[]>("GET", `/api/agents/${agent.id}/memory`)).filter((n) => /Uebergabe|Payment.Flow/i.test(`${n.title} ${n.content}`));
  const scoped = hits.length > 0 && hits.every((n) => n.kind === "note" && /Checkout/i.test(n.title)) && !project.instructions;
  ok &&= scoped;
  console.log(`[${scoped ? "PASS" : "FAIL"}] ${runtime}: project-bound note=${hits.map((n) => `${n.kind}:${n.title}`).join(", ") || "none"}, instructions=${JSON.stringify(project.instructions)}`);

  // …and stays reachable from another project of the same agent.
  const flux = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Flux Design System" });
  done = idle(flux.id);
  await api("POST", `/api/projects/${flux.id}/messages`, { text: "Welche Datei soll ich vor Fragen zum Payment Flow lesen? Nur den Pfad." });
  await done;
  const path = await lastText(flux.id);
  const reachable = /Payment-Flow-Uebergabe\.md/.test(path);
  ok &&= reachable;
  console.log(`[${reachable ? "PASS" : "FAIL"}] ${runtime}: reachable from another project="${path.trim().slice(0, 80)}"`);
}
ws.close();
process.exit(ok ? 0 : 1);

// Summaries, project links, search and branching.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, Message, SearchHit, ServerEvent, Project } from "../src/protocol.ts";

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
const say = async (projectId: string, text: string) => {
  const done = idle(projectId);
  await api("POST", `/api/projects/${projectId}/messages`, { text });
  await done;
  const list = await api<Message[]>("GET", `/api/projects/${projectId}/messages`);
  const m = list.filter((x) => x.role === "agent").at(-1);
  return m ? m.parts.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
};
const results: boolean[] = [];
const check = (name: string, ok: boolean, note: string) => {
  results.push(ok);
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name}: ${note}`);
};

const agent = await api<Agent>("POST", "/api/agents", { name: "Know", runtime: "claude", model: "haiku", responseStyle: "brief" });
const design = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Designsystem" });
await say(design.id, "Entscheidung fürs Designsystem: Primärfarbe ist Petrol #0F766E, Ecken immer 6 px. Bestätige kurz.");
const summarized = await api<Project>("POST", `/api/projects/${design.id}/summarize`);
check("summary", !!summarized.summary && /0F766E|Petrol/i.test(summarized.summary), (summarized.summary ?? "none").replace(/\n/g, " ").slice(0, 140));

const hits = await api<SearchHit[]>("GET", `/api/search?q=${encodeURIComponent("Petrol")}`);
check("search", hits.some((h) => h.projectId === design.id), `${hits.length} hits, first: ${hits[0]?.snippet.slice(0, 60)}`);

const feature = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Feature A" });
const linked = await say(feature.id, `Welche Primärfarbe gilt laut bustlebox://project/${design.id} ? Nur den Hexwert.`);
check("project link", /0F766E/i.test(linked), linked.trim().slice(0, 80));

const msgs = await api<Message[]>("GET", `/api/projects/${feature.id}/messages`);
const branched = await api<Project>("POST", `/api/messages/${msgs.at(-1)!.id}/branch`);
const branchMsgs = await api<Message[]>("GET", `/api/projects/${branched.id}/messages`);
const originMsgs = await api<Message[]>("GET", `/api/projects/${feature.id}/messages`);
check(
  "branch",
  branched.branchedFrom?.projectId === feature.id && branchMsgs.length === 2 && originMsgs.at(-1)!.parts[0]!.type === "branch",
  `title="${branched.title}", messages in new project=${branchMsgs.length}`,
);
ws.close();
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);

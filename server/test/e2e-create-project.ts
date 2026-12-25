// Agents set up work from the chat: a new project, a routine in it and a memory note,
// all from one request of the user in another project.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, MemoryNote, Message, Project, Routine, ServerEvent } from "../src/protocol.ts";

const dataDir = process.env.BUSTLEBOX_DATA_DIR!;
const port = process.env.BUSTLEBOX_PORT ?? "47800";
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const base = `http://127.0.0.1:${port}`;
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
};
const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${token}`);
await new Promise((r) => ws.once("open", r));
const listeners = new Set<(e: ServerEvent) => void>();
const announced = new Set<string>();
ws.on("message", (d) => {
  const e = JSON.parse(String(d)) as ServerEvent;
  if (e.type === "project.upserted") announced.add(e.project.id);
  listeners.forEach((l) => l(e));
});
const idle = (projectId: string) =>
  new Promise<void>((res) => {
    const l = (e: ServerEvent) => e.type === "project.upserted" && e.project.id === projectId && e.project.activity === "idle" && (listeners.delete(l), res());
    listeners.add(l);
  });
const ask = async (projectId: string, text: string) => {
  const done = idle(projectId);
  await api("POST", `/api/projects/${projectId}/messages`, { text, attachments: [] });
  await done;
  const m = (await api<Message[]>("GET", `/api/projects/${projectId}/messages`)).filter((x) => x.role === "agent").at(-1);
  return m ? m.parts.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
};

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};

const runtimes = (process.env.E2E_RUNTIMES?.split(",") ?? ["claude", "codex", "gemini"]) as Array<Agent["runtime"]>;
for (const runtime of runtimes) {
  const model = runtime === "claude" ? (process.env.E2E_CLAUDE_MODEL ?? "haiku") : null;
  const agent = await api<Agent>("POST", "/api/agents", { name: `Cp-${runtime}`, runtime, model, responseStyle: "brief", permissionMode: "bypass" });
  type State = { projects: Project[]; routines: Routine[] };
  const general = (await api<State>("GET", "/api/state")).projects.find((p) => p.agentId === agent.id && p.kind === "general")!;

  const answer = await ask(
    general.id,
    "Guter Punkt. Leg bitte ein neues Projekt „Goldpreis-Monitor“ an, erstelle darin eine Routine, die jeden Montag um 8 Uhr " +
      "die aktuellen Goldpreise prüft, und merk dir, dass ich Goldpreise immer in EUR/g sehen will.",
  );
  const projects = (await api<State>("GET", "/api/state")).projects.filter((p) => p.agentId === agent.id && p.kind === "project");
  const created = projects.find((p) => /goldpreis/i.test(p.title));
  check(`${runtime}: project created`, !!created && projects.length === 1, `projects=[${projects.map((p) => p.title).join(", ")}]`);
  check(`${runtime}: clients told about it`, !!created && announced.has(created.id));
  check(`${runtime}: answer links the project`, !!created && answer.includes(`bustlebox://project/${created.id}`), answer.slice(0, 200).replace(/\n/g, " "));
  const routines = (await api<State>("GET", "/api/state")).routines;
  const routine = routines.find((r) => r.agentId === agent.id);
  check(
    `${runtime}: routine in the new project, switched on`,
    !!routine && !!created && routine.projectId === created.id && routine.enabled,
    routine ? `project=${routine.projectId === created?.id ? "new" : routine.projectId} enabled=${routine.enabled} schedule=${routine.schedule}` : "none",
  );
  const memory = await api<MemoryNote[]>("GET", `/api/agents/${agent.id}/memory`);
  check(`${runtime}: remembered EUR/g`, memory.some((n) => /EUR\/g/i.test(n.content + n.title)), `notes=[${memory.map((n) => n.title).join(", ")}]`);

  // Asking again with the same title: no duplicate, nothing changed, the agent asks back.
  const before = (await api<State>("GET", "/api/state")).routines.filter((r) => r.agentId === agent.id).length;
  const reply = await ask(
    general.id,
    "Leg bitte ein neues Projekt „Goldpreis-Monitor“ an und erstelle darin eine Routine, die jeden Tag um 9 Uhr die Silberpreise prüft.",
  );
  const state = await api<State>("GET", "/api/state");
  const again = state.projects.filter((p) => p.agentId === agent.id && /goldpreis/i.test(p.title));
  check(`${runtime}: no duplicate`, again.length === 1, `count=${again.length}`);
  const after = state.routines.filter((r) => r.agentId === agent.id).length;
  check(`${runtime}: existing project left alone`, after === before, `routines ${before} -> ${after}`);
  check(`${runtime}: asks back`, reply.includes("?"), reply.slice(0, 300).replace(/\n/g, " "));

  // Rename the project, then create a new one with the old title and a first post in it.
  await ask(
    general.id,
    "Benenne das Projekt „Goldpreis-Monitor“ bitte in „Goldpreis-Archiv“ um. Leg danach ein neues Projekt „Goldpreis-Monitor“ " +
      "an und schreib dort gleich als ersten Beitrag den Stand: Routine für Montag steht, Silberpreise sind noch offen.",
  );
  const after2 = (await api<State>("GET", "/api/state")).projects.filter((p) => p.agentId === agent.id && p.kind === "project");
  const renamed = after2.find((p) => p.id === created?.id);
  check(`${runtime}: project renamed`, renamed?.title === "Goldpreis-Archiv", `titles=[${after2.map((p) => p.title).join(", ")}]`);
  const fresh = after2.find((p) => p.id !== created?.id && /goldpreis-monitor/i.test(p.title));
  check(`${runtime}: new project with the old title`, !!fresh);
  const firstPost = fresh ? (await api<Message[]>("GET", `/api/projects/${fresh.id}/messages`)).filter((m) => m.role === "agent" && m.agentId === agent.id) : [];
  const postText = firstPost.map((m) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("")).join(" ");
  check(`${runtime}: first post in the new project`, /silber/i.test(postText), postText.slice(0, 200).replace(/\n/g, " "));
  const routineNow = (await api<State>("GET", "/api/state")).routines.find((r) => r.agentId === agent.id);
  check(`${runtime}: routine stays with the renamed project`, routineNow?.projectId === created?.id);

  await api("DELETE", `/api/agents/${agent.id}`);
}

ws.close();
process.exit(ok ? 0 : 1);

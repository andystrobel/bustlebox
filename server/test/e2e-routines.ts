// Routines (concept 3.14): runs report in their project, quiet runs stay out of it,
// the agent creates routines from chat, missed runs are asked about.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import type { Agent, Message, Routine, RoutinePart, RoutineRun, ServerEvent, Project } from "../src/protocol.ts";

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
const waitFor = <T>(pick: (e: ServerEvent) => T | undefined, ms = 180_000) =>
  new Promise<T>((res, rej) => {
    const timer = setTimeout(() => (listeners.delete(l), rej(new Error("timeout"))), ms);
    const l = (e: ServerEvent) => {
      const v = pick(e);
      if (v !== undefined) {
        clearTimeout(timer);
        listeners.delete(l);
        res(v);
      }
    };
    listeners.add(l);
  });
const runFinished = (routineId: string) =>
  waitFor((e) => (e.type === "routine.run" && e.run.routineId === routineId && e.run.status !== "running" ? e.run : undefined));
/** The project's own agent worked and is idle again (routine seats finishing do not count). */
const idle = (projectId: string) => {
  let busy = false;
  return waitFor((e) => {
    if (e.type !== "project.upserted" || e.project.id !== projectId) return undefined;
    if (e.project.activity !== "idle") busy = true;
    return busy && e.project.activity === "idle" ? true : undefined;
  });
};
const text = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
const routinePart = (m: Message) => m.parts.find((p): p is RoutinePart => p.type === "routine");
const messages = (projectId: string) => api<Message[]>("GET", `/api/projects/${projectId}/messages`);

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};

const agent = await api<Agent>("POST", "/api/agents", { name: "Routinier", runtime: "claude", model: "haiku", responseStyle: "brief", permissionMode: "bypass" });
const project = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Designsystem" });

// 1. Preview of a schedule in everyday words.
const preview = await api<{ next: number[]; text: string }>("POST", "/api/routines/preview", { schedule: "0 8 * * 1" });
const berlin = (t: number, o: Intl.DateTimeFormatOptions) => new Date(t).toLocaleString("de-DE", { timeZone: "Europe/Berlin", ...o });
const mondays = preview.next.every((t) => berlin(t, { weekday: "long" }) === "Montag" && berlin(t, { hour: "2-digit", minute: "2-digit" }) === "08:00");
check("preview", preview.next.length === 3 && mondays && preview.text === "jeden Montag um 08:00", `${preview.text}, ${preview.next.map((t) => new Date(t).toISOString()).join(" ")}`);
const invalid = await fetch(`http://127.0.0.1:${port}/api/routines/preview`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ schedule: "jeden Montag" }) });
check("invalid schedule rejected", invalid.status === 400);

// 2. "Always": the run is an agent message in the project, marked as routine run.
const loud = await api<Routine>("POST", `/api/agents/${agent.id}/routines`, {
  projectId: project.id,
  name: "Ping",
  prompt: "Antworte nur mit dem Wort PINGPONG.",
  schedule: "0 8 * * 1",
});
check("created by user is on", loud.enabled && loud.createdBy === "user" && loud.nextRunAt !== null);
let finished = runFinished(loud.id);
await api("POST", `/api/routines/${loud.id}/run`);
let run: RoutineRun = await finished;
let list = await messages(project.id);
let last = list.filter((m) => m.role === "agent").at(-1);
check(
  "always: reported in project",
  run.status === "done" && !!last && routinePart(last)?.event === "run" && /PINGPONG/.test(text(last)) && !/ROUTINE_STATUS/.test(text(last)) && run.messageId === last.id,
  `${run.status} "${last ? text(last).slice(0, 60) : ""}"`,
);

// 3. "Problems" and all fine: nothing in the project, result only in the log.
const quiet = await api<Routine>("POST", `/api/agents/${agent.id}/routines`, {
  projectId: project.id,
  name: "Leise",
  prompt: "Antworte nur mit dem Wort STILLEPOST.",
  schedule: "0 9 * * *",
  notify: "problems",
});
const before = (await messages(project.id)).length;
finished = runFinished(quiet.id);
await api("POST", `/api/routines/${quiet.id}/run`);
run = await finished;
list = await messages(project.id);
check("problems + ok: not in project", run.status === "done" && run.messageId === null && /STILLEPOST/.test(run.output ?? "") && list.length === before, `${run.status} output="${run.output?.slice(0, 40)}" messages ${before}→${list.length}`);

// 4. "Problems" and the agent needs the user: shown.
const needy = await api<Routine>("POST", `/api/agents/${agent.id}/routines`, {
  projectId: project.id,
  name: "Rückfrage",
  prompt: "Du kannst diese Aufgabe nicht ohne den Nutzer erledigen: Frag ihn in einem Satz, welche Farbe der Button haben soll. Das ist eine Rückfrage an den Nutzer.",
  schedule: "0 10 * * *",
  notify: "problems",
});
finished = runFinished(needy.id);
await api("POST", `/api/routines/${needy.id}/run`);
run = await finished;
check("problems + question: shown", run.status === "attention" && run.messageId !== null, `${run.status} "${run.output?.slice(0, 60)}"`);

// 5. Created from chat: the agent uses create_routine; the user's own request switches it on.
let done = idle(project.id);
await api("POST", `/api/projects/${project.id}/messages`, {
  text: "Richte bitte eine Routine ein: jeden Montag um 8:00 Uhr fasst du kurz zusammen, was im Designsystem diese Woche ansteht. Name: Wochenstart.",
});
await done;
const state = await api<{ routines: Routine[] }>("GET", "/api/state");
const weekly = state.routines.find((r) => r.agentId === agent.id && /wochenstart/i.test(r.name));
list = await messages(project.id);
const card = list.some((m) => m.parts.some((p) => p.type === "routine" && p.event === "created" && p.routineId === weekly?.id));
if (!weekly) console.log("agent said:", list.filter((m) => m.role === "agent").slice(-2).map((m) => JSON.stringify(m.parts).slice(0, 1500)));
check("created from chat", !!weekly && weekly.enabled && weekly.schedule === "0 8 * * 1" && weekly.createdBy === agent.id && weekly.projectId === project.id && card, JSON.stringify(weekly && { s: weekly.schedule, on: weekly.enabled, by: weekly.createdBy === agent.id, card }));

// 6. Missed while the hub was down: one question in the project; "skip" is remembered.
const missed = await api<Routine>("POST", `/api/agents/${agent.id}/routines`, { projectId: project.id, name: "Minütlich", prompt: "Sag OK.", schedule: "*/5 * * * *" });
const db = new DatabaseSync(join(dataDir, "bustlebox.db"));
db.exec("PRAGMA busy_timeout = 5000");
db.prepare("UPDATE routines SET next_run_at = ? WHERE id = ?").run(Date.now() - 16 * 60_000, missed.id);
db.close();
const asked = await waitFor((e) => (e.type === "message.upserted" && routinePart(e.message)?.event === "missed" && routinePart(e.message)?.routineId === missed.id ? e.message : undefined), 60_000);
const part = routinePart(asked)!;
check("missed: asked once", (part.missed?.length ?? 0) >= 3 && part.decision === "pending" && /nicht gelaufen/.test(text(asked)), `${part.missed?.length} times: "${text(asked).slice(0, 90)}"`);
await api("POST", `/api/messages/${asked.id}/routine-missed`, { decision: "skip" });
const after = (await messages(project.id)).find((m) => m.id === asked.id)!;
check("missed: skip stored", routinePart(after)?.decision === "skip");
await api("PATCH", `/api/routines/${missed.id}`, { enabled: false });

// 7. The project's own conversation never resumes a routine session.
done = idle(project.id);
await api("POST", `/api/projects/${project.id}/messages`, { text: "Antworte nur mit: DA." });
await done;
const check7 = new DatabaseSync(join(dataDir, "bustlebox.db"), { readOnly: true });
const open = check7.prepare("SELECT COUNT(*) AS n FROM runtime_sessions WHERE routine_id IS NOT NULL AND ended_at IS NULL").get() as { n: number };
check7.close();
check("routine sessions closed", open.n === 0, `${open.n} open`);

// Deleting a project deletes its routines (the dialog names them; no moving to General).
const doomed = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Wegwerf" });
const orphan = await api<Routine>("POST", `/api/agents/${agent.id}/routines`, { projectId: doomed.id, name: "Weg", prompt: "x", schedule: "0 7 * * *" });
await api("DELETE", `/api/projects/${doomed.id}`);
const left = (await api<{ routines: Routine[] }>("GET", "/api/state")).routines;
check("project delete removes its routines", !left.some((r) => r.id === orphan.id), `${left.length} routines left`);

ws.close();
process.exit(ok ? 0 : 1);

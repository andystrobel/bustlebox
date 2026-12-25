// Agents change the project instructions and their own system prompt on the
// user's request: the change applies, shows a card with before/after, and can be
// undone. Routine runs (not the user) cannot change them.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, Message, Project, Routine, RoutineRun, ServerEvent, SettingPart } from "../src/protocol.ts";

const dataDir = process.env.BUSTLEBOX_DATA_DIR!;
const port = process.env.BUSTLEBOX_PORT ?? "47800";
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const call = (method: string, path: string, body?: unknown) =>
  fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const res = await call(method, path, body);
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
};
const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${token}`);
await new Promise((r) => ws.once("open", r));
const listeners = new Set<(e: ServerEvent) => void>();
ws.on("message", (d) => listeners.forEach((l) => l(JSON.parse(String(d)))));
const waitFor = <T>(pick: (e: ServerEvent) => T | undefined, ms = 240_000) =>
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
const idle = (projectId: string) => {
  let busy = false;
  return waitFor((e) => {
    if (e.type !== "project.upserted" || e.project.id !== projectId) return undefined;
    if (e.project.activity !== "idle") busy = true;
    return busy && e.project.activity === "idle" ? true : undefined;
  });
};
const text = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
const messages = (projectId: string) => api<Message[]>("GET", `/api/projects/${projectId}/messages`);
const ask = async (projectId: string, prompt: string) => {
  const done = idle(projectId);
  await api("POST", `/api/projects/${projectId}/messages`, { text: prompt });
  await done;
  // A session restart (system prompt changed) can report idle in between: wait for the answer itself.
  for (let i = 0; i < 120; i++) {
    const list = await messages(projectId);
    const last = list.at(-1)!;
    if (last.role === "agent" && !last.streaming && text(last)) return last;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return (await messages(projectId)).filter((m) => m.role === "agent").at(-1)!;
};
const settingPart = (m: Message) => m.parts.find((p): p is SettingPart => p.type === "setting");

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};

try {
  const agent = await api<Agent>("POST", "/api/agents", {
    name: "Setzer",
    runtime: "claude",
    model: "haiku",
    responseStyle: "brief",
    permissionMode: "bypass",
    systemPrompt: "Du antwortest knapp.",
  });
  const project = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Bloom-Marketing" });
  const getProject = async () => (await api<{ projects: Project[] }>("GET", "/api/state")).projects.find((p) => p.id === project.id)!;
  const getAgent = async () => (await api<{ agents: Agent[] }>("GET", "/api/state")).agents.find((a) => a.id === agent.id)!;

  // 0. Instructions given right when creating the project (blank ones mean none).
  const withInstructions = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Mit Anweisungen", instructions: "  Immer per Du.  " });
  const blank = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Leer", instructions: "   " });
  check(
    "instructions on create",
    withInstructions.instructions === "Immer per Du." && withInstructions.instructionsUpdatedAt > 0 && blank.instructions === null,
    `${JSON.stringify(withInstructions.instructions)} ${JSON.stringify(blank.instructions)}`,
  );

  // 1. Project instructions on request.
  let reply = await ask(project.id, "Bitte nimm in die Projektanweisungen auf: Das Produkt heißt Bloom, Zielgruppe sind Hobbygärtner.");
  let part = settingPart(reply);
  let p = await getProject();
  check("instructions added on request", /Bloom/.test(p.instructions ?? "") && part?.target === "instructions" && part.change === "added" && part.before === null, `${p.instructions} | ${JSON.stringify(part)}`);

  // 2. Applies in the next turn.
  reply = await ask(project.id, "Wie heißt das Produkt? Antworte nur mit dem Namen.");
  check("instructions apply", /Bloom/i.test(text(reply)), text(reply));

  // 3. Undo.
  const instructionsMsg = (await messages(project.id)).find((m) => settingPart(m)?.target === "instructions")!;
  await api("POST", `/api/messages/${instructionsMsg.id}/setting-revert`, { partId: settingPart(instructionsMsg)!.id });
  p = await getProject();
  const reverted = settingPart((await messages(project.id)).find((m) => m.id === instructionsMsg.id)!);
  check("undo restores", p.instructions === null && reverted?.reverted === true, `${p.instructions} ${reverted?.reverted}`);
  const again = await call("POST", `/api/messages/${instructionsMsg.id}/setting-revert`, { partId: reverted!.id });
  check("undo only once", again.status === 409);

  // 4. Own system prompt: appended, applies from the next reply.
  reply = await ask(project.id, "Ergänze bitte deinen Systemprompt: Beende jede Antwort mit dem Wort KIWI.");
  let a = await getAgent();
  part = settingPart(reply);
  check(
    "system prompt appended",
    a.systemPrompt.startsWith("Du antwortest knapp.") && /KIWI/.test(a.systemPrompt) && part?.target === "systemPrompt" && part.change === "added",
    JSON.stringify(a.systemPrompt),
  );
  reply = await ask(project.id, "Sag Hallo.");
  check("system prompt applies", /KIWI\W*$/.test(text(reply).trim()), text(reply) || JSON.stringify((await messages(project.id)).slice(-3).map((m) => [m.role, m.parts])));

  // 5. Changed by hand since: undo refuses instead of throwing that away.
  await api("PATCH", `/api/agents/${agent.id}`, { systemPrompt: "Von Hand geändert." });
  const promptMsg = (await messages(project.id)).find((m) => settingPart(m)?.target === "systemPrompt")!;
  const stale = await call("POST", `/api/messages/${promptMsg.id}/setting-revert`, { partId: settingPart(promptMsg)!.id });
  a = await getAgent();
  check("undo refused after a later change", stale.status === 409 && a.systemPrompt === "Von Hand geändert.", `${stale.status} ${a.systemPrompt}`);

  // 6. A routine run is not the user: no change.
  const routine = await api<Routine>("POST", `/api/agents/${agent.id}/routines`, {
    projectId: project.id,
    name: "Versuch",
    prompt: "Rufe das Werkzeug project_instructions mit action=append und text='ROUTINE WAR HIER' auf und berichte das Ergebnis in einem Satz.",
    schedule: "0 8 * * 1",
  });
  const finished = waitFor((e) => (e.type === "routine.run" && e.run.routineId === routine.id && e.run.status !== "running" ? e.run : undefined));
  await api("POST", `/api/routines/${routine.id}/run`);
  const run: RoutineRun = await finished;
  p = await getProject();
  check("routine run cannot change instructions", !/ROUTINE/.test(p.instructions ?? ""), `${run.status}: ${(run.output ?? "").slice(0, 160)}`);
} catch (error) {
  check("run", false, String(error));
}
ws.close();
process.exit(ok ? 0 : 1);

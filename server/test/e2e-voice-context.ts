// A voice call in the chat (docs/voice.md, "In the chat") with the real CLIs: the agent's answer
// to a task belongs to the call, hanging up writes a summary, and afterwards the agent knows in
// the text chat what was talked about, also in a fresh session (via the summary).
// Usage: test/run-e2e.sh voice-context   (E2E_RUNTIMES=claude,codex)
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, Message, Project, ServerEvent, VoiceSession } from "../src/protocol.ts";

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
const events: ServerEvent[] = [];
ws.on("message", (d) => events.push(JSON.parse(String(d)) as ServerEvent));

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const textOf = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();

/** The agent's finished answer after `since`, outside a call. */
async function answer(projectId: string, since: number, timeoutMs = 180_000): Promise<Message | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const list = await api<Message[]>("GET", `/api/projects/${projectId}/messages`);
    const hit = list.find((m) => m.role === "agent" && !m.streaming && m.createdAt >= since && textOf(m));
    if (hit) return hit;
    await sleep(1000);
  }
  return null;
}

await api("PUT", "/api/voice/settings", { enabled: true, provider: "openai" });

// A call left open (tab reloaded) is taken over by the next one; calls are with the project's agent.
{
  const owner = await api<Agent>("POST", "/api/agents", { name: "Vc-owner", runtime: "claude" });
  const other = await api<Agent>("POST", "/api/agents", { name: "Vc-other", runtime: "claude" });
  const p = await api<Project>("POST", "/api/projects", { agentId: owner.id, title: "Übernahme" });
  const first = (await api<{ session: VoiceSession }>("POST", "/api/voice/session", { projectId: p.id })).session;
  const second = (await api<{ session: VoiceSession }>("POST", "/api/voice/session", { projectId: p.id })).session;
  const calls = await api<VoiceSession[]>("GET", `/api/projects/${p.id}/voice-sessions`);
  check("a left-open call is taken over", calls.find((c) => c.id === first.id)?.endedAt !== null && calls.find((c) => c.id === second.id)?.endedAt === null);
  await api("POST", `/api/voice-sessions/${second.id}/end`);
  const foreign = await fetch(`${base}/api/voice/session`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ projectId: p.id, agentId: other.id }) });
  check("a call with another agent than the project's is refused", foreign.status === 400, String(foreign.status));
}
const runtimes = (process.env.E2E_RUNTIMES?.split(",") ?? ["claude", "codex"]) as Array<Agent["runtime"]>;
for (const runtime of runtimes) {
  const model = runtime === "claude" ? (process.env.E2E_CLAUDE_MODEL ?? "haiku") : null;
  const work = mkdtempSync(join(tmpdir(), `bb-voice-ctx-${runtime}-`));
  const agent = await api<Agent>("POST", "/api/agents", { name: `Vc-${runtime}`, runtime, model, responseStyle: "brief", permissionMode: "bypass" });
  const project = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Grillfest", folder: work });
  // Warm up the session with a text message first: the call must reach a session that runs.
  let t = Date.now();
  await api("POST", `/api/projects/${project.id}/messages`, { text: "Hallo! Antworte nur mit: bereit." });
  await answer(project.id, t);

  const sid = (await api<{ session: VoiceSession }>("POST", "/api/voice/session", { projectId: project.id })).session.id;
  const say = (speaker: "user" | "agent", text: string) => api("POST", `/api/voice-sessions/${sid}/transcript`, { speaker, text });
  await say("user", "Ich plane am Samstag ein Grillfest mit zwölf Gästen. Das Codewort für die Einladung ist Pfefferminze.");
  await say("agent", "Schön! Grillfest am Samstag mit zwölf Gästen, Codewort Pfefferminze. Soll ich eine Einkaufsliste anlegen?");
  // A line the user talked over is marked; the app's timeline events land in the call log.
  const cut = await api<Message>("POST", `/api/voice-sessions/${sid}/transcript`, { speaker: "agent", text: "Ich könnte auch noch Getränke …", interrupted: true });
  check(`${runtime}: an interrupted line is marked`, cut.parts[0]?.type === "voice" && cut.parts[0].interrupted === true, JSON.stringify(cut.parts[0]));
  await api("POST", `/api/voice-sessions/${sid}/trace`, { event: "speech_started during playback" });
  const log = readFileSync(join(dataDir, "logs", "voice-calls.log"), "utf8");
  check(`${runtime}: the app's event is in the call log`, log.includes(`"call":"${sid}","src":"app","ev":"speech_started during playback"`));
  const bad = await fetch(`${base}/api/voice-sessions/${sid}/trace`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ event: "said: {secret words}" }) });
  check(`${runtime}: the call log takes event names only`, bad.status === 400, String(bad.status));
  await say("user", "Ja, leg bitte eine Einkaufsliste an, mit Würstchen und Brot.");
  t = Date.now();
  await api("POST", `/api/voice-sessions/${sid}/tool`, { name: "give_task", args: { task: "Lege im Projektordner die Datei einkauf.txt an mit den Zeilen Würstchen und Brot." } });
  let reply: Message | undefined;
  for (let i = 0; i < 180 && !reply; i++) {
    await sleep(1000);
    reply = (await api<Message[]>("GET", `/api/voice-sessions/${sid}`).then((d: any) => d.messages as Message[])).find((m) => m.role === "agent" && !m.streaming && textOf(m));
  }
  check(`${runtime}: the answer to the task belongs to the call`, !!reply, reply ? textOf(reply).slice(0, 100) : "none");
  await say("agent", "Die Einkaufsliste mit Würstchen und Brot liegt jetzt im Projektordner.");
  await api("POST", `/api/voice-sessions/${sid}/end`);

  // Summary when the call ends.
  let summary: string | null = null;
  for (let i = 0; i < 120 && !summary; i++) {
    await sleep(1000);
    summary = (events.filter((e) => e.type === "voice.upserted" && e.session.id === sid) as Array<Extract<ServerEvent, { type: "voice.upserted" }>>).map((e) => e.session.summary).find(Boolean) ?? null;
  }
  check(`${runtime}: summary written when the call ends`, !!summary && /grill/i.test(summary), summary?.replace(/\s+/g, " ").slice(0, 200));

  // Text chat right after the call: the running session hears about the call.
  t = Date.now();
  await api("POST", `/api/projects/${project.id}/messages`, { text: "Was hatten wir eben im Sprachgespräch besprochen? Nenne mir auch das Codewort." });
  const after = await answer(project.id, t);
  check(`${runtime}: the agent knows the call in the chat`, !!after && /grill/i.test(textOf(after!)) && !after!.voiceSessionId, after ? textOf(after).replace(/\s+/g, " ").slice(0, 200) : "no answer");

  // A fresh session (changing the response style restarts it): the summary carries it.
  await api("PATCH", `/api/agents/${agent.id}`, { responseStyle: "normal" });
  await sleep(1500);
  t = Date.now();
  await api("POST", `/api/projects/${project.id}/messages`, { text: "Kurze Frage: Für wie viele Gäste plane ich das Fest, und an welchem Tag? Antworte in einem Satz." });
  const fresh = await answer(project.id, t);
  check(`${runtime}: after a session restart the agent still knows`, !!fresh && /(zwölf|12)/i.test(textOf(fresh!)) && /samstag/i.test(textOf(fresh!)), fresh ? textOf(fresh).replace(/\s+/g, " ").slice(0, 200) : "no answer");
}

ws.close();
console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);

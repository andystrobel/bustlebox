// Results of a voice call in the chat (docs/voice.md, "Results in the chat"), with the real CLIs:
// a file the agent writes during a task from a call and a text it puts there with post_to_chat
// show up as a chat message of the agent (not hidden in the call), marked with the call; its
// spoken answer stays in the call. A plain question gets a short answer and puts nothing into the
// chat. A task outside a call cannot use post_to_chat.
// Needs a voice key in the hub's Keychain (starting a call mints a token).
// Usage: test/run-e2e.sh voice-results   (E2E_RUNTIMES=claude,codex)
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
const events: Array<{ at: number; e: ServerEvent }> = [];
ws.on("message", (d) => events.push({ at: Date.now(), e: JSON.parse(String(d)) as ServerEvent }));

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FINISHED = /^\[Work\] (Done\.|Problem while working|The work was stopped)/;
async function waitFinished(sessionId: string, since: number, timeoutMs = 240_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const hit = events.find((x) => x.at >= since && x.e.type === "voice.event" && x.e.sessionId === sessionId && FINISHED.test(x.e.text));
    if (hit) return hit.e as Extract<ServerEvent, { type: "voice.event" }>;
    await sleep(300);
  }
  return null;
}
const results = (messages: Message[], sid: string) =>
  messages.filter((m) => m.role === "agent" && m.voiceSessionId === null && m.parts.some((p) => p.type === "call_result" && p.sessionId === sid));
const textOf = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n");

await api("PUT", "/api/voice/settings", { enabled: true, provider: process.env.VOICE_PROVIDER ?? "openai" });
const runtimes = (process.env.E2E_RUNTIMES?.split(",") ?? ["claude", "codex"]) as Array<Agent["runtime"]>;

for (const runtime of runtimes) {
  const model = runtime === "claude" ? (process.env.E2E_CLAUDE_MODEL ?? "haiku") : null;
  const work = mkdtempSync(join(tmpdir(), `bb-voice-results-${runtime}-`));
  writeFileSync(join(work, "README.md"), "# Wetterstation\n\nVersion: 4.2.7\n");
  const agent = await api<Agent>("POST", "/api/agents", { name: `Vr-${runtime}`, runtime, model, responseStyle: "normal", permissionMode: "bypass" });
  const project = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Ergebnisse", folder: work });
  const call = await api<{ session: VoiceSession }>("POST", "/api/voice/session", { projectId: project.id });
  const sid = call.session.id;
  const tool = (name: string, args: Record<string, unknown> = {}) => api<Record<string, unknown>>("POST", `/api/voice-sessions/${sid}/tool`, { name, args });

  // 1. A file written during the task shows up in the chat.
  let t0 = Date.now();
  await tool("give_task", { task: "Leg im Projektordner die Datei ideen.md an, mit drei Ideen für eine Wetterstation als Liste." });
  let done = await waitFinished(sid, t0);
  let messages = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
  let found = results(messages, sid);
  const files = found.flatMap((m) => m.parts.flatMap((p) => (p.type === "call_result" ? p.files : [])));
  check(
    `${runtime}: the written file is in the chat`,
    files.some((f) => f.endsWith("ideen.md")) || found.some((m) => textOf(m).includes("ideen.md")),
    `${found.length} result message(s), files: ${files.join(", ")}; spoken: ${done?.text.slice(0, 120).replace(/\s+/g, " ")}`,
  );
  const answer = messages.find((m) => m.role === "agent" && m.voiceSessionId === sid);
  check(`${runtime}: the spoken answer stays in the call`, !!answer);

  // 1b. A plain question is answered for the ear: short, and nothing lands in the chat.
  t0 = Date.now();
  await tool("give_task", { task: "Weißt du, wie man die Version in der README hochsetzt und worauf man dabei achten muss?" });
  done = await waitFinished(sid, t0);
  messages = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
  const question = results(messages, sid).filter((m) => m.createdAt >= t0);
  const spoken = messages.filter((m) => m.role === "agent" && m.voiceSessionId === sid && m.createdAt >= t0).map(textOf).join("\n");
  check(`${runtime}: a question puts nothing into the chat`, question.length === 0, question.map(textOf).join(" | ").slice(0, 200).replace(/\s+/g, " "));
  check(`${runtime}: a question gets a short answer`, spoken.length > 0 && spoken.length <= 700, `${spoken.length} chars: ${spoken.slice(0, 200).replace(/\s+/g, " ")}`);

  // 2. A text to read goes into the chat with post_to_chat; the voice only says it is there.
  t0 = Date.now();
  await tool("give_task", { task: "Schreib mir einen kurzen E-Mail-Entwurf an Max: Das Treffen am Freitag verschiebt sich auf Montag, 10 Uhr." });
  done = await waitFinished(sid, t0);
  messages = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
  found = results(messages, sid).filter((m) => m.createdAt >= t0);
  const draft = found.map(textOf).join("\n");
  check(`${runtime}: the draft is in the chat`, /Max/.test(draft) && /Montag/.test(draft), draft.slice(0, 160).replace(/\s+/g, " "));
  check(`${runtime}: the voice does not read the draft out`, !!done && done.text.length < 600, `${done?.text.length} chars: ${done?.text.slice(0, 160).replace(/\s+/g, " ")}`);

  await api("POST", `/api/voice-sessions/${sid}/end`, {});

  // 3. Outside a call nothing is marked as a call result.
  t0 = Date.now();
  await api("POST", `/api/projects/${project.id}/messages`, { text: "Leg die Datei notiz.md mit dem Inhalt Hallo an. Antworte nur mit OK." });
  for (let i = 0; i < 240; i++) {
    await sleep(500);
    const list = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
    const reply = list.find((m) => m.role === "agent" && m.createdAt >= t0 && !m.streaming && m.voiceSessionId === null && !m.parts.some((p) => p.type === "call_result"));
    if (reply) break;
  }
  messages = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
  const stray = messages.filter((m) => m.createdAt >= t0 && m.parts.some((p) => p.type === "call_result"));
  check(`${runtime}: no call result outside a call`, stray.length === 0, `${stray.length} marked`);
}

ws.close();
console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);

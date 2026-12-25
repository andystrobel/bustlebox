// Voice calls through the hub's relay (docs/voice.md, "Relay") with the real provider: the
// test plays the app. Audio of a question goes in; the voice hands the work to the agent
// (delegate), the agent's result comes back and is spoken. Needs the OpenAI key (GPT-Live).
// Usage: test/run-e2e.sh voice-relay   (E2E_RELAY_PROVIDER=openai-live|gemini, E2E_RELAY_AUDIO=<wav 24 kHz>)
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, Project, ServerEvent, VoiceSession } from "../src/protocol.ts";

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
let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const provider = process.env.E2E_RELAY_PROVIDER ?? "openai-live";
const audio = readFileSync(process.env.E2E_RELAY_AUDIO ?? "/tmp/gptlive/readme.wav").subarray(44);

const hubEvents = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${token}`);
await new Promise((r) => hubEvents.once("open", r));

await api("PUT", "/api/voice/settings", { enabled: true, provider });
const work = mkdtempSync(join(tmpdir(), "bb-relay-"));
writeFileSync(join(work, "README.md"), "# Wetterstation\n\nVersion: 4.2.7\n");
const agent = await api<Agent>("POST", "/api/agents", { name: "Relay", runtime: "claude", model: "haiku", responseStyle: "brief", permissionMode: "bypass" });
const project = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Wetterstation", folder: work });
const start = await api<{ session: VoiceSession; connection: { url: string }; config: unknown }>("POST", "/api/voice/session", { projectId: project.id });
check("the call gets a hub address (relay)", start.connection.url.startsWith("/api/voice/relay?ticket="), start.connection.url.slice(0, 40));
const refused = await new Promise<number>((resolve) => {
  const bad = new WebSocket(`ws://127.0.0.1:${port}/api/voice/relay?ticket=wrong`);
  bad.on("unexpected-response", (_q, r) => resolve(r.statusCode ?? 0));
  bad.on("open", () => resolve(200));
});
check("a wrong ticket is refused", refused === 401, String(refused));

const ws = new WebSocket(`ws://127.0.0.1:${port}${start.connection.url}`);
const seen: Array<{ at: number; e: any }> = [];
const said: string[] = [];
const heard: string[] = [];
let outPcm = 0;
const t0 = Date.now();
let speechEnd = 0;
let firstAnswerAt = 0;
ws.on("message", async (d) => {
  const e = JSON.parse(String(d));
  seen.push({ at: Date.now(), e });
  if (e.type === "session.updated") {
    // Play the question like a microphone (100 ms chunks, real time), then silence.
    for (let i = 0; i < audio.length; i += 4800) {
      ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: audio.subarray(i, i + 4800).toString("base64") }));
      await sleep(100);
    }
    speechEnd = Date.now();
    const quiet = Buffer.alloc(4800).toString("base64");
    const keep = setInterval(() => (ws.readyState === 1 ? ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: quiet })) : clearInterval(keep)), 100);
  }
  if (e.type === "response.output_audio.delta") {
    outPcm += Buffer.from(e.delta, "base64").length;
    if (!firstAnswerAt && speechEnd) firstAnswerAt = Date.now();
  }
  if (e.type === "response.output_audio_transcript.done" && e.transcript) said.push(e.transcript);
  if (e.type === "conversation.item.input_audio_transcription.completed") heard.push(e.transcript);
  if (e.type === "response.function_call_arguments.done") {
    const out = await api<Record<string, unknown>>("POST", `/api/voice-sessions/${start.session.id}/tool`, { name: e.name, args: JSON.parse(e.arguments) });
    ws.send(JSON.stringify({ type: "conversation.item.create", item: { type: "function_call_output", call_id: e.call_id, output: JSON.stringify(out) } }));
  }
});
// Like the app: the agent's reports go to the voice.
hubEvents.on("message", (d) => {
  const e = JSON.parse(String(d)) as ServerEvent;
  if (e.type === "voice.event" && e.sessionId === start.session.id) {
    ws.send(JSON.stringify({ type: "conversation.item.create", respond: e.respond, item: { type: "message", role: "user", content: [{ type: "input_text", text: e.text }] } }));
  }
});
await new Promise((r) => ws.once("open", r));
ws.send(JSON.stringify(start.config));

for (let i = 0; i < 180 && !said.some((s) => /4[.,\s]*2[.,\s]*7|vier.*zwei.*sieben/i.test(s)); i++) await sleep(500);
check("the voice is connected", seen.some((x) => x.e.type === "session.updated"));
check("the user is heard", heard.length > 0, heard.join(" | ").slice(0, 160));
// GPT-Live hands over with `delegate`, Gemini calls the voice's tools (`give_task`).
const delegated = seen.find((x) => x.e.type === "response.function_call_arguments.done" && (x.e.name === "delegate" || x.e.name === "give_task"));
check("the work is handed over (delegate / give_task)", !!delegated, `${delegated?.e.name} ${delegated?.e.arguments}`);
check("the agent's result is spoken", said.some((s) => /4[.,\s]*2[.,\s]*7|vier.*zwei.*sieben/i.test(s)), said.join(" | ").slice(0, 300));
check("audio came back", outPcm > 48000, `${(outPcm / 48000).toFixed(1)} s`);
if (firstAnswerAt) console.log(`    first answer audio ${firstAnswerAt - speechEnd} ms after the question ended (incl. end-of-speech detection)`);
if (provider === "gemini") {
  // Nudge (docs/voice.md): the app asks a silent voice once more; Gemini speaks again.
  await sleep(1500);
  const before = said.length;
  ws.send(JSON.stringify({ type: "response.nudge" }));
  for (let i = 0; i < 40 && said.length === before; i++) await sleep(250);
  check("a nudge makes the voice speak", said.length > before, said.slice(before).join(" | ").slice(0, 200));
}
ws.close();
await sleep(800);
const session = (await api<VoiceSession[]>("GET", `/api/projects/${project.id}/voice-sessions`)).find((s) => s.id === start.session.id);
hubEvents.close();
console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);

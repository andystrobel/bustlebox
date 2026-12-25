// Bridge between the voice and the agent (docs/voice.md, "Bridge"), with the real CLIs:
// the tools of the voice go through the hub into the agent's session, the agent's reports come
// back as `voice.event`. Scenarios: read the README and say the version, a task that fails,
// a task with a question back, steering while it works, cancelling, an approval (Claude).
// Needs a voice key in the hub's Keychain (starting a call mints a token).
// Usage: test/run-e2e.sh voice-bridge   (E2E_RUNTIMES=claude,codex)
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

/** Voice reports of a call from `since` on. */
const reports = (sessionId: string, since: number) =>
  events.filter((x) => x.at >= since && x.e.type === "voice.event" && x.e.sessionId === sessionId).map((x) => x.e as Extract<ServerEvent, { type: "voice.event" }>);
async function waitReport(sessionId: string, since: number, match: RegExp, timeoutMs = 180_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const hit = reports(sessionId, since).find((r) => match.test(r.text));
    if (hit) return hit;
    await sleep(300);
  }
  return null;
}
const FINISHED = /^\[Work\] (Done\.|Problem while working|The work was stopped)/;

await api("PUT", "/api/voice/settings", { enabled: true, provider: process.env.VOICE_PROVIDER ?? "openai" });
const runtimes = (process.env.E2E_RUNTIMES?.split(",") ?? ["claude", "codex"]) as Array<Agent["runtime"]>;

for (const runtime of process.env.E2E_ONLY_APPROVAL === "1" ? [] : runtimes) {
  const model = runtime === "claude" ? (process.env.E2E_CLAUDE_MODEL ?? "haiku") : null;
  const work = mkdtempSync(join(tmpdir(), `bb-voice-${runtime}-`));
  writeFileSync(join(work, "README.md"), "# Wetterstation\n\nEine kleine Wetterstation.\n\nVersion: 4.2.7\n");
  const agent = await api<Agent>("POST", "/api/agents", { name: `Vb-${runtime}`, runtime, model, responseStyle: "brief", permissionMode: "bypass" });
  const project = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Sprachtest", folder: work });
  const call = await api<{ session: VoiceSession }>("POST", "/api/voice/session", { projectId: project.id });
  const sid = call.session.id;
  const tool = (name: string, args: Record<string, unknown> = {}) => api<Record<string, unknown>>("POST", `/api/voice-sessions/${sid}/tool`, { name, args });

  // 1. Read the README and say the version.
  let t0 = Date.now();
  let out = await tool("give_task", { task: "Lies die README im Projektordner und sag mir die Versionsnummer." });
  check(`${runtime}: give_task answers at once`, out.ok === true && Date.now() - t0 < 2000, `${JSON.stringify(out)} in ${Date.now() - t0} ms`);
  const started = await waitReport(sid, t0, /Started working/, 60_000);
  check(`${runtime}: "started" goes to the voice as context only`, !!started && started.respond === false);
  let done = await waitReport(sid, t0, FINISHED);
  check(`${runtime}: result reported with the version`, !!done && /4\.2\.7/.test(done.text) && done.respond, `${Math.round((Date.now() - t0) / 1000)} s, ${done?.text.slice(0, 160).replace(/\s+/g, " ")}`);
  const messages = await api<Message[]>("GET", `/api/projects/${project.id}/messages`);
  const task = messages.find((m) => m.role === "user" && m.voiceSessionId === sid);
  check(`${runtime}: the task is a message of the call`, !!task);
  const status = await tool("get_status");
  check(`${runtime}: get_status after the work`, status.ok === true && status.activity === "idle" && /4\.2\.7/.test(String(status.last_result)), JSON.stringify(status).slice(0, 200));

  // 1b. The user writes in the chat during the call: the voice hears about it (context only),
  // the agent answers it in its session and the result is reported like a task's.
  t0 = Date.now();
  await api("POST", `/api/projects/${project.id}/messages`, { text: "Wie heißt die Überschrift der README? Nur die Überschrift." });
  const chat = await waitReport(sid, t0, /^\[Chat\]/, 10_000);
  check(`${runtime}: a chat message during the call reaches the voice as context`, !!chat && chat.respond === false && /Überschrift der README/.test(chat.text), chat?.text.slice(0, 160));
  done = await waitReport(sid, t0, FINISHED);
  check(`${runtime}: the answer to the chat message is reported`, !!done && /Wetterstation/.test(done.text), done?.text.slice(0, 160).replace(/\s+/g, " "));
  check(`${runtime}: the chat message is passed on once`, reports(sid, t0).filter((r) => /^\[Chat\]/.test(r.text)).length === 1);

  // 2. A task that fails (the file does not exist).
  t0 = Date.now();
  await tool("give_task", { task: "Lies die Datei gibt-es-nicht.txt im Projektordner und sag mir ihre erste Zeile." });
  done = await waitReport(sid, t0, FINISHED);
  check(`${runtime}: a failing task is reported`, !!done && /nicht|not|exist|fehlt|no such|kein/i.test(done.text), done?.text.slice(0, 160).replace(/\s+/g, " "));

  // 3. A question back, the spoken answer goes to the agent.
  t0 = Date.now();
  await tool("give_task", { task: "Leg im Projektordner eine kleine Notizdatei an. Frag mich vorher, wie die Datei heißen soll, und leg sie erst nach meiner Antwort an." });
  done = await waitReport(sid, t0, FINISHED);
  check(`${runtime}: the agent asks back`, !!done && /\?/.test(done.text), done?.text.slice(-160).replace(/\s+/g, " "));
  t0 = Date.now();
  await tool("give_task", { task: "Die Datei soll notiz-sprachtest.txt heißen. Inhalt: Hallo." });
  done = await waitReport(sid, t0, FINISHED);
  check(`${runtime}: the answer reaches the agent`, !!done && existsSync(join(work, "notiz-sprachtest.txt")), done?.text.slice(0, 120).replace(/\s+/g, " "));

  // 4. Steering while it works; a long tool call is reported once.
  t0 = Date.now();
  await tool("give_task", { task: "Führe im Terminal den Befehl `sleep 20` aus und antworte danach nur mit dem Wort FERTIG." });
  let running = false;
  for (let i = 0; i < 60 && !running; i++) {
    await sleep(500);
    const s = await tool("get_status");
    running = s.activity === "working" && Array.isArray(s.steps) && (s.steps as string[]).some((x) => x.startsWith("running"));
  }
  check(`${runtime}: get_status shows the running step`, running);
  const steer = await tool("steer", { message: "Antworte am Ende nicht mit FERTIG, sondern nur mit dem Wort ERLEDIGT." });
  check(`${runtime}: steer accepted while working`, steer.ok === true, JSON.stringify(steer));
  done = await waitReport(sid, t0, FINISHED);
  // A runtime that cannot steer (Gemini) gets it as the next task: its result comes second.
  if (steer.status === "queued") done = await waitReport(sid, Date.now(), /ERLEDIGT/);
  check(`${runtime}: the steer changed the result`, !!done && /ERLEDIGT/.test(done.text), done?.text.slice(-120).replace(/\s+/g, " "));
  const progress = reports(sid, t0).find((r) => /Still working/.test(r.text));
  check(`${runtime}: a long tool call is reported once`, reports(sid, t0).filter((r) => /Still working/.test(r.text)).length === 1 && progress?.respond === false, progress?.text.slice(0, 120));
  // An addition with nothing running becomes a new task: no error for the voice to comment on.
  const ti = Date.now();
  const idleSteer = await tool("steer", { message: "Antworte nur mit dem Wort NACHTRAG." });
  check(`${runtime}: steer while idle starts a new task`, idleSteer.ok === true && idleSteer.status === "started", JSON.stringify(idleSteer));
  done = await waitReport(sid, ti, FINISHED);
  check(`${runtime}: the idle steer was done as a task`, !!done && /NACHTRAG/.test(done.text), done?.text.slice(-80));

  // 5. Cancelling.
  t0 = Date.now();
  await tool("give_task", { task: "Führe im Terminal den Befehl `sleep 90` aus und sag danach OK." });
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if ((await tool("get_status")).activity === "working") break;
  }
  await sleep(3000);
  const tc = Date.now();
  const cancel = await tool("cancel_task");
  done = await waitReport(sid, tc, FINISHED, 30_000);
  check(`${runtime}: cancel stops the work`, cancel.ok === true && !!done && /stopped/.test(done.text), `${Date.now() - tc} ms, ${done?.text.slice(0, 80)}`);

  const ended = await api<VoiceSession>("POST", `/api/voice-sessions/${sid}/end`);
  // Seven: version, missing file, question, long tool, the idle steer (a task now), cancel, approval.
  check(`${runtime}: tasks counted`, ended.taskCount === 7, `taskCount=${ended.taskCount}`);
  const after = await api<{ ok: boolean }>("POST", `/api/voice-sessions/${sid}/tool`, { name: "get_status", args: {} });
  check(`${runtime}: tools refuse after hanging up`, after.ok === false);
}

// 6. An approval read out and decided by voice (Claude asks before writing a file).
if (runtimes.includes("claude") && process.env.E2E_SKIP_APPROVAL !== "1") {
  const work = mkdtempSync(join(tmpdir(), "bb-voice-ask-"));
  const agent = await api<Agent>("POST", "/api/agents", { name: "Vb-ask", runtime: "claude", model: process.env.E2E_CLAUDE_MODEL ?? "haiku", responseStyle: "brief", permissionMode: "ask" });
  const project = await api<Project>("POST", "/api/projects", { agentId: agent.id, title: "Freigabe", folder: work });
  const sid = (await api<{ session: VoiceSession }>("POST", "/api/voice/session", { projectId: project.id })).session.id;
  const tool = (name: string, args: Record<string, unknown> = {}) => api<Record<string, unknown>>("POST", `/api/voice-sessions/${sid}/tool`, { name, args });
  const t0 = Date.now();
  // The Write tool, not Bash: a user's Claude settings may allow Bash outright, then nobody asks.
  await tool("give_task", { task: "Lege im Projektordner mit dem Write-Tool die Datei freigabe.txt mit dem Inhalt ja an." });
  const asked = await waitReport(sid, t0, /need the user.s permission/, 120_000);
  check("claude: the approval is read out", !!asked && asked.respond, asked?.text.slice(0, 140));
  const id = asked?.text.match(/\(id ([^)]+)\)/)?.[1] ?? "";
  const unasked = await tool("decide", { decision: "allow", id });
  check("claude: the voice cannot allow before the user answered", unasked.ok === false, JSON.stringify(unasked));
  await api("POST", `/api/voice-sessions/${sid}/transcript`, { speaker: "user", text: "Ja, das darf er." });
  await sleep(300);
  const decided = await tool("decide", { decision: "allow", id });
  check("claude: decide allow after the user's answer", decided.ok === true, JSON.stringify(decided));
  const done = await waitReport(sid, t0, FINISHED);
  // Where the agent works depends on the folder's trust (project folder or its workspace).
  // The approval names the file it writes.
  const askedPath = asked?.text.match(/\((\/[^)\s]+)\)/)?.[1];
  const written = [join(work, "freigabe.txt"), askedPath].some((p) => !!p && existsSync(p));
  check("claude: the work continues after the decision", !!done && written, done?.text.slice(0, 100));
  await api("POST", `/api/voice-sessions/${sid}/end`);
}

ws.close();
console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);

// Voice calls against the real providers (needs keys in the hub's Keychain, service bustlebox-voice):
// start a call on the hub, open the realtime session with the short-lived token, send a sentence
// as text, an audio answer comes back. The key never shows up in the hub's answer.
import { execFileSync } from "node:child_process";
import WebSocket from "ws";

const base = `http://127.0.0.1:${process.env.BUSTLEBOX_PORT ?? 47811}`;
const token = execFileSync("cat", [`${process.env.BUSTLEBOX_DATA_DIR}/token`], { encoding: "utf8" }).trim();
let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
};

const agent = JSON.parse((await api("POST", "/api/agents", { name: "Stimme", runtime: "claude", model: "haiku" })).text);
const state = JSON.parse((await api("GET", "/api/state")).text);
const project = state.projects.find((p: { kind: string; agentId: string }) => p.kind === "general" && p.agentId === agent.id);

// Vocabulary (docs/voice.md): stored through the API, a too long word is refused.
const vocab = await api("PUT", "/api/voice/settings", { terms: ["Postgres", "MVP"] });
check("vocabulary saved", vocab.status === 200 && JSON.stringify(JSON.parse(vocab.text).terms) === JSON.stringify(["Postgres", "MVP"]), vocab.text.slice(0, 200));
const tooLong = await api("PUT", "/api/voice/settings", { terms: ["x".repeat(51)] });
check("a too long word is refused", tooLong.status === 400, String(tooLong.status));

for (const provider of ["openai", "xai"] as const) {
  const key = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "bustlebox-voice", "-a", provider, "-w"], { encoding: "utf8" }).trim();
  await api("PUT", "/api/voice/settings", { enabled: true, provider });
  const started = await api("POST", "/api/voice/session", { projectId: project.id });
  check(`${provider}: call starts`, started.status === 200, `HTTP ${started.status} ${started.status === 200 ? "" : started.text}`);
  if (started.status !== 200) continue;
  check(`${provider}: the key is not in the answer`, !started.text.includes(key.slice(8, 32)));
  let start = JSON.parse(started.text);
  check(`${provider}: token expires soon`, start.connection.expiresAt - Date.now() <= 120_000, `${Math.round((start.connection.expiresAt - Date.now()) / 1000)} s`);
  // A call left open (reload, app quit) is taken over by the next start; the test goes on with that one.
  const twice = await api("POST", "/api/voice/session", { projectId: project.id });
  const takeover = JSON.parse(twice.text);
  check(`${provider}: a second start takes over the open call`, twice.status === 200 && takeover.ended?.id === start.session.id && takeover.session.id !== start.session.id);
  start = takeover;
  // The vocabulary and the agent's name go to the recognition and to the voice's instructions.
  const recognition = start.config.session.audio.input.transcription;
  const heard = provider === "xai" ? (recognition.keyterms ?? []).join(",") : String(recognition.prompt ?? "");
  check(`${provider}: recognition gets the vocabulary and the agent's name`, /Postgres/.test(heard) && /MVP/.test(heard) && /Stimme/.test(heard), heard);
  check(`${provider}: the voice's instructions name the vocabulary`, /Words the user uses \(names and terms\): Postgres, MVP/.test(start.config.session.instructions));

  const result = await new Promise<{ audio: number; transcript: string; error: string | null; firstAudioMs: number }>((resolve) => {
    const ws = new WebSocket(start.connection.url, start.connection.protocols);
    const t0 = Date.now();
    let audio = 0;
    let first = 0;
    let transcript = "";
    let error: string | null = null;
    const done = () => (ws.close(), resolve({ audio, transcript, error, firstAudioMs: first }));
    ws.on("open", () => {
      ws.send(JSON.stringify(start.config));
      ws.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "Hallo, wer bist du? Bitte nur ein Satz." }] } }));
      ws.send(JSON.stringify({ type: "response.create" }));
    });
    ws.on("message", (raw) => {
      const e = JSON.parse(String(raw));
      if (/output_audio\.delta$|^response\.audio\.delta$/.test(e.type)) {
        audio++;
        first ||= Date.now() - t0;
      }
      if (e.type === "response.output_audio_transcript.done") transcript = e.transcript ?? "";
      if (e.type === "error") error = JSON.stringify(e.error ?? e).slice(0, 300);
      if (e.type === "response.done") done();
    });
    ws.on("unexpected-response", (_q, res) => ((error = `HTTP ${res.statusCode}`), resolve({ audio, transcript, error, firstAudioMs: first })));
    setTimeout(done, 30_000);
  });
  check(`${provider}: audio answer arrives`, result.audio > 0 && !result.error, `${result.audio} chunks, first after ${result.firstAudioMs} ms${result.error ? `, error ${result.error}` : ""}`);
  check(`${provider}: answers as the agent`, /stimme/i.test(result.transcript), result.transcript);
  const ended = await api("POST", `/api/voice-sessions/${start.session.id}/end`, {});
  check(`${provider}: call ends`, ended.status === 200);
}

await api("PUT", "/api/voice/settings", { enabled: false });
const off = await api("POST", "/api/voice/session", { projectId: project.id });
check("voice mode off: no call", off.status === 409 && off.text.includes("voice_disabled"));
await api("PUT", "/api/voice/settings", { enabled: true, provider: "openai" });
if (!ok) process.exit(1);

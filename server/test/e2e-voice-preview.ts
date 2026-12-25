// Voice sample per agent (docs/voice.md, "Voices") against the real providers: new agents get
// different voices, the sample speaks with the chosen voice, and the speed is audible (the
// same sentence takes clearly longer slowly than fast). Switching the provider needs no change
// to the agent. Needs both voice keys in the hub's Keychain.
// Usage: test/run-e2e.sh voice-preview   (E2E_VOICE_WAV=<dir> keeps the recordings)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import type { Agent, VoicePreview, VoiceProvider, VoiceSettings } from "../src/protocol.ts";

const dataDir = process.env.BUSTLEBOX_DATA_DIR!;
const port = process.env.BUSTLEBOX_PORT ?? "47800";
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const base = `http://127.0.0.1:${port}`;
const api = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as T };
};
let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};

/** Plays a sample like the app does; returns the PCM audio (24 kHz, 16 bit) and the transcript. */
async function sample(preview: VoicePreview): Promise<{ pcm: Buffer; transcript: string }> {
  const ws = new WebSocket(preview.connection.url, preview.connection.protocols);
  const chunks: Buffer[] = [];
  let transcript = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), 30_000);
    ws.on("open", () => ws.send(JSON.stringify(preview.config)));
    ws.on("error", reject);
    ws.on("message", (data) => {
      const e = JSON.parse(String(data));
      if (e.type === "session.updated") {
        ws.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: preview.text }] } }));
        ws.send(JSON.stringify({ type: "response.create" }));
      } else if (e.type === "response.output_audio.delta" || e.type === "response.audio.delta") chunks.push(Buffer.from(e.delta, "base64"));
      else if (/audio_transcript\.done$/.test(e.type)) transcript = e.transcript ?? "";
      else if (e.type === "error") reject(new Error(JSON.stringify(e.error)));
      else if (e.type === "response.done") {
        clearTimeout(timer);
        ws.close();
        resolve({ pcm: Buffer.concat(chunks), transcript });
      }
    });
  });
}

/** Seconds of speech, without silence at the start and end. */
function speechSeconds(pcm: Buffer): number {
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
  const loud = (i: number) => Math.abs(samples[i]!) > 600;
  let first = 0;
  while (first < samples.length && !loud(first)) first++;
  let last = samples.length - 1;
  while (last > first && !loud(last)) last--;
  return (last - first) / 24000;
}

function wav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// New agents sound different.
const made: Agent[] = [];
for (const name of ["Ton-A", "Ton-B", "Ton-C"]) made.push((await api<Agent>("POST", "/api/agents", { name, runtime: "claude" })).body);
check("new agents get different OpenAI voices", new Set(made.map((a) => a.voices.openai?.voice)).size === 3, made.map((a) => a.voices.openai?.voice).join(","));
check("new agents get different xAI voices", new Set(made.map((a) => a.voices.xai?.voice)).size === 3, made.map((a) => a.voices.xai?.voice).join(","));
const agent = made[0]!;

// Invalid input is refused.
const foreign = await api("PATCH", `/api/agents/${agent.id}`, { voices: { xai: { voice: "marin", speed: 1 } } });
check("a voice of the other provider is refused", foreign.status === 400, String(foreign.status));
const tooSlow = await api("PATCH", `/api/agents/${agent.id}`, { voices: { xai: { voice: "eve", speed: 0.5 } } });
check("a speed the provider cannot do is refused", tooSlow.status === 400, String(tooSlow.status));

const keep = process.env.E2E_VOICE_WAV;
for (const provider of ["openai", "xai"] as VoiceProvider[]) {
  // Switching the provider: the agent keeps a voice for each.
  const settings = (await api<VoiceSettings>("PUT", "/api/voice/settings", { enabled: true, provider })).body;
  check(`${provider}: catalog in the settings`, settings.catalog[provider].voices.includes(agent.voices[provider]!.voice));
  const durations: Record<string, number> = {};
  const range = settings.catalog[provider].speed;
  for (const speed of [Math.max(range.min, 0.75), 1.5]) {
    const voice = { voice: agent.voices[provider]!.voice, speed };
    const preview = await api<VoicePreview>("POST", `/api/agents/${agent.id}/voice-preview`, { voice });
    if (preview.status !== 200) {
      check(`${provider} ${speed}: sample starts`, false, JSON.stringify(preview.body));
      continue;
    }
    const cfg = preview.body.config as any;
    const sent = provider === "openai" ? cfg.session.audio.output : { voice: cfg.session.voice, speed: cfg.session.audio.output.speed };
    check(`${provider} ${speed}: config carries the voice and speed`, sent.voice === voice.voice && sent.speed === speed, JSON.stringify(sent));
    const t0 = Date.now();
    const { pcm, transcript } = await sample(preview.body);
    durations[speed] = speechSeconds(pcm);
    check(`${provider} ${speed}: the sentence is spoken`, /Ton-A/i.test(transcript) || /ton a/i.test(transcript), `${durations[speed]!.toFixed(2)} s speech, ${Date.now() - t0} ms total, „${transcript}“`);
    if (keep) writeFileSync(join(keep, `preview-${provider}-${speed}.wav`), wav(pcm));
  }
  const [slow, fast] = Object.values(durations);
  check(`${provider}: speed audible (slow clearly longer than fast)`, !!slow && !!fast && slow / fast > 1.25, `${slow?.toFixed(2)} s vs ${fast?.toFixed(2)} s`);
  // Saved: the sample without a voice uses the stored one.
  await api("PATCH", `/api/agents/${agent.id}`, { voices: { ...agent.voices, [provider]: { voice: agent.voices[provider]!.voice, speed: 1.2 } } });
  const stored = await api<VoicePreview>("POST", `/api/agents/${agent.id}/voice-preview`, {});
  const s = stored.body.config as any;
  check(`${provider}: stored speed is used`, (provider === "openai" ? s.session.audio.output.speed : s.session.audio.output.speed) === 1.2);
}

console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);

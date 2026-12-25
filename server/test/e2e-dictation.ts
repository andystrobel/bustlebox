// Dictation through the hub (docs/voice.md, "Dictation") against OpenAI: German and English,
// with agent names and terms. Audio from macOS `say` (E2E_DICTATION_DIR with de.wav, en.wav).
// Usage: test/run-e2e.sh dictation
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent, Project, VoiceSettings } from "../src/protocol.ts";

const dataDir = process.env.BUSTLEBOX_DATA_DIR!;
const port = process.env.BUSTLEBOX_PORT ?? "47800";
const token = readFileSync(join(dataDir, "token"), "utf8").trim();
const base = `http://127.0.0.1:${port}`;
const auth = { authorization: `Bearer ${token}` };
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...auth, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return (await res.json()) as T;
};
let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const dir = process.env.E2E_DICTATION_DIR ?? "/tmp/bb-dict";

const settings = (await api<{ server: { voice: VoiceSettings } }>("GET", "/api/state")).server.voice;
check("the hub can transcribe (OpenAI key stored)", settings.dictation === true);
const milo = await api<Agent>("POST", "/api/agents", { name: "Milo", runtime: "claude" });
await api<Agent>("POST", "/api/agents", { name: "Ivy", runtime: "claude" });
const project = await api<Project>("POST", "/api/projects", { agentId: milo.id, title: "Tauri-Build" });

for (const language of ["de", "en"]) {
  const t0 = Date.now();
  const res = await fetch(`${base}/api/voice/transcribe?projectId=${project.id}&language=${language}`, {
    method: "POST",
    headers: { ...auth, "content-type": "audio/wav" },
    body: readFileSync(join(dir, `${language}.wav`)),
  });
  const { text = "" } = (await res.json()) as { text?: string };
  check(`${language}: names and terms`, res.ok && /Milo/.test(text) && /Ivy/.test(text) && /Tauri/i.test(text) && /real-?time/i.test(text), `${Date.now() - t0} ms, „${text}“`);
}
const bad = await fetch(`${base}/api/voice/transcribe`, { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body: "hello" });
check("anything but audio is refused", bad.status === 415);
const empty = await fetch(`${base}/api/voice/transcribe`, { method: "POST", headers: { ...auth, "content-type": "audio/webm" }, body: new Uint8Array(10) });
check("an empty recording gives no text", empty.ok && ((await empty.json()) as { text: string }).text === "");

console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);
